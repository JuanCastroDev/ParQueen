import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
const { createRequestDeadline } = createRequire(import.meta.url)('./requestDeadline');

describe('T937C request-owned deadline state', () => {
  const deadlines = [];
  const create = options => { const item = createRequestDeadline(options); deadlines.push(item); return item; };
  afterEach(() => { deadlines.splice(0).forEach(item => item.dispose()); vi.clearAllTimers(); vi.useRealTimers(); });

  it('keeps cancellation and write epochs independent between two ordinary requests', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T15:00:00Z'));
    const external = new AbortController();
    const first = create({ budgetMs: 100, signal: external.signal }), second = create({ budgetMs: 200 });
    expect(first.persistAllowed(second.persistToken)).toBe(false);
    expect(second.persistAllowed(first.persistToken)).toBe(false);
    external.abort();
    expect(first.signal.aborted).toBe(true);
    expect(first.persistAllowed(first.persistToken)).toBe(false);
    expect(second.signal.aborted).toBe(false);
    expect(second.persistAllowed(second.persistToken)).toBe(true);
    await vi.advanceTimersByTimeAsync(199);
    expect(second.persistAllowed(second.persistToken)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(second.signal.aborted).toBe(true);
    expect(second.persistAllowed(second.persistToken)).toBe(false);
  });

  it('disposes only its own timer and listener and tolerates repeated disposal', async () => {
    vi.useFakeTimers();
    const external = new AbortController();
    const removed = vi.spyOn(external.signal, 'removeEventListener');
    const first = create({ budgetMs: 100, signal: external.signal }), second = create({ budgetMs: 200 });
    expect(vi.getTimerCount()).toBe(2);
    first.dispose(); first.dispose();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    expect(second.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(second.signal.aborted).toBe(true);
    second.dispose();
    expect(vi.getTimerCount()).toBe(0);
    removed.mockRestore();
  });
});
