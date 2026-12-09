import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// This vitest environment (environment: 'node') has no DOM/window/localStorage
// globals at all — i18n's resolveInitialLang() reads localStorage at import time.
vi.hoisted(() => {
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => { store.clear(); },
    };
    (globalThis as any).window = { location: { search: '' }, addEventListener: () => {}, removeEventListener: () => {} };
});

vi.mock('../../firebase', () => ({ db: {} }));

interface SuspensionRow { id: string; data: any }
let suspensionRows: SuspensionRow[] = [];
let segmentExists = true;
let holdReads = false;
let releaseReads: Array<() => void> = [];
let segmentData: any = { status: 'active' };
let streetRuleRows: { id: string; data: any }[] = [];
interface SuspensionsQueryCall { constraints: any[] }
let suspensionsQueryCalls: SuspensionsQueryCall[] = [];

vi.mock('firebase/firestore', () => ({
    collection: (_db: any, ...path: string[]) => ({ __col: path }),
    doc: (_db: any, ...path: string[]) => ({ __doc: path }),
    query: (base: any, ...constraints: any[]) => ({ ...base, __constraints: constraints }),
    where: (field: string, op: string, value: any) => ({ __kind: 'where', field, op, value }),
    orderBy: (field: string, dir?: string) => ({ __kind: 'orderBy', field, dir }),
    getDoc: (ref: any) => {
        const path = Array.isArray(ref?.__doc) ? ref.__doc : [];
        if (path[0] === 'streetSegmentsV2') {
            return Promise.resolve({ exists: () => false, data: () => undefined });
        }
        const result = { exists: () => segmentExists, data: () => segmentData };
        if (!holdReads) return Promise.resolve(result);
        return new Promise(resolve => { releaseReads.push(() => resolve(result)); });
    },
    getDocs: (q: any) => {
        if (Array.isArray(q.__col) && q.__col[0] === 'suspensions') {
            suspensionsQueryCalls.push({ constraints: q.__constraints });
            // Mimic Firestore's actual range-filter behavior for date >= / <=
            // so tests can seed docs across the boundary and assert only the
            // correctly-bounded subset comes back — this exercises the
            // component's wiring; the real Firestore engine's honoring of
            // these same bounds is separately verified against production.
            const gte = q.__constraints.find((c: any) => c.__kind === 'where' && c.op === '>=');
            const lte = q.__constraints.find((c: any) => c.__kind === 'where' && c.op === '<=');
            const filtered = suspensionRows.filter(r =>
                (!gte || r.data.date >= gte.value) && (!lte || r.data.date <= lte.value));
            return Promise.resolve({ docs: filtered.map(r => ({ id: r.id, data: () => r.data })) });
        }
        if (Array.isArray(q.__col) && (q.__col[q.__col.length - 1] === 'streetRules' || q.__col[q.__col.length - 1] === 'streetRulesV2')) {
            return Promise.resolve({ docs: streetRuleRows.map(r => ({ id: r.id, data: () => r.data })) });
        }
        return Promise.resolve({ docs: [] });
    },
}));

import { StreetIntelligenceCard } from './StreetIntelligenceCard';
import { toNYCDateKey, addNYCDateKeyDays, MAX_FORWARD_SEARCH_DAYS_AHEAD } from '../../utils/streetIntelligence';

const MELVILLE_RULE = {
    type: 'streetCleaning',
    effectiveDate: null,
    supersededAt: null,
    schedules: [{ side: 'West', days: ['Mon', 'Thu'], startTime: '08:30', endTime: '10:00' }],
    source: 'admin',
    lastSourceSync: null,
};

const SUPPORTED_ADMIN_SEGMENT = {
    status: 'active',
    source: 'admin',
    confidenceScore: 1,
    provenance: { provider: 'admin' },
};

function renderedText(renderer: TestRenderer.ReactTestRenderer): string {
    return renderer.root.findAll(node => typeof node.children?.[0] === 'string')
        .flatMap(node => node.children.filter((child): child is string => typeof child === 'string'))
        .join(' ');
}

