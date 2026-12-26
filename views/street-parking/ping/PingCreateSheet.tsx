import React, { useMemo, useState } from 'react';
import { CalendarClock, Check, CheckCircle2, ChevronLeft, Clock, Info, MapPin, Zap } from 'lucide-react';
import { t, useLang } from '../../../i18n';
import { BottomSheet } from '../BottomSheet';
import {
  departureProblem, isReportedAtWithinHorizon, PING_SCHEDULE_HORIZON_MS,
  type DepartureProblem, type PingDeparture,
} from '../pingCreateBounds';
import { capitalize, dayDiff, dayWord, fmtTime, fmtWhen, fromNow, pt, shortDate } from './pingFormat';
import { ClockFields, clockParts, hour24, InlineError, nextQuarter, radioKeys, Spinner, type ClockValue } from './PingParts';
import { useMinuteTick } from './useMinuteTick';
import './ping.css';

/** map: a new Ping. edit: an own Ping. session: share the parked car. change: a new time for its Ping. */
export type PingCreateOrigin = 'map' | 'edit' | 'session' | 'change';

/** What saving a new time does to the Ping that is shared now. */
export type PingChangeEffect = 'keeps_until_saved' | 'cancels_claim' | 'ended' | 'none';

export interface PingCreateSheetProps {
  isOpen: boolean;
  origin: PingCreateOrigin;
  address: string;
  /** Prefill for an edit. A new Ping never gets a preselected time. */
  initial?: PingDeparture | null;
  changeEffect?: PingChangeEffect;
  driverName?: string | null;
  saving: boolean;
  /** Save failure, shown in the sheet. The same button retries. */
  error: string | null;
  /** Set once the save committed: the sheet shows the result until Done. */
  done?: PingDeparture | null;
  onSubmit: (departure: PingDeparture) => void;
  onEdit?: () => void;
  onClose: () => void;
  onDone?: () => void;
}

const DEPARTURE_PROBLEM_COPY: Readonly<Record<DepartureProblem, string>> = {
  none: 'ping_flow.choose_when',
  past: 'ping_modal.future_time_error',
  horizon: 'ping_errors.horizon',
};

export const departureProblemCopyKey = (problem: DepartureProblem) => DEPARTURE_PROBLEM_COPY[problem];

const PRESETS = [15, 30, 60] as const;
type Preset = typeof PRESETS[number] | 'custom' | null;
type CustomValue = ClockValue & { day: 'today' | 'tomorrow' };

const presetLabel = (minutes: number) => (minutes === 60 ? pt('preset_hour') : pt('preset_minutes', { min: minutes }));
const customFrom = (at: Date): CustomValue => ({ day: dayDiff(at) >= 1 ? 'tomorrow' : 'today', ...clockParts(at) });
const customToDate = (value: CustomValue): Date => {
  const at = new Date();
  if (value.day === 'tomorrow') at.setDate(at.getDate() + 1);
  at.setHours(hour24(value), value.m, 0, 0);
  return at;
};

export const PingCreateSheet: React.FC<PingCreateSheetProps> = props => {
  useLang();
  // Mounted per opening, so every sheet starts from its own defaults.
  return props.isOpen ? <OpenSheet {...props} /> : null;
};

