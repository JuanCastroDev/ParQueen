/**
 * ParQueen 1.0 is for people 18 and older. This is the driver's own declaration, not age verification:
 * no birth date or ID is asked for, and only this one bit is kept, on this phone.
 */
import { AGE_CONFIRMED_KEY } from './deviceStatePolicy';

export const hasConfirmedAge = (): boolean => {
  try { return localStorage.getItem(AGE_CONFIRMED_KEY) === '1'; } catch { return false; }
};

export const confirmAge = (): void => {
  try { localStorage.setItem(AGE_CONFIRMED_KEY, '1'); } catch { /* asked again next start */ }
};
