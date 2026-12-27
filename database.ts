import { auth, db } from './firebaseConfig';
import { signOut, sendPasswordResetEmail as _sendPasswordResetEmail, type User } from 'firebase/auth';
import { doc, updateDoc, deleteField } from "firebase/firestore";
import { getFunctions, httpsCallable } from 'firebase/functions';
import { assertDeletionComplete, checkDeletionOutcome } from './utils/accountDeletionStatus';
import { clearDeviceState, runLogoutCleanups } from './utils/deviceStatePolicy';
import { FCM_OWNER_UID_KEY } from './utils/notificationOwnership';
import { unregisterPushDevice } from './utils/pushDevice';

// Account creation (username + base doc) and display-name changes are now
// authoritative-server-owned via the claimUsername/updateDisplayName
// callables (App.tsx) — see docs/PROFILE_IDENTITY_HARDENING.md. The former
// saveUserProfile() client-side create/update path has been retired.

/** Offline Firestore writes never settle, so token removal gets a limit instead of holding up the driver. */
const PUSH_UNLINK_TIMEOUT_MS = 4_000;

const settlesInTime = async (work: Promise<unknown>): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>(done => { timer = setTimeout(() => done(false), PUSH_UNLINK_TIMEOUT_MS); });
  const finished = work.then(() => true).catch(() => false);
  const result = await Promise.race([finished, limit]);
  clearTimeout(timer);
  return result;
};

export const logoutUser = async () => {
  // Clear this phone down to the device keep-list (utils/deviceStatePolicy) before anything else.
  // Capture the fcm owner marker first: if Firestore cleanup fails (offline), we restore it so the
  // next sign-in by a different user detects the ownership transition and rotates the registration.
  const fcmOwnerUid = localStorage.getItem(FCM_OWNER_UID_KEY);
  const uid = auth.currentUser?.uid ?? null;
  // Started before the clear: it needs this phone's device id.
  const deviceRemoved = uid ? settlesInTime(unregisterPushDevice(uid)) : null;
  const restore = clearDeviceState('logout');

  try {
    if (uid) {
      const cleaned = await settlesInTime(updateDoc(
        doc(db, 'users', uid, 'private', 'preferences'),
        { fcmToken: deleteField() }
      )); // best-effort: offline must never block logout
      const removed = await deviceRemoved;

      // Both lists deliver pushes, so either one left behind keeps this phone reachable.
      if ((!cleaned || removed === false) && fcmOwnerUid !== null) {
        // Cleanup failed — restore marker so account-switch detection still works.
        localStorage.setItem(FCM_OWNER_UID_KEY, fcmOwnerUid);
      }
    }
    await signOut(auth);
  } catch (error) {
    // Still signed in: give the driver back what this phone had, such as their saved parking.
    restore();
    throw error;
  }

  // Screens that were still open may have written again while the session was closing.
  const ownerMarker = localStorage.getItem(FCM_OWNER_UID_KEY);
  clearDeviceState('logout');
  if (ownerMarker !== null) localStorage.setItem(FCM_OWNER_UID_KEY, ownerMarker);
  await runLogoutCleanups({ uid, event: 'logout' });
};

export const updateUser = async (userId: string, data: Record<string, any>) => {
  await updateDoc(doc(db, 'users', userId), data);
};

export const sendPasswordResetEmail = (email: string) =>
  _sendPasswordResetEmail(auth, email);

// Best-effort push removal before account deletion, while Auth is still valid.
// Errors and slow connections are swallowed: deletion must not be blocked by a failed token unlink.
// Only for the account being deleted: whoever else is signed in keeps their push.
export const unlinkFcmTokenBeforeDeletion = async (accountUid: string): Promise<void> => {
  const uid = auth.currentUser?.uid;
  if (!uid) return;
  if (uid !== accountUid) return;
  await Promise.all([
    settlesInTime(unregisterPushDevice(uid)),
    settlesInTime(updateDoc(
      doc(db, 'users', uid, 'private', 'preferences'),
      { fcmToken: deleteField() }
    )),
  ]);
};

/**
 * Deletes the named account on the server, then signs it out. Throws unless the server says the deletion is
 * complete, so the driver stays signed in to an account that still exists.
 */
export const deleteUser = async (accountUid: string): Promise<void> => {
  if (auth.currentUser?.uid !== accountUid) throw new Error('deletion_account_not_signed_in');
  const fn = httpsCallable(getFunctions(undefined, 'us-central1'), 'deleteAccount', { timeout: 300_000 });
  // The request carries whoever is signed in when it leaves, so the server is told who it is for.
  assertDeletionComplete((await fn({ expectedUid: accountUid })).data);
  await finishAccountDeletion(accountUid);
};

/** After the server confirmed the deletion. The Auth account is gone, so a failed sign-out must not stop this. */
export const finishAccountDeletion = async (accountUid: string): Promise<void> => {
  const current = auth.currentUser?.uid;
  // Another account signed in meanwhile: the session, and the push on this phone, are theirs now.
  if (current && current !== accountUid) return;
  await signOut(auth).catch(() => {});
  await runLogoutCleanups({ uid: accountUid, event: 'deletion' });
};

/** Where the deletion of this account stands, for "Check again" after the answer was lost. */
export const checkAccountDeletion = async (account: User) => checkDeletionOutcome({
  // Asked of the account itself, whoever is signed in by now.
  reloadAccount: () => account.reload(),
  readJob: async () => {
    // Only its owner can read the job, so from another session nothing is proven.
    if (auth.currentUser?.uid !== account.uid) throw new Error('deletion_account_not_signed_in');
    const { getDocFromServer } = await import('firebase/firestore');
    const snap = await getDocFromServer(doc(db, 'accountDeletionJobs', account.uid));
    return snap.exists() ? snap.data() : null;
  },
});