const OpenSheet: React.FC<PingCreateSheetProps> = ({
  origin, address, initial, changeEffect = 'none', driverName, saving, error, done, onSubmit, onEdit, onClose, onDone,
}) => {
  const now = useMinuteTick();
  const laterOnly = origin === 'change';
  const prefill = initial?.mode === 'later' && initial.at ? initial.at : null;
  const [mode, setMode] = useState<'now' | 'later'>(laterOnly || prefill ? 'later' : 'now');
  const [preset, setPreset] = useState<Preset>(prefill ? 'custom' : null);
  const [presetAt, setPresetAt] = useState<Date | null>(null);
  const [custom, setCustom] = useState<CustomValue>(() => customFrom(prefill ?? nextQuarter()));
  const [problem, setProblem] = useState<DepartureProblem | null>(null);

  const customAt = useMemo(() => customToDate(custom), [custom]);
  const at = preset === 'custom' ? customAt : preset === null ? null : presetAt;
  const needsChoice = mode === 'later' && at === null;
  const tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(0, 0, 0, 0);
  const tomorrowOffered = tomorrow.getTime() <= now + PING_SCHEDULE_HORIZON_MS;

  const edited = () => { setProblem(null); onEdit?.(); };
  const choosePreset = (next: Preset) => {
    edited();
    setPreset(next);
    if (typeof next === 'number') setPresetAt(new Date(Date.now() + next * 60_000));
    if (next === 'custom') setCustom(customFrom(at && at.getTime() > Date.now() ? at : nextQuarter()));
  };
  const submit = () => {
    if (saving) return;
    const departure: PingDeparture = mode === 'now' ? { mode: 'now' } : { mode: 'later', at };
    const found = departureProblem(departure);
    setProblem(found);
    if (!found) onSubmit(departure);
  };

  const title = origin === 'edit' ? t('spot_details.edit_ping')
    : laterOnly ? pt('title_change') : pt('title_new');

  if (done) {
    const doneAt = done.mode === 'later' ? done.at : null;
    return (
      <BottomSheet isOpen className="pq-ping" ariaLabel={title} onClose={onDone ?? onClose}>
        <div className="p2-sheet p4-done" role="status">
          <span className="p4-done-icon" aria-hidden="true"><CheckCircle2 size={30} strokeWidth={2.2} /></span>
          <h2 className="p2-title">{pt(doneAt ? 'done_later_title' : 'done_now_title')}</h2>
          {doneAt && <p className="p3-time p4-done-time">{fmtTime(doneAt)}</p>}
          <p className="p4-done-sub">{doneAt
            ? pt('done_later_sub', { when: `${dayWord(doneAt, now)}${fromNow(doneAt, now) ? ` · ${fromNow(doneAt, now)}` : ''}` })
            : t('my_car.nearby_can_see')}</p>
          <button type="button" className="p2-primary p2-wide" onClick={onDone ?? onClose}>{pt('done')}</button>
        </div>
      </BottomSheet>
    );
  }

  const cta = origin === 'edit' ? pt('cta_update')
    : laterOnly ? (changeEffect === 'cancels_claim' ? pt('cta_change_claimed') : pt('cta_save_time'))
      : t(mode === 'later' ? 'ping_modal.schedule_ping' : 'ping_modal.ping_now');
  const busyText = origin === 'edit' || laterOnly ? pt('busy_update') : pt(mode === 'later' ? 'busy_schedule' : 'busy_share');
  const foot = saving ? pt('foot_saving')
    : needsChoice ? pt(laterOnly ? 'foot_choose_change' : 'foot_choose')
      : mode === 'now' ? pt('foot_now') : pt(origin === 'map' ? 'foot_rules' : 'foot_later');
  const note = !laterOnly || changeEffect === 'none' ? null
    : changeEffect === 'cancels_claim' ? pt('change_note_claimed', { name: driverName || pt('driver') })
      : pt(changeEffect === 'ended' ? 'change_note_ended' : 'change_note');
  const errorText = problem ? t(departureProblemCopyKey(problem)) : error;

  return (
    <BottomSheet isOpen className="pq-ping" locked={saving} ariaLabel={title} onClose={onClose}>
      <div className="p2-sheet" aria-busy={saving}>
        <header className="p2-head">
          {laterOnly ? (
            <div className="p4-head-back">
              <button type="button" className="p4-back" onClick={onClose} disabled={saving} aria-label={t('ping_modal.back')}>
                <ChevronLeft size={20} strokeWidth={2.4} aria-hidden="true" /></button>
              <h2 className="p2-title">{title}</h2>
            </div>
          ) : <h2 className="p2-title">{title}</h2>}
          <p className="p2-where"><MapPin size={15} strokeWidth={2.4} aria-hidden="true" />
            <span><span className="p2-sr">{pt('where_sr')} </span>{address}</span></p>
          {note && <p className={`p4-note${changeEffect === 'cancels_claim' ? ' is-warn' : ''}`}>
            <Info size={15} strokeWidth={2.3} aria-hidden="true" /><span>{note}</span></p>}
        </header>

        {!laterOnly && (
          <div className="p2-choice is-columns" role="radiogroup" aria-label={title} onKeyDown={radioKeys}>
            {(['now', 'later'] as const).map(kind => (
              <button key={kind} type="button" role="radio" aria-checked={mode === kind} disabled={saving} className="p2-tile"
                onClick={() => { setMode(kind); edited(); }}>
                <span className="p2-tile-icon">{kind === 'now'
                  ? <Zap size={18} strokeWidth={2.3} aria-hidden="true" /> : <Clock size={18} strokeWidth={2.3} aria-hidden="true" />}</span>
                <span className="p2-tile-text">
                  <span className="p2-tile-title">{t(kind === 'now' ? 'ping_modal.leaving_now' : 'ping_modal.leaving_later')}</span>
                  <span className="p2-tile-sub">{pt(kind === 'now' ? 'now_sub' : 'later_sub')}</span>
                </span>
                <span className="p2-check" aria-hidden="true"><Check size={13} strokeWidth={3.2} /></span>
              </button>
            ))}
          </div>
        )}

        {mode === 'later' && (
          <div className={`p2-when${laterOnly ? ' p4-when-first' : ''}`}>
            <p className="p2-label" id="p4-leave-in">{pt('leaving_in')}</p>
            <div className="p2-presets" role="radiogroup" aria-labelledby="p4-leave-in" onKeyDown={radioKeys}>
              {PRESETS.filter(minutes => isReportedAtWithinHorizon(now + minutes * 60_000, now)).map(minutes => (
                <button key={minutes} type="button" role="radio" aria-checked={preset === minutes} disabled={saving}
                  className="p2-chip" onClick={() => choosePreset(minutes)}>{presetLabel(minutes)}</button>
              ))}
              <button type="button" role="radio" aria-checked={preset === 'custom'} disabled={saving} className="p2-chip"
                onClick={() => choosePreset('custom')}>{pt('custom')}</button>
            </div>
            {preset === 'custom' && (
              <div className="p2-custom" role="group" aria-label={pt('custom_group')}>
                <div className="p2-seg" role="radiogroup" aria-label={pt('day')} onKeyDown={radioKeys}>
                  <button type="button" role="radio" aria-checked={custom.day === 'today'} disabled={saving}
                    onClick={() => { setCustom({ ...custom, day: 'today' }); edited(); }}>
                    <span>{pt('today')}</span><span className="p2-seg-sub">{shortDate(now)}</span></button>
                  {(tomorrowOffered || custom.day === 'tomorrow') && (
                    <button type="button" role="radio" aria-checked={custom.day === 'tomorrow'} disabled={saving}
                      onClick={() => { setCustom({ ...custom, day: 'tomorrow' }); edited(); }}>
                      <span>{pt('tomorrow')}</span><span className="p2-seg-sub">{shortDate(tomorrow)}</span></button>
                  )}
                </div>
                <ClockFields value={custom} disabled={saving} onChange={value => { setCustom({ ...custom, ...value }); edited(); }} />
              </div>
            )}
            {needsChoice ? (
              <div className="p2-result p3-result-empty" aria-live="polite">
                <CalendarClock size={18} strokeWidth={2.2} aria-hidden="true" />
                <span><span className="p2-result-value">{pt('choose_when')}</span>
                  <span className="p2-result-label">{pt('no_time_yet')}</span></span>
              </div>
            ) : at && (
              <div className="p2-result" aria-live="polite">
                <CalendarClock size={18} strokeWidth={2.2} aria-hidden="true" />
                <span><span className="p2-result-label">{pt('starts_sharing')}</span>
                  <span className="p2-result-value">{capitalize(fmtWhen(at, now))}
                    {fromNow(at, now) && <span className="p2-result-rel"> · {fromNow(at, now)}</span>}</span></span>
              </div>
            )}
          </div>
        )}
        {errorText && <InlineError>{errorText}</InlineError>}
        <button type="button" className="p2-primary p2-cta" onClick={submit} disabled={saving || needsChoice} aria-busy={saving || undefined}>
          {saving ? <><Spinner /><span>{busyText}</span></> : <span>{cta}</span>}
        </button>
        <p className="p2-foot">{foot}</p>
      </div>
    </BottomSheet>
  );
};
