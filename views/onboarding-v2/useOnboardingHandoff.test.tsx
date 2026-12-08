// The branded hand-off from the story to Create account: one tap -> one transition -> one navigation, and every
// interruption (double tap, Back before / after the switch, backgrounding) ends in a consistent screen.
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => {
  const state = { reduceMotion: false, visibility: 'visible' as 'visible' | 'hidden', listeners: new Map<string, Set<() => void>>() };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { matchMedia: (q: string) => ({ matches: q.includes('reduce') ? state.reduceMotion : false }) },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      get visibilityState() { return state.visibility; },
      addEventListener: (type: string, fn: () => void) => { if (!state.listeners.has(type)) state.listeners.set(type, new Set()); state.listeners.get(type)!.add(fn); },
      removeEventListener: (type: string, fn: () => void) => { state.listeners.get(type)?.delete(fn); },
    },
  });
  return state;
});

import { prefersReducedMotion, useOnboardingHandoff } from './useOnboardingHandoff';
import { BRAND, FADE } from './brandTransitionTimeline';

type Handoff = ReturnType<typeof useOnboardingHandoff>;
function mount() {
  const h = { current: null as unknown as Handoff };
  const Probe = () => { h.current = useOnboardingHandoff(); return null; };
  let r!: TestRenderer.ReactTestRenderer;
  act(() => { r = TestRenderer.create(<Probe />); });
  return { h, r };
}
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const setVisibility = (v: 'visible' | 'hidden') => { env.visibility = v; act(() => { env.listeners.get('visibilitychange')?.forEach(fn => fn()); }); };

describe('useOnboardingHandoff', () => {
  beforeEach(() => { vi.useFakeTimers(); env.reduceMotion = false; env.visibility = 'visible'; });
  afterEach(() => vi.useRealTimers());

  it('brand: navigates once at the 600 ms swap, under full cover, and is gone at 1140 ms', () => {
    const { h } = mount();
    const commit = vi.fn();
    let ok = false;
    act(() => { ok = h.current.start('brand', { x: 100, y: 200 }, commit); });
    expect(ok).toBe(true);
    expect(h.current.tx).toMatchObject({ mode: 'brand', from: { x: 100, y: 200 }, swapped: false });
    tick(BRAND.swap - 1);
    expect(commit).not.toHaveBeenCalled();
    tick(1);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(h.current.tx?.swapped).toBe(true);
    tick(BRAND.total - BRAND.swap - 1);
    expect(h.current.tx).not.toBeNull();
    tick(1);
    expect(h.current.tx).toBeNull();
    tick(10_000);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('fade (reduced motion and the existing-account route): swap at 170 ms, done at 340 ms', () => {
    const { h } = mount();
    const commit = vi.fn();
    act(() => { h.current.start('fade', null, commit); });
    tick(FADE.swap);
    expect(commit).toHaveBeenCalledTimes(1);
    tick(FADE.total - FADE.swap);
    expect(h.current.tx).toBeNull();
  });

  it('a double tap starts one transition and navigates once', () => {
    const { h } = mount();
    const first = vi.fn();
    const second = vi.fn();
    let again = true;
    act(() => { h.current.start('brand', null, first); again = h.current.start('brand', null, second); });
    expect(again).toBe(false);
    tick(BRAND.total);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it('cancelled before the swap: nothing navigates, ever', () => {
    const { h } = mount();
    const commit = vi.fn();
    act(() => { h.current.start('brand', null, commit); });
    tick(300);
    let res = '';
    act(() => { res = h.current.cancel(); });
    expect(res).toBe('before-swap');
    expect(h.current.tx).toBeNull();
    tick(10_000);
    expect(commit).not.toHaveBeenCalled();
    // and a new transition can start
    act(() => { h.current.start('brand', null, commit); });
    tick(BRAND.swap);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('cancelled after the swap: reports it (the caller returns to the story) and the overlay is gone', () => {
    const { h } = mount();
    const commit = vi.fn();
    act(() => { h.current.start('brand', null, commit); });
    tick(BRAND.swap + 50);
    let res = '';
    act(() => { res = h.current.cancel(); });
    expect(res).toBe('after-swap');
    expect(h.current.tx).toBeNull();
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('cancel with nothing running reports none', () => {
    const { h } = mount();
    let res = '';
    act(() => { res = h.current.cancel(); });
    expect(res).toBe('none');
  });

  it('backgrounded before the swap: nothing happens while hidden; on return the navigation completes at once, without animation', () => {
    const { h } = mount();
    const commit = vi.fn();
    act(() => { h.current.start('brand', null, commit); });
    tick(200);
    setVisibility('hidden');
    tick(10_000);
    expect(commit).not.toHaveBeenCalled();
    expect(h.current.tx).not.toBeNull();
    setVisibility('visible');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(h.current.tx).toBeNull();
    tick(10_000);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('backgrounded after the swap: on return the overlay is simply removed', () => {
    const { h } = mount();
    const commit = vi.fn();
    act(() => { h.current.start('brand', null, commit); });
    tick(BRAND.swap + 100);
    setVisibility('hidden');
    setVisibility('visible');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(h.current.tx).toBeNull();
  });

  it('backgrounding with nothing running changes nothing', () => {
    const { h } = mount();
    setVisibility('hidden');
    setVisibility('visible');
    expect(h.current.tx).toBeNull();
  });

  it('unmounting mid-transition never navigates afterwards', () => {
    const { h, r } = mount();
    const commit = vi.fn();
    act(() => { h.current.start('brand', null, commit); });
    act(() => { r.unmount(); });
    tick(10_000);
    expect(commit).not.toHaveBeenCalled();
  });

  it('prefersReducedMotion follows the system setting', () => {
    expect(prefersReducedMotion()).toBe(false);
    env.reduceMotion = true;
    expect(prefersReducedMotion()).toBe(true);
  });
});
