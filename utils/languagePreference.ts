import { LANG_EXPLICIT_KEY } from './deviceStatePolicy';

/**
 * One owner for "which language wins" between this phone and the account
 * (WP-13, Onboarding blueprint 5.3: D6, D13, D20, D25).
 *
 * The controller is the only code that changes the app language because of account data. While an unexpired
 * explicit-choice marker exists, account data never changes the language: the marker is also the durable
 * record that the choice still has to reach the account.
 */

export type SupportedLanguage = 'en' | 'es';
export const LANG_MARKER_TTL_MS = 24 * 60 * 60 * 1000;
export const PREFS_WAIT_MS = 4_000;
export const LANG_WRITE_TIMEOUT_MS = 8_000;

export interface LanguageMarker { lang: SupportedLanguage; at: number }
type MarkerStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function isSupportedLanguage(value: unknown): value is SupportedLanguage {
  return value === 'en' || value === 'es';
}

export function readLanguageMarker(storage: MarkerStorage, now: number): LanguageMarker | null {
  try {
    const raw = storage.getItem(LANG_EXPLICIT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LanguageMarker> | null;
    if (parsed && isSupportedLanguage(parsed.lang) && typeof parsed.at === 'number'
      && parsed.at <= now && now - parsed.at < LANG_MARKER_TTL_MS) {
      return { lang: parsed.lang, at: parsed.at };
    }
    storage.removeItem(LANG_EXPLICIT_KEY);
  } catch { /* unreadable: treated as absent */ }
  return null;
}

export function writeLanguageMarker(storage: MarkerStorage, lang: SupportedLanguage, now: number): void {
  try { storage.setItem(LANG_EXPLICIT_KEY, JSON.stringify({ lang, at: now })); } catch { /* storage unavailable */ }
}

export function clearLanguageMarker(storage: MarkerStorage): void {
  try { storage.removeItem(LANG_EXPLICIT_KEY); } catch { /* storage unavailable */ }
}

export interface LanguageResolution {
  /** Language to show now, or null to leave the phone's language alone. */
  apply: SupportedLanguage | null;
  /** Language the account still needs, or null. */
  write: SupportedLanguage | null;
}

/** The precedence table (blueprint 5.3, step 4) for an authoritative account value. */
export function resolveLanguage(
  marker: LanguageMarker | null,
  accountLang: unknown,
  deviceLang: SupportedLanguage,
): LanguageResolution {
  if (marker) {
    return { apply: marker.lang !== deviceLang ? marker.lang : null, write: marker.lang };
  }
  if (isSupportedLanguage(accountLang)) {
    return { apply: accountLang !== deviceLang ? accountLang : null, write: null };
  }
  return { apply: null, write: deviceLang };
}

export interface LanguageSyncDependencies {
  getDeviceLang: () => SupportedLanguage;
  setDeviceLang: (lang: SupportedLanguage) => void;
  /** Writes only `lang` to the account. Resolves when the server acknowledges it. */
  writeAccountLang: (uid: string, lang: SupportedLanguage) => Promise<void>;
  storage: () => MarkerStorage;
  now?: () => number;
  isOnline?: () => boolean;
}

export type LanguageSyncState = 'idle' | 'awaiting_profile' | 'awaiting_prefs' | 'resolved';
export interface LanguagePreferenceSnapshot { lang: unknown; fromCache: boolean; hasPendingWrites: boolean }

export function createLanguageSyncController(deps: LanguageSyncDependencies) {
  const now = deps.now ?? (() => Date.now());
  const isOnline = deps.isOnline ?? (() => typeof navigator === 'undefined' || navigator.onLine !== false);
  let state: LanguageSyncState = 'idle';
  let uid: string | null = null;
  /** Bumped on every account change, so work started for one account can never finish for another. */
  let session = 0;
  let latest: LanguagePreferenceSnapshot | null = null;
  let authoritativeSeen = false;
  let retried = false;
  let lastWritten: SupportedLanguage | null = null;
  let userChanged = false;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;

  const marker = () => readLanguageMarker(deps.storage(), now());

  const persist = (lang: SupportedLanguage): Promise<void> => {
    const owner = uid;
    const ownSession = session;
    if (!owner) return Promise.reject(new Error('signed out'));
    return Promise.resolve().then(() => deps.writeAccountLang(owner, lang)).then(() => {
      if (ownSession !== session) return;
      lastWritten = lang;
      // A newer choice made while this write was travelling keeps its own marker.
      if (marker()?.lang === lang) clearLanguageMarker(deps.storage());
    });
  };

  const resolveAuthoritative = (accountLang: unknown) => {
    clearTimeout(waitTimer);
    authoritativeSeen = true;
    state = 'resolved';
    const result = resolveLanguage(marker(), accountLang, deps.getDeviceLang());
    // The driver changed the language while the account was still loading: that choice is newer.
    if (userChanged && !marker()) return;
    if (result.apply) deps.setDeviceLang(result.apply);
    if (result.write && result.write !== accountLang) void persist(result.write).catch(() => {});
    else if (result.write) clearLanguageMarker(deps.storage());
  };

  /** No authoritative answer in time, or offline: keep the phone's language and try an owed write once. */
  const resolveWithoutServer = () => {
    clearTimeout(waitTimer);
    if (state !== 'awaiting_prefs') return;
    state = 'resolved';
    const owed = marker();
    if (!owed) return;
    if (owed.lang !== deps.getDeviceLang()) deps.setDeviceLang(owed.lang);
    void persist(owed.lang).catch(() => {});
  };

  const reset = (nextUid: string | null) => {
    clearTimeout(waitTimer);
    session += 1;
    uid = nextUid;
    state = nextUid ? 'awaiting_profile' : 'idle';
    latest = null;
    authoritativeSeen = false;
    retried = false;
    lastWritten = null;
    userChanged = false;
  };

  return {
    getState: () => state,

    /** Signed in as `nextUid`, or signed out (null). Repeating the same account changes nothing. */
    setAccount(nextUid: string | null): void {
      if (nextUid === uid) return;
      reset(nextUid);
    },

    /** The account's profile exists. For a new account this is after its username was created. */
    confirmProfile(forUid: string): void {
      if (forUid !== uid || state !== 'awaiting_profile') return;
      state = 'awaiting_prefs';
      if (latest && !latest.fromCache && !latest.hasPendingWrites) {
        resolveAuthoritative(latest.lang);
        return;
      }
      if (!isOnline()) { resolveWithoutServer(); return; }
      waitTimer = setTimeout(resolveWithoutServer, PREFS_WAIT_MS);
    },

    receivePreferences(forUid: string, snapshot: LanguagePreferenceSnapshot): void {
      if (forUid !== uid) return;
      latest = snapshot;
      if (state === 'awaiting_profile' || snapshot.fromCache || snapshot.hasPendingWrites) return;
      if (!authoritativeSeen) { resolveAuthoritative(snapshot.lang); return; }

      const owed = marker();
      if (owed) {
        // Precedence window open: account data changes nothing. Retry the owed write once this session.
        if (snapshot.lang === owed.lang) { lastWritten = owed.lang; clearLanguageMarker(deps.storage()); return; }
        if (!retried) { retried = true; void persist(owed.lang).catch(() => {}); }
        return;
      }
      if (isSupportedLanguage(snapshot.lang) && snapshot.lang !== deps.getDeviceLang() && snapshot.lang !== lastWritten) {
        deps.setDeviceLang(snapshot.lang);
      }
      if (snapshot.lang === lastWritten) lastWritten = null; // our own write has echoed back
    },

    /**
     * The driver picked a language. It shows immediately. Signed out, the marker carries it to the account that
     * signs in next. Signed in, the returned promise settles when the account has it; it rejects when it could not
     * be saved in time, and the marker keeps the choice on this phone until it is.
     */
    async choose(lang: SupportedLanguage): Promise<void> {
      deps.setDeviceLang(lang);
      writeLanguageMarker(deps.storage(), lang, now());
      if (!uid) return;
      userChanged = true;
      const write = persist(lang);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          write,
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), LANG_WRITE_TIMEOUT_MS); }),
        ]);
      } finally {
        clearTimeout(timer);
        write.catch(() => {}); // a late failure after the timeout is already reported
      }
    },

    dispose(): void { reset(null); },
  };
}

export type LanguageSyncController = ReturnType<typeof createLanguageSyncController>;
