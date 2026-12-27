import React from 'react';
import { Clock, MapPin, Zap } from 'lucide-react';
import { t } from '../../../i18n';
import { InlineError, Spinner } from './PingParts';
import { capitalize, dayWord, fmtTime, fromNow, pt, timeLeft } from './pingFormat';
import { useMinuteTick } from './useMinuteTick';
import type { PingView } from './linkedPing';

export interface ShareActions {
  /** Share a scheduled Ping immediately. */
  onShareNow: () => void;
  onChangeTime: () => void;
  /** First share of this parked session. */
  onShare: () => void;
  /** Share again after the earlier Ping ended. */
  onShareAgain: () => void;
  /** Tell the driver who claimed a scheduled Ping that you are leaving. */
  onLeaveNow: () => void;
}

export interface ShareState {
  /** A Leaving now / Share now write is in flight. */
  leaving: boolean;
  error: string | null;
}

/**
 * What nearby drivers see and when, from the Ping's authoritative state. Until that
 * state has loaded it says so: a Ping is never shown as live or ended on a guess.
 */
export const SharePanel: React.FC<{ view: PingView } & ShareActions & ShareState> = ({
  view, leaving, error, onShareNow, onChangeTime, onShare, onShareAgain, onLeaveNow,
}) => {
  const now = useMinuteTick();
  const failed = error ? <InlineError inline>{error}</InlineError> : null;
  const change = (wide?: boolean) => (
    <button type="button" className={`p2-secondary${wide ? ' p2-wide' : ''}`} onClick={onChangeTime} disabled={leaving}>
      <Clock size={17} strokeWidth={2.3} aria-hidden="true" /><span>{t('my_car.change_time')}</span></button>
  );

  if (view.phase === null || view.phase === 'ended') {
    const ended = view.phase === 'ended';
    const endedLine = view.taken ? pt('ended_sub_taken')
      : view.endsAt ? pt('ended_sub_time', { time: fmtTime(view.endsAt) }) : pt('ended_sub');
    return (
      <section className={`p2-share p3-share p4-share-off${ended ? ' is-ended' : ''}`} aria-labelledby="pq-share-title">
        <span className="p2-status p4-status-muted"><span className="p2-dot" aria-hidden="true" />{pt(ended ? 'status_ended' : 'status_off')}</span>
        <h3 className="p4-share-title" id="pq-share-title">{pt(ended ? 'ended_title' : 'off_title')}</h3>
        <p className="p3-time-sub">{ended ? endedLine : pt('off_sub')}</p>
        <button type="button" className="p2-primary p2-wide p4-share-cta" onClick={ended ? onShareAgain : onShare}>
          <MapPin size={17} strokeWidth={2.4} aria-hidden="true" /><span>{pt(ended ? 'share_again' : 'share_when_leaving')}</span></button>
        {failed}
      </section>
    );
  }

  if (view.phase === 'unknown') {
    return (
      <section className="p2-share p3-share" aria-labelledby="pq-share-title" aria-busy="true">
        <span className="p2-status p4-status-muted" role="status"><Spinner />{pt('status_checking')}</span>
        <h3 className="p2-sr" id="pq-share-title">{pt('status_checking')}</h3>
        <p className="p3-time-sub">{pt('checking_sub')}</p>
        {failed}
      </section>
    );
  }

  const leaveNowButton = (label: string, action: () => void) => (
    <button type="button" className="p2-primary" onClick={action} disabled={leaving} aria-busy={leaving || undefined}>
      {leaving ? <Spinner /> : <Zap size={17} strokeWidth={2.4} aria-hidden="true" />}<span>{label}</span></button>
  );
  const relative = fromNow(view.startsAt, now);

  if (view.phase === 'scheduled') {
    return (
      <section className="p2-share p3-share" aria-labelledby="pq-share-time">
        <span className="p2-status"><span className="p2-dot" aria-hidden="true" />{pt('status_scheduled')}</span>
        <h3 className="p3-time" id="pq-share-time"><span className="p2-sr">{pt('starts_at_sr')} </span>{fmtTime(view.startsAt)}</h3>
        <p className="p3-time-sub">{capitalize(pt('starts_day', { day: dayWord(view.startsAt, now) }))}{relative ? ` · ${relative}` : ''}</p>
        <div className="p2-share-actions">
          {leaveNowButton(pt('share_now'), onShareNow)}
          {change()}
        </div>
        {failed}
      </section>
    );
  }

  if (view.phase === 'live') {
    return (
      <section className="p2-share p3-share is-live" aria-labelledby="pq-share-time">
        <span className="p2-status p4-status-live"><span className="p2-dot" aria-hidden="true" />{pt('status_live')}</span>
        {view.endsAt && (
          <>
            <p className="p4-time-label">{pt('sharing_until')}</p>
            <h3 className="p3-time" id="pq-share-time">{fmtTime(view.endsAt)}</h3>
            <p className="p3-time-sub">{timeLeft(view.endsAt, now)} · {pt('ends_on_its_own')}</p>
          </>
        )}
        <div className="p4-share-one">{change(true)}</div>
        {failed}
      </section>
    );
  }

  const name = view.driverName || pt('driver');
  const owesLeaveNow = view.scheduledClaim && !view.ownerLeavingNow;
  return (
    <section className="p2-share p3-share" aria-labelledby="pq-share-time">
      <span className="p2-status"><span className="p2-dot" aria-hidden="true" />{pt('status_claimed')}</span>
      <h3 className="p3-time" id="pq-share-time"><span className="p2-sr">{pt('you_leave_at_sr')} </span>{fmtTime(view.startsAt)}</h3>
      <p className="p3-time-sub">{view.ownerLeavingNow ? t('scheduled_claim.owner_waiting', { name })
        : pt(view.scheduledClaim ? 'claimed_sub' : 'claimed_live_sub', { name })}</p>
      <div className="p2-share-actions">
        {owesLeaveNow && leaveNowButton(pt('leave_now'), onLeaveNow)}
        {change(!owesLeaveNow)}
      </div>
      {failed}
    </section>
  );
};
