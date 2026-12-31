import { describe, expect, it, vi } from 'vitest';
import en from '../../../i18n/en';
import es from '../../../i18n/es';
import type { FinderCancelOutcome } from '../finderCancelSpot';
import { PingCreateRejected } from '../pingCreateBounds';
import { changeEffectFor, linkedPingView, readFromOwnPings, type OwnPing, type OwnPingRead } from './linkedPing';
import { replaceLinkedPing, replaceProblemCopy, type ReplaceLinkedPingDeps } from './replaceLinkedPing';

const NOW = 1_800_000_000_000;
const stamp = (ms: number) => ({ toMillis: () => ms });
const ping = (over: Record<string, unknown> = {}): OwnPing => ({
  id: 'old', status: 'available', pingMode: 'now', reportedAt: stamp(NOW - 60_000), expiresAt: stamp(NOW + 600_000), ...over,
});
const claimed = (generation = 'g1') => ping({
  status: 'interested', interestedUserId: 'driver', claimState: 'committed', claimGenerationId: generation,
});

function deps(over: Partial<ReplaceLinkedPingDeps> & { current?: OwnPingRead } = {}) {
  const current = over.current ?? { kind: 'found', ping: ping() } as OwnPingRead;
  const base = {
    shown: current.kind === 'found' ? current.ping : null as OwnPing | null,
    read: vi.fn(async () => current),
    assertCreateAllowed: vi.fn(async () => {}),
    cancelShown: vi.fn(async (_shown: OwnPing): Promise<FinderCancelOutcome> => 'deleted'),
    create: vi.fn(async (_old: string | null) => 'new'),
    onRemoved: vi.fn(),
    now: () => NOW,
  };
  // Overrides are mocks too, or plain data.
  return { ...base, ...over } as typeof base;
}
const failWith = (code: string) => vi.fn(async (): Promise<string> => { throw Object.assign(new Error(code), { code }); });

