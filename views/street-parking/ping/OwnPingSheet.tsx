import React, { useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Clock, MapPin, MessageSquare, XCircle, Zap } from 'lucide-react';
import { t, useLang } from '../../../i18n';
import { timestampToMillis } from '../../../utils/pingLifecycle';
import { InlineError, Spinner } from './PingParts';
import { StopSharingConfirm } from './StopSharingConfirm';
import { vehicleText } from '../finder/format';
import { pingView } from './linkedPing';
import { capitalize, dayWord, fmtTime, fromNow, pt, timeLeft } from './pingFormat';
import './ping.css';
import './session.css';

export interface OwnPingStop {
  /** The inline confirmation is showing. */
  open: boolean;
  busy: boolean;
  error: string | null;
  /** Records the Ping the driver is looking at, then asks. */
  onRequest: () => void;
  onKeep: () => void;
  onConfirm: () => void;
}

export interface OwnPingSheetProps {
  ping: any;
  /** The claimer is blocked either way: the claim stays, their details and Message do not. */
  restricted?: boolean;
  address: string;
  nowMs: number;
  disabled: boolean;
  cancelingClaim: boolean;
  error: string | null;
  stop: OwnPingStop;
  onEdit: () => void;
  onMessage: (userId: string, context: string, returnSpotId?: string) => void;
  onLeaveNow?: () => void;
  onCancelHandoff: (reason: string) => void | Promise<void>;
}

// Stored values are the app's existing ones; only the labels are translated.
const CANCEL_REASONS = [
  { key: 'claim_flow.cancel_reason_cant_wait', value: "Can't wait anymore" },
  { key: 'claim_flow.cancel_reason_spot_gone', value: 'Spot no longer available' },
];

