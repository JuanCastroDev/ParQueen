// Onboarding 2.0 (Guided Final) behaviour, ported from the approved prototype's checks: welcome -> dissolve -> three
// user-paced moments -> Get Started; Skip / Replay / Back; ready gating and double taps; background / resume; reduced
// motion; EN/ES; returning from Create account; and that no intention is ever chosen or stored.
import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, String(value)); },
      removeItem: (key: string) => { values.delete(key); },
      clear: () => values.clear(),
    },
  });
  const state = { reduceMotion: false, focused: [] as string[], visibility: 'visible' as 'visible' | 'hidden', listeners: new Map<string, Set<() => void>>(), values };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      matchMedia: (q: string) => ({ matches: q.includes('reduce') ? state.reduceMotion : false }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      getElementById: (id: string) => ({ focus: () => state.focused.push(id) }),
      get visibilityState() { return state.visibility; },
      addEventListener: (type: string, fn: () => void) => { if (!state.listeners.has(type)) state.listeners.set(type, new Set()); state.listeners.get(type)!.add(fn); },
      removeEventListener: (type: string, fn: () => void) => { state.listeners.get(type)?.delete(fn); },
    },
  });
  return state;
});

import { OnboardingV2View, type OnboardingV2AndroidBackHandle } from './OnboardingV2View';
import { STORY_BEATS, STORY_MESSAGE, STORY_PACING, CAPTION_EXIT, captionAt } from './guidedStoryTimeline';
import { setLang } from '../../i18n';
import en from '../../i18n/en';
import es from '../../i18n/es';

// Every element measures as a 360x712 stage with 200px panels, placed at (10, 20) in the viewport.
const nodeMock = () => ({
  clientWidth: 360, clientHeight: 712, offsetWidth: 120, offsetHeight: 200, offsetTop: 24,
  scrollHeight: 200, scrollTop: 0, getBoundingClientRect: () => ({ left: 10, top: 20 }), focus: () => {},
});

// Story timing (ms), straight from the timeline, so the tests follow the approved pacing.
const ENTER = 80;                                              // one frame on the opening shot before moment 1 moves
const READY = STORY_MESSAGE.cta + STORY_MESSAGE.ctaIn;         // the action accepts taps once fully in
const MSG = STORY_BEATS.map(b => captionAt(b, false));         // message up, from the moment's start
const FIRST_MESSAGE = STORY_PACING.welcomeFade + ENTER + MSG[0];

type R = TestRenderer.ReactTestRenderer;
function inMeasurer(node: ReactTestInstance): boolean {
  for (let p: ReactTestInstance | null = node.parent; p; p = p.parent) {
    if (typeof p.props?.className === 'string' && p.props.className.split(' ').includes('obv2-measure')) return true;
  }
  return false;
}
function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(c => textOf(c as ReactTestInstance | string)).join('');
}
const byTestId = (r: R, id: string) => r.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string' && !inMeasurer(n));
const one = (r: R, id: string) => { const f = byTestId(r, id); if (f.length !== 1) throw new Error(`${f.length} x ${id}`); return f[0]; };
const stage = (r: R) => one(r, 'obv2-stage');
const where = (r: R) => `${stage(r).props['data-phase']}/${stage(r).props['data-beat']}/${stage(r).props['data-stage']}`;
const welcome = (r: R) => byTestId(r, 'obv2-welcome');
const live = (r: R) => textOf(one(r, 'obv2-live'));
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const tap = (node: ReactTestInstance) => act(() => { node.props.onClick(); });
const welcomeGetStarted = (r: R) => welcome(r)[0].findAll(n => n.type === 'button' && textOf(n) === en['onboarding.get_started'])[0];
const storyAction = (r: R) => one(r, 'obv2-story-action');
const storyText = (r: R) => textOf(r.root.find(n => n.props.id === 'obc-story'));
const hasClass = (r: R, cls: string) => r.root.findAll(n => typeof n.type === 'string' && typeof n.props.className === 'string' && n.props.className.split(' ').includes(cls));

function mount(props: Partial<React.ComponentProps<typeof OnboardingV2View>> = {}) {
  const onGetStarted = vi.fn();
  const onAccount = vi.fn();
  const androidBackRef = { current: null as OnboardingV2AndroidBackHandle | null };
  let r!: R;
  act(() => {
    r = TestRenderer.create(
      <OnboardingV2View onGetStarted={onGetStarted} onAccount={onAccount} androidBackRef={androidBackRef} {...props} />,
      { createNodeMock: nodeMock },
    );
  });
  return { r, onGetStarted, onAccount, androidBackRef };
}

