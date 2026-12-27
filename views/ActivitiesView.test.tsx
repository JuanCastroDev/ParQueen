import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi, beforeEach } from 'vitest';

// Plain Node environment — no DOM globals at all. i18n reads localStorage
// for the persisted language preference at MODULE LOAD time, so this must
// run before any import is evaluated (vi.hoisted runs before import hoisting).
vi.hoisted(() => {
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => { store.clear(); },
    };
});

// Parking History reads both collections a page at a time with cursors, so the
// whole history is never downloaded at once and "Load More" never re-reads rows
// already shown.
vi.mock('../firebase', () => ({ db: {} }));

const getDocsCalls: string[] = [];
const whereCalls: Array<{ field: string; op: string; value: any }> = [];
const cursorCalls: string[] = [];
let spotsDocs: Array<{ id: string; data: () => any }> = [];
let feedbackDocs: Array<{ id: string; data: () => any }> = [];
let spotRecords: Record<string, any> = {};
let failReads = false;

vi.mock('firebase/firestore', () => ({
    collection: (_db: any, name: string) => ({ __name: name }),
    doc: (_db: any, _name: string, id: string) => id,
    getDoc: async (id: string) => ({ exists: () => !!spotRecords[id], data: () => spotRecords[id] }),
    query: (base: any, ...clauses: any[]) => ({ ...base, clauses }),
    where: (field: string, op: string, value: any) => {
        whereCalls.push({ field, op, value });
        return { kind: 'where' };
    },
    orderBy: () => ({ kind: 'orderBy' }),
    startAfter: (snapshot: { id: string }) => ({ kind: 'startAfter', id: snapshot.id }),
    limit: (n: number) => ({ kind: 'limit', n }),
    getDocs: async (q: any) => {
        if (failReads) throw new Error('unavailable');
        getDocsCalls.push(q.__name);
        const all = q.__name === 'spots' ? spotsDocs : feedbackDocs;
        const after = q.clauses.find((c: any) => c.kind === 'startAfter');
        if (after) cursorCalls.push(after.id);
        const from = after ? all.findIndex(d => d.id === after.id) + 1 : 0;
        return { docs: all.slice(from, from + q.clauses.find((c: any) => c.kind === 'limit').n) };
    },
}));

import { ActivitiesView } from './ActivitiesView';

function spotDoc(id: string, ageMs: number) {
    return {
        id,
        data: () => ({
            finderId: 'me', status: 'available', address: `addr-${id}`,
            reportedAt: { toMillis: () => Date.now() - ageMs },
        }),
    };
}

async function settle() {
    await act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
}

async function renderAndLoad(user = { id: 'me' }) {
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
        renderer = TestRenderer.create(React.createElement(ActivitiesView, { user, onBack: () => { } }));
    });
    await settle();
    return renderer!;
}

async function tapLoadMore(renderer: TestRenderer.ReactTestRenderer) {
    const more = renderer.root.find(node => node.type === 'button' && node.props['data-activity-more'] !== undefined);
    await act(async () => { more.props.onClick(); });
    await settle();
}

const allText = (renderer: TestRenderer.ReactTestRenderer) => JSON.stringify(renderer.toJSON());

function itemAddresses(renderer: TestRenderer.ReactTestRenderer): string[] {
    // Hooked on the semantic marker, not the heading level: the level is an
    // accessibility decision that may change without changing this list.
    return renderer.root.findAll(node => node.props?.['data-activity-address'] !== undefined).map(n => n.props.children);
}

