/**
 * Apple's Declared Age Range: at start the iPhone asks Apple whether this person is 18 or older, but only
 * when Apple indicates that age-related legal requirements may apply. iPhone only: the web and Android never
 * ask. The answer is used once and forgotten. This phone keeps only the day of the question, and nothing about
 * the answer is sent, reported or logged.
 *
 * Someone who declines, or for whom the phone has no answer, goes on to the app's own 18+ question. The laws
 * tell an app to ask and to act on the answer. None that we found says what to do without one.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { AGE_RANGE_ASKED_KEY } from './deviceStatePolicy';

interface AgeRangePlugin {
  /** Whether Apple indicates such requirements here. Shows nothing. Rejects when the phone cannot tell. */
  check(): Promise<{ required: boolean }>;
  /** May show Apple's sheet. Rejects when the phone has no answer. A bound that Apple leaves open is absent. */
  request(): Promise<{ notRequired?: boolean; declined?: boolean; lowerBound?: number; upperBound?: number }>;
}
const AgeRange = registerPlugin<AgeRangePlugin>('AgeRange');

type AgeRangeAnswer = 'adult' | 'under18' | 'declined' | 'notRequired' | 'unavailable';

/** `onAsking`: from here on Apple's sheet may be on the screen. */
export async function requestAgeRange(onAsking?: () => void): Promise<AgeRangeAnswer> {
  if (Capacitor.getPlatform() !== 'ios') return 'unavailable';
  try {
    if (!(await AgeRange.check()).required) return 'notRequired';
    onAsking?.();
    const { notRequired, declined, lowerBound, upperBound } = await AgeRange.request();
    if (notRequired) return 'notRequired';
    if (declined) return 'declined';
    if (lowerBound !== undefined && lowerBound >= 18) return 'adult';
    // Apple describes a minor's upper bound both as the age gate itself (18) and as the last year before it (17).
    if (upperBound !== undefined && upperBound <= 18) return 'under18';
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/**
 * How long one question is enough. After that Apple is asked again: somebody else may use this phone, the
 * person may have changed their Apple Account or moved, or may now share what they declined.
 */
export const AGE_RANGE_ASK_AGAIN_DAYS = 30;

const today = (): string => new Date().toISOString().slice(0, 10);
const askedLately = (): boolean => {
  try {
    const days = (Date.parse(today()) - Date.parse(localStorage.getItem(AGE_RANGE_ASKED_KEY) ?? '')) / 86_400_000;
    return days >= 0 && days < AGE_RANGE_ASK_AGAIN_DAYS;
  } catch { return false; }
};

/** Whether this start has a question at all, so that the first screen has to wait for it. */
export const mustAskAgeRange = (): boolean => Capacitor.getPlatform() === 'ios' && !askedLately();

/**
 * Asks, and notes the day when the person is 18 or older or declined. Everything else leaves no mark, so the
 * next start checks again: the person may have moved, or a law may have begun.
 */
export async function askAgeRange(onAsking?: () => void): Promise<AgeRangeAnswer> {
  const answer = await requestAgeRange(onAsking);
  if (answer === 'adult' || answer === 'declined') {
    try { localStorage.setItem(AGE_RANGE_ASKED_KEY, today()); } catch { /* asked again next start */ }
  }
  return answer;
}