async function renderCard(overrides: Partial<React.ComponentProps<typeof StreetIntelligenceCard>> = {}) {
    let onResultValue: any = 'not-called';
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
        renderer = TestRenderer.create(
            <StreetIntelligenceCard
                segmentId="seg1"
                parkingSide="West"
                streetName="Melville St"
                sideConfidence="high"
                confirmedParkingSide={null}
                onConfirmSide={vi.fn()}
                onResult={(r) => { onResultValue = r; }}
                {...overrides}
            />
        );
        await Promise.resolve();
        await Promise.resolve();
    });
    return { renderer: renderer!, getResult: () => onResultValue };
}

describe('StreetIntelligenceCard — date-bounded suspension fetch', () => {
    beforeEach(() => {
        suspensionsQueryCalls = [];
        suspensionRows = [];
        segmentExists = true;
        segmentData = SUPPORTED_ADMIN_SEGMENT;
        streetRuleRows = [{ id: 'rule1', data: MELVILLE_RULE }];
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('bounds the suspensions query to [yesterday, today+13] NYC civil dates, ordered date desc', async () => {
        await renderCard();
        expect(suspensionsQueryCalls).toHaveLength(1);
        const constraints = suspensionsQueryCalls[0].constraints;
        const todayKey = toNYCDateKey(new Date());
        const horizonKey = addNYCDateKeyDays(todayKey, MAX_FORWARD_SEARCH_DAYS_AHEAD);

        const gte = constraints.find((c: any) => c.__kind === 'where' && c.op === '>=');
        const lte = constraints.find((c: any) => c.__kind === 'where' && c.op === '<=');
        const order = constraints.find((c: any) => c.__kind === 'orderBy');

        expect(gte).toMatchObject({ field: 'date', value: addNYCDateKeyDays(todayKey, -1) });
        expect(lte).toMatchObject({ field: 'date', value: horizonKey });
        expect(order).toMatchObject({ field: 'date', dir: 'desc' });
    });

    it('the query bounds for the same pinned instant are identical under every device/runtime timezone', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-27T20:15:00-04:00')); // evening EDT — UTC date already rolled over

        const boundsByTZ: Record<string, { gte: string; lte: string }> = {};
        for (const tz of ['America/New_York', 'UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
            const priorTZ = process.env.TZ;
            process.env.TZ = tz;
            suspensionsQueryCalls = [];
            await renderCard();
            const constraints = suspensionsQueryCalls[0].constraints;
            boundsByTZ[tz] = {
                gte: constraints.find((c: any) => c.op === '>=').value,
                lte: constraints.find((c: any) => c.op === '<=').value,
            };
            process.env.TZ = priorTZ;
        }

        const uniqueGte = new Set(Object.values(boundsByTZ).map(b => b.gte));
        const uniqueLte = new Set(Object.values(boundsByTZ).map(b => b.lte));
        expect(uniqueGte.size).toBe(1);
        expect(uniqueLte.size).toBe(1);
    });

    it('the horizon does not shift across the spring-forward DST transition', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-03-01T07:00:00-05:00')); // one week before the 2026-03-08 transition
        await renderCard();
        const constraints = suspensionsQueryCalls[0].constraints;
        const lte = constraints.find((c: any) => c.op === '<=').value;
        // Independently derived via the same canonical helper the component uses —
        // this is the horizon-coherence guarantee: both read MAX_FORWARD_SEARCH_DAYS_AHEAD
        // from the same exported constant computeSafeUntil's own loop bound uses.
        expect(lte).toBe(addNYCDateKeyDays('2026-03-01', MAX_FORWARD_SEARCH_DAYS_AHEAD));
        expect(lte).toBe('2026-03-14');
    });

    it('includes yesterday, today and the horizon, excluding older and later suspensions', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-27T07:00:00-04:00'));
        const todayKey = toNYCDateKey(new Date());
        const horizonKey = addNYCDateKeyDays(todayKey, MAX_FORWARD_SEARCH_DAYS_AHEAD);
        const dayAfterHorizon = addNYCDateKeyDays(horizonKey, 1);
        const dayBeforeToday = addNYCDateKeyDays(todayKey, -1);

        suspensionRows = [
            { id: 'older', data: { cityId: 'nyc', date: addNYCDateKeyDays(todayKey, -2), type: 'holiday', label: 'Older', affectsTypes: ['streetCleaning'], source: 'admin', status: 'active' } },
            { id: 'before', data: { cityId: 'nyc', date: dayBeforeToday, type: 'holiday', label: 'Before', affectsTypes: ['streetCleaning'], source: 'admin', status: 'active' } },
            { id: 'today', data: { cityId: 'nyc', date: todayKey, type: 'holiday', label: 'Today', affectsTypes: ['streetCleaning'], source: 'admin', status: 'active' } },
            { id: 'horizon', data: { cityId: 'nyc', date: horizonKey, type: 'holiday', label: 'Horizon', affectsTypes: ['streetCleaning'], source: 'admin', status: 'active' } },
            { id: 'after', data: { cityId: 'nyc', date: dayAfterHorizon, type: 'holiday', label: 'After', affectsTypes: ['streetCleaning'], source: 'admin', status: 'active' } },
        ];

        await renderCard();
        const constraints = suspensionsQueryCalls[0].constraints;
        const gte = constraints.find((c: any) => c.op === '>=').value;
        const lte = constraints.find((c: any) => c.op === '<=').value;
        const returned = suspensionRows.filter(r => r.data.date >= gte && r.data.date <= lte).map(r => r.id);

        expect(returned).not.toContain('older');
        expect(returned).toContain('before');
        expect(returned).toContain('today');
        expect(returned).toContain('horizon');
        expect(returned).not.toContain('after');
    });

    it('an archived suspension inside the fetched range is still ignored (client-side filter preserved), a non-archived one still applies', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-24T09:00:00-04:00')); // Mon 9 AM EDT — inside the West Mon 8:30-10:00 window
        const todayKey = toNYCDateKey(new Date());

        // Archived suspension for today: must NOT suppress the active window.
        suspensionRows = [
            { id: 'archived-today', data: { cityId: 'nyc', date: todayKey, type: 'holiday', label: 'Archived', affectsTypes: ['streetCleaning'], source: 'admin', status: 'archived' } },
        ];
        const { getResult: getResultArchived } = await renderCard();
        expect(getResultArchived().movementResult.activeNow).toBe(true);

        // Same date, but non-archived: must suppress the active window.
        suspensionRows = [
            { id: 'active-today', data: { cityId: 'nyc', date: todayKey, type: 'holiday', label: 'Active', affectsTypes: ['streetCleaning'], source: 'admin', status: 'active' } },
        ];
        const { getResult: getResultActive } = await renderCard();
        expect(getResultActive().movementResult.activeNow).toBe(false);
    });

    it('multiple applicable suspensions in range are all available to computeSafeUntil (no artificial limit(1))', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-27T07:00:00-04:00'));
        const todayKey = toNYCDateKey(new Date());
        const nextThu = addNYCDateKeyDays(todayKey, 0); // today is Thursday in this fixture

        suspensionRows = [
            { id: 's1', data: { cityId: 'nyc', date: nextThu, type: 'holiday', label: 'A', affectsTypes: ['streetCleaning'], source: 'admin', status: 'active' } },
            { id: 's2', data: { cityId: 'nyc', date: addNYCDateKeyDays(todayKey, 4), type: 'holiday', label: 'B', affectsTypes: ['streetCleaning'], source: 'admin', status: 'active' } },
        ];
        await renderCard();
        const constraints = suspensionsQueryCalls[0].constraints;
        expect(constraints.some((c: any) => c.__kind === 'limit')).toBe(false);
    });
});

