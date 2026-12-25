import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LANG_EXPLICIT_KEY } from './deviceStatePolicy';
import {
  LANG_MARKER_TTL_MS,
  LANG_WRITE_TIMEOUT_MS,
  PREFS_WAIT_MS,
  createLanguageSyncController,
  type SupportedLanguage,
} from './languagePreference';

const server = (lang?: unknown) => ({ lang, fromCache: false, hasPendingWrites: false });
const cached = (lang?: unknown) => ({ lang, fromCache: true, hasPendingWrites: false });

interface PendingWrite { uid: string; lang: string; resolve: () => void; reject: () => void }

const setup = (options: { device?: SupportedLanguage; marker?: { lang: string; age?: number }; online?: boolean } = {}) => {
  const values = new Map<string, string>();
  const state = { device: options.device ?? 'en' as SupportedLanguage, online: options.online ?? true };
  if (options.marker) {
    values.set(LANG_EXPLICIT_KEY, JSON.stringify({ lang: options.marker.lang, at: Date.now() - (options.marker.age ?? 0) }));
  }
  const setDeviceLang = vi.fn((lang: SupportedLanguage) => { state.device = lang; });
  const writes: PendingWrite[] = [];
  const start = () => createLanguageSyncController({
    getDeviceLang: () => state.device,
    setDeviceLang,
    writeAccountLang: (uid, lang) => new Promise<void>((resolve, reject) => {
      writes.push({ uid, lang, resolve: () => resolve(), reject: () => reject(new Error('offline')) });
    }),
    storage: () => ({
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value); },
      removeItem: key => { values.delete(key); },
    }),
    isOnline: () => state.online,
  });
  const signIn = (controller: ReturnType<typeof start>, uid = 'a') => {
    controller.setAccount(uid);
    controller.confirmProfile(uid);
  };
  return { state, values, setDeviceLang, writes, start, signIn, hasMarker: () => values.has(LANG_EXPLICIT_KEY) };
};
const flush = () => vi.advanceTimersByTimeAsync(0);

