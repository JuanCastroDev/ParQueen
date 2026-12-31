import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PING_LIVE_TTL_MS } from '../../utils/pingLifecycle';
import {
    PING_CREATE_LIMIT,
    PING_SCHEDULE_HORIZON_MS,
    PingCreateRejected,
    advancePingRate,
    commitPingCreate,
    departureProblem,
    isFictionalNumber,
    isInLaunchArea,
    isPingLifetimeWithinBounds,
    isReportedAtWithinHorizon,
} from './pingCreateBounds';

const signedIn = vi.hoisted(() => ({ currentUser: null as null | { phoneNumber: string } }));
vi.mock('../../firebase', () => ({ auth: signedIn }));

const NOW = 1_700_000_000_000;

describe('ping create lifetime bounds', () => {
    it('accepts an honest 30-minute live Ping', () => {
        expect(isPingLifetimeWithinBounds(NOW, NOW + PING_LIVE_TTL_MS, NOW)).toBe(true);
    });

    it('rejects expiresAt more than 30 minutes after reportedAt', () => {
        expect(isPingLifetimeWithinBounds(NOW, NOW + PING_LIVE_TTL_MS + 1, NOW)).toBe(false);
    });

    it('accepts a shortened live window when reportedAt is already in the past', () => {
        const reportedAt = NOW - 10 * 60 * 1000;
        expect(isPingLifetimeWithinBounds(reportedAt, reportedAt + PING_LIVE_TTL_MS, NOW)).toBe(true);
    });

    it('accepts a scheduled Ping whose departure is inside 12 hours and whose live window is 30 minutes', () => {
        const reportedAt = NOW + PING_SCHEDULE_HORIZON_MS;
        expect(isReportedAtWithinHorizon(reportedAt, NOW)).toBe(true);
        expect(isPingLifetimeWithinBounds(reportedAt, reportedAt + PING_LIVE_TTL_MS, NOW)).toBe(true);
    });

    it('rejects reportedAt beyond the 12-hour horizon', () => {
        const reportedAt = NOW + PING_SCHEDULE_HORIZON_MS + 1;
        expect(isReportedAtWithinHorizon(reportedAt, NOW)).toBe(false);
        expect(isPingLifetimeWithinBounds(reportedAt, reportedAt + PING_LIVE_TTL_MS, NOW)).toBe(false);
    });

    it('keeps the server create cap at the existing client number', () => {
        expect(PING_CREATE_LIMIT).toBe(5);
    });
});

describe('advancePingRate', () => {
    const NOW = 1_700_000_000_000;

    it('appends the first five creates in the rolling hour', () => {
        let state = advancePingRate(null, 's1', NOW);
        for (let i = 2; i <= 5; i += 1) {
            state = advancePingRate(state, `s${i}`, NOW + i * 1000);
        }
        expect(state.spotIds).toEqual(['s1', 's2', 's3', 's4', 's5']);
    });

    it('denies the 6th create inside the hour', () => {
        let state = advancePingRate(null, 's1', NOW);
        for (let i = 2; i <= 5; i += 1) state = advancePingRate(state, `s${i}`, NOW + i * 1000);
        expect(() => advancePingRate(state, 's6', NOW + 10_000)).toThrow(PingCreateRejected);
        try {
            advancePingRate(state, 's6', NOW + 10_000);
        } catch (error) {
            expect(error).toBeInstanceOf(PingCreateRejected);
            expect((error as PingCreateRejected).reason).toBe('rate');
        }
    });

    it('drops an expired prefix so a later create is allowed', () => {
        const state = advancePingRate({
            spotIds: ['old', 'recent'],
            createdAtsMs: [NOW - 2 * 60 * 60 * 1000, NOW - 1000],
        }, 'new', NOW);
        expect(state.spotIds).toEqual(['recent', 'new']);
    });

    it('does not treat a second origin-style id as free quota', () => {
        let state = advancePingRate(null, 'origin-rep', NOW);
        for (let i = 0; i < 4; i += 1) state = advancePingRate(state, `p${i}`, NOW + i);
        expect(state.spotIds).toHaveLength(5);
        expect(() => advancePingRate(state, 'another-origin', NOW + 50)).toThrow(PingCreateRejected);
    });
});

describe('departureProblem', () => {
  const now = 1_800_000_000_000;
  const later = (ms: number) => departureProblem({ mode: 'later', at: new Date(now + ms) }, now);

  it('never reads a missing time as now', () => {
    expect(departureProblem({ mode: 'now' }, now)).toBeNull();
    expect(departureProblem({ mode: 'later', at: null }, now)).toBe('none');
  });

  it('rejects a passed time and one beyond 12 hours', () => {
    expect(later(0)).toBe('past');
    expect(later(60_000)).toBeNull();
    expect(later(PING_SCHEDULE_HORIZON_MS)).toBeNull();
    expect(later(PING_SCHEDULE_HORIZON_MS + 1)).toBe('horizon');
  });
});

describe('launch area: New York City only', () => {
    beforeEach(() => { signedIn.currentUser = { phoneNumber: '+12125550200' }; });

    it.each([
        ['Times Square', 40.758, -73.985], ['Staten Island', 40.58, -74.15], ['the Bronx', 40.89, -73.86], ['the Rockaways', 40.58, -73.84],
        // Close to the city line.
        ['Riverdale', 40.9005, -73.9109], ['Tottenville', 40.5083, -74.2461], ['Far Rockaway', 40.6054, -73.7553], ['Bellerose', 40.733, -73.719],
        ['Little Neck', 40.769, -73.734], ['the Battery', 40.703, -74.017], ['City Island', 40.847, -73.7866], ['Breezy Point', 40.556, -73.926],
    ])('allows %s', (_name, lat, lng) => {
        expect(isInLaunchArea(lat, lng)).toBe(true);
    });

    it.each([
        ['Hoboken', 40.7352, -74.0278], ['Jersey City', 40.7163, -74.0337], ['Newark', 40.7357, -74.1724], ['Elizabeth', 40.648, -74.1965],
        ['Perth Amboy', 40.5067, -74.2654], ['Fort Lee', 40.8509, -73.9701], ['Yonkers', 40.9312, -73.8988], ['Mount Vernon', 40.9126, -73.8371],
        ['Elmont', 40.7009, -73.713], ['Valley Stream', 40.6643, -73.7085], ['Boston', 42.36, -71.06], ['Philadelphia', 39.95, -75.17], ['Los Angeles', 34.05, -118.24], ['no place', undefined, null], ['no number', NaN, NaN],
    ])('refuses %s before anything is read or written', async (_name, lat, lng) => {
        expect(isInLaunchArea(lat, lng)).toBe(false);
        // The database is never touched: any use of this value would throw something else.
        await expect(commitPingCreate(null, { uid: 'u', spotRef: { id: 's' }, data: { lat, lng } }))
            .rejects.toMatchObject({ name: 'PingCreateRejected', reason: 'area' });
    });

    it('lets a store reviewer, who signs in with a fictional number, share a Ping anywhere', async () => {
        signedIn.currentUser = { phoneNumber: '+14085550142' };
        // Past the area check: the next one, about the times, refuses this empty Ping.
        await expect(commitPingCreate(null, { uid: 'u', spotRef: { id: 's' }, data: { lat: 37.33, lng: -122.01 } }))
            .rejects.toMatchObject({ reason: 'ttl' });
    });

    it.each(['+14085550099', '+14085550200', '+14085551042', '+440855501421', '4085550142', '', null, undefined])(
        'treats %s as a normal number', (phone) => { expect(isFictionalNumber(phone)).toBe(false); });
});