describe('StreetIntelligenceCard — calibrated authority presentation', () => {
    beforeEach(() => {
        suspensionsQueryCalls = [];
        suspensionRows = [];
        segmentExists = true;
        segmentData = SUPPORTED_ADMIN_SEGMENT;
        streetRuleRows = [{ id: 'rule1', data: MELVILLE_RULE }];
        holdReads = false;
        releaseReads = [];
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-24T07:00:00-04:00'));
    });

    afterEach(() => vi.useRealTimers());

    it('missing segment renders neutral unavailable copy and no precise Safe Until', async () => {
        segmentExists = false;
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Curb verified');
        expect(text).not.toContain('West side');
        expect(text).toContain('Parking information unavailable');
        expect(text).toContain('Always check posted signs.');
        expect(text).not.toContain('ParQueen could not verify the curb and parking rules here.');
        expect(text).not.toContain('Safe Until');
        expect(text).not.toContain('ParQueen Verified');
    });

    it('missing status fails closed instead of rendering supported or verified', async () => {
        segmentData = { ...SUPPORTED_ADMIN_SEGMENT, status: undefined };
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Curb verified');
        expect(text).toContain('Parking information unavailable');
        expect(text).not.toContain('ParQueen could not verify the curb and parking rules here.');
        expect(text).not.toContain('Parking info available');
        expect(text).not.toContain('ParQueen Verified');
    });

    it('needs_review fails closed with calm consumer copy and no review terminology', async () => {
        segmentData = { ...SUPPORTED_ADMIN_SEGMENT, status: 'needs_review' };
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Curb verified');
        expect(text).toContain('Parking information unavailable');
        expect(text).not.toContain('ParQueen could not verify the curb and parking rules here.');
        expect(text).not.toMatch(/review|confidence|provider|source|updated|schedule count/i);
    });

    it('fallback caution exposes no provider or source metadata', async () => {
        segmentData = {
            status: 'needs_review',
            source: 'nyc_open_data',
            needsReview: true,
            confidenceScore: 0.5,
            provenance: { provider: 'nyc_open_data', geometrySource: 'fallback' },
        };
        streetRuleRows = [{ id: 'rule1', data: { ...MELVILLE_RULE, source: 'nyc_open_data', needsReview: true } }];
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Curb verified');
        expect(text).toContain('Parking information unavailable');
        expect(text).not.toContain('ParQueen could not verify the curb and parking rules here.');
        expect(text).not.toMatch(/NYC Open Data|provider|source|review/i);
    });

    it('answers a supported result declaratively, without defensive copy', async () => {
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Safe Until');
        expect(text).not.toContain('Parking info available');
        // A supported answer is declarative. Safety copy belongs only to a
        // concrete caution/unknown reason, not every successful calculation.
        expect(text).not.toContain('Check posted signs and current NYC rules before parking.');
        expect(text).not.toMatch(/review recommended|needs review/i);
        expect(text).not.toMatch(/posted signs are always the final word|verify posted signs|confirm before parking/i);
        expect(text).not.toContain('ParQueen Verified');
        expect(text).not.toMatch(/guarantee(?:d|s)? legal parking/i);
    });

    it('consumes only the active canonical V2 rule generation', async () => {
        segmentData = {
            status: 'active',
            protocolVersion: 2,
            activeRuleSetVersion: 'curbrules2_current',
        };
        streetRuleRows = [
            {
                id: 'stale',
                data: {
                    ...MELVILLE_RULE,
                    protocolVersion: 2,
                    ruleSetVersion: 'curbrules2_stale',
                    schedules: [{ side: 'West', days: ['Tue'], startTime: '03:00', endTime: '04:00' }],
                    source: 'nyc_open_data',
                },
            },
            {
                id: 'current',
                data: {
                    ...MELVILLE_RULE,
                    protocolVersion: 2,
                    ruleSetVersion: 'curbrules2_current',
                    source: 'nyc_open_data',
                },
            },
        ];

        const { renderer, getResult } = await renderCard();
        expect(renderedText(renderer)).toContain('Safe Until');
        expect(getResult().movementResult.scheduleDescription).toContain('Mon & Thu');
        expect(getResult().movementResult.scheduleDescription).not.toContain('Tue');
    });

    it('renders a meter-only canonical V2 generation', async () => {
        segmentData = {
            status: 'active',
            protocolVersion: 2,
            activeRuleSetVersion: 'curbrules2_meter',
        };
        streetRuleRows = [{
            id: 'meter',
            data: {
                type: 'meter',
                source: 'park_nyc',
                protocolVersion: 2,
                ruleSetVersion: 'curbrules2_meter',
                supersededAt: null,
                schedules: [{ side: 'West', days: ['Mon', 'Sat'], startTime: '09:00', endTime: '19:00' }],
                meterTerms: { maxStayMinutes: 120, rateDisplay: '$3.50/hour' },
            },
        }];

        const { renderer, getResult } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Metered parking');
        expect(text).toContain('$3.50/hour');
        expect(text).not.toContain('ParQueen could not verify the curb and parking rules here.');
        expect(getResult().cleaningAvailable).toBe(false);
    });

    it('omits implementation and review metadata from normal consumer output', async () => {
        streetRuleRows = [{
            id: 'rule1',
            data: { ...MELVILLE_RULE, lastSourceSync: '2026-08-29' },
        }];
        const { renderer } = await renderCard({ confirmedParkingSide: 'West' });
        const text = renderedText(renderer);
        expect(text).not.toMatch(/needs review|provider|source:|data updated|cleaning schedules?|you confirmed|confidence/i);
    });

    it('never renders source or freshness metadata in the consumer card', async () => {
        streetRuleRows = [{ id: 'rule1', data: { ...MELVILLE_RULE, lastSourceSync: '2026-08-29' } }];
        const withMetadata = await renderCard();
        expect(renderedText(withMetadata.renderer)).not.toMatch(/Source:|Data updated:/);

        streetRuleRows = [{ id: 'rule1', data: { ...MELVILLE_RULE, lastSourceSync: null } }];
        const withoutFreshness = await renderCard();
        expect(renderedText(withoutFreshness.renderer)).not.toMatch(/Source:|Data updated:/);

        streetRuleRows = [{ id: 'rule1', data: { ...MELVILLE_RULE, lastSourceSync: '2026-13-01' } }];
        const withInvalidFreshness = await renderCard();
        expect(renderedText(withInvalidFreshness.renderer)).not.toMatch(/Source:|Data updated:/);
    });

    it('still renders the existing Street Intelligence card for NYC Open Data without infrastructure language', async () => {
        segmentData = {
            status: 'active',
            source: 'nyc_open_data',
            needsReview: false,
            confidenceScore: 1,
            provenance: { provider: 'nyc_open_data' },
            blockFaceEvidence: { blockDecisive: true, sideResolved: true, parseComplete: true },
        };
        streetRuleRows = [{
            id: 'nyc_open_data_v1',
            data: { ...MELVILLE_RULE, source: 'nyc_open_data', lastSourceSync: '2026-08-29' },
        }];
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Safe Until');
        expect(text).not.toContain('Parking info available');
        expect(text).not.toContain('NYC Open Data fallback');
        expect(text).not.toMatch(/Curb resolver|BFI|blockface|cohort|shadow|CSCL/i);
    });

    it('A. shows cleaning and matched meter independently of SAFE UNTIL', async () => {
        streetRuleRows = [
            { id: 'rule1', data: MELVILLE_RULE },
            {
                id: 'park_nyc_v1',
                data: {
                    type: 'meter',
                    source: 'park_nyc',
                    schedules: [{ side: 'West', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], startTime: '09:00', endTime: '19:00' }],
                    meterTerms: { maxStayMinutes: 120, rateDisplay: '$3.50/hour' },
                },
            },
        ];
        const { renderer, getResult } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Safe Until');
        expect(text).toContain('Street cleaning');
        expect(text).toContain('Metered parking');
        expect(text).toContain('$3.50/hour');
        expect(text).toContain('2 hr maximum');
        expect(getResult().movementResult.scheduleDescription).toContain('Mon & Thu');
        expect(getResult().movementResult.scheduleDescription).not.toContain('9');
        expect(getResult().cleaningAvailable).toBe(true);
        expect(getResult().nextCleaningAt).toBeInstanceOf(Date);
    });

    it('C. meter-only does not render the generic unavailable card', async () => {
        streetRuleRows = [{
            id: 'park_nyc_v1',
            data: {
                type: 'meter',
                source: 'park_nyc',
                schedules: [{ side: 'West', days: ['Mon', 'Sat'], startTime: '09:00', endTime: '19:00' }],
            },
        }];
        segmentData = {
            status: 'active',
            source: 'park_nyc',
            confidenceScore: 0.95,
            provenance: { provider: 'park_nyc' },
        };
        const { renderer, getResult } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Metered parking');
        expect(text).toContain('Street-cleaning schedule unavailable. Always check posted signs.');
        expect(text).toContain('Curb verified');
        expect(text).not.toContain('ParQueen could not verify the curb and parking rules here.');
        expect(text).not.toContain('Safe Until');
        expect(getResult().movementResult.scheduleDescription).toBeNull();
        expect(getResult().cleaningAvailable).toBe(false);
        expect(getResult().nextCleaningAt).toBeNull();
    });

    it('B. cleaning-only omits the meter section', async () => {
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Street cleaning');
        expect(text).not.toContain('Metered parking');
        expect(text).not.toContain('No meter');
    });

    it('an active cleaning window does not promise a future cleaning alert', async () => {
        vi.setSystemTime(new Date('2026-08-24T09:00:00-04:00'));
        const { getResult } = await renderCard();
        expect(getResult().movementResult.activeNow).toBe(true);
        expect(getResult().cleaningAvailable).toBe(false);
        expect(getResult().nextCleaningAt).toBeNull();
    });

    it('T. prohibition-only card shows No Parking Anytime without inventing a clock', async () => {
        streetRuleRows = [{
            id: 'dot_restrictions_v1',
            data: {
                type: 'curbRestrictionSet',
                source: 'nyc_open_data',
                restrictionSchemaVersion: 1,
                schedules: [{ side: 'West', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], anytime: true, type: 'noParking' }],
            },
        }];
        segmentData = {
            status: 'active',
            source: 'nyc_open_data',
            confidenceScore: 0.95,
            provenance: { provider: 'nyc_open_data' },
            blockFaceEvidence: { blockDecisive: true, sideResolved: true, parseComplete: true },
        };
        const { renderer, getResult } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Parking restricted');
        expect(text).toContain('No Parking');
        expect(text).toContain('Anytime');
        expect(text).not.toContain('Safe Until');
        expect(getResult().movementResult.anytime).toBe(true);
        expect(getResult().movementResult.safeUntil).toBeNull();
        expect(getResult().cleaningAvailable).toBe(false);
    });

    it('L. active No Standing shows restricted now instead of a future Safe Until', async () => {
        vi.setSystemTime(new Date('2026-08-24T16:30:00-04:00'));
        streetRuleRows = [{
            id: 'dot_restrictions_v1',
            data: {
                type: 'curbRestrictionSet',
                source: 'nyc_open_data',
                restrictionSchemaVersion: 1,
                schedules: [{
                    side: 'West', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
                    startTime: '16:00', endTime: '19:00', type: 'noStanding',
                }],
            },
        }];
        segmentData = {
            status: 'active',
            source: 'nyc_open_data',
            confidenceScore: 0.95,
            provenance: { provider: 'nyc_open_data' },
            blockFaceEvidence: { blockDecisive: true, sideResolved: true, parseComplete: true },
        };
        const { renderer, getResult } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Parking restricted now');
        expect(text).toContain('No Standing');
        expect(text).not.toContain('Safe Until');
        expect(getResult().movementResult.activeNow).toBe(true);
        expect(getResult().movementResult.restrictionKind).toBe('noStanding');
        expect(getResult().cleaningAvailable).toBe(false);
    });

    it('keeps a verified curb visible while parking rules are still loading', async () => {
        holdReads = true;
        const { renderer } = await renderCard({ parkingSide: 'Northeast' });
        const text = renderedText(renderer);
        expect(text).toContain('Curb verified');
        expect(text).not.toContain('Northeast side');
        expect(text).toContain('Checking parking information');
        expect(text).not.toContain('ParQueen could not verify the curb and parking rules here.');
        holdReads = false;
        await act(async () => { releaseReads.splice(0).forEach(release => release()); });
    });

    it('keeps an unverified curb on the unsupported message', async () => {
        segmentExists = false;
        const { renderer } = await renderCard({ sideConfidence: 'unknown' });
        expect(renderedText(renderer)).toBe('ParQueen could not verify the curb and parking rules here.');
    });

    it('shows a previously saved verified curb with its confirmed schedule', async () => {
        const { renderer } = await renderCard({ parkingSide: 'West', sideConfidence: 'high' });
        const text = renderedText(renderer);
        expect(text).toContain('Curb verified');
        expect(text).not.toContain('West side');
        expect(text).toContain('Safe Until');
        expect(text).not.toContain('Parking information unavailable');
    });
});


