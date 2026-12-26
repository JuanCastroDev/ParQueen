import React, { useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Bell, ChevronDown, Clock, X } from 'lucide-react';
import { t, useLang } from '../../../i18n';
import { localDateStr } from '../dateUtils';
import { SignReminderList, useSessionSignReminders } from '../../sign-scanner/SignReminders';
import { ClockFields, clockParts, hour24, InlineError, nextQuarter, pastTimeError, type ClockValue } from './PingParts';
import { fmtTime, fromNow, pt } from './pingFormat';

export interface ParkingRemindersProps {
  cleaningAvailable: boolean;
  nextCleaningAt: Date | null;
  reminderEnabled: boolean;
  onToggleCleaning: () => void;
  /** The one-time move reminder on this phone, if it is running. */
  timer: { expiresAt: number; minutesRemaining: number; alertOff?: boolean } | null;
  onStartTimer: (minutes: number) => void;
  onClearTimer: () => void;
  /** Reminders from signs the driver said are at this car are listed here. */
  sessionId?: string;
}

const PRESETS = [15, 30, 60] as const;

/** Any future date and time. A past one is refused in place. */
const CustomReminder: React.FC<{ onCancel: () => void; onSet: (minutes: number) => void }> = ({ onCancel, onSet }) => {
  const [start] = useState(() => nextQuarter());
  const [date, setDate] = useState(() => localDateStr(start));
  const [time, setTime] = useState<ClockValue>(() => clockParts(start));
  const [past, setPast] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => { first.current?.focus({ preventScroll: true }); }, []);

  const submit = () => {
    const [year, month, day] = date.split('-').map(Number);
    const at = new Date(year, month - 1, day, hour24(time), time.m).getTime();
    const minutes = Math.round((at - Date.now()) / 60_000);
    if (!(minutes > 0)) { setPast(true); return; }
    onSet(minutes);
  };

  return (
    <div className="p4-custom-rem" role="group" aria-label={pt('rem_custom')}>
      <label className="p4-field"><span className="p4-field-label">{t('ping_modal.date')}</span>
        <span className="p2-select p4-date">
          <input ref={first} type="date" value={date} min={localDateStr()}
            onChange={event => { setDate(event.target.value); setPast(false); }} />
        </span></label>
      <div className="p4-field"><span className="p4-field-label">{t('ping_modal.time')}</span>
        <ClockFields value={time} onChange={value => { setTime(value); setPast(false); }} /></div>
      {past && <InlineError>{pastTimeError()}</InlineError>}
      <div className="p3-ic-actions">
        <button type="button" className="p2-secondary is-compact" onClick={onCancel}>{t('my_car.cancel')}</button>
        <button type="button" className="p2-primary p4-compact" onClick={submit}>{pt('rem_set')}</button>
      </div>
    </div>
  );
};

export const ParkingReminders: React.FC<ParkingRemindersProps> = ({
  cleaningAvailable, nextCleaningAt, reminderEnabled, onToggleCleaning, timer, onStartTimer, onClearTimer, sessionId,
}) => {
  const lang = useLang();
  const signs = useSessionSignReminders(sessionId);
  // A running reminder is shown without a tap; otherwise the section stays closed.
  const [open, setOpen] = useState(!!timer);
  const [custom, setCustom] = useState(false);
  const cleaningOn = cleaningAvailable && reminderEnabled;
  const own = timer ? pt('rem_move_on', { when: fromNow(timer.expiresAt) ?? '' }).trim()
    : cleaningAvailable ? pt(cleaningOn ? 'rem_cleaning_on' : 'rem_cleaning_off')
      : null;
  const fromSigns = signs.length ? t('scanner.session_reminders', { count: String(signs.length) }) : null;
  const summary = [own, fromSigns].filter(Boolean).join(' · ') || pt('rem_none');

  return (
    <section className="p2-block" aria-labelledby="pq-rem-title">
      <button type="button" className="p2-disclose" aria-expanded={open} aria-controls="pq-rem-body"
        onClick={() => { setOpen(value => !value); setCustom(false); }}>
        <span className="p2-disclose-icon"><Bell size={18} strokeWidth={2.3} aria-hidden="true" /></span>
        <span className="p2-disclose-text">
          <span className="p2-disclose-title" id="pq-rem-title">{t('my_car.section_reminders')}</span>
          <span className="p2-disclose-sub">{summary}</span>
        </span>
        <ChevronDown size={18} strokeWidth={2.4} aria-hidden="true" className={`p2-chev${open ? ' is-up' : ''}`} />
      </button>
      {open && (
        <div className="p2-rem" id="pq-rem-body">
          <div className={`p2-rem-row${cleaningAvailable ? '' : ' is-disabled'}`}>
            <span className="p2-rem-text">
              <span className="p2-rem-title" id="pq-clean-label">{pt('rem_cleaning_title')}</span>
              <span className="p2-rem-sub">{cleaningAvailable ? pt(cleaningOn ? 'rem_cleaning_when' : 'rem_off') : pt('rem_cleaning_later')}</span>
            </span>
            <button type="button" role="switch" className="p2-switch" aria-labelledby="pq-clean-label"
              aria-checked={cleaningOn} disabled={!cleaningAvailable || !nextCleaningAt} onClick={onToggleCleaning} />
          </div>
          {cleaningAvailable && nextCleaningAt && reminderEnabled && (
            <p className="p2-coverage">{t('my_car.cleaning_reminder_note')}</p>
          )}
          <div className="p2-rem-row is-stack">
            <span className="p2-rem-text">
              <span className="p2-rem-title" id="pq-move-label">{t('my_car.remind_to_move')}</span>
              <span className="p2-rem-sub">{timer
                ? pt('rem_move_state', { when: fromNow(timer.expiresAt) ?? '', time: fmtTime(timer.expiresAt) })
                : pt('rem_move_sub')}</span>
            </span>
            {timer ? (
              <div className="p4-timer">
                <span className="p4-timer-chip"><Clock size={16} strokeWidth={2.4} aria-hidden="true" />{t('my_car.min_remaining', { min: timer.minutesRemaining })}</span>
                <button type="button" className="p2-secondary is-compact" onClick={onClearTimer}>
                  <X size={16} strokeWidth={2.6} aria-hidden="true" /><span>{pt('rem_turn_off')}</span></button>
              </div>
            ) : custom ? (
              <CustomReminder onCancel={() => setCustom(false)} onSet={minutes => { setCustom(false); onStartTimer(minutes); }} />
            ) : (
              <div className="p2-presets is-four" role="group" aria-labelledby="pq-move-label">
                {PRESETS.map(minutes => (
                  <button key={minutes} type="button" className="p2-chip" onClick={() => onStartTimer(minutes)}>
                    {minutes === 60 ? pt('preset_hour') : pt('preset_minutes', { min: minutes })}
                  </button>
                ))}
                <button type="button" className="p2-chip" onClick={() => setCustom(true)}>{pt('custom')}</button>
              </div>
            )}
          </div>
          {timer && Capacitor.isNativePlatform() && (
            <p className="p2-coverage" role="status">{t(timer.alertOff ? 'my_car.timer_alert_off' : 'scanner.reminder_delivery')}</p>
          )}
          {signs.length > 0 && (
            <div className="pq-scan pq-scan--embed"><SignReminderList lang={lang} place="session" sessionId={sessionId} /></div>
          )}
        </div>
      )}
    </section>
  );
};