/** Welcome -> first moment's message, ready for a tap. */
function toFirstMoment(r: R) {
  tap(welcomeGetStarted(r));
  tick(FIRST_MESSAGE);
  tick(READY);                    // separate: the ready timer starts once React has committed the message
  expect(where(r)).toBe('story/leave/message');
}
/** From a ready moment `i` (0-based) to the next moment's ready message. */
function next(r: R, i: number) {
  tap(storyAction(r));
  tick(CAPTION_EXIT + MSG[i + 1]);
  tick(READY);
}

describe('OnboardingV2View (Guided Final)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    env.reduceMotion = false;
    env.focused = [];
    env.visibility = 'visible';
    setLang('en');
    env.values.clear();
  });
  afterEach(() => vi.useRealTimers());

  describe('welcome', () => {
    it('opens on the original ParQueen welcome, with the street inert behind it and nothing auto-playing', () => {
      const { r } = mount();
      expect(welcome(r)).toHaveLength(1);
      const t = textOf(welcome(r)[0]);
      expect(t).toContain(en['onboarding.slide1.headline_prefix']);
      expect(t).toContain('ParQueen');
      expect(t).toContain(en['onboarding.get_started']);
      expect(stage(r).props.inert).toBe('');
      expect(stage(r).props.className).toContain('from-welcome');
      tick(20_000);
      expect(welcome(r)).toHaveLength(1);
      expect(where(r)).toBe('welcome//idle');
    });

    it('keeps the existing-account route', () => {
      const { r, onAccount } = mount();
      const acc = welcome(r)[0].findAll(n => n.type === 'button' && textOf(n) === en['onboarding_v2.account']);
      expect(acc).toHaveLength(1);
      tap(acc[0]);
      expect(onAccount).toHaveBeenCalledTimes(1);
    });

    it('Get Started dissolves into the street once (a double tap starts it once), then moment 1 plays', () => {
      const { r } = mount();
      tap(welcomeGetStarted(r));
      tap(welcomeGetStarted(r));
      expect(where(r)).toBe('dissolve//idle');
      expect(welcome(r)[0].props.className).toContain('leaving');
      tick(STORY_PACING.welcomeFade - 1);
      expect(welcome(r)).toHaveLength(1);
      tick(1);
      expect(welcome(r)).toHaveLength(0);
      expect(stage(r).props.inert).toBeUndefined();
      expect(env.focused).not.toContain('obc-story');
      tick(STORY_PACING.focusDelay);
      expect(env.focused).toContain('obc-story');
      tick(ENTER - STORY_PACING.focusDelay);
      expect(where(r)).toBe('story/leave/moving');
      tick(MSG[0] - 1);
      expect(where(r)).toBe('story/leave/moving');
      tick(1);
      expect(where(r)).toBe('story/leave/message');
      expect(live(r)).toContain(en['onboarding_v2.m1_body']);
    });
  });

  describe('the guided story', () => {
    it('is user-paced: a moment waits for the tap and never advances by itself', () => {
      const { r } = mount();
      toFirstMoment(r);
      tick(60_000);
      expect(where(r)).toBe('story/leave/message');
    });

    it('accepts the action only once it is fully in, and a double tap advances one moment', () => {
      const { r } = mount();
      tap(welcomeGetStarted(r));
      tick(FIRST_MESSAGE);
      expect(where(r)).toBe('story/leave/message');
      tap(storyAction(r));                                     // still arriving
      expect(where(r)).toBe('story/leave/message');
      expect(stage(r).props.className).not.toContain('cta-ready');
      tick(READY);
      expect(stage(r).props.className).toContain('cta-ready');
      act(() => { storyAction(r).props.onClick(); storyAction(r).props.onClick(); });
      expect(where(r)).toBe('story/leave/exit');
      tick(CAPTION_EXIT + MSG[1]);
      expect(where(r)).toBe('story/ping/message');            // one moment, not two
      tick(20_000);
      expect(where(r)).toBe('story/ping/message');
    });

    it('the street hotspot on moment 1 does what the action does, only when the action is ready', () => {
      const { r } = mount();
      tap(welcomeGetStarted(r));
      tick(FIRST_MESSAGE);
      expect(byTestId(r, 'obv2-hotspot')).toHaveLength(0);
      tick(READY);
      const hot = one(r, 'obv2-hotspot');
      expect(hot.props['aria-hidden']).toBe('true');           // a pointer shortcut, never a second focus stop
      expect(hot.props.tabIndex).toBe(-1);
      tap(hot);
      expect(where(r)).toBe('story/leave/exit');
    });

    it('runs three moments and ends on Get Started with the disclosure; Get Started reports the final Ping on screen', () => {
      const { r, onGetStarted } = mount();
      toFirstMoment(r);
      expect(storyText(r)).toContain(en['onboarding_v2.m1_action']);
      next(r, 0);
      expect(where(r)).toBe('story/ping/message');
      expect(storyText(r)).toContain(en['onboarding_v2.m2_action']);
      next(r, 1);
      expect(where(r)).toBe('story/found/message');
      expect(stage(r).props.className).toContain('complete');
      expect(storyText(r)).toContain(en['onboarding_v2.m3_title']);
      expect(storyText(r)).toContain(en['onboarding.get_started']);
      expect(storyText(r)).toContain(en['onboarding_v2.disclosure']);
      expect(byTestId(r, 'obv2-replay')).toHaveLength(1);
      expect(byTestId(r, 'obv2-skip')).toHaveLength(0);
      tap(storyAction(r));
      expect(onGetStarted).toHaveBeenCalledTimes(1);
      const from = onGetStarted.mock.calls[0][0];
      expect(Number.isFinite(from.x) && Number.isFinite(from.y)).toBe(true);
      expect(from.x).toBeGreaterThan(10);                     // offset by the stage's position in the viewport
      expect(from.y).toBeGreaterThan(20);
      expect(where(r)).toBe('story/found/message');            // the view never navigates by itself
    });

    it('offers no intention choice and stores nothing', () => {
      const { r } = mount();
      toFirstMoment(r);
      next(r, 0);
      next(r, 1);
      // the completed story's only controls: Back, EN, ES, Replay and Get Started (no choice, no radio group)
      const controls = r.root.findAll(n => n.type === 'button' && !inMeasurer(n)).map(b => b.props['aria-label'] ?? textOf(b));
      expect(controls).toEqual([en['onboarding_v2.back'], 'English', 'Español', en['onboarding_v2.replay'], en['onboarding.get_started']]);
      expect(r.root.findAll(n => n.props.role === 'radiogroup' || n.props.role === 'radio')).toHaveLength(0);
      expect(Object.keys(en).filter(k => /^onboarding_v2\.(intent_|choose_heading)/.test(k))).toEqual([]);
      expect([...env.values.keys()]).toEqual([]);
    });

    it('Skip lands on the story-complete frame with its message focused; Replay replaces Skip and restarts moment 1', () => {
      const { r } = mount();
      toFirstMoment(r);
      tap(one(r, 'obv2-skip'));
      expect(where(r)).toBe('story/found/message');
      tick(STORY_PACING.focusDelay);
      expect(env.focused.at(-1)).toBe('obc-msg');
      expect(stage(r).props.className).toContain('cta-ready');   // nothing to wait for on the complete frame
      expect(live(r)).toContain(en['onboarding_v2.m3_body']);
      tap(one(r, 'obv2-replay'));
      expect(where(r)).toBe('story//idle');
      tick(STORY_PACING.focusDelay);
      expect(env.focused.at(-1)).toBe('obc-story');
      tick(ENTER - STORY_PACING.focusDelay + MSG[0]);
      expect(where(r)).toBe('story/leave/message');
      expect(welcome(r)).toHaveLength(0);                       // Replay replays the street, not the welcome
    });

    it('Skip during motion stops the moment cleanly: its old timers never fire afterwards', () => {
      const { r } = mount();
      tap(welcomeGetStarted(r));
      tick(STORY_PACING.welcomeFade + ENTER + 500);
      expect(where(r)).toBe('story/leave/moving');
      tap(one(r, 'obv2-skip'));
      tick(20_000);
      expect(where(r)).toBe('story/found/message');
    });
  });

  describe('Back', () => {
    it('Android Back on the welcome minimizes; in the story it returns to the welcome and stops the story', () => {
      const { r, androidBackRef } = mount();
      expect(androidBackRef.current?.handleAndroidBack()).toBe('minimize');
      toFirstMoment(r);
      next(r, 0);
      let res: string | undefined;
      act(() => { res = androidBackRef.current?.handleAndroidBack(); });
      expect(res).toBe('handled');
      expect(welcome(r)).toHaveLength(1);
      tick(STORY_PACING.focusDelay);
      expect(env.focused.at(-1)).toBe('obv2-h-welcome');
      tick(20_000);
      expect(where(r)).toBe('welcome//idle');
      toFirstMoment(r);                                        // and the story plays again from the start
    });

    it('Android Back during the dissolve returns to the welcome and the queued story start never fires', () => {
      const { r, androidBackRef } = mount();
      tap(welcomeGetStarted(r));
      tick(200);
      act(() => { androidBackRef.current?.handleAndroidBack(); });
      tick(20_000);
      expect(where(r)).toBe('welcome//idle');
    });

    it('the header Back does the same as Android Back', () => {
      const { r } = mount();
      toFirstMoment(r);
      const back = r.root.findAll(n => n.type === 'button' && n.props['aria-label'] === en['onboarding_v2.back'] && !inMeasurer(n));
      expect(back).toHaveLength(1);
      tap(back[0]);
      expect(welcome(r)).toHaveLength(1);
    });
  });

  describe('returning from Create account (initialState="end")', () => {
    it('shows the story complete, nothing replays, Get Started is live at once and the message takes focus', () => {
      const { r, onGetStarted } = mount({ initialState: 'end' });
      expect(where(r)).toBe('story/found/message');
      expect(welcome(r)).toHaveLength(0);
      expect(hasClass(r, 'gf-returning')).toHaveLength(1);
      tick(0);
      expect(env.focused).toContain('obc-msg');
      expect(stage(r).props.className).toContain('cta-ready');
      expect(stage(r).props.className).toContain('done-3');    // every moment in its final frame, no animation
      tap(storyAction(r));
      expect(onGetStarted).toHaveBeenCalledTimes(1);
    });

    it('Back from the returned story still goes to the welcome', () => {
      const { r, androidBackRef } = mount({ initialState: 'end' });
      act(() => { androidBackRef.current?.handleAndroidBack(); });
      expect(welcome(r)).toHaveLength(1);
    });
  });

  describe('while the hand-off to Create account runs (leaving)', () => {
    it('the stage is inert and Get Started cannot fire again; cancelling makes it live again', () => {
      const onGetStarted = vi.fn();
      let r!: R;
      const render = (leaving: boolean) => <OnboardingV2View onGetStarted={onGetStarted} onAccount={() => {}} initialState="end" leaving={leaving} />;
      act(() => { r = TestRenderer.create(render(false), { createNodeMock: nodeMock }); });
      tick(0);
      act(() => { r.update(render(true)); });
      expect(stage(r).props.inert).toBe('');
      expect(stage(r).props.className).toContain('gf-leaving');
      tap(storyAction(r));
      expect(onGetStarted).not.toHaveBeenCalled();
      act(() => { r.update(render(false)); });
      expect(stage(r).props.inert).toBeUndefined();
      tap(storyAction(r));
      expect(onGetStarted).toHaveBeenCalledTimes(1);
    });
  });

  describe('background / resume (device lifecycle)', () => {
    const setVisibility = (v: 'visible' | 'hidden') => { env.visibility = v; act(() => { env.listeners.get('visibilitychange')?.forEach(fn => fn()); }); };

    it('backgrounded during a moment in motion: nothing advances while hidden, and the moment restarts on return', () => {
      const { r } = mount();
      toFirstMoment(r);
      tap(storyAction(r));
      tick(CAPTION_EXIT + 1000);
      expect(where(r)).toBe('story/ping/moving');
      setVisibility('hidden');
      tick(20_000);
      expect(where(r)).toBe('story/ping/moving');
      setVisibility('visible');
      expect(stage(r).props.className).toContain('done-1');    // moment 1 stays complete
      tick(ENTER + MSG[1] - 1);
      expect(where(r)).toBe('story/ping/moving');              // the whole moment replays from its start
      tick(1);
      expect(where(r)).toBe('story/ping/message');
    });

    it('backgrounded while a tapped message leaves: the next moment plays on return (the tap is not lost)', () => {
      const { r } = mount();
      toFirstMoment(r);
      tap(storyAction(r));
      tick(100);
      expect(where(r)).toBe('story/leave/exit');
      setVisibility('hidden');
      tick(20_000);
      setVisibility('visible');
      tick(ENTER + MSG[1]);
      expect(where(r)).toBe('story/ping/message');
    });

    it('backgrounded on a message: it is waiting for a tap, so nothing changes', () => {
      const { r } = mount();
      toFirstMoment(r);
      setVisibility('hidden');
      tick(20_000);
      setVisibility('visible');
      expect(where(r)).toBe('story/leave/message');
      expect(stage(r).props.className).toContain('cta-ready');
    });

    it('backgrounded during the dissolve: the story starts from moment 1 on return', () => {
      const { r } = mount();
      tap(welcomeGetStarted(r));
      tick(100);
      setVisibility('hidden');
      tick(20_000);
      expect(where(r)).toBe('dissolve//idle');
      setVisibility('visible');
      tick(ENTER + MSG[0]);
      expect(where(r)).toBe('story/leave/message');
    });

    it('rapid background/resume cycles never skip or duplicate a moment', () => {
      const { r } = mount();
      toFirstMoment(r);
      tap(storyAction(r));
      tick(CAPTION_EXIT + 200);
      for (let i = 0; i < 5; i++) { setVisibility('hidden'); tick(50); setVisibility('visible'); tick(30); }
      expect(stage(r).props.className).toContain('done-1');    // moment 1 never replays
      expect(stage(r).props.className).not.toContain('done-2');
      tick(ENTER + MSG[1]);
      expect(where(r)).toBe('story/ping/message');
      tick(20_000);
      expect(where(r)).toBe('story/ping/message');
    });
  });

  describe('reduced motion', () => {
    it('Get Started goes straight into the story with no dissolve; messages follow at once and are tappable at once', () => {
      env.reduceMotion = true;
      const { r } = mount();
      tap(welcomeGetStarted(r));
      expect(welcome(r)).toHaveLength(0);
      expect(stage(r).props.className.split(' ')).toContain('rm');
      expect(stage(r).props.style['--cam-dur']).toBe('0ms');
      tick(captionAt(STORY_BEATS[0], true));
      expect(where(r)).toBe('story/leave/message');
      tick(0);
      expect(stage(r).props.className).toContain('cta-ready');
    });

    it('the return from Create account does not fade in', () => {
      env.reduceMotion = true;
      const { r } = mount({ initialState: 'end' });
      expect(hasClass(r, 'gf-returning')).toHaveLength(0);
    });
  });

  describe('language', () => {
    it('opens in Spanish when Spanish is set', () => {
      setLang('es');
      const { r } = mount();
      expect(textOf(welcome(r)[0])).toContain(es['onboarding.get_started']);
      expect(welcome(r)[0].props.lang).toBe('es');
    });

    it('switching language mid-story changes the words in place without restarting the moment', () => {
      const { r } = mount();
      toFirstMoment(r);
      next(r, 0);
      const langButton = (l: string) => r.root.findAll(n => n.type === 'button' && n.props.lang === l && !inMeasurer(n))[0];
      tap(langButton('es'));
      expect(where(r)).toBe('story/ping/message');
      expect(stage(r).props.lang).toBe('es');
      expect(storyText(r)).toContain(es['onboarding_v2.m2_action']);
      expect(live(r)).toContain(es['onboarding_v2.m2_body']);
      expect(stage(r).props.className).toContain('cta-ready');
      tap(langButton('en'));
      expect(storyText(r)).toContain(en['onboarding_v2.m2_action']);
    });
  });

  describe('accessibility', () => {
    it('describes the street as an example, never as live activity', () => {
      const { r } = mount();
      expect(r.root.findAll(n => n.props.role === 'img' && n.props['aria-label'] === en['onboarding_v2.alt_arrive']).length).toBeGreaterThan(0);
      for (const k of ['alt_arrive', 'alt_demo', 'alt_choose'] as const) {
        expect(en[`onboarding_v2.${k}`].toLowerCase()).toMatch(/example|illustrat/);
        expect(es[`onboarding_v2.${k}`].toLowerCase()).toMatch(/ejemplo|ilustra/);
      }
    });

    it('the story region is inert under the welcome; the hidden measuring copies never carry the focus target', () => {
      const { r } = mount();
      const story = r.root.find(n => n.props.id === 'obc-story');
      expect(story.props.inert).toBe('');
      expect(story.props['aria-hidden']).toBe(true);
      const measure = hasClass(r, 'obv2-measure')[0];
      expect(measure.props.inert).toBe('');
      expect(r.root.findAll(n => typeof n.type === 'string' && n.props.id === 'obc-msg')).toHaveLength(1);
    });

    it('announces each moment in the live region', () => {
      const { r } = mount();
      expect(live(r)).toBe('');
      toFirstMoment(r);
      expect(live(r)).toContain(en['onboarding_v2.m1_body']);
      next(r, 0);
      expect(live(r)).toContain(en['onboarding_v2.m2_body']);
      expect(live(r)).not.toContain(en['onboarding_v2.m1_body']);
    });

    it('the step indicator names the moment', () => {
      const { r } = mount();
      toFirstMoment(r);
      next(r, 0);
      const ticks = r.root.findAll(n => n.props.className === 'rf-ticks' && !inMeasurer(n));
      expect(ticks[0].props['aria-label']).toBe(en['onboarding_v2.story_step'].replace('{n}', '2'));
    });
  });
});
