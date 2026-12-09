import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchStreetGuidanceClock } from './streetGuidanceClock';

vi.mock('./savedSpotLifecycle', () => ({ addNativeResumeListener: () => () => {} }));

describe('Street Intelligence delayed clock callback', () => {
  afterEach(() => vi.restoreAllMocks());
  it('uses the actual instant when a boundary timer runs hours late', () => {
    let now = Date.parse('2026-12-07T21:59:00-05:00');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let run: () => void;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(callback => {
      run = callback as () => void;
      return 1 as any;
    });
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {});
    const instants: number[] = [];
    const boundary = Date.parse('2026-12-07T22:00:00-05:00');
    const clock = watchStreetGuidanceClock(() => {
      instants.push(Date.now());
      return boundary > Date.now() ? boundary : Infinity;
    });
    expect(timer).toHaveBeenLastCalledWith(expect.any(Function), 60000);
    now = Date.parse('2026-12-08T03:00:00-05:00');
    run!();
    expect(instants).toEqual([Date.parse('2026-12-07T21:59:00-05:00'), now]);
    clock.dispose();
  });
});
