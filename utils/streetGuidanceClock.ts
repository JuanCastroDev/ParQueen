import { addNativeResumeListener } from './savedSpotLifecycle';

// One boundary timer, capped by a local clock-change watchdog. The watchdog
// does not acquire data or recalculate unless the wall clock drifts or a
// boundary was missed. There is no browser event for system clock changes.
export function watchStreetGuidanceClock(check: () => number): { recheck: () => void; dispose: () => void } {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout>;
  let boundary = Infinity;
  let wall = Date.now();
  let monotonic = performance.now();
  const schedule = () => {
    if (disposed) return;
    clearTimeout(timer);
    if (targetDocument?.visibilityState === 'hidden') return;
    wall = Date.now();
    monotonic = performance.now();
    timer = setTimeout(() => {
      const now = Date.now();
      if (now >= boundary || Math.abs((now - wall) - (performance.now() - monotonic)) > 1000) recheck();
      else schedule();
    }, Math.max(1, Math.min(60000, boundary - wall)));
  };
  const recheck = () => {
    if (disposed) return;
    boundary = check();
    schedule();
  };
  const visibility = () => {
    if (document.visibilityState === 'visible') recheck();
    else clearTimeout(timer);
  };
  const targetWindow = typeof window === 'undefined' ? undefined : window;
  const targetDocument = typeof document === 'undefined' ? undefined : document;
  targetWindow?.addEventListener('focus', recheck);
  targetWindow?.addEventListener('pageshow', recheck);
  targetDocument?.addEventListener('visibilitychange', visibility);
  const removeNative = addNativeResumeListener(recheck);
  recheck();
  return {
    recheck,
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
      targetWindow?.removeEventListener('focus', recheck);
      targetWindow?.removeEventListener('pageshow', recheck);
      targetDocument?.removeEventListener('visibilitychange', visibility);
      removeNative();
    },
  };
}
