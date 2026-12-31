import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real utils/ageRange runs here. Only the phone is replaced: Apple's two answers, the network and the clock.
type Settle<T> = { resolve: (value: T) => void; reject: (reason: unknown) => void };
type Answer = { notRequired?: boolean; declined?: boolean; lowerBound?: number; upperBound?: number };
const apple = vi.hoisted(() => ({ checks: [] as Settle<{ required: boolean }>[], sheets: [] as Settle<Answer>[] }));
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'ios' },
  registerPlugin: () => ({
    check: () => new Promise((resolve, reject) => { apple.checks.push({ resolve, reject }); }),
    request: () => new Promise((resolve, reject) => { apple.sheets.push({ resolve, reject }); }),
  }),
}));

import { AGE_RANGE_SHEET_WAIT_MS, AGE_RANGE_WAIT_MS, useAgeRangeGate } from './useAgeRangeGate';

const ADULT = { lowerBound: 18 };
const UNDER_18 = { lowerBound: 13, upperBound: 17 };

describe('useAgeRangeGate', () => {
  let network: { onLine: boolean };
  let phone: EventTarget;
  let listening: Set<unknown>;
  let store: Map<string, string>;
  let gates: string[];
  let renderer: TestRenderer.ReactTestRenderer;

  const Probe = ({ ready }: { ready: boolean }) => {
    const gate = useAgeRangeGate(ready);
    if (gates.at(-1) !== gate) gates.push(gate);
    return null;
  };
  const gate = () => gates.at(-1);
  const mount = async (ready = true) => { await act(async () => { renderer = TestRenderer.create(<Probe ready={ready} />); }); };
  const setReady = (ready: boolean) => act(async () => { renderer.update(<Probe ready={ready} />); });
  const unmount = () => act(async () => { renderer.unmount(); });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const goes = (onLine: boolean) => act(async () => {
    network.onLine = onLine;
    phone.dispatchEvent(new Event(onLine ? 'online' : 'offline'));
  });
  const checked = (required: boolean) => act(async () => { apple.checks.at(-1)!.resolve({ required }); });
  const checkFails = () => act(async () => { apple.checks.at(-1)!.reject(new Error('no network')); });
  const answered = (answer: Answer) => act(async () => { apple.sheets.at(-1)!.resolve(answer); });
  const sheetFails = () => act(async () => { apple.sheets.at(-1)!.reject(new Error('no network')); });
  const asked = () => [apple.checks.length, apple.sheets.length];

  beforeEach(() => {
    vi.useFakeTimers();
    apple.checks.length = 0;
    apple.sheets.length = 0;
    gates = [];
    network = { onLine: true };
    phone = new EventTarget();
    listening = new Set();
    store = new Map();
    vi.stubGlobal('navigator', network);
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: EventListener, options?: AddEventListenerOptions) => {
        listening.add(listener);
        phone.addEventListener(type, listener, options);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listening.delete(listener);
        phone.removeEventListener(type, listener);
      },
    });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    });
  });

  afterEach(async () => {
    await unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('Apple’s silent check takes longer than the wait', () => {
    it('holds the screens back again before the sheet, for the sheet’s own minute', async () => {
      await mount();
      await wait(AGE_RANGE_WAIT_MS);
      expect(gate()).toBe('open');
      await checked(true);
      expect([gate(), asked()]).toEqual(['checking', [1, 1]]);
      await wait(AGE_RANGE_SHEET_WAIT_MS - 1);
      expect(gate()).toBe('checking');
      await wait(1);
      expect(gate()).toBe('open');
    });

    it.each([['under 18', UNDER_18, 'refused'], ['adult', ADULT, 'open'], ['declined', { declined: true }, 'open']] as const)(
      'then follows the answer: %s', async (_name, answer, expected) => {
        await mount();
        await wait(AGE_RANGE_WAIT_MS + 5_000);
        await checked(true);
        await answered(answer);
        expect(gates).toEqual(['checking', 'open', 'checking', expected]);
        await wait(AGE_RANGE_SHEET_WAIT_MS * 2);
        expect(gate()).toBe(expected);
      });

    it('leaves the screens alone when there is nothing to ask', async () => {
      await mount();
      await wait(AGE_RANGE_WAIT_MS);
      await checked(false);
      expect([gates, asked()]).toEqual([['checking', 'open'], [1, 0]]);
    });
  });

  describe('a start without a network', () => {
    const startOffline = async () => {
      network.onLine = false;
      await mount();
      await checkFails();
      expect([gate(), asked()]).toEqual(['open', [1, 0]]);
    };

    it('holds the screens back once the network is back and Apple has a question', async () => {
      await startOffline();
      await goes(true);
      expect(asked()).toEqual([2, 0]);
      await checked(true);
      expect([gate(), asked()]).toEqual(['checking', [2, 1]]);
      await answered(UNDER_18);
      expect(gate()).toBe('refused');
    });

    it('gives that sheet a minute too, and a later answer still counts', async () => {
      await startOffline();
      await goes(true);
      await checked(true);
      await wait(AGE_RANGE_SHEET_WAIT_MS);
      expect(gate()).toBe('open');
      await answered(UNDER_18);
      expect(gate()).toBe('refused');
    });

    it('does not interrupt anybody when the second check finds nothing to ask', async () => {
      await startOffline();
      await goes(true);
      await checked(false);
      expect([gates, asked()]).toEqual([['checking', 'open'], [2, 0]]);
    });

    it.each([
      ['the check', async () => { await checkFails(); }, [2, 0]],
      ['the sheet', async () => { await checked(true); await sheetFails(); }, [2, 1]],
    ] as const)('asks again when the network came back before %s gave up', async (_name, giveUp, questions) => {
      network.onLine = false;
      await mount();
      await goes(true);
      expect(asked()).toEqual([1, 0]);
      await giveUp();
      expect(asked()).toEqual(questions);
      // The first wait still counts: nothing opens in between, and nothing waits for ever.
      expect(gates).toEqual(['checking']);
      await checked(true);
      await answered(UNDER_18);
      expect(gates).toEqual(['checking', 'refused']);
    });

    it('keeps one limit for both checks', async () => {
      network.onLine = false;
      await mount();
      await wait(AGE_RANGE_WAIT_MS - 1_000);
      await goes(true);
      await checkFails();
      await wait(999);
      expect(gate()).toBe('checking');
      await wait(1);
      expect([gate(), asked()]).toEqual(['open', [2, 0]]);
      await checked(true);
      expect(gate()).toBe('checking');
      await answered(UNDER_18);
      expect(gate()).toBe('refused');
    });
  });

  it('asks again when the network was lost only during the check', async () => {
    await mount();
    await goes(false);
    await checkFails();
    expect([gate(), asked()]).toEqual(['open', [1, 0]]);
    await goes(true);
    expect(asked()).toEqual([2, 0]);
  });

  describe('no second question', () => {
    it('without a network fault', async () => {
      await mount();
      await checkFails();
      await goes(false);
      await goes(true);
      expect([gate(), asked()]).toEqual(['open', [1, 0]]);
    });

    it('while one is on its way, however often the network returns', async () => {
      network.onLine = false;
      await mount();
      await checkFails();
      for (const onLine of [true, false, true, true]) await goes(onLine);
      expect(asked()).toEqual([2, 0]);
      await checked(true);
      for (const onLine of [false, true]) await goes(onLine);
      expect(asked()).toEqual([2, 1]);
    });

    it.each([['under 18', UNDER_18, 'refused'], ['adult', ADULT, 'open'], ['declined', { declined: true }, 'open']] as const)(
      'after an answer: %s', async (_name, answer, expected) => {
        network.onLine = false;
        await mount();
        await checkFails();
        await goes(true);
        await checked(true);
        await answered(answer);
        for (const onLine of [false, true]) await goes(onLine);
        expect([gate(), asked(), listening.size]).toEqual([expected, [2, 1], 0]);
      });
  });

  // `ready` is false while the app loads an account, so it changes with every sign-in and log out.
  describe('signing in or out', () => {
    it('neither ends the hold nor asks again while the sheet is open', async () => {
      await mount(false);
      expect(asked()).toEqual([0, 0]);
      await setReady(true);
      await wait(AGE_RANGE_WAIT_MS);
      await checked(true);
      for (const ready of [false, true, false, true]) {
        await setReady(ready);
        expect([gate(), asked()]).toEqual(['checking', [1, 1]]);
      }
      await wait(AGE_RANGE_SHEET_WAIT_MS);
      expect(gate()).toBe('open');
    });

    it('leaves the question for the returning network in place', async () => {
      network.onLine = false;
      await mount();
      await checkFails();
      await setReady(false);
      await goes(true);
      await checked(true);
      await setReady(true);
      expect([gate(), asked()]).toEqual(['checking', [2, 1]]);
      await answered(UNDER_18);
      await setReady(false);
      await setReady(true);
      expect([gate(), asked()]).toEqual(['refused', [2, 1]]);
    });
  });

  describe('cleanup', () => {
    it('leaves no timer, no listener and no later question behind', async () => {
      network.onLine = false;
      await mount();
      await unmount();
      expect([vi.getTimerCount(), listening.size]).toEqual([0, 0]);
      await goes(true);
      await checkFails();
      expect([gates, asked(), vi.getTimerCount()]).toEqual([['checking'], [1, 0], 0]);
    });

    it('starts no timer for a sheet that opens afterwards', async () => {
      await mount();
      await unmount();
      await checked(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('is not left waiting for ever by React’s second mount in development', async () => {
      await act(async () => { renderer = TestRenderer.create(<React.StrictMode><Probe ready /></React.StrictMode>); });
      await wait(AGE_RANGE_WAIT_MS);
      expect(gate()).toBe('open');
    });
  });
});
