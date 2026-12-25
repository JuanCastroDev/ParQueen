import { deleteDoc, doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { db } from '../firebaseConfig';
import { getLang } from '../i18n';
import { PUSH_DEVICE_ID_KEY } from './deviceStatePolicy';

/**
 * This phone's entry in the account's push list: users/{uid}/devices/{deviceId}.
 */
export type PushPlatform = 'android' | 'ios' | 'web';

const readDeviceId = (): string | null => {
  try { return localStorage.getItem(PUSH_DEVICE_ID_KEY); } catch { return null; }
};

const deviceDoc = (uid: string, id: string) => doc(db, 'users', uid, 'devices', id);

export async function registerPushDevice(uid: string, token: string, platform: PushPlatform): Promise<void> {
  let id = readDeviceId();
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(PUSH_DEVICE_ID_KEY, id);
  }
  // Registration repeats on every app start and resume: a pause the driver chose must survive it.
  const paused = (await getDoc(deviceDoc(uid, id))).data()?.paused === true;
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