describe('StreetIntelligenceCard — A1 response-provided rules', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-27T07:00:00-04:00')); // Thu 7 AM NYC, before the Mon/Thu 8:30–10 AM window
    });
    afterEach(() => vi.useRealTimers());

    it('renders schedules from the callable payload when Firestore has no segment', async () => {
        segmentExists = false;
        streetRuleRows = [];
        const { renderer } = await renderCard({
            parkingSide: 'West',
            sideConfidence: 'high',
            resolvedPublicRules: [MELVILLE_RULE],
        });
        const text = renderedText(renderer);
        expect(text).toContain('Safe Until');
        expect(text).not.toContain('Parking information unavailable');
    });

    it('says meter information is unavailable when the meter lookup did not return a rate', async () => {
        segmentExists = false;
        streetRuleRows = [];
        const { renderer } = await renderCard({
            parkingSide: 'West',
            sideConfidence: 'high',
            resolvedPublicRules: [MELVILLE_RULE],
            meterAvailability: 'unavailable',
        });
        const text = renderedText(renderer);
        expect(text).toContain('Safe Until');
        expect(text).toContain('Meter information unavailable');
    });

    it('shows a verified diagonal curb with its official cleaning schedule', async () => {
        segmentExists = false;
        streetRuleRows = [];
        const batteryRule = {
            ...MELVILLE_RULE,
            schedules: [{ side: 'Northwest', days: ['Mon', 'Thu'], startTime: '09:00', endTime: '10:30' }],
        };
        const { renderer } = await renderCard({
            parkingSide: 'Northwest',
            streetName: 'BATTERY PLACE',
            sideConfidence: 'high',
            resolvedPublicRules: [batteryRule],
            meterAvailability: 'unavailable',
        });
        const text = renderedText(renderer);
        expect(text).toContain('BATTERY PLACE · Northwest');
        expect(text).toContain('Curb verified');
        expect(text).toContain('Street cleaning');
        expect(text).toContain('Mon & Thu · 9 AM–10:30 AM');
        expect(text).toContain('Meter information unavailable');
        expect(text).not.toContain('could not distinguish the two curbs');
    });

    it('degrades to unknown instead of inventing a schedule when neither payload nor Firestore has rules', async () => {
        segmentExists = false;
        streetRuleRows = [];
        const { renderer } = await renderCard({
            parkingSide: 'West',
            sideConfidence: 'high',
        });
        const text = renderedText(renderer);
        expect(text).not.toContain('Safe Until');
    });
});

