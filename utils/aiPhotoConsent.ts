/**
 * Permission to send a sign photo to Google's AI service (Apple guideline 5.1.2(i)).
 * Remembered per account on this phone; removed on log out and account deletion (utils/deviceStatePolicy).
 * No stored agreement means no permission.
 */
import { getApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { AI_PHOTO_CONSENT_KEY_PREFIX } from './deviceStatePolicy';

/** What analyzeSign is told. A change to what the question asks needs a new value here and in functions/index.js. */
export const AI_PHOTO_CONSENT_VERSION = 'google-ai-photo-v1';

export function signedInAccountId(): string | null {
  try {
    return getAuth(getApp()).currentUser?.uid ?? null;
  } catch {
    return null;
  }
}

export function hasAiPhotoConsent(uid: string | null = signedInAccountId()): boolean {
  if (!uid) return false;
  try {
    return localStorage.getItem(AI_PHOTO_CONSENT_KEY_PREFIX + uid) === '1';
  } catch {
    return false;
  }
}

export function grantAiPhotoConsent(uid: string | null = signedInAccountId()): void {
  if (!uid) return;
  try {
    localStorage.setItem(AI_PHOTO_CONSENT_KEY_PREFIX + uid, '1');
  } catch { /* storage refused: the question is asked again */ }
}

/** Withdrawal from Settings. The Scanner asks again before it sends another photo. */
export function revokeAiPhotoConsent(uid: string | null = signedInAccountId()): void {
  if (!uid) return;
  try {
    localStorage.removeItem(AI_PHOTO_CONSENT_KEY_PREFIX + uid);
  } catch { /* storage refused: nothing was stored either */ }
}