describe('ActivitiesView — avoids redundant re-fetch on Load More', () => {
    beforeEach(() => {
        getDocsCalls.length = 0;
        whereCalls.length = 0;
        cursorCalls.length = 0;
        spotRecords = {};
        failReads = false;
        // 25 finder spots (> PAGE_SIZE of 20), no feedback docs — enough to
        // require exactly one "Load More" tap.
        spotsDocs = Array.from({ length: 25 }, (_, i) => spotDoc(`s${i}`, i * 60_000));
        feedbackDocs = [];
    });

    it('reads one page first, then only what follows it', async () => {
        const renderer = await renderAndLoad();
        expect(getDocsCalls.filter(c => c === 'spots').length).toBe(1);
        expect(getDocsCalls.filter(c => c === 'spotFeedback').length).toBe(1);

        await tapLoadMore(renderer);

        expect(getDocsCalls.filter(c => c === 'spots').length).toBe(2);
        expect(cursorCalls).toEqual(['s19']);
        expect(getDocsCalls.filter(c => c === 'spotFeedback').length).toBe(1);
        act(() => renderer.unmount());
    });

    it('still filters by finderId == the current user (query predicate unchanged)', async () => {
        const renderer = await renderAndLoad({ id: 'me' });
        expect(whereCalls).toContainEqual({ field: 'finderId', op: '==', value: 'me' });
        expect(whereCalls).toContainEqual({ field: 'userId', op: '==', value: 'me' });
        act(() => renderer.unmount());
    });

    it('shows exactly PAGE_SIZE (20) items initially and reveals 20 more per Load More tap', async () => {
        const renderer = await renderAndLoad();
        expect(itemAddresses(renderer)).toHaveLength(20);

        await tapLoadMore(renderer);
        expect(itemAddresses(renderer)).toHaveLength(25); // only 5 remain, all revealed
        act(() => renderer.unmount());
    });

    it('preserves newest-first ordering across the Load More boundary, with no duplicate or dropped items', async () => {
        const renderer = await renderAndLoad();
        const firstPage = itemAddresses(renderer);
        await tapLoadMore(renderer);
        const fullList = itemAddresses(renderer);

        // Newest-first: index 0 must be the freshest spot (s0, age 0).
        expect(fullList[0]).toBe('addr-s0');
        expect(fullList[fullList.length - 1]).toBe('addr-s24');
        // Every item from the first page reappears at the same position.
        expect(fullList.slice(0, 20)).toEqual(firstPage);
        // No duplicates anywhere in the combined list.
        expect(new Set(fullList).size).toBe(fullList.length);
        act(() => renderer.unmount());
    });
});

describe('ActivitiesView — one row per interaction, Crowns only when confirmed', () => {
    const stamp = (ms: number) => ({ toMillis: () => ms });
    const feedback = (id: string, data: any) => ({ id, data: () => ({ userId: 'me', createdAt: stamp(5_000), address: `addr-${id}`, ...data }) });

    beforeEach(() => {
        spotsDocs = [];
        feedbackDocs = [];
        spotRecords = {};
        failReads = false;
    });

    it('shows the two success records of one handoff as a single +1 row', async () => {
        feedbackDocs = [
            feedback('s1_me_finder', { spotId: 's1', outcome: 'participant_success', role: 'finder' }),
            feedback('s1_me', { spotId: 's1', outcome: 'participant_success', role: 'claimer' }),
        ];
        spotRecords = { s1: { claimState: 'completed_success' } };
        const renderer = await renderAndLoad();
        expect(itemAddresses(renderer)).toHaveLength(1);
        expect(allText(renderer)).toContain('+1 Crown');
        act(() => renderer.unmount());
    });

    it('claims no Crown when the spot record does not confirm the handoff', async () => {
        feedbackDocs = [feedback('s1_me', { spotId: 's1', outcome: 'participant_success', role: 'claimer' })];
        const renderer = await renderAndLoad();
        expect(allText(renderer)).toContain('Parking completed');
        expect(allText(renderer)).not.toContain('Crown');
        act(() => renderer.unmount());
    });

    it('lists no expired Ping, marks an unconfirmed handoff, and gives +2 only for a confirmed one', async () => {
        const spot = (id: string, data: any) => ({ id, data: () => ({ address: `addr-${id}`, reportedAt: stamp(1_000), ...data }) });
        spotsDocs = [
            spot('gone', { status: 'available', expiresAt: stamp(2_000) }),
            spot('open', { status: 'occupied', claimState: 'unconfirmed' }),
            spot('done', { status: 'occupied', claimState: 'completed_success' }),
        ];
        const renderer = await renderAndLoad();
        expect(itemAddresses(renderer)).toEqual(['addr-open', 'addr-done']);
        expect(allText(renderer)).toContain('Handoff not confirmed');
        expect(allText(renderer)).toContain('+2 Crowns');
        act(() => renderer.unmount());
    });

    it('says the history did not load instead of claiming there is none, and retries', async () => {
        failReads = true;
        const renderer = await renderAndLoad();
        expect(allText(renderer)).toContain('Couldn’t load your history');
        expect(allText(renderer)).not.toContain('No parking history yet');

        failReads = false;
        spotsDocs = [spotDoc('s0', 1_000)];
        await act(async () => { renderer.root.find(n => n.type === 'button' && n.children.includes('Try again')).props.onClick(); });
        await settle();
        expect(itemAddresses(renderer)).toEqual(['addr-s0']);
        act(() => renderer.unmount());
    });
});