describe('language sync controller', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('L1: an explicit choice wins over the account, is written, and its marker goes after the write', async () => {
    const h = setup({ device: 'es', marker: { lang: 'es' } });
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', server('en'));
    await flush();
    expect(h.state.device).toBe('es');
    expect(h.writes).toMatchObject([{ uid: 'a', lang: 'es' }]);
    expect(h.hasMarker()).toBe(true);
    h.writes[0].resolve();
    await flush();
    expect(h.hasMarker()).toBe(false);
  });

  it('L2: with no marker the account language is applied once', async () => {
    const h = setup();
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', server('es'));
    c.receivePreferences('a', server('es'));
    expect(h.setDeviceLang.mock.calls).toEqual([['es']]);
    await flush();
    expect(h.writes).toEqual([]);
  });

  it.each([undefined, null, 'fr', '', 'EN', 'español', 7])('L3: a missing or invalid account language (%s) takes the phone language', async lang => {
    const h = setup({ device: 'es' });
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', server(lang));
    await flush();
    expect(h.setDeviceLang).not.toHaveBeenCalled();
    expect(h.writes).toMatchObject([{ uid: 'a', lang: 'es' }]);
  });

  it('L4: a cached first snapshot changes nothing', () => {
    const h = setup({ device: 'es', marker: { lang: 'es' } });
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', cached('en'));
    expect(h.setDeviceLang).not.toHaveBeenCalled();
    expect(c.getState()).toBe('awaiting_prefs');
  });

  it('L5: with no answer in four seconds the phone language stays, and a later answer is applied', async () => {
    const h = setup();
    const c = h.start(); h.signIn(c);
    await vi.advanceTimersByTimeAsync(PREFS_WAIT_MS);
    expect(c.getState()).toBe('resolved');
    expect(h.setDeviceLang).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
    c.receivePreferences('a', server('es'));
    expect(h.state.device).toBe('es');
  });

  it('L5: a late answer does not undo a language picked in the meantime', async () => {
    const h = setup();
    const c = h.start(); h.signIn(c);
    await vi.advanceTimersByTimeAsync(PREFS_WAIT_MS);
    const chosen = c.choose('es');
    await flush();
    h.writes[0].resolve();
    await chosen;
    c.receivePreferences('a', server('en'));
    expect(h.state.device).toBe('es');
  });

  it('L6 and W2: offline, the choice survives a restart and is saved on the next online start', async () => {
    const h = setup({ device: 'es', marker: { lang: 'es' }, online: false });
    const first = h.start(); h.signIn(first);
    await flush();
    expect(h.writes).toHaveLength(1);
    h.writes[0].reject();
    await flush();
    expect(h.hasMarker()).toBe(true);
    first.dispose();

    h.state.online = true;
    const second = h.start(); h.signIn(second);
    second.receivePreferences('a', server('en'));
    await flush();
    expect(h.state.device).toBe('es');
    h.writes[1].resolve();
    await flush();
    expect(h.hasMarker()).toBe(false);
  });

  it('L7: a choice made before an interrupted sign-in still applies after it', async () => {
    const h = setup();
    await h.start().choose('es');
    expect(h.writes).toEqual([]);
    const relaunched = h.start(); h.signIn(relaunched);
    relaunched.receivePreferences('a', server('en'));
    await flush();
    expect(h.state.device).toBe('es');
    expect(h.writes).toMatchObject([{ lang: 'es' }]);
  });

  it('L8 and W3: after 24 hours the account wins again', () => {
    const h = setup({ device: 'es', marker: { lang: 'es', age: LANG_MARKER_TTL_MS } });
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', server('en'));
    expect(h.state.device).toBe('en');
    expect(h.hasMarker()).toBe(false);
  });

  it('L9: a write for one account never finishes for the next one', async () => {
    const h = setup();
    const c = h.start(); h.signIn(c, 'a');
    const chosen = c.choose('es');
    await flush();
    h.values.clear(); // log out
    c.setAccount(null);
    await c.choose('es'); // the next driver picks a language before signing in
    h.signIn(c, 'b');
    h.writes[0].resolve();
    await chosen;
    expect(h.hasMarker()).toBe(true);
    c.receivePreferences('a', server('en'));
    expect(h.state.device).toBe('es');
    c.receivePreferences('b', server('en'));
    await flush();
    expect(h.writes[1]).toMatchObject({ uid: 'b', lang: 'es' });
  });

  it('L10: a later change on another phone is applied once, and our own write does not loop', async () => {
    const h = setup();
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', server('en'));
    c.receivePreferences('a', server('es'));
    expect(h.setDeviceLang.mock.calls).toEqual([['es']]);
    const chosen = c.choose('en');
    await flush();
    h.writes[0].resolve();
    await chosen;
    c.receivePreferences('a', server('en'));
    expect(h.state.device).toBe('en');
    c.receivePreferences('a', server('es'));
    expect(h.state.device).toBe('es');
  });

  it('W1: the account value arriving before the write is confirmed does not flip the language back', async () => {
    const h = setup();
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', server('en'));
    const chosen = c.choose('es');
    await flush();
    c.receivePreferences('a', { lang: 'es', fromCache: false, hasPendingWrites: true });
    c.receivePreferences('a', server('en'));
    await flush();
    expect(h.state.device).toBe('es');
    h.writes.forEach(write => write.resolve());
    await chosen;
    expect(h.hasMarker()).toBe(false);
  });

  it('W1: an owed write is retried only once in a session', async () => {
    const h = setup({ device: 'es', marker: { lang: 'es' } });
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', server('en'));
    await flush(); h.writes[0].reject(); await flush();
    c.receivePreferences('a', server('en'));
    await flush(); h.writes[1].reject(); await flush();
    c.receivePreferences('a', server('en'));
    await flush();
    expect(h.writes).toHaveLength(2);
    expect(h.state.device).toBe('es');
  });

  it('W4: with nothing owed, a restart leaves both languages alone', async () => {
    const h = setup({ device: 'es' });
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', server('es'));
    await flush();
    expect(h.setDeviceLang).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  });

  it('W5: a failed save keeps the language on this phone and reports the failure', async () => {
    const h = setup();
    const c = h.start(); h.signIn(c);
    c.receivePreferences('a', server('en'));
    const chosen = c.choose('es');
    const failed = expect(chosen).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(LANG_WRITE_TIMEOUT_MS);
    await failed;
    expect(h.state.device).toBe('es');
    expect(h.hasMarker()).toBe(true);
    const retry = c.choose('es');
    await flush();
    h.writes[1].resolve();
    await expect(retry).resolves.toBeUndefined();
    expect(h.hasMarker()).toBe(false);
  });
});
