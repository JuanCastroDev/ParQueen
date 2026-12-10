// Onboarding 2.0 (Guided Final): the hand-off from the story to Create account, owned by App's navigation.
//
// One tap -> one transition -> one navigation. The navigation itself (`commit`) runs at the transition's swap, under
// full cover; the overlay then lifts and is removed. Because the transition belongs to this hand-off (not to a screen),
// returning to Create account from a later step, Back, or the existing-account route can never replay it.
//
// One clock (the signature 'brand' transition): the overlay's CSS animations start when it first paints, which a slow
// device can delay after the tap, and the swap can block the main thread for a few hundred ms. So the overlay ends when
// its own unveil ends (done(); a timer is only the fallback), and Create account's entrance is pinned to the overlay's
// start rather than to whenever React managed to mount it. Either way the screen and the midnight move together.
//
// Interruptions (same policy as the approved prototype):
//   a second start while one runs    ignored
//   cancel() before the swap         nothing was navigated; the brand overlay fades away softly (CANCEL_FADE_MS)
//   cancel() after the swap          the transition stops; the caller returns to the story
//   backgrounded mid-transition      timers stop; on resume the navigation (already decided) completes at once,
//                                    without animation
import { useEffect, useRef, useState } from 'react';
import { BRAND, CANCEL_FADE_MS, DONE_FALLBACK_MS, FADE } from './brandTransitionTimeline';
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

export type HandoffTransition = { mode: TransitionMode; from: ScreenPoint | null; run: number; swapped: boolean; cancelling?: boolean };

/** Create account's one entrance (`.auth-fade-in`), retimed to BRAND's content cue on the overlay's clock. */
const ENTRANCE_SELECTOR = '.auth-fade-in';
const PIN_FRAMES = 30;

export function useOnboardingHandoff() {
  const [tx, setTx] = useState<HandoffTransition | null>(null);
  const txRef = useRef<HandoffTransition | null>(null);
  const commitRef = useRef<(() => void) | null>(null);
  const runRef = useRef(0);
  const set = (t: HandoffTransition | null) => { txRef.current = t; setTx(t); };

  // ---- generation-guarded timers (and the entrance pin, which stops with them)
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const generation = useRef(0);
  const clearTimers = () => { generation.current += 1; timers.current.forEach(clearTimeout); timers.current = []; };
  const later = (ms: number, fn: () => void) => {
    const g = generation.current;
    timers.current.push(setTimeout(() => { if (g === generation.current) fn(); }, ms));
  };

  /** After the swap: pins Create account's entrance (once it is mounted; it may be lazy) to the overlay's clock. */
  const pinEntrance = () => {
    if (typeof document === 'undefined' || typeof requestAnimationFrame !== 'function') return;
    const g = generation.current;
    const pinned = new WeakSet<Animation>();
    let frames = 0;
    const tick = () => {
      if (g !== generation.current || ++frames > PIN_FRAMES) return;
      const veil = document.querySelector('[data-testid="brand-transition"] .bt-veil');
      const t0 = veil && typeof veil.getAnimations === 'function' ? veil.getAnimations()[0]?.startTime : null;
      const targets = Array.from(document.querySelectorAll<HTMLElement>(ENTRANCE_SELECTOR));
      if (t0 != null && targets.length) {
        for (const el of targets) {
          for (const a of el.getAnimations?.() ?? []) {
            if (pinned.has(a)) continue;
            pinned.add(a);
            a.effect?.updateTiming({ duration: BRAND.cues.content.dur, delay: BRAND.cues.content.at - BRAND.swap, fill: 'both' });
            a.startTime = Number(t0) + BRAND.swap;
          }
        }
        diag('handoff:entrance-pinned', { frames });
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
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
      if (mode === 'brand') pinEntrance();
      diag('handoff:swap', { mode });
    });
    later(mode === 'brand' ? spec.total + DONE_FALLBACK_MS : spec.total, () => set(null));
    return true;
  };

  /** The overlay's midnight has fully lifted (on its own clock): the hand-off is over. */
  const done = () => {
    const t = txRef.current;
    if (!t || !t.swapped || t.cancelling) return;
    clearTimers();
    set(null);
  };

  /** Stops a running transition. 'after-swap' means the navigation already happened. */
  const cancel = (): 'none' | 'before-swap' | 'after-swap' => {
    const t = txRef.current;
    if (!t) return 'none';
    if (t.cancelling) return 'before-swap';
    clearTimers();
    commitRef.current = null;
    diag('handoff:cancel', { swapped: t.swapped });
    if (t.swapped) { set(null); return 'after-swap'; }
    if (t.mode === 'brand') {
      // the story is still underneath: the overlay lets go of it softly instead of vanishing
      set({ ...t, cancelling: true });
      later(CANCEL_FADE_MS, () => set(null));
    } else {
      set(null);
    }
    return 'before-swap';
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
        if (!t.swapped && !t.cancelling) commit?.();
        set(null);
        diag('handoff:resume', { swapped: t.swapped, cancelled: !!t.cancelling });
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => () => clearTimers(), []);

  return { tx, start, cancel, done };
}