describe('replaceLinkedPing', () => {
  it('replaces an unclaimed Ping in one create, without cancelling first', async () => {
    const d = deps();
    await expect(replaceLinkedPing(d)).resolves.toEqual({ kind: 'replaced', pingId: 'new' });
    expect(d.create.mock.calls).toEqual([['old']]);
    expect(d.cancelShown).not.toHaveBeenCalled();
  });

  it('never deletes a finished handoff or a Ping that is already gone', async () => {
    for (const current of [{ kind: 'found', ping: ping({ status: 'occupied' }) }, { kind: 'missing' }] as OwnPingRead[]) {
      const d = deps({ current });
      await replaceLinkedPing(d);
      expect(d.create.mock.calls).toEqual([[null]]);
    }
  });

  it('changes nothing when a driver claimed it, or the claim changed, since it was shown', async () => {
    for (const shown of [ping(), claimed('g0')]) {
      const d = deps({ shown, current: { kind: 'found', ping: claimed('g1') } });
      await expect(replaceLinkedPing(d)).resolves.toEqual({ kind: 'claim_changed' });
      expect(d.cancelShown).not.toHaveBeenCalled();
      expect(d.create).not.toHaveBeenCalled();
    }
  });

  it('cancels an accepted claim only after the quota check, then creates', async () => {
    const d = deps({ current: { kind: 'found', ping: claimed() } });
    await expect(replaceLinkedPing(d)).resolves.toEqual({ kind: 'replaced', pingId: 'new' });
    expect(d.assertCreateAllowed.mock.invocationCallOrder[0]).toBeLessThan(d.cancelShown.mock.invocationCallOrder[0]);
    expect(d.onRemoved.mock.invocationCallOrder[0]).toBeLessThan(d.create.mock.invocationCallOrder[0]);
    expect(d.create.mock.calls).toEqual([[null]]);
  });

  it('keeps the claimed Ping when the quota is used up or the server refuses to cancel', async () => {
    const limited = deps({
      current: { kind: 'found', ping: claimed() },
      assertCreateAllowed: vi.fn(async () => { throw new PingCreateRejected('rate', 7); }),
    });
    await expect(replaceLinkedPing(limited)).resolves.toMatchObject({ kind: 'rejected' });
    expect(limited.cancelShown).not.toHaveBeenCalled();

    const refused = deps({ current: { kind: 'found', ping: claimed() }, cancelShown: vi.fn(async () => 'not_owner' as const) });
    await expect(replaceLinkedPing(refused)).resolves.toEqual({ kind: 'cancel_refused', outcome: 'not_owner' });
    expect(refused.create).not.toHaveBeenCalled();
    expect(refused.onRemoved).not.toHaveBeenCalled();
  });

  it('says when the claim was cancelled but the new Ping was not created', async () => {
    const d = deps({ current: { kind: 'found', ping: claimed() }, create: failWith('unavailable') });
    await expect(replaceLinkedPing(d)).resolves.toMatchObject({ kind: 'removed_not_replaced' });
    expect(d.onRemoved).toHaveBeenCalledOnce();
  });

  it('separates a refused write from an unconfirmed one', async () => {
    await expect(replaceLinkedPing(deps({ create: failWith('invalid-argument') }))).resolves.toMatchObject({ kind: 'failed' });
    await expect(replaceLinkedPing(deps({ create: failWith('unavailable') }))).resolves.toMatchObject({ kind: 'unconfirmed' });
  });

  it('sends nothing when the current Ping cannot be read', async () => {
    const d = deps({ read: vi.fn(async () => { throw new Error('offline'); }) });
    await expect(replaceLinkedPing(d)).resolves.toMatchObject({ kind: 'failed' });
    expect(d.create).not.toHaveBeenCalled();
  });

  it('has copy in both languages for every way a change can fail', () => {
    const error = new Error('x');
    const outcomes = [
      { kind: 'claim_changed' }, { kind: 'rejected', error: new PingCreateRejected('rate', 3) },
      { kind: 'rejected', error: new PingCreateRejected('horizon') }, { kind: 'rejected', error: new PingCreateRejected('ttl') },
      { kind: 'rejected', error: new PingCreateRejected('area') },
      { kind: 'cancel_refused', outcome: 'stale' }, { kind: 'cancel_failed', error }, { kind: 'failed', error },
      { kind: 'unconfirmed', error }, { kind: 'removed_not_replaced', error },
    ] as const;
    for (const outcome of outcomes) {
      const { key } = replaceProblemCopy(outcome);
      expect(en[key], key).toBeTruthy();
      expect(es[key], key).toBeTruthy();
    }
  });
});

describe('the linked Ping', () => {
  const snapshot = (ids: string[], fromCache = false) => ({
    docs: ids.map(id => ({ id, data: () => ({}) })), metadata: { fromCache },
  });

  it('is only missing when the server answered with a complete list', () => {
    expect(readFromOwnPings(snapshot(['a']), 'a').kind).toBe('found');
    expect(readFromOwnPings(snapshot([]), 'a').kind).toBe('missing');
    expect(readFromOwnPings(snapshot([], true), 'a').kind).toBe('unknown');
    expect(readFromOwnPings(snapshot(Array.from({ length: 10 }, (_, i) => `p${i}`)), 'a').kind).toBe('unknown');
  });

  it('tells the change sheet what saving will do', () => {
    const effect = (id: string | null, read: OwnPingRead) => changeEffectFor(linkedPingView(id, read, NOW));
    expect(effect(null, { kind: 'unknown' })).toBe('none');
    expect(effect('old', { kind: 'unknown' })).toBe('keeps_until_saved');
    expect(effect('old', { kind: 'found', ping: ping() })).toBe('keeps_until_saved');
    expect(effect('old', { kind: 'found', ping: claimed() })).toBe('cancels_claim');
    expect(effect('old', { kind: 'missing' })).toBe('ended');
  });
});
