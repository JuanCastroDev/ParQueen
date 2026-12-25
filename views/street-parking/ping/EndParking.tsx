import React, { useEffect, useRef, useState } from 'react';
import { Car, XCircle } from 'lucide-react';
import { t } from '../../../i18n';
import { InlineError, Spinner } from './PingParts';
import { fmtTime, pt } from './pingFormat';
import type { PingView } from './linkedPing';

/**
 * End parking, with what happens to the Ping spelled out per state. A Ping whose
 * state has not loaded gets the two honest choices without promising an outcome.
 */
export const EndParking: React.FC<{
  view: PingView;
  removing: boolean;
  error: string | null;
  /** End the session. A Ping that is still active stays as it is. */
  onEnd: () => void;
  /** Remove the Ping on the server first, then end the session. */
  onEndAndRemove: () => void;
  onClose: () => void;
  /** Sign Scanner reminders tied to this session. They are kept unless the driver ticks the box. */
  signReminders?: number;
  onSignReminderChoice?: (cancel: boolean) => void;
}> = ({ view, removing, error, onEnd, onEndAndRemove, onClose, signReminders = 0, onSignReminderChoice }) => {
  const [cancelSigns, setCancelSigns] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus({ preventScroll: true }); }, []);
  const active = view.phase !== null && view.phase !== 'ended';
  const phase = view.phase === 'scheduled' || view.phase === 'live' || view.phase === 'claimed' ? view.phase : 'unknown';
  const keepSub = phase === 'scheduled' && view.endsAt
    ? pt('end_keep_scheduled', { start: fmtTime(view.startsAt), end: fmtTime(view.endsAt) })
    : phase === 'live' && view.endsAt ? pt('end_keep_live', { end: fmtTime(view.endsAt) })
      : pt(phase === 'claimed' ? 'end_keep_claimed' : 'end_keep_unknown');

  return (
    <div className="p2-confirm p3-confirm" aria-busy={removing}>
      <h2 className="p2-title" ref={title} tabIndex={-1}>{pt('end_q')}</h2>
      {!active && <p className="p2-confirm-body">{pt(view.phase === 'ended' ? 'end_body_ended' : 'end_body_off')}</p>}
      {error && <InlineError>{error}</InlineError>}
      {signReminders > 0 && (
        <label className="p3-sign-rem">
          <input type="checkbox" checked={cancelSigns} disabled={removing}
            onChange={event => { setCancelSigns(event.target.checked); onSignReminderChoice?.(event.target.checked); }} />
          <span><span className="p2-row-title">{t('scanner.end_also_cancel', { count: String(signReminders) })}</span>
            <span className="p2-row-sub">{t('scanner.end_keeps_others')}</span></span>
        </label>
      )}
      {active ? (
        <div className="p3-choices">
          <button type="button" className="p3-choice is-keep" onClick={onEnd} disabled={removing}>
            <span className="p2-row-icon"><Car size={18} strokeWidth={2.3} aria-hidden="true" /></span>
            <span className="p2-row-text"><span className="p2-row-title">{pt('end_keep')}</span><span className="p2-row-sub">{keepSub}</span></span>
          </button>
          <button type="button" className="p3-choice is-remove" onClick={onEndAndRemove} disabled={removing} aria-busy={removing || undefined}>
            <span className="p2-row-icon">{removing ? <Spinner /> : <XCircle size={18} strokeWidth={2.3} aria-hidden="true" />}</span>
            <span className="p2-row-text"><span className="p2-row-title">{removing ? t('my_car.removing') : pt('end_remove')}</span>
              <span className="p2-row-sub">{pt(`end_remove_${phase}`)}</span></span>
          </button>
        </div>
      ) : (
        <button type="button" className="p3-choice is-keep" onClick={onEnd}>
          <span className="p2-row-icon"><Car size={18} strokeWidth={2.3} aria-hidden="true" /></span>
          <span className="p2-row-text"><span className="p2-row-title">{t('active_ping.end_parking')}</span></span>
        </button>
      )}
      <button type="button" className="p2-secondary p2-wide" onClick={onClose} disabled={removing}>{pt('keep_parking')}</button>
    </div>
  );
};