/** The sharer's own Ping: when drivers see it, who claimed it, and how to stop. */
export const OwnPingSheet: React.FC<OwnPingSheetProps> = ({
  ping, restricted, address, nowMs, disabled, cancelingClaim, error, stop, onEdit, onMessage, onLeaveNow, onCancelHandoff,
}) => {
  useLang();
  const [reasons, setReasons] = useState(false);
  // One cancellation at a time: the ref closes the gap before the buttons re-render.
  const [sending, setSending] = useState<string | null>(null);
  const inFlight = useRef(false);
  const busy = cancelingClaim || sending !== null;
  const cancelHandoff = async (reason: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(reason);
    try {
      await onCancelHandoff(reason);
    } finally {
      inFlight.current = false;
      setSending(null);
    }
  };
  const view = pingView(ping, nowMs);
  const claimed = ping.status === 'interested' && !!ping.interestedUserId;
  const scheduledClaim = claimed && ping.claimState === 'committed';
  const name = (!restricted && (ping.interestedUserName || '').trim()) || pt('driver');
  const relative = view.startsAt ? fromNow(view.startsAt, nowMs) : null;
  // Same wording as the Finder sheets, so stored English colour and type show in the app language.
  const vehicle = vehicleText({
    color: ping.interestedUserVehicleColor, brand: ping.interestedUserVehicleBrand, type: ping.interestedUserVehicleType,
  });
  const eta = ping.etaMinutes;
  const etaText = eta === null || eta === undefined ? t('en_route.waiting_location')
    : eta === 0 ? t('en_route.arriving_now') : `${eta} ${t('claim_flow.min_away')}`;

  const message = () => onMessage(ping.interestedUserId,
    scheduledClaim ? `Scheduled claim by ${name}` : `Spot claimed by ${name}`, ping.id);

  const startsBlock = (
    <>
      <h3 className="p3-time" id="pq-own-time"><span className="p2-sr">{pt('starts_at_sr')} </span>{fmtTime(view.startsAt)}</h3>
      <p className="p3-time-sub">{capitalize(pt('starts_day', { day: dayWord(view.startsAt, nowMs) }))}{relative ? ` · ${relative}` : ''}</p>
    </>
  );

  return (
    <div className="p2-active p3-active" data-own-ping={claimed ? 'claimed' : view.phase}>
      <section className="p2-car p3-car" aria-labelledby="pq-own-address">
        <span className="p2-car-icon p4-pin-icon" aria-hidden="true"><MapPin size={22} strokeWidth={2.3} /></span>
        <span className="p2-car-text">
          <span className="p2-eyebrow">{t('spot_details.your_ping')}</span>
          <span className="p2-car-address" id="pq-own-address">{address}</span>
        </span>
      </section>

      {claimed ? (
        <section className="p2-share p3-share" aria-labelledby="pq-own-claim">
          <span className="p2-status"><span className="p2-dot" aria-hidden="true" />{pt(scheduledClaim ? 'status_claimed' : 'manage_driver')}</span>
          <h3 className="p4-share-title" id="pq-own-claim">
            {scheduledClaim ? t('scheduled_claim.owner_title', { name }) : t('en_route.title')}
          </h3>
          <p className="p3-time-sub">
            {restricted ? t('messages.restricted_claim')
              : !scheduledClaim ? t('en_route.subtitle')
              : ping.ownerLeavingNow ? t('scheduled_claim.owner_waiting', { name })
                : view.startsAt ? t('scheduled_claim.owner_subtitle', { time: fmtTime(view.startsAt) }) : ''}
          </p>
          {!restricted && <div className="p4-person">
            <span className="p4-avatar" aria-hidden="true">{name.charAt(0).toUpperCase()}</span>
            <span className="p4-person-text">
              <span className="p4-person-name">{name}</span>
              {vehicle && <span className="p4-person-sub">{vehicle}</span>}
            </span>
            {!scheduledClaim && (
              <span className="p4-eta">
                <span className="p4-eta-label">{t('en_route.arrival_label')}</span>
                <span className="p4-eta-value">{etaText}</span>
              </span>
            )}
          </div>}
          {error && <InlineError inline>{error}</InlineError>}
          {!reasons ? (
            <>
              <div className="p2-share-actions">
                {!restricted && <button type="button" className="p2-primary" onClick={message}>
                  <MessageSquare size={17} strokeWidth={2.3} aria-hidden="true" /><span>{t('claim_flow.message')}</span></button>}
                <button type="button" className="p2-secondary p4-danger-text" onClick={() => setReasons(true)} disabled={disabled}>
                  <span>{t('scheduled_claim.owner_cancel')}</span></button>
              </div>
              {scheduledClaim && !ping.ownerLeavingNow && (
                <div className="p4-share-one">
                  <button type="button" className="p2-secondary p2-wide" onClick={onLeaveNow} disabled={disabled}>
                    <Zap size={17} strokeWidth={2.3} aria-hidden="true" /><span>{t('scheduled_claim.owner_leave_now')}</span></button>
                </div>
              )}
            </>
          ) : (
            <div className="p3-inline-confirm p4-reasons" role="group" aria-labelledby="pq-own-reasons">
              <p className="p3-ic-title" id="pq-own-reasons">{t('claim_flow.whats_happening')}</p>
              <p className="p3-ic-sub">{pt('manage_cancel_body')}</p>
              <div className="p4-reason-list">
                {CANCEL_REASONS.map(reason => (
                  <button key={reason.key} type="button" className="p4-reason" disabled={disabled || busy}
                    onClick={() => { void cancelHandoff(reason.value); }}>
                    <span>{t(reason.key)}</span>
                    {sending === reason.value ? <Spinner /> : <ChevronRight size={18} strokeWidth={2.4} aria-hidden="true" className="p2-chev" />}
                  </button>
                ))}
              </div>
              <button type="button" className="p2-link p4-reasons-back" onClick={() => setReasons(false)} disabled={busy}>
                <ChevronLeft size={16} strokeWidth={2.4} aria-hidden="true" /><span>{pt('manage_keep_handoff')}</span></button>
            </div>
          )}
        </section>
      ) : view.phase === 'ended' ? (
        <section className="p2-share p3-share p4-share-off is-ended" aria-labelledby="pq-own-ended">
          <span className="p2-status p4-status-muted"><span className="p2-dot" aria-hidden="true" />{pt('status_ended')}</span>
          <h3 className="p4-share-title" id="pq-own-ended">{pt('ended_title')}</h3>
        </section>
      ) : (
        <section className={`p2-share p3-share${view.phase === 'live' ? ' is-live' : ''}`} aria-labelledby="pq-own-time">
          {view.phase === 'scheduled' ? (
            <>
              <span className="p2-status"><span className="p2-dot" aria-hidden="true" />{pt('status_scheduled')}</span>
              {startsBlock}
            </>
          ) : (
            <>
              <span className="p2-status p4-status-live"><span className="p2-dot" aria-hidden="true" />{pt('status_live')}</span>
              {view.endsAt && (
                <>
                  <p className="p4-time-label">{pt('sharing_until')}</p>
                  <h3 className="p3-time" id="pq-own-time">{fmtTime(view.endsAt)}</h3>
                  <p className="p3-time-sub">{timeLeft(view.endsAt, nowMs)} · {t('spot_details.spot_live_subtitle')}</p>
                </>
              )}
            </>
          )}
          <div className="p4-share-one">
            <button type="button" className="p2-secondary p2-wide" onClick={onEdit} disabled={stop.busy}>
              <Clock size={17} strokeWidth={2.3} aria-hidden="true" /><span>{t('spot_details.edit_ping')}</span></button>
          </div>
        </section>
      )}

      {!claimed && (
        <section className="p2-block" aria-labelledby="pq-own-manage">
          <h3 className="p2-h" id="pq-own-manage">{pt('manage')}</h3>
          <div className="p2-list">
            {!stop.open ? (
              <button type="button" className="p2-row is-danger" aria-expanded={false} onClick={stop.onRequest}>
                <span className="p2-row-icon"><XCircle size={18} strokeWidth={2.3} aria-hidden="true" /></span>
                <span className="p2-row-text"><span className="p2-row-title">{t('my_car.stop_sharing')}</span>
                  <span className="p2-row-sub">{pt('stop_row_sub_map')}</span></span>
              </button>
            ) : (
              <StopSharingConfirm phase={timestampToMillis(ping.reportedAt) > nowMs ? 'scheduled' : 'live'}
                startsAt={view.startsAt} parked={false} busy={stop.busy} error={stop.error}
                onKeep={stop.onKeep} onStop={stop.onConfirm} />
            )}
          </div>
        </section>
      )}
    </div>
  );
};
