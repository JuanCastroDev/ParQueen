import React from 'react';
import { ChevronRight, Clock, Zap } from 'lucide-react';
import { useLang } from '../../../i18n';
import { timestampToMillis } from '../../../utils/pingLifecycle';
import { distanceKm } from '../../../utils/nearbyFeed';
import { distText, fmtTime, ft, leftInline, orderSpots, spotAddressOf, type OrderableSpot } from './format';
import './finder.css';

/** "Expiring soon": the same five minutes the feed has always used. */
const SOON_MS = 5 * 60_000;

export interface ListedSpot extends OrderableSpot {
  id: string;
  address?: string | null;
  title?: string | null;
  finderId?: string | null;
}

interface SpotSectionsProps<T extends ListedSpot> {
  spots: T[];
  /** [lat, lng] the distances are measured from, or null when it is unknown. */
  origin: [number, number] | null;
  nowMs: number;
  onOpen: (spot: T) => void;
  /** Rows to show at most, taken in display order. */
  limit?: number;
  /** The viewer's own Ping is listed so the count adds up, but it can't be opened. */
  viewerId?: string | null;
}

/** Spots as "Available now" (nearest first) and "Upcoming" (soonest first). Nearby and the stack sheet share it. */
export function SpotSections<T extends ListedSpot>({ spots, origin, nowMs, onOpen, limit, viewerId }: SpotSectionsProps<T>) {
  useLang();
  const kmTo = (spot: T) => (origin ? distanceKm(origin[0], origin[1], spot.lat, spot.lng) : null);
  const ordered = orderSpots(spots, nowMs, kmTo);
  const available = limit === undefined ? ordered.available : ordered.available.slice(0, limit);
  const upcoming = limit === undefined ? ordered.upcoming : ordered.upcoming.slice(0, limit - available.length);

  const row = (spot: T, up: boolean) => {
    const km = kmTo(spot);
    const expiresAt = timestampToMillis(spot.expiresAt);
    const soon = !up && expiresAt > nowMs && expiresAt - nowMs <= SOON_MS;
    const now = ft('now');
    const timing = up
      ? ft('leaves_at', { time: fmtTime(timestampToMillis(spot.reportedAt)) })
      : [now.charAt(0).toUpperCase() + now.slice(1), expiresAt > nowMs ? leftInline(expiresAt, nowMs) : '']
        .filter(Boolean).join(' · ');
    const own = !!viewerId && spot.finderId === viewerId;
    const status = own ? ft('your_ping') : up ? ft('upcoming') : ft('available_now');
    const address = spotAddressOf(spot);
    const distance = km === null ? '' : distText(km);
    return (
      <button
        key={spot.id}
        type="button"
        disabled={own}
        className="pqf-card pq-ping-card"
        onClick={() => onOpen(spot)}
        aria-label={ft(distance ? 'card_aria_dist' : 'card_aria', { status, address, timing, distance })}
      >
        <span className={`pqf-card-icon is-${up ? 'up' : 'now'}`} aria-hidden="true">
          {up ? <Clock size={20} strokeWidth={2.3} /> : <Zap size={20} strokeWidth={2.3} />}
        </span>
        <span className="pqf-card-text">
          <b>{address}</b>
          <span className={soon ? 'is-soon pq-ping-status--urgent' : up ? 'is-up' : 'is-now'}>
            {own ? `${ft('your_ping')} · ${timing}` : timing}
          </span>
        </span>
        {distance && <span className="pqf-card-dist">{distance}</span>}
        {!own && <ChevronRight size={18} className="pqf-card-chev" aria-hidden="true" />}
      </button>
    );
  };

  const section = (rows: T[], total: number, up: boolean) => rows.length > 0 && (
    <section aria-label={ft(up ? 'upcoming_plural' : 'available_now_plural')}>
      <h2 className="pqf-section">
        {up
          ? <Clock size={17} strokeWidth={2.4} className="is-up" aria-hidden="true" />
          : <Zap size={17} strokeWidth={2.4} className="is-now" aria-hidden="true" />}
        {ft(up ? 'upcoming_plural' : 'available_now_plural')}<span>{total}</span>
      </h2>
      <div className="pqf-list">{rows.map(spot => row(spot, up))}</div>
    </section>
  );

  return (
    <>
      {section(available, ordered.available.length, false)}
      {section(upcoming, ordered.upcoming.length, true)}
    </>
  );
}