describe('SI-01 parser-to-card overnight regression', () => {
    afterEach(() => vi.useRealTimers());

    it.each(['2026-12-07T23:00:00-05:00', '2026-12-08T01:00:00-05:00'])('never shows green Safe Until at %s', async instant => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(instant));
        suspensionRows = [];
        const { createRequire } = await import('node:module');
        const require = createRequire(import.meta.url);
        const { loadCanonicalRules } = require('../../functions/curbIntelligence/canonicalRuleSources');
        const { buildHighConfidenceResponse } = require('../../functions/curbIntelligence/canonicalCurbPublicResponse');
        const { parseCanonicalCurbResponse } = await import('../../utils/canonicalCurbClient');
        const identity = {
            schemaVersion: 2, jurisdiction: 'NYC', officialBlockFaceId: '1000000001', csclSide: 'LEFT',
            names: { borough: 'Bronx', onStreet: 'TEST PLACE', fromStreet: 'TEST ROAD', toStreet: 'TEST AVENUE' },
            side: { cardinal: 'North' },
        };
        const { sources, selected } = await loadCanonicalRules(identity, {
            dotSource: { query: async () => ({ rows: [{
                record_type: 'Current', sign_design_voided_on_date: null, borough: 'Bronx',
                on_street: 'TEST PLACE', from_street: 'TEST ROAD', to_street: 'TEST AVENUE',
                side_of_street: 'N', order_number: 'P-100', sign_code: 'PS-1',
                sign_description: 'NO STANDING MON 10PM-6AM <->',
            }], completeness: { state: 'COMPLETE' } }) },
            blockfaceResolver: { resolve: async () => ({ ok: true, returnCode: '00', officialBlockFaceId: identity.officialBlockFaceId }) },
            parkNycLookup: async () => ({ state: 'unavailable' }),
        });
        const response = parseCanonicalCurbResponse(buildHighConfidenceResponse({
            segmentId: 'curb2_' + 'a'.repeat(32), streetName: 'TEST PLACE', sideLabel: 'North',
        }, { ...selected, sources }, { includeExtended: true, dotComplete: sources.dot.state === 'complete' }));
        if (response.status !== 'high_confidence') throw new Error('Expected verified curb response');
        expect(response.regulationStatus).toBe('verified');
        const { renderer, getResult } = await renderCard({
            segmentId: response.segmentId, streetName: response.streetName, parkingSide: 'North',
            resolvedPublicRules: response.publicRules, resolvedRegulationStatus: response.regulationStatus,
        });
        expect(getResult().movementResult.activeNow).toBe(true);
        expect(renderedText(renderer)).toContain('Parking restricted now');
        expect(renderedText(renderer)).not.toContain('Safe Until');
        expect(renderer.root.findAll(node => typeof node.props.className === 'string'
            && node.props.className.split(' ').includes('pq-mycar-intel--safe'))).toHaveLength(0);
        await act(async () => renderer.unmount());
    });
});


