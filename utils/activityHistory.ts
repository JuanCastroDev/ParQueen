import { collection, doc, getDoc, getDocs, limit, orderBy, query, startAfter, where } from 'firebase/firestore';
import { db } from '../firebase';

/**
 * The driver's own history: one row per interaction. Shared rows come from `spots` the driver published,
 * parked rows from `spotFeedback` the driver is the claimer of. Parking History and Profile's recent
 * activity both read it, so they cannot disagree. Crowns are shown only where the server's record proves
 * the handoff; anything it cannot prove stays neutral.
 */
export type ActivityKind =
  | 'live' | 'scheduled' | 'helped' | 'pending' | 'not_confirmed' | 'ended' | 'completed' | 'parked' | 'unsuccessful';

export interface ActivityEvent {
  key: string;
  role: 'shared' | 'parked';
  kind: ActivityKind;
  address: string;
  ts: number;
  crowns: 0 | 1 | 2;
}

export const ACTIVITY_LABEL_KEYS: Record<ActivityKind, string> = {
  live: 'profile.activity_pinged',
  scheduled: 'profile.activity_scheduled',
  helped: 'profile.activity_helped_driver',
  pending: 'profile.activity_pending',
  not_confirmed: 'profile.activity_not_confirmed',
  ended: 'profile.activity_handoff_ended',
  completed: 'profile.activity_parking_completed',
  parked: 'profile.activity_parked',
  unsuccessful: 'profile.activity_parking_unsuccessful',
};

type Data = Record<string, any>;

const millis = (value: any): number => value?.toMillis?.() ?? (typeof value === 'number' ? value : 0);

/** How a handoff that reached the spot ended, as far as the spot record says. */
function handoffKind(spot: Data | null, success: 'helped' | 'parked'): { kind: ActivityKind; crowns: 0 | 1 | 2 } {
  if (spot?.claimState === 'completed_success') return { kind: success, crowns: success === 'helped' ? 2 : 1 };
  if (spot?.claimState === 'arrived_pending_outcome') return { kind: 'pending', crowns: 0 };
  if (spot?.claimState === 'unconfirmed') return { kind: 'not_confirmed', crowns: 0 };
  return { kind: success === 'helped' ? 'ended' : 'completed', crowns: 0 };
}

/** Null for a Ping that ended without a handoff: canceled and expired Pings are not listed. */
export function sharedEvent(id: string, spot: Data, now = Date.now()): ActivityEvent | null {
  const base = { key: `f-${id}`, role: 'shared' as const, address: spot.address || '', ts: millis(spot.reportedAt) };
  if (spot.status === 'occupied') return { ...base, ...handoffKind(spot, 'helped') };
  if (spot.status !== 'available' && spot.status !== 'interested') return null;
  const expiresAt = millis(spot.expiresAt);
  if (expiresAt && expiresAt <= now) return null;
  const scheduled = spot.pingMode === 'later' && millis(spot.reportedAt) > now;
  return { ...base, kind: scheduled ? 'scheduled' : 'live', crowns: 0 };
}

export function parkedEvent(id: string, feedback: Data, spot: Data | null): ActivityEvent {
  const base = { key: `d-${id}`, role: 'parked' as const, address: feedback.address || '', ts: millis(feedback.createdAt) };
  if (feedback.outcome === 'success') return { ...base, kind: 'parked', crowns: 1 };
  if (feedback.outcome === 'failed') return { ...base, kind: 'unsuccessful', crowns: 0 };
  if (feedback.outcome === 'participant_success') return { ...base, ...handoffKind(spot, 'parked') };
  return { ...base, kind: 'completed', crowns: 0 };
}

async function readSpot(spotId: string): Promise<Data | null> {
  try {
    const snap = await getDoc(doc(db, 'spots', spotId));
    return snap.exists() ? snap.data() : null;
  } catch {
    return null;
  }
}

interface Stream { buffer: any[]; cursor: any; done: boolean }

/** Cursor pages across both sources, newest first. A failed page leaves the feed where it was. */
export function createActivityFeed(userId: string, pageSize: number) {
  const sources = [
    { name: 'spots', field: 'finderId', order: 'reportedAt' },
    { name: 'spotFeedback', field: 'userId', order: 'createdAt' },
  ] as const;
  let streams: Stream[] = sources.map(() => ({ buffer: [], cursor: null, done: false }));
  let seen = new Set<string>();

  const fill = async (stream: Stream, index: number) => {
    while (!stream.done && stream.buffer.length === 0) {
      const source = sources[index];
      const snap = await getDocs(query(
        collection(db, source.name),
        where(source.field, '==', userId),
        orderBy(source.order, 'desc'),
        ...(stream.cursor ? [startAfter(stream.cursor)] : []),
        limit(pageSize),
      ));
      stream.done = snap.docs.length < pageSize;
      stream.cursor = snap.docs[snap.docs.length - 1] ?? stream.cursor;
      stream.buffer = [...snap.docs];
    }
  };

  return {
    hasMore: () => streams.some(s => !s.done || s.buffer.length > 0),
    async next(): Promise<ActivityEvent[]> {
      const work = streams.map(s => ({ ...s, buffer: [...s.buffer] }));
      const workSeen = new Set(seen);
      const picked: Array<{ index: number; id: string; data: Data }> = [];
      const events: Array<ActivityEvent | null> = [];
      while (picked.length < pageSize) {
        await Promise.all(work.map(fill));
        const heads = work.map((s, index) => {
          const head = s.buffer[0];
          if (!head) return null;
          const data: Data = head.data();
          return { index, id: head.id as string, data, ts: millis(data[sources[index].order]) };
        });
        const [shared, parked] = heads;
        const next = shared && (!parked || shared.ts >= parked.ts) ? shared : parked;
        if (!next) break;
        work[next.index].buffer.shift();
        if (next.index === 0) {
          if (!sharedEvent(next.id, next.data)) continue;
        } else {
          // The claimer's and the sharer's success records describe one handoff.
          const spotId = typeof next.data.spotId === 'string' ? next.data.spotId : next.id;
          if (workSeen.has(spotId)) continue;
          workSeen.add(spotId);
        }
        picked.push(next);
      }
      events.push(...await Promise.all(picked.map(async ({ index, id, data }) => {
        if (index === 0) return sharedEvent(id, data);
        const needsSpot = data.outcome === 'participant_success' && typeof data.spotId === 'string';
        return parkedEvent(id, data, needsSpot ? await readSpot(data.spotId) : null);
      })));
      streams = work;
      seen = workSeen;
      return events.filter((e): e is ActivityEvent => !!e);
    },
  };
}
