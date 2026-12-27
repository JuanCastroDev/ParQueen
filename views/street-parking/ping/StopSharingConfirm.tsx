import React, { useEffect, useRef } from 'react';
import { t } from '../../../i18n';
import { InlineError, Spinner } from './PingParts';
import { fmtTime, pt } from './pingFormat';
import type { PingSharePhase } from './linkedPing';

/**
 * Stop sharing asks once, in place, worded for what the Ping is doing right now (B4).
 * Keeping the Ping is the first button, so a second quick tap never removes it.
 */
export const StopSharingConfirm: React.FC<{
  phase: PingSharePhase | 'unknown';
  startsAt: number;
  driverName?: string | null;
  /** The driver has a private parking session that stays after stopping. */
  parked: boolean;
  busy: boolean;
  error?: string | null;
  onKeep: () => void;
  onStop: () => void;
}> = ({ phase, startsAt, driverName, parked, busy, error, onKeep, onStop }) => {
  const title = useRef<HTMLParagraphElement>(null);
  useEffect(() => { title.current?.focus({ preventScroll: true }); }, []);
  const body = phase === 'claimed' ? pt('stop_claimed', { name: driverName || pt('driver') })
    : phase === 'scheduled' && startsAt ? pt('stop_scheduled', { time: fmtTime(startsAt) })
      : phase === 'live' ? pt('stop_live')
        : null;
  return (
    <div className={`p3-inline-confirm${phase === 'claimed' ? ' is-claimed' : ''}`} role="group" aria-labelledby="pq-stop-q">
      <p className="p3-ic-title" id="pq-stop-q" ref={title} tabIndex={-1}>{pt('stop_q')}</p>
      {(body || parked) && <p className="p3-ic-sub">{[body, parked ? pt('stop_stay_parked') : null].filter(Boolean).join(' ')}</p>}
      {error && <InlineError inline>{error}</InlineError>}
      <div className="p3-ic-actions">
        <button type="button" className="p2-secondary is-compact" onClick={onKeep} disabled={busy}>{pt('keep_sharing')}</button>
        <button type="button" className="p3-danger is-compact" onClick={onStop} disabled={busy} aria-busy={busy || undefined}>
          {busy ? <><Spinner /><span>{pt('stopping')}</span></> : t('my_car.stop_sharing')}
        </button>
      </div>
    </div>
  );
};
