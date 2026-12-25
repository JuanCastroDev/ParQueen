import { isNativeApp } from './nativeBridge';
import {
  cancelAllDeviceReminders, cancelOnPhone, inReminderQueue, notificationsAllowed, pendingReminderIds, scheduleOnPhone,
  type ReminderDelivery,
} from './localReminders';
import { addNYCDateKeyDays, toNYCDateKey, uniqueNYCInstant } from './streetIntelligence';

/**
 * Reminders set from a scanned sign. Each one is independent, and none of them is the parking
 * timer or a Street Intelligence alert. The record is what the user needs to recognise and cancel
 * the reminder: never the photo, the sign text or the model's answer.
 */
export type ReminderRule = 'street-cleaning' | 'posted-restriction';
/** Minutes before the posted start, or 8 PM New York time the evening before. */
export type ReminderLead = 15 | 30 | 60 | 'evening';
const LEADS: ReminderLead[] = [15, 30, 60, 'evening'];

export interface ScannerReminder {
  /** Also the notification id on the phone. */
  id: number;
  rule: ReminderRule;
  startsAt: number;
  endsAt: number | null;
  lead: ReminderLead;
  at: number;
  source: 'scan' | 'scan-at-parked-car';
  sessionId?: string;
  suspensionChecked: boolean;
  createdAt: number;
}
/** ok: the phone holds it. missing: it does not. notifications-off: it does, but may not show it. */
export type ReminderHealth = 'ok' | 'missing' | 'notifications-off';
export type ScannerReminderStatus = ScannerReminder & { health: ReminderHealth };
export type NewScannerReminder = Pick<ScannerReminder, 'rule' | 'startsAt' | 'endsAt' | 'lead' | 'sessionId' | 'suspensionChecked'>;

const KEY = 'pq_scanner_reminders';
const SAME_OCCURRENCE_MS = 60_000;
const listeners = new Set<() => void>();
export function subscribeScannerReminders(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isReminder = (r: ScannerReminder | null): r is ScannerReminder =>
  !!r && Number.isInteger(r.id) && isTime(r.at) && isTime(r.startsAt) && LEADS.includes(r.lead)
  && (r.rule === 'street-cleaning' || r.rule === 'posted-restriction');

function read(): ScannerReminder[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter(isReminder) : [];
  } catch { return []; }
}
function write(list: ScannerReminder[]): void {
  localStorage.setItem(KEY, JSON.stringify([...list].sort((a, b) => a.at - b.at)));
  listeners.forEach(fn => fn());
}

/** Upcoming reminders, soonest first. */
export const listScannerReminders = (now = Date.now()): ScannerReminder[] => read().filter(r => r.at > now);

export function reminderTime(startsAt: number, lead: ReminderLead): number {
  if (lead !== 'evening') return startsAt - lead * 60_000;
  return uniqueNYCInstant(addNYCDateKeyDays(toNYCDateKey(new Date(startsAt)), -1), '20:00').getTime();
}
/** Only choices that are still in the future. */
export const availableLeads = (startsAt: number, now: number): ReminderLead[] =>
  LEADS.filter(lead => reminderTime(startsAt, lead) > now + 60_000);

/** Reminders for the same rule starting at the same moment. A different day is a different occurrence. */
export const sameOccurrence = (rule: ReminderRule, startsAt: number): ScannerReminder[] =>
  listScannerReminders().filter(r => r.rule === rule && Math.abs(r.startsAt - startsAt) < SAME_OCCURRENCE_MS);

function newId(taken: Set<number>): number {
  for (;;) {
    const id = 1000 + Math.floor(Math.random() * 2_000_000_000); // a positive 32-bit integer on Android
    if (!taken.has(id)) return id;
  }
}

export interface AddResult {
  status: ReminderDelivery;
  reminder?: ScannerReminder;
  /** Replace was asked for, but the earlier reminder could not be cancelled and is still set. */
  earlierKept?: boolean;
}

/** Sets a reminder. With replaceId, exactly that one is cancelled, and only after the new one is set. */
export const addScannerReminder = (input: NewScannerReminder, replaceId?: number): Promise<AddResult> =>
  inReminderQueue(async () => {
    if (!isNativeApp()) return { status: 'failed' };
    const reminder: ScannerReminder = {
      ...input,
      id: newId(new Set(read().map(r => r.id))),
      at: reminderTime(input.startsAt, input.lead),
      source: input.sessionId ? 'scan-at-parked-car' : 'scan',
      createdAt: Date.now(),
    };
    const status = await scheduleOnPhone(reminder.id, reminder.at, 'scanner');
    if (status !== 'scheduled') return { status };
    try {
      write([...read(), reminder]);
    } catch {
      // Without a record the user could never see or cancel it.
      await cancelOnPhone(reminder.id, 'scanner');
      return { status: 'failed' };
    }
    const earlierKept = replaceId !== undefined && !(await cancel(replaceId));
    return { status, reminder, earlierKept };
  });

async function cancel(id: number): Promise<boolean> {
  if (!await cancelOnPhone(id, 'scanner')) return false;
  try { write(read().filter(r => r.id !== id)); } catch { return false; }
  return true;
}
/** true only when both the phone's notification and the record are gone. */
export const cancelScannerReminder = (id: number): Promise<boolean> => inReminderQueue(() => cancel(id));

/** Upcoming reminders the driver tied to one parking session. */
export const sessionScannerReminders = (sessionId: string): ScannerReminder[] =>
  listScannerReminders().filter(r => r.sessionId === sessionId);
/** Only when the driver ticked it at End parking. Independent reminders are never touched. */
export const cancelSessionReminders = async (sessionId: string): Promise<void> => {
  for (const r of sessionScannerReminders(sessionId)) await cancelScannerReminder(r.id);
};

/**
 * Compares the records with what the phone holds. Run at app start and when a list of reminders
 * opens. Passed reminders are dropped; a phone notification with no record is cancelled.
 */
export const checkScannerReminders = (): Promise<ScannerReminderStatus[]> => inReminderQueue(async () => {
  const upcoming = listScannerReminders();
  if (!isNativeApp()) return upcoming.map(r => ({ ...r, health: 'missing' as const }));
  try {
    if (upcoming.length !== read().length) write(upcoming);
    const pending = await pendingReminderIds('scanner');
    const known = new Set(upcoming.map(r => r.id));
    for (const id of pending) if (!known.has(id)) await cancelOnPhone(id, 'scanner');
    const allowed = await notificationsAllowed();
    return upcoming.map(r => ({ ...r, health: !pending.has(r.id) ? 'missing' : allowed ? 'ok' : 'notifications-off' }));
  } catch {
    return upcoming.map(r => ({ ...r, health: 'missing' as const })); // could not confirm: say "may not appear"
  }
});

/** Logout and account deletion: cancels what the phone holds and drops the records. */
export async function forgetAllReminders(): Promise<void> {
  await cancelAllDeviceReminders();
  try { localStorage.removeItem(KEY); } catch { return; }
  listeners.forEach(fn => fn());
}
