import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// PQ447-02: discovery is server-authorized. The open-Ping query shape lives in
// functions/discoverPings.js and is tested there.
describe('useSpotData live Ping sources', () => {
    const source = readFileSync(new URL('./useSpotData.ts', import.meta.url), 'utf8');

    it('never queries open Pings itself', () => {
        expect(source).not.toContain('where("geohash"');
        expect(source).not.toContain("where('geohash'");
        expect(source).not.toContain("where('status', '==', 'available')");
        expect(source).toContain('createPingDiscoveryFeed');
    });

    it('queries spots only as a participant: own Pings and the claimed one', () => {
        expect(source).toContain("['finderId', where('status', 'in', ['available', 'interested'])]");
        expect(source).toContain("['interestedUserId', where('status', '==', 'interested')]");
        expect(source.match(/collection\(db, 'spots'\)/g)).toHaveLength(1);
        expect(source).toContain("query(collection(db, 'spots'), where(field, '==', userId), status)");
    });
});

// paidListings churn fix: searchCenter never affected the query itself, so
// every debounced map pan/zoom was needlessly tearing down and recreating
// an identical unfiltered listener. This proves the query is untouched and
// the dead dependency is gone, without coupling to exact formatting.
describe('useSpotData paidListings listener', () => {
    const source = readFileSync(
        new URL('./useSpotData.ts', import.meta.url),
        'utf8',
    );
    const effectStart = source.indexOf('Firestore paid listings listener');
    const effectEnd = source.indexOf('radiusFilteredItems', effectStart);
    const effect = source.slice(effectStart, effectEnd);

    it('keeps the listings query unfiltered and unchanged', () => {
        expect(effect).toMatch(/query\(\s*collection\(db,\s*"listings"\)\s*\)/);
    });

    it('does not depend on searchCenter, which map movement updates', () => {
        const depsMatch = effect.match(/\},\s*\[([^\]]*)\]\s*\);/);
        expect(depsMatch).not.toBeNull();
        const deps = depsMatch![1];
        expect(deps).not.toMatch(/\bsearchCenter\b/);
    });

    it('still depends on db, userId, and showPaid, which actually control the effect', () => {
        const depsMatch = effect.match(/\},\s*\[([^\]]*)\]\s*\);/);
        const deps = depsMatch![1];
        expect(deps).toMatch(/\bdb\b/);
        expect(deps).toMatch(/\buserId\b/);
        expect(deps).toMatch(/\bshowPaid\b/);
    });
});

describe('useSpotData region changes', () => {
    const source = readFileSync(new URL('./useSpotData.ts', import.meta.url), 'utf8');

    it('reacts to searchCenter and filterRadiusMiles (already debounced upstream), not raw map camera events', () => {
        const regionEffectStart = source.indexOf('feedRef.current?.setArea(');
        const regionEffectEnd = source.indexOf('}, [', regionEffectStart);
        const deps = source.slice(regionEffectEnd, source.indexOf(');', regionEffectEnd));
        expect(deps).toMatch(/\bsearchCenter\b/);
        expect(deps).toMatch(/\bfilterRadiusMiles\b/);
    });
});
