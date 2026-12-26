import { describe, expect, it, vi } from 'vitest';

const update = vi.fn();
let stored: Record<string, any> | null = null;

vi.mock('firebase/firestore', () => ({
    doc: (_db: unknown, _name: string, id: string) => ({ id }),
    serverTimestamp: () => 'server-time',
    Timestamp: { fromMillis: (ms: number) => ({ toMillis: () => ms }) },
    runTransaction: (_db: unknown, run: (tx: unknown) => unknown) => run({
        get: async () => ({ exists: () => stored !== null, data: () => stored }),
        update: (_ref: unknown, data: unknown) => update(data),
    }),
}));

import { decideOwnerLeaveNow, headingDeadlineMs } from '../../../utils/commitToHeadingDecision';
import { ownerLeaveNow } from '../ownerLeaveNow';

const NOW = 1_000_000;
const MIN = 60_000;
const at = (ms: number) => ({ toMillis: () => ms });
const committed = {
    finderId: 'owner', status: 'interested', interestedUserId: 'driver',
    claimGenerationId: 'g1', claimState: 'committed', expiresAt: at(NOW + 60 * MIN),
};

describe('heading early keeps the promised hold', () => {
    it('takes the later of the drive window and the scheduled release, capped at Ping expiry', () => {
        expect(headingDeadlineMs({ claimAutoReleaseAt: at(NOW + 30 * MIN) }, NOW, 9)).toBe(NOW + 30 * MIN);
        expect(headingDeadlineMs({ claimAutoReleaseAt: at(NOW + 2 * MIN) }, NOW, 9)).toBe(NOW + 9 * MIN);
        expect(headingDeadlineMs({ claimAutoReleaseAt: at(NOW + 30 * MIN), expiresAt: at(NOW + 20 * MIN) }, NOW, 9))
            .toBe(NOW + 20 * MIN);
        expect(headingDeadlineMs({ expiresAt: at(NOW) }, NOW, 9)).toBeNull();
    });
});

describe('owner leaving now', () => {
    const run = (claimGenerationId = 'g1') => ownerLeaveNow({}, {
        spotId: 's', ownerUid: 'owner', claimerUid: 'driver', claimGenerationId, nowMs: NOW,
    });

    it('writes only the three owner fields, with a ten minute hold', async () => {
        update.mockClear();
        stored = committed;
        await expect(run()).resolves.toBe('left');
        const written = update.mock.calls[0][0];
        expect(Object.keys(written).sort()).toEqual(['claimAutoReleaseAt', 'ownerLeavingNow', 'ownerLeavingNowAt']);
        expect(written.claimAutoReleaseAt.toMillis()).toBe(NOW + 10 * MIN);
    });

    it('leaves a heading driver, a different claim, a released claim and a deleted Ping untouched', async () => {
        update.mockClear();
        stored = { ...committed, claimState: 'heading' };
        await expect(run()).resolves.toBe('already_heading');
        stored = committed;
        await expect(run('g2')).resolves.toBe('rejected');
        stored = { ...committed, status: 'available', interestedUserId: null, claimState: null };
        await expect(run()).resolves.toBe('rejected');
        stored = null;
        await expect(run()).resolves.toBe('rejected');
        expect(update).not.toHaveBeenCalled();
        expect(decideOwnerLeaveNow(committed, 'someone-else')).toBe('rejected');
    });
});
