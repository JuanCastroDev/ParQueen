import { deleteDoc, deleteField, doc, getDoc, runTransaction, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { auth, db } from '../firebaseConfig';
import { getLang } from '../i18n';
import { PUSH_DEVICE_ID_KEY } from './deviceStatePolicy';
import type { SavedPushDevice } from './pushRelease';

/**
 * This phone's entry in the account's push list: users/{uid}/devices/{deviceId}.
 */
export type PushPlatform = 'android' | 'ios' | 'web';

const readDeviceId = (): string | null => {
  try { return localStorage.getItem(PUSH_DEVICE_ID_KEY); } catch { return null; }
};

const deviceDoc = (uid: string, id: string) => doc(db, 'users', uid, 'devices', id);

/** This phone's id, made on first use. Log out removes it. */
export function pushDeviceId(): string {
  let id = readDeviceId();
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(PUSH_DEVICE_ID_KEY, id);
  }
  return id;
}

export async function registerPushDevice(
  uid: string,
  { id, token }: SavedPushDevice,
  platform: PushPlatform,
  abandoned: () => boolean = () => false,
): Promise<void> {
  // Registration repeats on every app start and resume: a pause the driver chose must survive it.
  const paused = (await getDoc(deviceDoc(uid, id))).data()?.paused === true;
  // Taken off meanwhile, or a log out has begun: writing now would put the entry back.
  if (abandoned() || readDeviceId() !== id) return;
  await setDoc(deviceDoc(uid, id), { token, paused, platform, lang: getLang(), updatedAt: serverTimestamp() });
}

/** Rejects when this phone is not on the list or the server refuses. */
export async function setPushDevicePaused(uid: string, paused: boolean): Promise<void> {
  const id = readDeviceId();
  if (!id) throw new Error('push device not registered');
  await updateDoc(deviceDoc(uid, id), { paused, updatedAt: serverTimestamp() });
}

/** Reads the device id before its first await, so the caller may clear storage right after calling. */
export async function unregisterPushDevice(uid: string): Promise<void> {
  const id = readDeviceId();
  if (!id) return;
  await deleteDoc(deviceDoc(uid, id));
}

/**
 * Takes this phone off the account's lists: its entry, and the older single token where that is this phone's. Another
 * phone may be reachable through that token alone, so it stays unless it is known to be this phone's. With `saved`,
 * only what that registration saved goes, and anything newer stays.
 */
export async function forgetPushDevice(uid: string, saved?: SavedPushDevice): Promise<void> {
  const id = saved ? saved.id : readDeviceId();
  // Someone else is signed in, or no one: log out has taken the phone off, and the rules allow nothing more.
  if (auth.currentUser?.uid !== uid || !(id || saved)) return;
  const entry = id ? deviceDoc(uid, id) : null;
  const preferences = doc(db, 'users', uid, 'private', 'preferences');
  try {
    await runTransaction(db, async tx => {
      const listed: unknown = entry ? (await tx.get(entry)).data()?.token : null;
      const single: unknown = (await tx.get(preferences)).data()?.fcmToken;
      const own = saved?.token ?? listed;
      if (own && single === own) tx.update(preferences, { fcmToken: deleteField() });
      if (entry && listed && listed === own) tx.delete(entry);
    });
  } catch (error) {
    // A suspended account may read neither list, but may still take its own phone off.
    if (saved || !entry || (error as { code?: string }).code !== 'permission-denied') throw error;
    await deleteDoc(entry);
  }
}
