import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEVICE_STATE_INVENTORY,
  clearDeviceState,
  registerLogoutCleanup,
  runLogoutCleanups,
} from './deviceStatePolicy';

class FakeStorage {
  values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}

let local: FakeStorage;
let session: FakeStorage;

/** Everything a driver can leave on a phone: one value for every key in the inventory, plus one nobody listed. */
const useAppAs = (account: string) => {
  for (const entry of DEVICE_STATE_INVENTORY) {
    const store = entry.store === 'local' ? local : session;
    store.setItem(entry.prefix ? `${entry.key}${account}` : entry.key, `${account}-value`);
  }
  local.setItem('some_future_key', `${account}-value`);
};
const keysOf = (store: FakeStorage) => [...store.values.keys()].sort();

beforeEach(() => {
  local = new FakeStorage();
  session = new FakeStorage();
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', session);
});

describe('device state keep-list', () => {
  it('keeps only the listed device preferences on log out', () => {
    useAppAs('driver-a');
    clearDeviceState('logout');
    expect(keysOf(local)).toEqual([
      'hasSeenOnboarding',
      'locationOffSince',
      'parqueen_analytics_pending_optout_v1_driver-a',
      'parqueen_lang',
      'parqueen_push_release_pending_v1',
      'parqueen_vehicle_hint_done_v1',
      'theme',
    ]);
    expect(keysOf(session)).toEqual(['parqueen:chunkReload:driver-a']);
  });

  it('keeps only appearance and language after account deletion', () => {
    useAppAs('driver-a');
    clearDeviceState('deletion');
    expect(keysOf(local)).toEqual(['parqueen_lang', 'theme']);
  });

  it('shows the next driver nothing the previous one saved', () => {
    useAppAs('driver-a');
    clearDeviceState('logout');
    for (const key of ['pq_saved_spot', 'pq_parking_timer', 'parqueen_recent_scans', 'lastReadChat_driver-a',
      'parqueen_onboarding_intent_v1', 'parqueen_lang_explicit_v1', 'locationAccessChoice', 'pendingUpdatesCount',
      'streetCleaningReminder', 'parqueen_push_device_id_v1', 'parqueen_age_range_asked_v1', 'some_future_key']) {
      expect(local.getItem(key), key).toBeNull();
    }
    // The second driver uses the phone and logs out too: still nothing from either of them.
    useAppAs('driver-b');
    clearDeviceState('logout');
    expect(local.getItem('pq_saved_spot')).toBeNull();
    expect(local.getItem('parqueen_recent_scans')).toBeNull();
  });

  it('gives everything back when the log out failed, without overwriting newer values', () => {
    useAppAs('driver-a');
    const before = new Map(local.values);
    const restore = clearDeviceState('logout');
    local.setItem('pq_saved_spot', 'newer');
    restore();
    expect(local.getItem('pq_saved_spot')).toBe('newer');
    before.delete('pq_saved_spot');
    for (const [key, value] of before) expect(local.getItem(key), key).toBe(value);
  });

  it('does not throw when storage is blocked', () => {
    vi.stubGlobal('localStorage', { getItem() { throw new Error('blocked'); }, clear() { throw new Error('blocked'); } });
    expect(() => clearDeviceState('logout')()).not.toThrow();
  });
});

describe('logout cleanups', () => {
  it('runs every cleanup and reports the ones that failed', async () => {
    const reminders = vi.fn();
    const off = registerLogoutCleanup('reminders', reminders);
    const offBroken = registerLogoutCleanup('broken', () => { throw new Error('no'); });
    await expect(runLogoutCleanups({ uid: 'driver-a', event: 'logout' })).resolves.toEqual(['broken']);
    expect(reminders).toHaveBeenCalledWith({ uid: 'driver-a', event: 'logout' });
    off(); offBroken();
    await expect(runLogoutCleanups({ uid: 'driver-a', event: 'logout' })).resolves.toEqual([]);
    expect(reminders).toHaveBeenCalledTimes(1);
  });

  it('gives up on a cleanup that never finishes', async () => {
    vi.useFakeTimers();
    const off = registerLogoutCleanup('stuck', () => new Promise<void>(() => {}));
    const result = runLogoutCleanups({ uid: null, event: 'deletion' });
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(result).resolves.toEqual(['stuck']);
    off();
    vi.useRealTimers();
  });
});

describe('storage inventory', () => {
  const SKIP = new Set(['node_modules', 'dist', 'functions', 'docs', 'android', 'ios', 'e2e', 'scripts', 'coverage', 'tests', 'public']);
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || SKIP.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
  });

  it('lists every storage key the app writes', () => {
    const listed = (key: string) => DEVICE_STATE_INVENTORY.some(entry => (entry.prefix ? key.startsWith(entry.key) || entry.key === key : key === entry.key));
    const unlisted: string[] = [];
    let found = 0;
    for (const file of files(process.cwd())) {
      const source = readFileSync(file, 'utf8');
      const constants = new Map([...source.matchAll(/const (\w+)(?:: string)? = ['"`]([^'"`$]+)['"`]/g)].map(m => [m[1], m[2]]));
      for (const match of source.matchAll(/[sS]torage\(?\)?\s*\??\.setItem\(\s*(?:['"]([^'"]+)['"]|`([^`$]*)[^`]*`|(\w+))/g)) {
        const key = match[1] ?? match[2] ?? constants.get(match[3]);
        if (!key) continue; // computed elsewhere, from a constant that is listed itself
        found += 1;
        if (!listed(key)) unlisted.push(`${relative(process.cwd(), file)}: ${key}`);
      }
    }
    expect(found).toBeGreaterThan(8);
    expect(unlisted).toEqual([]);
  });
});
