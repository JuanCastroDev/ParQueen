import { useEffect, useState } from 'react';
import { askAgeRange, mustAskAgeRange } from '../utils/ageRange';

/** Apple's own check shows nothing on the screen. An answer that never comes must lock nobody out. */
export const AGE_RANGE_WAIT_MS = 10_000;
/** From then on Apple's sheet may be open, and somebody may be reading it. */
export const AGE_RANGE_SHEET_WAIT_MS = 60_000;

/**
 * Whether the ordinary screens may open. 'checking' holds them back from the start until the phone has
 * answered, for a limited time, and again whenever Apple's sheet is about to open over them. An answer that
 * comes later still counts, and a refusal lasts until the app is started again, whoever signs in or out
 * meanwhile.
 *
 * Asks once per start, and only when the first screen is there (`ready`): Apple's sheet needs one to lie on.
 * When the network was missing and there was no answer, it asks once more as soon as the network is back.
 */
export function useAgeRangeGate(ready: boolean): 'checking' | 'open' | 'refused' {
  const [mustAsk] = useState(mustAskAgeRange);
  const [gate, setGate] = useState<'checking' | 'open' | 'refused'>(mustAsk ? 'checking' : 'open');
  // Stays true: signing in or out changes `ready`, and must neither end the wait nor ask again.
  const [started, setStarted] = useState(ready);
  if (ready && !started) setStarted(true);

  useEffect(() => {
    if (!mustAsk || !started) return;
    const open = () => setGate('open');
    let limit = setTimeout(open, AGE_RANGE_WAIT_MS);
    let networkMissed = false;
    let waitingForNetwork = false;
    let ended = false;

    const lost = () => { networkMissed = true; };
    const back = () => {
      if (!waitingForNetwork) return;
      waitingForNetwork = false;
      void ask();
    };
    const end = () => {
      ended = true;
      clearTimeout(limit);
      window.removeEventListener('offline', lost);
      window.removeEventListener('online', back);
    };
    const ask = async () => {
      networkMissed = navigator.onLine === false;
      const answer = await askAgeRange(() => {
        if (ended) return;
        // The screens may be open by now: the check was slow, or the app started without a network.
        setGate('checking');
        clearTimeout(limit);
        limit = setTimeout(open, AGE_RANGE_SHEET_WAIT_MS);
      });
      if (ended) return;
      if (answer === 'unavailable' && networkMissed) {
        // Already back: ask at once, within the limit that is running. Otherwise `back` does it.
        if (navigator.onLine !== false) return ask();
        waitingForNetwork = true;
        clearTimeout(limit);
        open();
        return;
      }
      end();
      setGate(answer === 'under18' ? 'refused' : 'open');
    };

    // Before the first question, so that a network that returns while it is still open is not missed.
    window.addEventListener('offline', lost);
    window.addEventListener('online', back);
    void ask();
    return end;
  }, [mustAsk, started]);
  return gate;
}