describe('SI-01 unavailable DST guidance and previous-day suspensions', () => {
    afterEach(() => vi.useRealTimers());
    it('shows unavailable guidance for an ambiguous overnight end', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-11-01T00:30:00-04:00'));
        suspensionRows = [];
        const { renderer } = await renderCard({
            resolvedRegulationStatus: 'verified',
            resolvedPublicRules: [{ ...MELVILLE_RULE, schedules: [
                { type: 'streetCleaning', side: 'West', days: ['Sat'], startTime: '22:00', endTime: '01:30' },
            ] }],
        });
        expect(renderedText(renderer)).toContain('Parking information unavailable');
        expect(renderer.root.findAll(node => typeof node.props.className === 'string'
            && node.props.className.split(' ').includes('pq-mycar-intel--safe'))).toHaveLength(0);
        await act(async () => renderer.unmount());
    });

    it('fetches and applies yesterday suspension to the carried-over cleaning window', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-08T01:00:00-05:00'));
        suspensionRows = [{ id: 'yesterday', data: { date: '2026-12-07', affectsTypes: ['streetCleaning'], status: 'active' } }];
        const { renderer, getResult } = await renderCard({
            resolvedRegulationStatus: 'verified',
            resolvedPublicRules: [{ ...MELVILLE_RULE, schedules: [
                { side: 'West', days: ['Mon'], startTime: '22:00', endTime: '06:00' },
            ] }],
        });
        expect(getResult().movementResult.activeNow).toBe(false);
        expect(getResult().movementResult.safeUntil.toISOString()).toBe('2026-12-15T03:00:00.000Z');
        await act(async () => renderer.unmount());
    });
});

