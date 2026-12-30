/**
 * What stays on this phone when a driver logs out or deletes their account (WP-02, Onboarding blueprint 5.2).
 *
 * Every localStorage and sessionStorage key the app uses is listed in DEVICE_STATE_INVENTORY.
 * Nothing survives unless its entry says so; an unlisted key is always removed. A repository test
 * scans the source, so a new key has to be classified here before it can ship.
 */

export type DeviceStateEvent = 'logout' | 'deletion';

export interface DeviceStateEntry {
  /** Exact key, or a prefix when `prefix` is true. */
  key: string;
  prefix?: true;
  store: 'local' | 'session';
  keepOn: readonly DeviceStateEvent[];
  why: string;
}

const NEVER: readonly DeviceStateEvent[] = [];
const BOTH: readonly DeviceStateEvent[] = ['logout', 'deletion'];
const LOGOUT_ONLY: readonly DeviceStateEvent[] = ['logout'];

export const THEME_KEY = 'theme';
export const LANG_KEY = 'parqueen_lang';
export const LANG_EXPLICIT_KEY = 'parqueen_lang_explicit_v1'; // gitleaks:allow (storage key name)
export const PUSH_DEVICE_ID_KEY = 'parqueen_push_device_id_v1';
export const PUSH_PAUSED_KEY = 'parqueen_push_paused_v1';
export const AGE_CONFIRMED_KEY = 'parqueen_age_18_confirmed_v1';
export const AGE_RANGE_ASKED_KEY = 'parqueen_age_range_asked_v1';
export const AI_PHOTO_CONSENT_KEY_PREFIX = 'parqueen_ai_photo_consent_v1_'; // gitleaks:allow (storage key name)

export const DEVICE_STATE_INVENTORY: readonly DeviceStateEntry[] = [
  // Preferences of the phone, not of the account.
  { key: THEME_KEY, store: 'local', keepOn: BOTH, why: 'appearance of this phone' },
  { key: LANG_KEY, store: 'local', keepOn: BOTH, why: 'language of this phone' },
  { key: 'hasSeenOnboarding', store: 'local', keepOn: LOGOUT_ONLY, why: 'the welcome story is not replayed after logging out' },
  { key: 'parqueen_vehicle_hint_done_v1', store: 'local', keepOn: LOGOUT_ONLY, why: 'one bit, no account identifier' },
  // A driver who turned analytics off while offline is still owed that change. The marker only ever blocks
  // collection, is never sent anywhere, and is removed as soon as the server confirms the choice.
  { key: 'parqueen_analytics_pending_optout_v1_', prefix: true, store: 'local', keepOn: LOGOUT_ONLY, why: 'an unsaved analytics opt-out must not be lost' },

  { key: 'locationOffSince', store: 'local', keepOn: LOGOUT_ONLY, why: 'one time, no place and no account: signing in again is not a new decision to turn location off' },

  // Account-scoped or location-scoped: always removed.
  { key: AGE_CONFIRMED_KEY, store: 'local', keepOn: NEVER, why: 'whoever signs in next confirms their own age' },
  { key: AGE_RANGE_ASKED_KEY, store: 'local', keepOn: NEVER, why: 'Apple is asked again for whoever uses the phone next' },
  { key: LANG_EXPLICIT_KEY, store: 'local', keepOn: NEVER, why: 'language choice waiting for an account' },
  { key: 'parqueen_onboarding_intent_v1', store: 'local', keepOn: NEVER, why: 'pending onboarding intention' },
  { key: 'locationAccessChoice', store: 'local', keepOn: NEVER, why: 'read again from the phone on the next start' },
  { key: 'hasSeenLocationPrompt', store: 'local', keepOn: NEVER, why: 'legacy location choice' },
  { key: 'parqueenAppTourSeen_v1', store: 'local', keepOn: NEVER, why: 'tour progress' }, // gitleaks:allow (storage key name)
  // Removed here and put back by logoutUser only when the server token could not be removed.
  { key: 'parqueen_fcm_owner_uid', store: 'local', keepOn: NEVER, why: 'account that owns the push registration' },
  { key: 'parqueen_fcm_owner_version', store: 'local', keepOn: NEVER, why: 'push registration version' },
  { key: 'parqueen_push_release_pending_v1', store: 'local', keepOn: LOGOUT_ONLY, why: 'one bit: this phone still owes the deletion of its push token' },
  { key: PUSH_DEVICE_ID_KEY, store: 'local', keepOn: NEVER, why: 'id of this phone in the account push list' },
  { key: PUSH_PAUSED_KEY, store: 'local', keepOn: NEVER, why: 'push pause chosen by this account' },
  { key: 'pendingUpdatesCount', store: 'local', keepOn: NEVER, why: 'unread count' },
  { key: 'lastViewedNotifications', store: 'local', keepOn: NEVER, why: 'read marker' },
  { key: 'lastReadChat_', prefix: true, store: 'local', keepOn: NEVER, why: 'conversation read markers' },
  { key: 'pq_messages_v1_', prefix: true, store: 'local', keepOn: NEVER, why: 'drafts, unconfirmed sends and the offline copy of the inbox' },
  { key: 'streetCleaningReminder', store: 'local', keepOn: NEVER, why: 'alert choice of this account' },
  { key: 'pq_parking_timer', store: 'local', keepOn: NEVER, why: 'parking timer' },
  { key: 'pq_saved_spot', store: 'local', keepOn: NEVER, why: 'saved parking location' },
  { key: 'pq_session_cleaning', store: 'local', keepOn: NEVER, why: 'next cleaning time of the parked session, for the Sign Scanner' },
  { key: 'pq_scanner_reminders', store: 'local', keepOn: NEVER, why: 'records of sign reminders (the phone notifications are cancelled separately)' },
  { key: 'parqueen_recent_scans', store: 'local', keepOn: NEVER, why: 'recent sign scans' },
  { key: AI_PHOTO_CONSENT_KEY_PREFIX, prefix: true, store: 'local', keepOn: NEVER, why: 'permission of this account to send sign photos to Google AI' },
  { key: 'parqueen_analytics_storage_probe_v1', store: 'local', keepOn: NEVER, why: 'momentary storage check' },

  { key: 'parqueen:chunkReload:', prefix: true, store: 'session', keepOn: BOTH, why: 'stops a reload loop after an update' },
  { key: 'pq_qa_location_burst', store: 'session', keepOn: NEVER, why: 'QA location samples' },
];

