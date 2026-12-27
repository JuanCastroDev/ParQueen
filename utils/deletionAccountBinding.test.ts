import { beforeEach, describe, expect, it, vi } from 'vitest';

// The deletion calls in database.ts act for the account they are given, whoever is signed in.
const mocks = vi.hoisted(() => ({
  auth: { currentUser: null as { uid: string } | null },
  signOut: vi.fn(),
  updateDoc: vi.fn(),
  deleteDoc: vi.fn(),
  getDocFromServer: vi.fn(),
  callable: vi.fn(),
  runLogoutCleanups: vi.fn(),
}));

vi.mock('../firebaseConfig', () => ({ auth: mocks.auth, db: {} }));
vi.mock('firebase/auth', () => ({ signOut: mocks.signOut, sendPasswordResetEmail: vi.fn() }));
vi.mock('firebase/firestore', () => ({
  doc: (_db: unknown, ...path: string[]) => ({ path: path.join('/') }),
  updateDoc: mocks.updateDoc,
  deleteField: () => ({ delete: true }),
  deleteDoc: mocks.deleteDoc,
  getDocFromServer: mocks.getDocFromServer,
}));
vi.mock('firebase/functions', () => ({ getFunctions: vi.fn(), httpsCallable: () => mocks.callable }));
vi.mock('./deviceStatePolicy', () => ({
  clearDeviceState: vi.fn(),
  runLogoutCleanups: mocks.runLogoutCleanups,
}));
vi.mock('./pushDevice', () => ({ unregisterPushDevice: mocks.deleteDoc }));

import {
  checkAccountDeletion,
  deleteUser,
  finishAccountDeletion,
  unlinkFcmTokenBeforeDeletion,
} from '../database';

const account = (reload: () => Promise<void>) => ({ uid: 'user-a', reload: vi.fn(reload) }) as any;
const gone = () => Promise.reject({ code: 'auth/user-not-found' });

beforeEach(() => {
  mocks.auth.currentUser = { uid: 'user-a' };
  mocks.signOut.mockReset().mockResolvedValue(undefined);
  mocks.updateDoc.mockReset().mockResolvedValue(undefined);
  mocks.deleteDoc.mockReset().mockResolvedValue(undefined);
  mocks.getDocFromServer.mockReset();
  mocks.callable.mockReset().mockResolvedValue({ data: { success: true } });
  mocks.runLogoutCleanups.mockReset().mockResolvedValue([]);
});

describe('deletion calls are bound to one account', () => {
  it('names the account to the server, then signs that account out', async () => {
    await deleteUser('user-a');

    expect(mocks.callable).toHaveBeenCalledWith({ expectedUid: 'user-a' });
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.runLogoutCleanups).toHaveBeenCalledWith({ uid: 'user-a', event: 'deletion' });
  });

  it.each([[{ uid: 'user-b' }], [null]])('sends no request when the session is %o', async (current) => {
    mocks.auth.currentUser = current;

    await expect(deleteUser('user-a')).rejects.toThrow('deletion_account_not_signed_in');
    expect(mocks.callable).not.toHaveBeenCalled();
  });

  it('keeps another account signed in, and its push, when the deletion finishes late', async () => {
    mocks.auth.currentUser = { uid: 'user-b' };

    await finishAccountDeletion('user-a');

    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(mocks.runLogoutCleanups).not.toHaveBeenCalled();
  });

  it('still cleans up once the deleted account is already signed out', async () => {
    mocks.auth.currentUser = null;

    await finishAccountDeletion('user-a');

    expect(mocks.runLogoutCleanups).toHaveBeenCalledWith({ uid: 'user-a', event: 'deletion' });
  });

  it('removes no push registration of another account', async () => {
    mocks.auth.currentUser = { uid: 'user-b' };

    await unlinkFcmTokenBeforeDeletion('user-a');

    expect(mocks.updateDoc).not.toHaveBeenCalled();
    expect(mocks.deleteDoc).not.toHaveBeenCalled();
  });

  it.each([[{ uid: 'user-b' }], [null]])('asks Auth about the original account when the session is %o', async (current) => {
    mocks.auth.currentUser = current;
    const deleted = account(gone);
    await expect(checkAccountDeletion(deleted)).resolves.toBe('complete');
    expect(deleted.reload).toHaveBeenCalled();

    // It still exists: its job cannot be read from here, so nothing is claimed.
    await expect(checkAccountDeletion(account(async () => {}))).resolves.toBe('unknown');
    expect(mocks.getDocFromServer).not.toHaveBeenCalled();
  });

  it('reads the job of the original account while it is signed in', async () => {
    mocks.getDocFromServer.mockResolvedValue({ exists: () => true, data: () => ({ status: 'partial' }) });

    await expect(checkAccountDeletion(account(async () => {}))).resolves.toBe('partial');
    expect(mocks.getDocFromServer).toHaveBeenCalledWith({ path: 'accountDeletionJobs/user-a' });
  });
});