describe('T922 NYC display', () => {
    afterEach(() => vi.useRealTimers());
    const cases = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo'].flatMap(tz => [
        [tz, '2026-12-07T21:59:00-05:00', 'Mon, Dec 7 at 10:00 PM'],
        [tz, '2026-12-07T23:00:00-05:00', 'Until 6:00 AM'],
    ]);
    it.each(cases)('uses NYC time on a %s device at %s', async (tz, instant, expected) => {
        const previousTZ = process.env.TZ;
        process.env.TZ = tz;
        vi.useFakeTimers();
        vi.setSystemTime(new Date(instant));
        suspensionRows = [];
        try {
            const { renderer } = await renderCard({
                resolvedRegulationStatus: 'verified',
                resolvedPublicRules: [{ ...MELVILLE_RULE, type: 'noStanding', schedules: [{
                    type: 'noStanding', side: 'West', days: ['Mon'], startTime: '22:00', endTime: '06:00',
                }] }],
            });
            expect(renderedText(renderer)).toContain(expected);
            await act(async () => renderer.unmount());
        } finally {
            if (previousTZ === undefined) delete process.env.TZ;
            else process.env.TZ = previousTZ;
        }
    });

    it('shows the latest active restriction end even when the stricter rule ends sooner', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-08T01:00:00-05:00'));
        suspensionRows = [];
        const { renderer } = await renderCard({
            resolvedRegulationStatus: 'verified',
            resolvedPublicRules: [
                { ...MELVILLE_RULE, type: 'noStanding', schedules: [{ type: 'noStanding', side: 'West', days: ['Tue'], startTime: '00:00', endTime: '08:00' }] },
                { ...MELVILLE_RULE, type: 'noStopping', schedules: [{ type: 'noStopping', side: 'West', days: ['Mon'], startTime: '22:00', endTime: '06:00' }] },
            ],
        });
        expect(renderedText(renderer)).toContain('Parking restricted now');
        expect(renderedText(renderer)).toContain('Until 8:00 AM');
        expect(renderedText(renderer)).not.toContain('Until 6:00 AM');
        await act(async () => renderer.unmount());
    });
});
