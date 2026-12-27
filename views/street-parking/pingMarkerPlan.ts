import { pingRelation } from '../../utils/pingDiscovery';
import { getPingPhase, timestampToMillis } from '../../utils/pingLifecycle';
import type { MapItem } from './types';
import { PIN_AGING_MS, getDistance } from './utils';

/** Community Pings closer than this share one stack marker, at every zoom. */
export const STACK_RADIUS_KM = 0.03;

export type MarkerLabelKind = 'reserved' | 'selected' | 'upcoming';
export interface MarkerLabel {
    kind: MarkerLabelKind;
    text: string;
    /** Lower is placed first. Reserved and selected labels are always drawn. */
    priority: number;
}
export interface MarkerSpec {
    key: string;
    members: MapItem[];
    lngLat: [number, number];
    scheduled: boolean;
    reserved: boolean;
    selected: boolean;
    aging: boolean;
    label: MarkerLabel | null;
    ariaLabel: string;
}

export interface MarkerText {
    time: (ms: number) => string;
    availableNow: string;
    reservedUntil: (time: string) => string;
    reserved: string;
    pinStack: (count: number) => string;
    pinAvailable: (address: string) => string;
    pinUpcoming: (address: string, time: string) => string;
    pinReserved: (address: string) => string;
    unnamedSpot: string;
}

export interface MarkerPlanInput {
    nowMs: number;
    viewerId?: string | null;
    selectedId?: string | null;
    text: MarkerText;
}

const isUpcoming = (item: MapItem, nowMs: number) => getPingPhase(item, nowMs) === 'scheduled';

/** When the viewer's hold on their claimed Ping ends: the auto-release for a scheduled hold, else the claim window. */
export function reservedUntilMs(item: MapItem, nowMs: number): number | null {
    const until = timestampToMillis(item.claimState === 'committed' ? item.claimAutoReleaseAt : item.interestExpiresAt);
    return until > nowMs ? until : null;
}

/** Decides what is drawn: which Pings stack, and each marker's look, label and accessible name. No DOM. */
export function planPingMarkers(items: MapItem[], { nowMs, viewerId, selectedId, text }: MarkerPlanInput): MarkerSpec[] {
    const isReserved = (item: MapItem) => pingRelation(item, { viewerId }, nowMs) === 'claimed_by_viewer';
    const addressOf = (item: MapItem) => item.address || item.title || text.unnamedSpot;

    const single = (item: MapItem): MarkerSpec => {
        const scheduled = isUpcoming(item, nowMs);
        const reserved = isReserved(item);
        const selected = item.id === selectedId;
        const reportedMs = timestampToMillis(item.reportedAt);
        const address = addressOf(item);
        const leavesAt = scheduled ? text.time(reportedMs) : '';
        let label: MarkerLabel | null = null;
        if (reserved) {
            const until = reservedUntilMs(item, nowMs);
            label = { kind: 'reserved', priority: -2, text: until ? text.reservedUntil(text.time(until)) : text.reserved };
        } else if (selected) {
            label = { kind: 'selected', priority: -1, text: `${address} · ${scheduled ? leavesAt : text.availableNow}` };
        } else if (scheduled) {
            label = { kind: 'upcoming', priority: reportedMs, text: leavesAt };
        }
        return {
            key: item.id,
            members: [item],
            lngLat: [Number(item.lng), Number(item.lat)],
            scheduled,
            reserved,
            selected,
            aging: !scheduled && reportedMs > 0 && nowMs - reportedMs > PIN_AGING_MS,
            label,
            ariaLabel: reserved ? text.pinReserved(address)
                : scheduled ? text.pinUpcoming(address, leavesAt)
                    : text.pinAvailable(address),
        };
    };

    // The selected Ping and the viewer's reserved Ping are drawn on their own, so a stack never hides them.
    const standsAlone = (item: MapItem) => item.type !== 'free' || item.id === selectedId || isReserved(item);
    const specs = items.filter(standsAlone).map(single);

    // Available Pings lead their stack, oldest first, so a stack keeps its identity when data arrives in another order.
    const rank = (item: MapItem) => (isUpcoming(item, nowMs) ? 1e14 : 0) + timestampToMillis(item.reportedAt);
    const stackable = items.filter(item => !standsAlone(item))
        .sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1));
    const assigned = new Set<string>();
    for (const lead of stackable) {
        if (assigned.has(lead.id)) continue;
        const members = stackable.filter(other => !assigned.has(other.id)
            && (other === lead || getDistance(lead.lat, lead.lng, other.lat, other.lng) < STACK_RADIUS_KM));
        members.forEach(member => assigned.add(member.id));
        if (members.length === 1) {
            specs.push(single(lead));
            continue;
        }
        const mean = (pick: (item: MapItem) => number) => members.reduce((sum, item) => sum + Number(pick(item)), 0) / members.length;
        const scheduled = members.every(item => isUpcoming(item, nowMs));
        const soonest = Math.min(...members.map(item => timestampToMillis(item.reportedAt)));
        specs.push({
            key: lead.id,
            members,
            lngLat: [mean(item => item.lng), mean(item => item.lat)],
            scheduled,
            reserved: false,
            selected: false,
            aging: false,
            label: scheduled ? { kind: 'upcoming', priority: soonest, text: text.time(soonest) } : null,
            ariaLabel: text.pinStack(members.length),
        });
    }
    return specs;
}

export interface Box { left: number; top: number; right: number; bottom: number }
export interface LabelRequest {
    id: string;
    kind: MarkerLabelKind;
    priority: number;
    /** The label where it would be drawn, centred under its pin. */
    box: Box;
    /** The pin it belongs to; a label may touch its own pin. */
    pin: Box;
}
export interface LabelPlacement { id: string; visible: boolean; shiftX: number }

const LABEL_GAP = 2;
const EDGE_MARGIN = 8;
const touches = (a: Box, b: Box, gap = 0) =>
    a.right + gap >= b.left && a.left - gap <= b.right && a.bottom + gap >= b.top && a.top - gap <= b.bottom;

/**
 * Chooses which labels are drawn. Reserved and selected labels always are (slid inward if they would leave the
 * screen); a departure time gives way when it would touch a pin, a placed label, the map chrome or a screen edge.
 * It never moves, hides or merges a pin.
 */
export function placeLabels(requests: LabelRequest[], pins: Array<{ id: string; box: Box }>, chrome: Box[], view: Box): LabelPlacement[] {
    const placed: Box[] = [...chrome];
    return [...requests].sort((a, b) => a.priority - b.priority).map(({ id, kind, box, pin }) => {
        if (kind !== 'upcoming') {
            // Only follow a pin that is on screen; an off-screen pin must not leave its label on the edge.
            const overflow = !touches(pin, view) ? 0
                : box.left < view.left + EDGE_MARGIN ? view.left + EDGE_MARGIN - box.left
                    : box.right > view.right - EDGE_MARGIN ? view.right - EDGE_MARGIN - box.right : 0;
            placed.push({ ...box, left: box.left + overflow, right: box.right + overflow });
            return { id, visible: true, shiftX: overflow };
        }
        const visible = box.left >= view.left + EDGE_MARGIN && box.right <= view.right - EDGE_MARGIN
            && !placed.some(other => touches(box, other, LABEL_GAP))
            && !pins.some(other => other.id !== id && touches(box, other.box, LABEL_GAP));
        if (visible) placed.push(box);
        return { id, visible, shiftX: 0 };
    });
}
