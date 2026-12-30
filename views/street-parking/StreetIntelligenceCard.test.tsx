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
let suspensionFailure = false;
let deferredSuspensions: Promise<any> | null = null;
const nativeResumes = vi.hoisted(() => new Set<() => void>());
vi.mock('../../utils/savedSpotLifecycle', () => ({ addNativeResumeListener: (listener: () => void) => {
    nativeResumes.add(listener);
    return () => nativeResumes.delete(listener);
} }));
let segmentExists = true;
let holdReads = false;
let releaseReads: Array<() => void> = [];
let segmentData: any = { status: 'active' };
let streetRuleRows: { id: string; data: any }[] = [];
interface SuspensionsQueryCall { constraints: any[] }
let suspensionsQueryCalls: SuspensionsQueryCall[] = [];
const ruleAcquisitionReads: string[] = [];

vi.mock('firebase/firestore', () => ({
    collection: (_db: any, ...path: string[]) => ({ __col: path }),
    doc: (_db: any, ...path: string[]) => ({ __doc: path }),
    query: (base: any, ...constraints: any[]) => ({ ...base, __constraints: constraints }),
    where: (field: string, op: string, value: any) => ({ __kind: 'where', field, op, value }),
    orderBy: (field: string, dir?: string) => ({ __kind: 'orderBy', field, dir }),
    getDoc: (ref: any) => {
        ruleAcquisitionReads.push('document');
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
            if (suspensionFailure) return Promise.reject(new Error('test unavailable'));
            if (deferredSuspensions) return deferredSuspensions;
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
            ruleAcquisitionReads.push('rules');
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

    it('R6 shows a standalone authoritative two-hour maximum and its posted window without clearance', async () => {
        streetRuleRows = [{ id: 'limit', data: { type: 'timeLimited', source: 'admin', maxStayMinutes: 120,
            schedules: [{ side: 'West', days: ['Mon'], startTime: '09:00', endTime: '19:00' }] } }];
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('2 hr max');
        expect(text).toContain('9 AM');
        expect(text).not.toContain('Safe Until');
        expect(renderer.root.findAll(n => typeof n.props.className === 'string' && n.props.className.includes('pq-mycar-intel--safe'))).toHaveLength(0);
    });

    it.each([false, true])('preserves partial DTO/cache terms through saved-session normalization and reminder selection (cache=%s)', async cacheHit => {
        vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-07T08:00:00-05:00'));
        const { createRequire } = await import('node:module');
        const { buildHighConfidenceResponse } = createRequire(import.meta.url)('../../functions/curbIntelligence/canonicalCurbPublicResponse');
        const { parseCanonicalCurbResponse } = await import('../../utils/canonicalCurbClient');
        const { savedSpotFieldsFromCanonicalResponse } = await import('../../utils/curbSelectionSession');
        const { readSavedSpot, SAVED_SPOT_KEY } = await import('../../utils/savedSpot');
        const rules = [
            { ...MELVILLE_RULE, category: 'cleaning' },
            { category: 'restriction', type: 'noStanding', source: 'nyc_open_data',
                schedules: [{ side: 'West', days: ['Mon'], startTime: '07:00', endTime: '09:00' }] },
            { category: 'timeLimit', type: 'timeLimited', source: 'nyc_open_data', maxStayMinutes: 120,
                schedules: [{ side: 'West', days: ['Mon'], startTime: '09:00', endTime: '19:00' }] },
        ];
        const regulationCoverage = { cleaning: 'verified', restrictions: 'incomplete', timeLimits: 'verified', meters: 'unknown' };
        const response = parseCanonicalCurbResponse(buildHighConfidenceResponse({
            segmentId: 'curb2_' + 'a'.repeat(32), streetName: 'TEST PLACE', sideLabel: 'West',
        }, cacheHit ? rules : { rules, regulationCoverage }, { includeExtended: true, cacheHit, regulationCoverage }));
        const fields = savedSpotFieldsFromCanonicalResponse(response);
        localStorage.setItem(SAVED_SPOT_KEY, JSON.stringify({ ...fields, ownerUid: 'test-owner',
            lat: 40.7, lng: -74, savedAt: Date.now(), sessionId: 'test-session' }));
        const spot = readSavedSpot(Date.now(), 'test-owner')!;
        expect(spot.publicRules?.find(rule => rule.type === 'timeLimited')?.maxStayMinutes).toBe(120);
        const { renderer, getResult } = await renderCard({ segmentId: spot.segmentId!, streetName: spot.segmentStreetName!,
            parkingSide: spot.parkingSide!, resolvedPublicRules: spot.publicRules, resolvedRegulationStatus: spot.regulationStatus });
        expect(renderedText(renderer)).toContain('2 hr maximum');
        expect(renderedText(renderer)).toContain('7 PM');
        expect(renderedText(renderer)).toContain('Parking restricted now');
        expect(renderedText(renderer)).not.toContain('Safe Until');
        expect(getResult().cleaningAvailable).toBe(true);
        expect(getResult().nextCleaningAt).toEqual(new Date('2026-12-07T08:30:00-05:00'));
        await act(async () => renderer.unmount());
        localStorage.removeItem(SAVED_SPOT_KEY);
    });

    it('credits OpenStreetMap where its data found the block', async () => {
        const { renderer } = await renderCard();
        const credit = renderer.root.findAll(node => node.type === 'a' && node.props.href === 'https://www.openstreetmap.org/copyright');
        expect(credit).toHaveLength(1);
    });

    it('R5 legacy metadata never establishes complete parking coverage', async () => {
        const { renderer } = await renderCard();
        expect(renderedText(renderer)).not.toContain('Safe Until');
    });

    it.each([undefined, 0, -120, 1.5, '120', NaN])('R6 treats invalid duration %s conservatively while showing the posted window', async maxStayMinutes => {
        streetRuleRows = [{ id: 'limit', data: { type: 'timeLimited', source: 'admin', maxStayMinutes,
            schedules: [{ side: 'West', days: ['Mon'], startTime: '09:00', endTime: '19:00' }] } }];
        const { renderer } = await renderCard();
        expect(renderedText(renderer)).toContain('Maximum stay not verified');
        expect(renderedText(renderer)).toContain('9 AM');
        expect(renderedText(renderer)).not.toContain('Safe Until');
    });

    it('R5/R6 keeps active prohibitions ahead of uncertainty and preserves combined details', async () => {
        vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-07T09:00:00-05:00'));
        const rules = [MELVILLE_RULE, { type: 'timeLimited', source: 'nyc_open_data', maxStayMinutes: 120,
            schedules: [{ side: 'West', days: ['Mon'], startTime: '09:00', endTime: '19:00' }] },
        { type: 'meter', source: 'park_nyc', meterTerms: { maxStayMinutes: 120, rateDisplay: '$3.50/hour' },
            schedules: [{ side: 'West', days: ['Mon'], startTime: '09:00', endTime: '19:00' }] }];
        const { renderer, getResult } = await renderCard({ resolvedPublicRules: rules, resolvedRegulationStatus: 'partial' });
        const text = renderedText(renderer);
        expect(getResult().movementResult.activeNow).toBe(true);
        expect(text).toContain('Street cleaning');
        expect(text).toContain('2 hr maximum');
        expect(text).toContain('$3.50/hour');
        expect(text).toContain('9 AM');
        expect(text).toContain('7 PM');
        expect(text).not.toContain('Safe Until');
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
        expect(text).toContain('Curb identified');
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
        expect(text).toContain('Curb identified');
        expect(text).toContain('Parking information unavailable');
        expect(text).not.toContain('ParQueen could not verify the curb and parking rules here.');
        expect(text).not.toContain('Parking info available');
        expect(text).not.toContain('ParQueen Verified');
    });

    it('needs_review fails closed with calm consumer copy and no review terminology', async () => {
        segmentData = { ...SUPPORTED_ADMIN_SEGMENT, status: 'needs_review' };
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Curb identified');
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
        expect(text).toContain('Curb identified');
        expect(text).toContain('Parking information unavailable');
        expect(text).not.toContain('ParQueen could not verify the curb and parking rules here.');
        expect(text).not.toMatch(/NYC Open Data|provider|source|review/i);
    });

    it('answers a supported result declaratively, without defensive copy', async () => {
        const { renderer } = await renderCard();
        const text = renderedText(renderer);
        expect(text).toContain('Next posted restriction');
        expect(text).not.toContain('Safe Until');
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
        expect(renderedText(renderer)).toContain('Next posted restriction');
        expect(renderedText(renderer)).not.toContain('Safe Until');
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
        expect(text).toContain('Next posted restriction');
        expect(text).not.toContain('Safe Until');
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
        expect(text).toContain('Next posted restriction');
        expect(text).not.toContain('Safe Until');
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
        expect(text).toContain('Curb identified');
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
        expect(text).toContain('Curb identified');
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
        expect(text).toContain('Curb identified');
        expect(text).not.toContain('West side');
        expect(text).toContain('Next posted restriction');
        expect(text).not.toContain('Safe Until');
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
        expect(text).toContain('Next posted restriction');
        expect(text).not.toContain('Safe Until');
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
        expect(text).toContain('Next posted restriction');
        expect(text).not.toContain('Safe Until');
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
        expect(text).toContain('Curb identified');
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
        expect(response.regulationStatus).toBe('partial'); // Meter coverage is unknown; the prohibition remains authoritative.
        expect(response.publicRules).toHaveLength(1);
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

describe('T923 mounted guidance lifecycle', () => {
    let originalWindow: typeof window;
    let originalDocument: typeof document;
    let events: EventTarget;
    let docEvents: EventTarget;
    const views: TestRenderer.ReactTestRenderer[] = [];
    const nightRules = [{ ...MELVILLE_RULE, type: 'noStanding', schedules: [
        { type: 'noStanding', side: 'West', days: ['Mon'], startTime: '22:00', endTime: '06:00' },
    ] }];
    const props = { resolvedRegulationStatus: 'verified' as const, resolvedPublicRules: nightRules };
    const flush = async (fn: () => void = () => {}) => {
        await act(async () => { fn(); await Promise.resolve(); await Promise.resolve(); });
    };
    const mount = async (overrides = {}) => {
        const view = await renderCard({ ...props, ...overrides });
        views.push(view.renderer);
        return view;
    };
    beforeEach(() => {
        nativeResumes.clear();
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-07T21:59:00-05:00'));
        suspensionRows = [];
        suspensionsQueryCalls = [];
        suspensionFailure = false;
        deferredSuspensions = null;
        originalWindow = globalThis.window;
        originalDocument = globalThis.document;
        events = new EventTarget();
        docEvents = new EventTarget();
        Object.assign(events, { location: { search: '' } });
        Object.assign(docEvents, { visibilityState: 'visible' });
        (globalThis as any).window = events;
        (globalThis as any).document = docEvents;
    });
    afterEach(async () => {
        for (const renderer of views.splice(0)) await act(async () => renderer.unmount());
        (globalThis as any).window = originalWindow;
        (globalThis as any).document = originalDocument;
        suspensionFailure = false;
        deferredSuspensions = null;
        vi.useRealTimers();
    });

    const meterProps = (side = 'West') => ({ resolvedPublicRules: [{ ...MELVILLE_RULE, type: 'meter',
        schedules: [{ side, days: ['Mon'], startTime: '22:00', endTime: '06:00' }] }] });

    it('T936E mounted adjoining meters distinguish Wednesday end from Tuesday morning', async () => {
        vi.setSystemTime(new Date('2026-12-08T02:00:00-05:00'));
        const rule = meterProps().resolvedPublicRules[0];
        const view = await mount({ resolvedPublicRules: [{ ...rule, schedules: [...rule.schedules,
            { side: 'West', days: ['Tue'], startTime: '06:00', endTime: '20:00' },
            { side: 'West', days: ['Tue'], startTime: '20:00', endTime: '06:00' },
        ] }] });
        expect(renderedText(view.renderer)).toContain('Meter active · until Wed, Dec 9 at 6 AM');
        const reads = suspensionsQueryCalls.length;
        await act(async () => { await vi.advanceTimersByTimeAsync(4 * 3600000); });
        expect(renderedText(view.renderer)).toContain('Meter active · until Wed, Dec 9 at 6 AM');
        expect(suspensionsQueryCalls).toHaveLength(reads);
    });

    it.each(['response', 'saved', 'firestore'])('T936E malformed meter weekdays survive the actual %s path without breaking valid clocks', async path => {
        const rule = meterProps().resolvedPublicRules[0];
        const invalid = { side: 'West', days: path === 'response' ? undefined : path === 'saved' ? null : 42,
            startTime: '21:59', endTime: '23:00' };
        const rules = [{ ...rule, schedules: [...rule.schedules, invalid] }];
        let overrides: Record<string, unknown>;
        if (path === 'response') {
            const { parseCanonicalCurbResponse } = await import('../../utils/canonicalCurbClient');
            const response = parseCanonicalCurbResponse({ protocolVersion: 2, responseVersion: 1, status: 'high_confidence',
                segmentId: 'curb2_' + 'a'.repeat(32), streetName: 'TEST PLACE', sideLabel: 'West',
                ruleSummary: { cleaningAvailable: false, meterAvailability: 'shown' }, identityConfidence: 'high',
                regulationStatus: 'verified', regulationCompleteness: 'complete', regulationAvailability: 'available',
                publicRules: [{ type: 'meter', source: 'admin', schedules: rules[0].schedules }] });
            expect(response.status).toBe('high_confidence');
            overrides = { resolvedPublicRules: response.status === 'high_confidence' ? response.publicRules : [] };
        } else if (path === 'saved') {
            const { readSavedSpot, SAVED_SPOT_KEY } = await import('../../utils/savedSpot');
            localStorage.setItem(SAVED_SPOT_KEY, JSON.stringify({ ownerUid: 'test-owner', sessionId: 'meter-session',
                lat: 40.7, lng: -74, savedAt: Date.now(), parkingSide: 'West', publicRules: rules, regulationStatus: 'verified' }));
            const spot = readSavedSpot(Date.now(), 'test-owner')!;
            expect(spot.publicRules?.[0].schedules?.[1].days).toBeNull();
            overrides = { resolvedPublicRules: spot.publicRules, resolvedRegulationStatus: spot.regulationStatus };
            localStorage.removeItem(SAVED_SPOT_KEY);
        } else {
            segmentExists = true; segmentData = SUPPORTED_ADMIN_SEGMENT;
            streetRuleRows = rules.map((data, index) => ({ id: `meter_${index}`, data }));
            overrides = { resolvedPublicRules: null, resolvedRegulationStatus: null };
        }
        const view = await mount(overrides);
        const reads = { suspensions: suspensionsQueryCalls.length, acquisition: ruleAcquisitionReads.length };
        const timers = vi.getTimerCount(), listeners = nativeResumes.size;
        expect(renderedText(view.renderer)).toContain('Metered parking');
        expect(renderedText(view.renderer)).not.toContain('Meter not active right now');
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(renderedText(view.renderer)).toContain('Meter active');
        expect(renderedText(view.renderer)).not.toContain('Meter active · until');
        await act(async () => { await vi.advanceTimersByTimeAsync(8 * 3600000); });
        expect(renderedText(view.renderer)).toContain('Metered parking');
        for (const event of ['focus', 'visibility', 'native']) {
            await flush(() => {
                Object.assign(docEvents, { visibilityState: 'hidden' }); docEvents.dispatchEvent(new Event('visibilitychange'));
                vi.setSystemTime(new Date('2026-12-08T02:00:00-05:00'));
                Object.assign(docEvents, { visibilityState: 'visible' });
                if (event === 'focus') events.dispatchEvent(new Event('focus'));
                else if (event === 'visibility') docEvents.dispatchEvent(new Event('visibilitychange'));
                else nativeResumes.forEach(listener => listener());
            });
            expect(renderedText(view.renderer)).toContain('Meter active');
        }
        expect(suspensionsQueryCalls).toHaveLength(reads.suspensions + 1); // NYC midnight only.
        expect(ruleAcquisitionReads).toHaveLength(reads.acquisition);
        expect(vi.getTimerCount()).toBe(timers);
        expect(nativeResumes.size).toBe(listeners);
    });

    it('R8 mounted meter crosses start, NYC midnight and end with existing refresh', async () => {
        const view = await mount(meterProps());
        expect(renderedText(view.renderer)).toContain('Meter not active right now');
        const reads = suspensionsQueryCalls.length;
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(renderedText(view.renderer)).toContain('Meter active · until 6 AM');
        expect(suspensionsQueryCalls).toHaveLength(reads);
        await act(async () => { await vi.advanceTimersByTimeAsync(2 * 3600000); });
        expect(renderedText(view.renderer)).toContain('Meter active · until 6 AM');
        expect(suspensionsQueryCalls).toHaveLength(reads + 1);
        await act(async () => { await vi.advanceTimersByTimeAsync(6 * 3600000); });
        expect(renderedText(view.renderer)).toContain('Meter not active right now');
        expect(suspensionsQueryCalls).toHaveLength(reads + 1);
        expect(view.getResult().movementResult.activeNow).toBe(false);
    });

    it('R8 unscoped meter boundaries update without adding a timer', async () => {
        const view = await mount(meterProps(''));
        expect(renderedText(view.renderer)).toContain('Meter not active right now');
        const timers = vi.getTimerCount();
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(renderedText(view.renderer)).toContain('Meter active · until 6 AM');
        expect(vi.getTimerCount()).toBe(timers);
    });

    it.each(['focus', 'visibility', 'native'])('R8 meter recovers after background through %s', async event => {
        const view = await mount(meterProps());
        await flush(() => { Object.assign(docEvents, { visibilityState: 'hidden' }); docEvents.dispatchEvent(new Event('visibilitychange')); });
        vi.setSystemTime(new Date('2026-12-08T02:00:00-05:00'));
        await flush(() => {
            Object.assign(docEvents, { visibilityState: 'visible' });
            if (event === 'focus') events.dispatchEvent(new Event('focus'));
            else if (event === 'visibility') docEvents.dispatchEvent(new Event('visibilitychange'));
            else nativeResumes.forEach(listener => listener());
        });
        expect(renderedText(view.renderer)).toContain('Meter active · until 6 AM');
        expect(suspensionsQueryCalls).toHaveLength(2);
    });

    it('R8 overlapping meters remain active as individual ends pass', async () => {
        vi.setSystemTime(new Date('2026-12-08T05:59:00-05:00'));
        const rules = meterProps().resolvedPublicRules;
        const view = await mount({ resolvedPublicRules: [{ ...rules[0], schedules: [
            ...rules[0].schedules, { side: 'West', days: ['Tue'], startTime: '00:00', endTime: '08:00' },
        ] }] });
        const reads = suspensionsQueryCalls.length;
        expect(renderedText(view.renderer)).toContain('Meter active · until 8 AM');
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(renderedText(view.renderer)).toContain('Meter active · until 8 AM');
        await act(async () => { await vi.advanceTimersByTimeAsync(2 * 3600000); });
        expect(renderedText(view.renderer)).toContain('Meter not active right now');
        expect(suspensionsQueryCalls).toHaveLength(reads);
    });

    it('original T922 reproduction crosses start and recovers on foreground', async () => {
        const view = await mount();
        expect(view.getResult().movementResult.activeNow).toBe(false);
        await act(async () => { await vi.advanceTimersByTimeAsync(120000); });
        const boundaryRecovered = view.getResult().movementResult.activeNow;
        await flush(() => {
            events.dispatchEvent(new Event('focus'));
            docEvents.dispatchEvent(new Event('visibilitychange'));
        });
        expect({ boundaryRecovered, foregroundRecovered: view.getResult().movementResult.activeNow })
            .toEqual({ boundaryRecovered: true, foregroundRecovered: true });
        expect(renderedText(view.renderer)).toContain('Parking restricted now');
    });

    it('crosses the exact start without refetching remote data', async () => {
        const view = await mount();
        const reads = suspensionsQueryCalls.length;
        await act(async () => { await vi.advanceTimersByTimeAsync(59999); });
        expect(view.getResult().movementResult.activeNow).toBe(false);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(view.getResult().movementResult.activeNow).toBe(true);
        expect(suspensionsQueryCalls).toHaveLength(reads);
    });

    it('refreshes NYC midnight coverage and remains restricted until the exact end', async () => {
        vi.setSystemTime(new Date('2026-12-07T23:59:00-05:00'));
        const view = await mount();
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(view.getResult().movementResult.activeNow).toBe(true);
        expect(suspensionsQueryCalls).toHaveLength(2);
        await act(async () => { await vi.advanceTimersByTimeAsync(6 * 3600000); });
        expect(view.getResult().movementResult.activeNow).toBe(false);
        expect(view.getResult().movementResult.safeUntil.toISOString()).toBe('2026-12-15T03:00:00.000Z');
        expect(suspensionsQueryCalls).toHaveLength(2);
    });

    it('recalculates severity at individual edges rather than only at the displayed final end', async () => {
        vi.setSystemTime(new Date('2026-12-08T05:59:00-05:00'));
        const view = await mount({ resolvedPublicRules: [
            { ...nightRules[0], type: 'noStopping', schedules: [{ ...nightRules[0].schedules[0], type: 'noStopping' }] },
            { ...nightRules[0], schedules: [{ type: 'noStanding', side: 'West', days: ['Tue'], startTime: '00:00', endTime: '08:00' }] },
        ] });
        expect(view.getResult().movementResult.restrictionKind).toBe('noStopping');
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(view.getResult().movementResult.restrictionKind).toBe('noStanding');
        expect(view.getResult().movementResult.activeNow).toBe(true);
        await act(async () => { await vi.advanceTimersByTimeAsync(2 * 3600000); });
        expect(view.getResult().movementResult.activeNow).toBe(false);
    });

    it.each(['focus', 'visibility', 'native', 'pageshow'])('recovers after backgrounding using %s', async event => {
        const view = await mount();
        await flush(() => {
            Object.assign(docEvents, { visibilityState: 'hidden' });
            docEvents.dispatchEvent(new Event('visibilitychange'));
        });
        vi.setSystemTime(new Date('2026-12-08T01:00:00-05:00'));
        await flush(() => {
            Object.assign(docEvents, { visibilityState: 'visible' });
            if (event === 'native') nativeResumes.forEach(listener => listener());
            else if (event === 'visibility') docEvents.dispatchEvent(new Event('visibilitychange'));
            else events.dispatchEvent(new Event(event));
        });
        expect(view.getResult().movementResult.activeNow).toBe(true);
        expect(renderedText(view.renderer)).not.toContain('Safe Until');
    });

    it('uses actual time after multiple missed boundaries', async () => {
        const view = await mount();
        vi.setSystemTime(new Date('2026-12-08T09:00:00-05:00'));
        await flush(() => events.dispatchEvent(new Event('focus')));
        expect(view.getResult().movementResult.activeNow).toBe(false);
        expect(view.getResult().movementResult.safeUntil.toISOString()).toBe('2026-12-15T03:00:00.000Z');
    });

    it('detects device clock changes without a foreground event', async () => {
        const view = await mount();
        vi.setSystemTime(new Date('2026-12-07T23:00:00-05:00'));
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(view.getResult().movementResult.activeNow).toBe(true);
        vi.setSystemTime(new Date('2026-12-07T21:00:00-05:00'));
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(view.getResult().movementResult.activeNow).toBe(false);
    });

    it('does not show stale green or stale parent results when suspension refresh fails', async () => {
        const view = await mount();
        suspensionFailure = true;
        vi.setSystemTime(new Date('2026-12-08T01:00:00-05:00'));
        await flush(() => events.dispatchEvent(new Event('focus')));
        expect(view.getResult().movementResult).toBeNull();
        expect(renderedText(view.renderer)).toContain('Parking information unavailable');
        expect(renderedText(view.renderer)).not.toContain('Safe Until');
        suspensionFailure = false;
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(view.getResult().movementResult.activeNow).toBe(true);
    });

    it('hides green while refreshing and deduplicates repeated foreground events', async () => {
        const view = await mount();
        let resolve!: (value: any) => void;
        deferredSuspensions = new Promise(done => { resolve = done; });
        vi.setSystemTime(new Date('2026-12-08T01:00:00-05:00'));
        await flush(() => {
            events.dispatchEvent(new Event('focus'));
            docEvents.dispatchEvent(new Event('visibilitychange'));
            nativeResumes.forEach(listener => listener());
        });
        expect(suspensionsQueryCalls).toHaveLength(2);
        expect(view.getResult().movementResult).toBeNull();
        expect(renderedText(view.renderer)).not.toContain('Safe Until');
        await flush(() => resolve({ docs: [] }));
        expect(view.getResult().movementResult.activeNow).toBe(true);
    });

    it('invalidates obsolete async results when curb and regulation identities change', async () => {
        let resolve!: (value: any) => void;
        deferredSuspensions = new Promise(done => { resolve = done; });
        const view = await mount();
        deferredSuspensions = null;
        let latest: any;
        await act(async () => view.renderer.update(<StreetIntelligenceCard
            {...props} segmentId="replacement" streetName="Replacement" parkingSide="West"
            sideConfidence="high" confirmedParkingSide={null} onConfirmSide={() => {}}
            resolvedRegulationStatus="unknown" onResult={result => { latest = result; }} />));
        expect(latest.movementResult).toBeNull();
        await flush(() => resolve({ docs: [] }));
        expect(latest.movementResult).toBeNull();
        expect(renderedText(view.renderer)).not.toContain('Safe Until');
    });

    it('discards an old session request even when the replacement has the same curb and rules', async () => {
        let resolve!: (value: any) => void;
        deferredSuspensions = new Promise(done => { resolve = done; });
        const view = await mount();
        deferredSuspensions = null;
        let latest: any;
        await act(async () => view.renderer.update(<StreetIntelligenceCard
            key="new-session" {...props} segmentId="seg1" streetName="Melville St" parkingSide="West"
            sideConfidence="high" confirmedParkingSide={null} onConfirmSide={() => {}}
            onResult={result => { latest = result; }} />));
        expect(latest.movementResult.activeNow).toBe(false);
        await flush(() => resolve({ docs: [] }));
        expect(view.getResult().movementResult).toBeNull();
        expect(latest.movementResult.activeNow).toBe(false);
    });

    it.each([
        ['2026-03-07T23:59:59-05:00', 5],
        ['2026-10-31T23:59:59-04:00', 7],
    ])('crosses midnight and the DST night correctly from %s', async (instant, hours) => {
        vi.setSystemTime(new Date(instant));
        const view = await mount({ resolvedPublicRules: [{
            ...nightRules[0], schedules: [{ ...nightRules[0].schedules[0], days: ['Sat'] }],
        }] });
        expect(view.getResult().movementResult.activeNow).toBe(true);
        await act(async () => { await vi.advanceTimersByTimeAsync(Number(hours) * 3600000 + 999); });
        expect(view.getResult().movementResult.activeNow).toBe(true);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(view.getResult().movementResult.activeNow).toBe(false);
    });

    it('recovers conservatively from initial remote acquisition failure', async () => {
        suspensionFailure = true;
        const view = await mount();
        expect(view.getResult().movementResult).toBeNull();
        suspensionFailure = false;
        await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
        expect(view.getResult().movementResult.activeNow).toBe(true);
    });
    it('cleans up timers and web/native listeners when unmounted', async () => {
        const removeWindow = vi.spyOn(events, 'removeEventListener');
        const removeDocument = vi.spyOn(docEvents, 'removeEventListener');
        const view = await mount();
        const nativeCount = nativeResumes.size;
        expect(nativeCount).toBe(1);
        const beforeTimers = vi.getTimerCount();
        await act(async () => view.renderer.unmount());
        views.splice(views.indexOf(view.renderer), 1);
        expect(vi.getTimerCount()).toBeLessThan(beforeTimers);
        expect(removeWindow).toHaveBeenCalledWith('focus', expect.any(Function));
        expect(removeWindow).toHaveBeenCalledWith('pageshow', expect.any(Function));
        expect(removeDocument).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
        expect(nativeResumes.size).toBe(nativeCount - 1);
    });
});
