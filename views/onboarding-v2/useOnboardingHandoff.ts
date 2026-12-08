// Onboarding 2.0 (Guided Final): the hand-off from the story to Create account, owned by App's navigation.
//
// One tap -> one transition -> one navigation. The navigation itself (`commit`) runs at the transition's swap, under
// full cover; the overlay then lifts and is removed. Because the transition belongs to this hand-off (not to a screen),
// returning to Create account from a later step, Back, or the existing-account route can never replay it.
//
// Interruptions (same policy as the approved prototype):
//   a second start while one runs    ignored
//   cancel() before the swap         the transition stops; nothing was navigated
//   cancel() after the swap          the transition stops; the caller returns to the story
//   backgrounded mid-transition      timers stop; on resume the navigation (already decided) completes at once,
//                                    without animation
import { useEffect, useRef, useState } from 'react';
import { BRAND, FADE } from './brandTransitionTimeline';
import type { ScreenPoint, TransitionMode } from './BrandTransition';
import { diag } from '../../utils/obv2Diag';

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export type HandoffTransition = { mode: TransitionMode; from: ScreenPoint | null; run: number; swapped: boolean };

export function useOnboardingHandoff() {
  const [tx, setTx] = useState<HandoffTransition | null>(null);
  const txRef = useRef<HandoffTransition | null>(null);
  const commitRef = useRef<(() => void) | null>(null);
  const runRef = useRef(0);
  const set = (t: HandoffTransition | null) => { txRef.current = t; setTx(t); };

  // ---- generation-guarded timers
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const generation = useRef(0);
  const clearTimers = () => { generation.current += 1; timers.current.forEach(clearTimeout); timers.current = []; };
  const later = (ms: number, fn: () => void) => {
    const g = generation.current;
    timers.current.push(setTimeout(() => { if (g === generation.current) fn(); }, ms));
  };

  /** Starts the transition; `commit` performs the navigation at the swap. Returns false if one is already running. */
  const start = (mode: TransitionMode, from: ScreenPoint | null, commit: () => void): boolean => {
    if (txRef.current) return false;
    const spec = mode === 'brand' ? BRAND : FADE;
    clearTimers();
    runRef.current += 1;
    const t: HandoffTransition = { mode, from, run: runRef.current, swapped: false };
    commitRef.current = commit;
    set(t);
    diag('handoff:start', { mode });
    later(spec.swap, () => {
      commitRef.current = null;
      commit();
      set({ ...t, swapped: true });
      diag('handoff:swap', { mode });
    });
    later(spec.total, () => set(null));
    return true;
  };

  /** Stops a running transition. 'after-swap' means the navigation already happened. */
  const cancel = (): 'none' | 'before-swap' | 'after-swap' => {
    const t = txRef.current;
    if (!t) return 'none';
    clearTimers();
    commitRef.current = null;
    set(null);
    diag('handoff:cancel', { swapped: t.swapped });
    return t.swapped ? 'after-swap' : 'before-swap';
  };

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    let pending = false;
    const onVis = () => {
      if (document.visibilityState === 'hidden' && txRef.current) { pending = true; clearTimers(); }
      else if (document.visibilityState === 'visible' && pending) {
        pending = false;
        const t = txRef.current;
        if (!t) return;
        const commit = commitRef.current;
        commitRef.current = null;
        if (!t.swapped) commit?.();
        set(null);
        diag('handoff:resume', { swapped: t.swapped });
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => () => clearTimers(), []);

  return { tx, start, cancel };
}
