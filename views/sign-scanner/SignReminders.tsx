import React, { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import { t, type Lang } from '../../i18n';
import { isNativeApp, openAppSettings } from '../../utils/nativeBridge';
import { findCleaningSuspension } from '../../services/cleaningSuspensions';
import { toNYCDateKey } from '../../utils/streetIntelligence';
import {
  addScannerReminder, availableLeads, cancelScannerReminder, checkScannerReminders, reminderTime, sameOccurrence,
  sessionScannerReminders, subscribeScannerReminders, type ReminderLead, type ReminderRule, type ScannerReminder, type ScannerReminderStatus,
} from '../../utils/scannerReminders';
import { formatClock, formatDate } from './signScannerPresentation';
import './signScanner.css';

const stamp = (at: number, lang: Lang) => `${formatDate(at, lang)}, ${formatClock(at, lang)}`;
const leadLabel = (lead: ReminderLead) =>
  lead === 'evening' ? t('scanner.lead_evening') : t('scanner.lead_minutes', { minutes: String(lead) });

interface SignReminderProps {
  rule: ReminderRule;
  startsAt: number;
  endsAt: number | null;
  now: number;
  lang: Lang;
  /** The parking session, when the driver said this sign is at their car. */
  sessionId?: string;
  /** That session already has ParQueen's own alert for this cleaning. It is never changed from here. */
  parkingAlert?: boolean;
}

type Step =
  | { name: 'closed' | 'choose' | 'saving' | 'off' | 'failed' | 'cancel-failed' | 'cancelled' }
  | { name: 'duplicate'; lead: ReminderLead; existing: ScannerReminder }
  | { name: 'alert-exists'; lead: ReminderLead }
  | { name: 'set'; reminder: ScannerReminder; earlierKept: boolean };

/** Reminder for the posted start on the open result. Scheduled means the phone confirmed it. */
export const SignReminder = ({ rule, startsAt, endsAt, now, lang, sessionId, parkingAlert }: SignReminderProps) => {
  const [step, setStep] = useState<Step>({ name: 'closed' });
  if (!isNativeApp()) return <p className="pq-scan-cond">{t('scanner.reminder_app_only')}</p>;
  const leads = availableLeads(startsAt, now);
  if (leads.length === 0 && step.name !== 'set') return null;
  // ParQueen cannot confirm that cleaning is not suspended, and every screen of a reminder says so.
  const caveat = rule === 'street-cleaning' && <p className="pq-scan-rem-note">{t('scanner.reminder_unchecked')}</p>;

  const save = async (lead: ReminderLead, replaceId?: number) => {
    setStep({ name: 'saving' });
    const added = await addScannerReminder({ rule, startsAt, endsAt, lead, sessionId, suspensionChecked: false }, replaceId)
      .catch(() => ({ status: 'failed' as const, reminder: undefined, earlierKept: false }));
    if (added.status === 'scheduled' && added.reminder) {
      setStep({ name: 'set', reminder: added.reminder, earlierKept: !!added.earlierKept });
    } else {
      setStep({ name: added.status === 'notifications-off' ? 'off' : 'failed' });
    }
  };
  const choose = (lead: ReminderLead) => {
    const [existing] = sameOccurrence(rule, startsAt);
    if (existing) setStep({ name: 'duplicate', lead, existing });
    else if (parkingAlert) setStep({ name: 'alert-exists', lead });
    else void save(lead);
  };
  const cancel = async (id: number) => {
    setStep({ name: await cancelScannerReminder(id) ? 'cancelled' : 'cancel-failed' });
  };

  return (
    <div className="pq-scan-advice">
      {step.name === 'set' ? (
        <>
          <p role="status"><Bell size={18} aria-hidden /><span>{t('scanner.reminder_scheduled', { when: stamp(step.reminder.at, lang) })}</span></p>
          <p className="pq-scan-rem-note">{t('scanner.reminder_delivery')}</p>
          {caveat}
          {step.earlierKept && <p className="pq-scan-rem-note" role="alert">{t('scanner.reminder_earlier_kept')}</p>}
          <button type="button" className="pq-scan-remind" onClick={() => { void cancel(step.reminder.id); }}>
            {t('scanner.reminder_cancel')}
          </button>
        </>
      ) : step.name === 'duplicate' ? (
        <>
          <p><Bell size={18} aria-hidden /><span>{t('scanner.reminder_duplicate', { when: stamp(step.existing.at, lang) })}</span></p>
          <button type="button" className="pq-scan-remind" onClick={() => { void save(step.lead, step.existing.id); }}>
            {t('scanner.reminder_replace', { time: formatClock(step.existing.at, lang) })}
          </button>
          <button type="button" className="pq-scan-remind" onClick={() => { void save(step.lead); }}>
            {t('scanner.reminder_keep_both')}
          </button>
          <button type="button" className="pq-scan-link" onClick={() => setStep({ name: 'closed' })}>{t('scanner.cancel')}</button>
        </>
      ) : step.name === 'alert-exists' ? (
        <>
          <p><Bell size={18} aria-hidden /><span>{t('scanner.reminder_alert_exists')}</span></p>
          <button type="button" className="pq-scan-remind" onClick={() => { void save(step.lead); }}>
            {t('scanner.reminder_keep_both')}
          </button>
          <button type="button" className="pq-scan-remind" onClick={() => setStep({ name: 'closed' })}>
            {t('scanner.reminder_keep_alert')}
          </button>
        </>
      ) : step.name === 'choose' ? (
        <>
          <p><Bell size={18} aria-hidden /><span>{t('scanner.reminder_choose')}</span></p>
          {caveat}
          {leads.map(lead => (
            <button key={lead} type="button" className="pq-scan-remind" onClick={() => choose(lead)}>
              {leadLabel(lead)} · {stamp(reminderTime(startsAt, lead), lang)}
            </button>
          ))}
          <p className="pq-scan-rem-note">{t('scanner.reminder_delivery')}</p>
        </>
      ) : (
        <>
          {step.name !== 'closed' && step.name !== 'saving' && (
            <p role="status"><span /><span>{t(`scanner.reminder_state.${step.name}`)}</span></p>
          )}
          {step.name === 'off' && (
            <button type="button" className="pq-scan-link" onClick={() => { void openAppSettings(); }}>{t('scanner.open_settings')}</button>
          )}
          <button type="button" className="pq-scan-remind" disabled={step.name === 'saving'} onClick={() => setStep({ name: 'choose' })}>
            <Bell size={16} aria-hidden />{t(step.name === 'saving' ? 'scanner.reminder_saving' : 'scanner.reminder_set_up')}
          </button>
        </>
      )}
    </div>
  );
};

/** The reminders tied to a parking session, kept current while its sheet is open. */
export function useSessionSignReminders(sessionId?: string): ScannerReminder[] {
  const [list, setList] = useState<ScannerReminder[]>(() => (sessionId ? sessionScannerReminders(sessionId) : []));
  useEffect(() => {
    const load = () => setList(sessionId ? sessionScannerReminders(sessionId) : []);
    load();
    return subscribeScannerReminders(load);
  }, [sessionId]);
  return list;
}

interface SignReminderListProps {
  lang: Lang;
  /** Where the list is shown. The scanner home and a parking session show nothing when there is none. */
  place?: 'scanner' | 'settings' | 'session';
  /** Only the reminders set for this parking session. */
  sessionId?: string;
}

/** Reminders already on this phone, so they can be cancelled after the result is gone. */
export const SignReminderList = ({ lang, place = 'scanner', sessionId }: SignReminderListProps) => {
  const [all, setReminders] = useState<ScannerReminderStatus[]>([]);
  const [failedId, setFailedId] = useState<number | null>(null);
  const [cancelledAt, setCancelledAt] = useState<number | null>(null);
  /** Cleaning reminders whose date has since been listed as suspended. */
  const [suspendedIds, setSuspendedIds] = useState<number[]>([]);

  useEffect(() => {
    if (!isNativeApp()) return;
    let current = true;
    const load = () => {
      void checkScannerReminders().then(async list => {
        if (!current) return;
        setReminders(list);
        const listed = await Promise.all(list.filter(r => r.rule === 'street-cleaning').map(r =>
          findCleaningSuspension(toNYCDateKey(new Date(r.startsAt)))
            .then(match => (match ? r.id : null))
            .catch(() => null))); // unknown: the "not checked" line already says so
        if (current) setSuspendedIds(listed.filter((id): id is number => id !== null));
      });
    };
    load();
    // checkScannerReminders writes only when it drops a passed record, so this cannot loop.
    const unsubscribe = subscribeScannerReminders(load);
    return () => { current = false; unsubscribe(); };
  }, []);

  const reminders = sessionId ? all.filter(r => r.sessionId === sessionId) : all;
  if (place === 'settings' ? !isNativeApp() : reminders.length === 0 && cancelledAt === null) return null;
  const titleId = `pq-scan-rem-h-${place}`;
  const cancel = (r: ScannerReminderStatus) => {
    void cancelScannerReminder(r.id).then(ok => {
      setFailedId(ok ? null : r.id);
      setCancelledAt(ok ? r.at : null);
    });
  };
  return (
    <section className="pq-scan-recent" aria-labelledby={titleId}>
      <div className="pq-scan-recent-head">
        <h2 id={titleId}>{t(place === 'scanner' ? 'scanner.reminder_list_title' : 'scanner.reminder_section_title')}</h2>
      </div>
      {cancelledAt !== null && (
        <p className="pq-scan-cond" role="status">
          {t('scanner.reminder_state.cancelled')}. {t('scanner.reminder_cancelled_detail', { time: formatClock(cancelledAt, lang) })}
        </p>
      )}
      {reminders.length === 0 && place === 'settings' && <p className="pq-scan-cond">{t('scanner.reminders_empty')}</p>}
      {reminders.length > 0 && (
        <ul className="pq-scan-recent-list">
          {reminders.map(r => (
            <li key={r.id} className="pq-scan-rem-row">
              <span className="pq-scan-row-title">{t(r.rule === 'street-cleaning' ? 'scanner.rule_cleaning' : 'scanner.rule_posted')}</span>
              <span className="pq-scan-row-meta">{t('scanner.reminder_row', { at: stamp(r.at, lang), start: stamp(r.startsAt, lang) })}</span>
              {!r.suspensionChecked && r.rule === 'street-cleaning' && <span className="pq-scan-row-meta">{t('scanner.reminder_unchecked')}</span>}
              {suspendedIds.includes(r.id) && (
                <span className="pq-scan-row-meta" role="status">
                  {t(r.health === 'ok' ? 'scanner.reminder_suspended' : 'scanner.reminder_suspended_unsure', { date: formatDate(r.startsAt, lang) })}
                </span>
              )}
              {r.health !== 'ok' && <span className="pq-scan-row-meta" role="status">{t(`scanner.reminder_health.${r.health}`)}</span>}
              {failedId === r.id && <span className="pq-scan-row-meta" role="alert">{t('scanner.reminder_state.cancel-failed')}</span>}
              <button type="button" className="pq-scan-link" onClick={() => cancel(r)}>{t('scanner.reminder_cancel')}</button>
            </li>
          ))}
        </ul>
      )}
      {place === 'settings' && <p className="pq-scan-rem-note">{t('scanner.reminders_foot')}</p>}
    </section>
  );
};
