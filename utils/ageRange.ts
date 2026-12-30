/**
 * Apple's Declared Age Range: at start the iPhone asks Apple whether this person is 18 or older, but only
 * where Apple says that a law asks for it. iPhone only: the web and Android never ask. The answer is used once
 * and forgotten. This phone keeps only the mark "asked", and nothing about the answer is sent, reported or logged.
 *
 * Someone who declines, or for whom the phone has no answer, goes on to the app's own 18+ question. The laws
 * tell an app to ask and to act on the answer. None that we found says what to do without one.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { AGE_RANGE_ASKED_KEY } from './deviceStatePolicy';

interface AgeRangePlugin {
  /** Rejects when the phone has no answer. A bound that Apple leaves open is absent. */
  request(): Promise<{ notRequired?: boolean; declined?: boolean; lowerBound?: number; upperBound?: number }>;
}
const AgeRange = registerPlugin<AgeRangePlugin>('AgeRange');

type AgeRangeAnswer = 'adult' | 'under18' | 'declined' | 'notRequired' | 'unavailable';

export async function requestAgeRange(): Promise<AgeRangeAnswer> {
  if (Capacitor.getPlatform() !== 'ios') return 'unavailable';
  try {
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

const wasAsked = (): boolean => {
  try { return localStorage.getItem(AGE_RANGE_ASKED_KEY) === '1'; } catch { return false; }
};

/** Whether this start has a question at all, so that the first screen has to wait for it. */
export const mustAskAgeRange = (): boolean => Capacitor.getPlatform() === 'ios' && !wasAsked();

/**
 * True when Apple says this person is under 18. Someone who is 18 or older, or who declined, is not asked
 * again on this phone. Everything else leaves no mark, so the next start checks again: the person may have
 * moved, or a law may have begun.
 */
export async function isRefusedByAgeRange(): Promise<boolean> {
  if (wasAsked()) return false;
  const answer = await requestAgeRange();
  if (answer === 'adult' || answer === 'declined') {
    try { localStorage.setItem(AGE_RANGE_ASKED_KEY, '1'); } catch { /* asked again next start */ }
  }
  return answer === 'under18';
}
