import { DEVICE_STATE_INVENTORY } from './deviceStatePolicy';
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Source contracts for CodeQL alert #3 (#400). They pin where the saved spot may
// be stored and that the map reaches it only through the account-keyed session
// hook, so a later change cannot quietly reintroduce a direct write of location
// data or an owner-less read. The behaviour itself is tested in
// utils/savedSpot.test.ts and hooks/useSavedSpotSession.test.tsx.

const appSources = execFileSync('git', ['ls-files', '*.ts', '*.tsx'], { encoding: 'utf8' })
  .split('\n')
  .filter(f => f && !/\.test\.tsx?$/.test(f) && !/^(functions|scripts|e2e|tests|test-fixtures|android|ios)\//.test(f));
const read = (f: string) => readFileSync(f, 'utf8');
const view = read('views/StreetParkingView.tsx');

function section(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  expect(from, `missing ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('saved-spot storage boundary', () => {
  it('only utils/savedSpot.ts touches the saved-spot key', () => {
    const offenders = appSources.filter(f => f !== 'utils/savedSpot.ts'
      && (/\bSAVED_SPOT_KEY\b/.test(read(f)) || /(get|set|remove)Item\(\s*['"`]pq_saved_spot/.test(read(f))));
    expect(offenders).toEqual([]);
  });

  it('no app code writes coordinates or the saved spot to web storage directly', () => {
    const locationValue = /(local|session)Storage\.setItem\([^;]*\b(lat|lng|latitude|longitude|coords|userLocation|savedSpot|withLinkedId)\b/;
    const offenders = appSources.filter(f => f !== 'utils/savedSpot.ts' && locationValue.test(read(f)));
    // The QA-only location burst (sessionStorage, QA package builds only) is the one known exception.
    expect(offenders.filter(f => !(f === 'views/StreetParkingView.tsx'
      && view.match(new RegExp(locationValue, 'g'))?.every(m => m.includes("'pq_qa_location_burst'"))))).toEqual([]);
  });

  it('the map view has no direct saved-spot storage calls left', () => {
    expect(view).not.toMatch(/localStorage\.(setItem|removeItem)\(\s*SAVED_SPOT_KEY/);
    expect(view).not.toContain('JSON.stringify(savedSpot)');
    expect(view).not.toContain('JSON.stringify(updated)');
    expect(view).not.toContain('setSavedSpot');
    const session = section(view, 'const savedSpotSession = useSavedSpotSession(', 'const savedSpot = savedSpotSession.savedSpot;');
    expect(session.startsWith('const savedSpotSession = useSavedSpotSession(user?.id ?? null,')).toBe(true);
    expect(session).toContain('watchSavedSpotExpiry(');
    expect(session).toContain('shouldRefreshSavedSpotOnForeground(');
    expect(session).not.toMatch(/localStorage|sessionStorage|SAVED_SPOT_KEY/);
  });

  it('only the storage module and the account-keyed session hook read or change the saved spot', () => {
    const api = /\b(readSavedSpot|writeSavedSpot|updateSavedSpot|clearSavedSpot|claimUnverifiedSavedSpot|discardUnverifiedSavedSpot|unverifiedSavedSpotIdentity)\(/;
    const callers = appSources.filter(f => api.test(read(f)));
    expect(callers.sort()).toEqual(['hooks/useSavedSpotSession.ts', 'utils/savedSpot.ts']);
  });

  it('the ownership prompt’s dismissal is app-session state from the hook, not map-local state', () => {
    // Map-local state reset on every remount (tab change, Sign Scanner) and brought the prompt back.
    expect(view).not.toMatch(/unverifiedSpotPromptDismissed|setUnverifiedSpotPromptDismissed/);
    expect(view).toContain('{savedSpotSession.unverifiedPromptVisible && (');
    expect(view).toContain('onDismiss={savedSpotSession.dismissUnverifiedPrompt}');
    // Memory only: the dismissal never reaches web storage.
    const hook = read('hooks/useSavedSpotSession.ts');
    expect(hook).toContain('const dismissedPrompts = new Set<string>();');
    expect(hook).not.toMatch(/(local|session)Storage/);
  });

  it('the app purges a stale saved spot at start and on resume, independent of the map', () => {
    expect(read('App.tsx')).toContain('useEffect(() => watchSavedSpotExpiry(), []);');
    expect(read('hooks/useSavedSpotSession.ts')).toContain('= watchSavedSpotExpiry');
    expect(read('utils/savedSpotLifecycle.ts')).toContain("CapacitorApp.addListener('resume'");
  });

  it('logout and account deletion clear the saved spot with all account-scoped storage', () => {
    const logout = section(read('database.ts'), 'export const logoutUser', 'await signOut(auth);');
    const deletion = section(read('App.tsx'), 'const clearLocalAccountState', '};');
    expect(logout).toContain("clearDeviceState('logout')");
    expect(deletion).toContain("clearDeviceState('deletion')");
    // The shared policy clears everything first, then puts back only its keep-list.
    expect(read('utils/deviceStatePolicy.ts')).toContain('storage.clear();');
    for (const body of [logout, deletion]) {
      const restored = [...body.matchAll(/localStorage\.setItem\('([^']+)'/g)].map(m => m[1]);
      expect(restored.every(k => ['theme', 'parqueen_lang', 'hasSeenOnboarding', 'parqueen_fcm_owner_uid'].includes(k))).toBe(true);
    }
    for (const entry of DEVICE_STATE_INVENTORY.filter(e => e.keepOn.length > 0)) {
      expect('pq_saved_spot'.startsWith(entry.key)).toBe(false);
    }
  });
});

describe('My Car Ping flow', () => {
  const ping = section(view, 'const handleMyCarPing = async', 'const handleSaveSpot = async');

  it('keeps the deterministic Ping id and Gate 1, and publishes through publishMyCarPing', () => {
    expect(ping).toContain('const spotId = myCarPingId(user.id, savedSpot.sessionId);');
    expect(ping).toContain('if (savedSpot.linkedPingId) {');
    expect(ping).toContain('pingExists: async () => (await getDoc(spotRef)).exists(),');
    expect(ping).toContain('linkPing: savedSpotSession.linkPing,');
    expect(ping).toContain('unlinkPing: savedSpotSession.unlinkPing,');
    expect(ping).not.toMatch(/await commitPingCreate\([^]*publishMyCarPing\(/);
    const failed = ping.slice(ping.indexOf("case 'failed': {"));
    expect(failed).not.toContain('setMyCarPingSuccess(');
    expect(failed).not.toContain('endSession(');
  });

  it('cancel and change-time unlink the Ping they acted on, by session', () => {
    expect(section(view, 'const cancelLinkedPing = async', 'const handleRemoveCar = async'))
      .toContain('savedSpotSession.unlinkPing(sessionId, linkedPingId);');
    expect(section(view, 'const changeLinkedPingTime = async', 'const doDeletePing = async'))
      .toContain('savedSpotSession.unlinkPing(sessionId, linkedPingId);');
  });

  it('new sessions record the owning account and are only created signed in', () => {
    expect(view.match(/ownerUid: user\.id,/g)).toHaveLength(2);
    expect(view.match(/ownerUid: user\?\.id \?\? null,/g)).toHaveLength(1); // QA simulate; create() rejects null
    expect(section(view, 'const saveMySpot = async', 'const saveMySpotFromCoords')).toContain('if (!userLocation || !user) return;');
  });

  it('a spot whose owner cannot be established is only shown after the user confirms it', () => {
    const prompt = section(view, 'savedSpotSession.unverifiedPromptVisible &&', '</AccessibleModal>');
    expect(prompt).toContain('savedSpotSession.claimUnverified()');
    expect(prompt).toContain('savedSpotSession.discardUnverified()');
    expect(prompt).not.toMatch(/savedSpot\.(address|lat|lng)/);
  });

  it('the ownership prompt opens with focus on its title, not on Not mine or Yes', () => {
    const prompt = section(view, 'savedSpotSession.unverifiedPromptVisible &&', '</AccessibleModal>');
    expect(prompt).toContain('initialFocusRef={unverifiedTitleRef}');
    expect(prompt).toMatch(/<p ref=\{unverifiedTitleRef\} tabIndex=\{-1\}[^>]*>\{t\('my_car\.unverified_title'\)\}<\/p>/);
  });
});
