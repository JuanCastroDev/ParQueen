import { useEffect, useRef, useState } from 'react';
import { askAgeRange, mustAskAgeRange } from '../utils/ageRange';

/** Apple's own check shows nothing on the screen. An answer that never comes must lock nobody out. */
export const AGE_RANGE_WAIT_MS = 10_000;
/** From then on Apple's sheet may be open, and somebody may be reading it. */
export const AGE_RANGE_SHEET_WAIT_MS = 60_000;

/**
 * Whether the ordinary screens may open. 'checking' holds them back from the start until the phone has
 * answered, for a limited time. An answer that comes later still counts, and a refusal lasts until the app is
 * started again, whoever signs in or out meanwhile.
 *
 * Asks once per start, and only when the first screen is there (`ready`): Apple's sheet needs one to lie on.
 * A start without a network that got no answer asks once more as soon as the network is back.
 */
export function useAgeRangeGate(ready: boolean): 'checking' | 'open' | 'refused' {
  const [gate, setGate] = useState<'checking' | 'open' | 'refused'>(() => (mustAskAgeRange() ? 'checking' : 'open'));
  const askedRef = useRef(gate === 'open');
  useEffect(() => {
    if (!ready || askedRef.current) return;
    askedRef.current = true;
    // Not cleared when `ready` changes: signing in or out must not make the wait endless.
    const open = () => setGate('open');
    let limit = setTimeout(open, AGE_RANGE_WAIT_MS);
    const ask = async () => {
      const offline = navigator.onLine === false;
      const answer = await askAgeRange(() => {
        clearTimeout(limit);
        limit = setTimeout(open, AGE_RANGE_SHEET_WAIT_MS);
      });
      clearTimeout(limit);
      setGate(answer === 'under18' ? 'refused' : 'open');
      if (answer === 'unavailable' && offline) window.addEventListener('online', () => { void ask(); }, { once: true });
    };
    void ask();
  }, [ready]);
  return gate;
}