function isKept(store: DeviceStateEntry['store'], key: string, event: DeviceStateEvent): boolean {
  return DEVICE_STATE_INVENTORY.some(entry => entry.store === store
    && entry.keepOn.includes(event)
    && (entry.prefix ? key.startsWith(entry.key) : key === entry.key));
}

function storageFor(store: DeviceStateEntry['store']): Storage | null {
  try {
    return (store === 'local' ? globalThis.localStorage : globalThis.sessionStorage) ?? null;
  } catch {
    return null;
  }
}

function readAll(storage: Storage, store: DeviceStateEntry['store']): Map<string, string> {
  const values = new Map<string, string>();
  const keys = new Set(DEVICE_STATE_INVENTORY.filter(e => e.store === store && !e.prefix).map(e => e.key));
  if (typeof storage.key === 'function') {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== null) keys.add(key);
    }
  }
  for (const key of keys) {
    const value = storage.getItem(key);
    if (value !== null) values.set(key, value);
  }
  return values;
}

/**
 * Clears this phone's app storage down to the keep-list for `event`.
 * Returns a function that puts back what was removed, for a log out that fails and leaves the driver signed in.
 */
export function clearDeviceState(event: DeviceStateEvent): () => void {
  const removed: Array<[Storage, Map<string, string>]> = [];
  for (const store of ['local', 'session'] as const) {
    const storage = storageFor(store);
    if (!storage) continue;
    try {
      const before = readAll(storage, store);
      storage.clear();
      const lost = new Map<string, string>();
      for (const [key, value] of before) {
        if (isKept(store, key, event)) storage.setItem(key, value);
        else lost.set(key, value);
      }
      removed.push([storage, lost]);
    } catch {
      // Storage refused access. Logging out must still go ahead.
    }
  }
  return () => {
    for (const [storage, lost] of removed) {
      for (const [key, value] of lost) {
        try {
          if (storage.getItem(key) === null) storage.setItem(key, value);
        } catch { /* storage unavailable */ }
      }
    }
  };
}

// ─── Cleanup outside web storage (native reminders and similar) ───

export interface LogoutCleanupContext {
  /** The account that was signed in. */
  uid: string | null;
  event: DeviceStateEvent;
}
export type LogoutCleanup = (context: LogoutCleanupContext) => void | Promise<void>;

const CLEANUP_TIMEOUT_MS = 3_000;
const cleanups = new Map<string, LogoutCleanup>();

/**
 * Registers work that removes account data kept outside web storage, for example scheduled native reminders.
 * It runs after a successful log out or account deletion. Registering the same id again replaces it.
 */
export function registerLogoutCleanup(id: string, cleanup: LogoutCleanup): () => void {
  cleanups.set(id, cleanup);
  return () => { if (cleanups.get(id) === cleanup) cleanups.delete(id); };
}

/** Runs every registered cleanup. One that fails or hangs never blocks the others. Returns the ids that did not finish. */
export async function runLogoutCleanups(context: LogoutCleanupContext): Promise<string[]> {
  const results = await Promise.all([...cleanups].map(async ([id, cleanup]) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => cleanup(context)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), CLEANUP_TIMEOUT_MS); }),
      ]);
      return null;
    } catch {
      return id;
    } finally {
      clearTimeout(timer);
    }
  }));
  return results.filter((id): id is string => id !== null);
}
