import { describe, expect, it } from 'vitest';
import { placeLabels, planPingMarkers, type Box, type MarkerText } from './pingMarkerPlan';

const NOW = 10_000_000;
const text: MarkerText = {
  time: ms => `T${ms}`, availableNow: 'now', reservedUntil: t => `until ${t}`, reserved: 'reserved',
  pinStack: n => `${n} here`, pinAvailable: a => `${a} available`, pinUpcoming: (a, t) => `${a} at ${t}`,
  pinReserved: a => `${a} reserved`, unnamedSpot: 'spot',
};
const item = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'free', status: 'available', finderId: 'them', lat: 40.75, lng: -73.98, address: id,
  reportedAt: NOW - 60_000, expiresAt: NOW + 600_000, ...over,
}) as any;
const plan = (items: any[], over = {}) => planPingMarkers(items, { nowMs: NOW, viewerId: 'me', text, ...over });

describe('planPingMarkers', () => {
  it('stacks neighbours under the same key whatever order the feed uses', () => {
    const a = item('a', { reportedAt: NOW - 120_000 }), b = item('b');
    for (const input of [[a, b], [b, a]]) {
      const [spec, ...rest] = plan(input);
      expect(rest).toHaveLength(0);
      expect(spec.key).toBe('a');
      expect(spec.members).toHaveLength(2);
      expect(spec.ariaLabel).toBe('2 here');
    }
  });

  it('never hides the selected or the reserved Ping inside a stack', () => {
    const reserved = item('r', { status: 'interested', interestedUserId: 'me', interestExpiresAt: NOW + 5000 });
    const specs = plan([item('a'), item('s'), reserved, item('b')], { selectedId: 's' });
    const byKey = Object.fromEntries(specs.map(spec => [spec.key, spec]));
    expect(byKey.s.members).toHaveLength(1);
    expect(byKey.s.label).toEqual({ kind: 'selected', priority: -1, text: 's · now' });
    expect(byKey.r.label).toEqual({ kind: 'reserved', priority: -2, text: `until T${NOW + 5000}` });
    expect(byKey.r.ariaLabel).toBe('r reserved');
    expect(specs.find(spec => spec.members.length === 2)).toBeDefined();
  });

  it('labels upcoming Pings with their departure time and marks old available ones as aging', () => {
    const [later] = plan([item('l', { reportedAt: NOW + 60_000 })]);
    expect(later.scheduled).toBe(true);
    expect(later.label?.text).toBe(`T${NOW + 60_000}`);
    expect(plan([item('o', { reportedAt: NOW - 16 * 60_000 })])[0].aging).toBe(true);
  });
});

describe('placeLabels', () => {
  const view: Box = { left: 0, top: 0, right: 400, bottom: 800 };
  const box = (left: number, top: number): Box => ({ left, top, right: left + 60, bottom: top + 20 });

  it('hides a departure time that would touch map chrome, a pin or an earlier label', () => {
    const requests = [
      { id: 'clear', kind: 'upcoming' as const, priority: 1, box: box(100, 100), pin: box(100, 70) },
      { id: 'overLabel', kind: 'upcoming' as const, priority: 2, box: box(120, 110), pin: box(120, 80) },
      { id: 'underChrome', kind: 'upcoming' as const, priority: 3, box: box(100, 10), pin: box(100, 40) },
    ];
    const result = placeLabels(requests, [], [box(100, 0)], view);
    expect(result.map(r => [r.id, r.visible])).toEqual([['clear', true], ['overLabel', false], ['underChrome', false]]);
  });

  it('always draws reserved labels, slid back inside the screen', () => {
    const [placed] = placeLabels([{ id: 'r', kind: 'reserved', priority: -2, box: box(-20, 100), pin: box(0, 70) }], [], [], view);
    expect(placed).toEqual({ id: 'r', visible: true, shiftX: 28 });
  });
});
