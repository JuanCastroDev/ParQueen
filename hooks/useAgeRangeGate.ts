import { useEffect, useRef, useState } from 'react';
import { isRefusedByAgeRange, mustAskAgeRange } from '../utils/ageRange';

/** Long enough for Apple's check, short enough that an answer that never comes locks nobody out. */
export const AGE_RANGE_WAIT_MS = 10_000;

/**
 * Whether the ordinary screens may open. 'checking' holds them back from the start until the phone has
 * answered, for at most AGE_RANGE_WAIT_MS. An answer that comes later still counts, and a refusal lasts until
 * the app is started again, whoever signs in or out meanwhile.
 *
 * Asks once per start, and only when the first screen is there (`ready`): Apple's sheet needs one to lie on.
 */
export function useAgeRangeGate(ready: boolean): 'checking' | 'open' | 'refused' {
  const [gate, setGate] = useState<'checking' | 'open' | 'refused'>(() => (mustAskAgeRange() ? 'checking' : 'open'));
  const askedRef = useRef(gate === 'open');
  useEffect(() => {
    if (!ready || askedRef.current) return;
    askedRef.current = true;
    // Not cleared when `ready` changes: signing in or out must not make the wait endless.
    const limit = setTimeout(() => setGate('open'), AGE_RANGE_WAIT_MS);
    void isRefusedByAgeRange().then(refused => {
      clearTimeout(limit);
      setGate(refused ? 'refused' : 'open');
    });
  }, [ready]);
  return gate;
}
