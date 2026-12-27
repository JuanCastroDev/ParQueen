import React from 'react';
import { readFileSync } from 'node:fs';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const analyzeParkingSign = vi.fn();
const mocks = vi.hoisted(() => ({
  native: { value: false },
  findSuspension: vi.fn(),
  schedule: vi.fn(),
  cancel: vi.fn(),
  prepare: vi.fn(),
  consent: { value: true },
  savedSpot: vi.fn(),
  permission: vi.fn(),
  position: vi.fn(),
  grant: vi.fn(),
}));
vi.mock('../../utils/aiPhotoConsent', () => ({
  signedInAccountId: () => 'driver-1',
  hasAiPhotoConsent: () => mocks.consent.value,
  grantAiPhotoConsent: () => { mocks.grant(); mocks.consent.value = true; },
}));

const windowListeners = vi.hoisted(() => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };
  const listeners = new Map<string, Set<() => void>>();
  (globalThis as any).window = {
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
  };
  return listeners;
});

vi.mock('../../hooks/useSavedSpotSession', () => ({ useSavedSpotSession: () => ({ restore: mocks.savedSpot }) }));
vi.mock('../../utils/geolocation', () => ({ checkLocationPermission: mocks.permission, getCurrentPosition: mocks.position }));
vi.mock('../../services/geminiService', () => ({ analyzeParkingSign: (...args: any[]) => analyzeParkingSign(...args) }));
vi.mock('../../services/cleaningSuspensions', () => ({ findCleaningSuspension: mocks.findSuspension }));
vi.mock('../../utils/signScanner', async () => ({
  ...(await vi.importActual<typeof import('../../utils/signScanner')>('../../utils/signScanner')),
  prepareSignPhoto: mocks.prepare,
}));
vi.mock('../../utils/nativeBridge', () => ({ isNativeApp: () => mocks.native.value, openAppSettings: vi.fn() }));
vi.mock('../../utils/localReminders', () => {
  const held = new Set<number>();
  return {
    inReminderQueue: (job: () => Promise<unknown>) => job(),
    scheduleOnPhone: async (id: number, at: number) => { const r = await mocks.schedule(id, at); if (r === 'scheduled') held.add(id); return r; },
    cancelOnPhone: async (id: number) => { mocks.cancel(id); held.delete(id); return true; },
    pendingReminderIds: async () => new Set(held),
    notificationsAllowed: async () => true,
    cancelAllDeviceReminders: async () => held.clear(),
  };
});

import { SignScannerView, type SignScannerAndroidBackHandle } from './SignScannerView';
import { clearRecentScans, loadRecentScans, recordScan } from '../../utils/recentScans';
import { addScannerReminder, forgetAllReminders, listScannerReminders } from '../../utils/scannerReminders';
import { SignReminderList } from './SignReminders';
import { compareSignWithParking, markSessionAlert, rememberSessionCleaning } from '../../utils/parkingSignLink';
import type * as geminiService from '../../services/geminiService';
import { setLang, t } from '../../i18n';
import en from '../../i18n/en';
import es from '../../i18n/es';

/* ── harness ─────────────────────────────────────────────────────────────── */
type R = TestRenderer.ReactTestRenderer;
function collectText(node: TestRenderer.ReactTestInstance): string {
  const out: string[] = [];
  const visit = (n: TestRenderer.ReactTestInstance) => {
    for (const c of (n.children ?? [])) {
      if (typeof c === 'string') out.push(c);
      else visit(c as TestRenderer.ReactTestInstance);
    }
  };
  visit(node);
  return out.join(' ');
}
const textOf = (r: R) => collectText(r.root);
const buttons = (r: R) => r.root.findAllByType('button');
const buttonWith = (r: R, label: string) => {
  const b = buttons(r).find(x => collectText(x).includes(label) || x.props['aria-label'] === label);
  if (!b) throw new Error(`no button "${label}" in: ${textOf(r)}`);
  return b;
};
const hasButton = (r: R, label: string) => buttons(r).some(x => collectText(x).includes(label) || x.props['aria-label'] === label);
const click = async (r: R, label: string) => { await act(async () => { buttonWith(r, label).props.onClick(); }); };
const flush = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

async function mount(props: React.ComponentProps<typeof SignScannerView> = {}, inputClick = vi.fn()) {
  let r: R;
  await act(async () => {
    r = TestRenderer.create(<SignScannerView {...props} />, {
      createNodeMock: (el) => (el.type === 'input' ? { click: inputClick, addEventListener() {}, removeEventListener() {} } : null),
    });
  });
  return r!;
}
async function takePhoto(r: R) {
  const file = new Blob([Uint8Array.from([137, 80, 78, 71])], { type: 'image/png' });
  await act(async () => {
    r.root.findByType('input').props.onChange({ target: { files: [file], value: 'sign.png' } });
    await flush();
  });
}
/** New York wall-clock ISO without an offset, the way the model writes posted times. */
const nyLocal = (at: number) => new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
}).format(at).replace(' ', 'T');
const answer = (result: any) => ('ok' in result ? result : { ok: true, result });
const failed = (reason: string) => ({ ok: false, reason });
async function scanWith(r: R, result: unknown) {
  analyzeParkingSign.mockResolvedValueOnce(answer(result));
  await click(r, t('scanner.cta'));
  await takePhoto(r);
  await act(async () => { buttonWith(r, t('scanner.read_cta')).props.onClick(); await flush(); });
}

beforeEach(() => {
  setLang('en');
  mocks.consent.value = true;
  mocks.grant.mockReset();
  mocks.savedSpot.mockReset().mockReturnValue(null);
  mocks.permission.mockReset().mockResolvedValue({ status: 'granted' });
  mocks.position.mockReset().mockResolvedValue({ coords: { latitude: 40.7, longitude: -73.9, accuracy: 10 } });
  analyzeParkingSign.mockReset();
  mocks.native.value = false;
  mocks.findSuspension.mockReset().mockResolvedValue(null);
  mocks.schedule.mockReset().mockResolvedValue('scheduled');
  mocks.cancel.mockReset();
  mocks.prepare.mockReset().mockResolvedValue({ ok: true, imageData: 'aGVsbG8=' });
  clearRecentScans();
});
afterEach(async () => { vi.useRealTimers(); await forgetAllReminders(); });

/* ── home ────────────────────────────────────────────────────────────────── */
describe('Sign Scanner home', () => {
  it('is a single-purpose screen: one title, one back control, one primary action', async () => {
    const r = await mount();
    const h1 = r.root.findAllByType('h1');
    expect(h1).toHaveLength(1);
    expect(collectText(h1[0])).toBe('Sign Scanner');
    expect(collectText(r.root.findAllByType('h2')[0])).toBe('Know before you park.');
    const backs = buttons(r).filter(b => /^Back to/.test(b.props['aria-label'] ?? ''));
    expect(backs).toHaveLength(1);
    expect(backs[0].props['aria-label']).toBe('Back to the map');
    const primaries = buttons(r).filter(b => b.props.className === 'pq-scan-cta');
    expect(primaries).toHaveLength(1);
    expect(collectText(primaries[0])).toContain('Scan a Sign');
  });

  it('carries no retired tools, placeholders, or gallery option', async () => {
    const text = textOf(await mount());
    for (const gone of ['Parking Tools', 'Hydrant', 'Am I Safe', 'Soon', 'Choose a Photo', 'Choose from photos', 'gallery']) {
      expect(text).not.toContain(gone);
    }
  });

  it('does not claim accuracy or guarantee legality anywhere on the home screen', async () => {
    const text = textOf(await mount());
    for (const banned of ['Accurate', 'guarantee', 'GUARANTEED', '100%', 'LEGAL', 'legal to park', 'LIVE']) {
      expect(text).not.toContain(banned);
    }
  });

  it('renders no Recent section at all until a real scan exists', async () => {
    const r = await mount();
    expect(textOf(r)).not.toContain('Recent scans');
    expect(textOf(r)).toContain('Get the whole pole in frame.');
  });

  it('lists real local history, compacts the hero, and drops the tip', async () => {
    recordScan({ status: 'CONDITIONAL', explanation: 'Street cleaning Tuesday 11:30 AM.' });
    const r = await mount();
    const text = textOf(r);
    expect(text).toContain('Recent scans');
    expect(text).toContain('Street cleaning Tuesday 11:30 AM.');
    expect(text).toContain('Conditional');
    expect(text).not.toContain('Get the whole pole in frame.');
    expect(r.root.findAll(n => n.props?.className === 'pq-scan-hero pq-scan-hero--compact')).toHaveLength(1);
  });

  it('back control leaves to the map', async () => {
    const onBack = vi.fn();
    const r = await mount({ onBack });
    await click(r, 'Back to the map');
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('clears recent scans with an undo', async () => {
    recordScan({ status: 'YES', explanation: 'Two-hour parking.' });
    const r = await mount();
    await click(r, 'Clear recent scans');
    expect(textOf(r)).not.toContain('Two-hour parking.');
    expect(loadRecentScans()).toHaveLength(0);
    expect(textOf(r)).toContain('Recent scans cleared');
    await click(r, 'Undo');
    expect(textOf(r)).toContain('Two-hour parking.');
    expect(loadRecentScans()).toHaveLength(1);
  });
});

/* ── camera ──────────────────────────────────────────────────────────────── */
describe('Sign Scanner camera capture', () => {
  it('uses one camera-only file input: no gallery, no plugin', async () => {
    const r = await mount();
    const inputs = r.root.findAllByType('input');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].props.type).toBe('file');
    expect(inputs[0].props.accept).toBe('image/*');
    expect(inputs[0].props.capture).toBe('environment');
    expect(inputs[0].props.multiple).toBeUndefined();
  });

  it('opens the camera directly from Scan a Sign and ignores a second tap while it is open', async () => {
    const inputClick = vi.fn();
    const r = await mount({}, inputClick);
    await act(async () => {
      buttonWith(r, 'Scan a Sign').props.onClick();
      buttonWith(r, 'Scan a Sign').props.onClick();
    });
    expect(inputClick).toHaveBeenCalledTimes(1);
  });

  it('explains calmly when the camera returns without a photo', async () => {
    vi.useFakeTimers();
    const r = await mount();
    await click(r, 'Scan a Sign');
    await act(async () => {
      windowListeners.get('focus')?.forEach(fn => fn());
      vi.advanceTimersByTime(1300);
    });
    expect(textOf(r)).toContain('No photo was taken.');
    await click(r, 'Dismiss');
    expect(textOf(r)).not.toContain('No photo was taken.');
  });

  it('does not show the no-photo hint when a photo arrives', async () => {
    vi.useFakeTimers();
    const r = await mount();
    await click(r, 'Scan a Sign');
    await takePhoto(r);
    await act(async () => {
      windowListeners.get('focus')?.forEach(fn => fn());
      vi.advanceTimersByTime(1300);
    });
    expect(textOf(r)).not.toContain('No photo was taken.');
    expect(textOf(r)).toContain('Is the whole sign readable?');
  });
});

/* ── preview & reading ───────────────────────────────────────────────────── */
describe('Sign Scanner preview and reading', () => {
  it('previews the photo and waits for an explicit read before calling the model', async () => {
    const r = await mount();
    await click(r, 'Scan a Sign');
    await takePhoto(r);
    expect(analyzeParkingSign).not.toHaveBeenCalled();
    expect(r.root.findAllByType('img')).toHaveLength(1);
    expect(r.root.findAll(n => n.props?.className === 'pq-scan-photo')).toHaveLength(1);
    expect(hasButton(r, 'Retake')).toBe(true);
    expect(buttonWith(r, 'Discard photo and go back')).toBeDefined();
  });

  it('keeps the full sign visible (object-fit: contain on the photo frame)', () => {
    const css = readFileSync(new URL('./signScanner.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.pq-scan-photo img\s*\{[^}]*object-fit:\s*contain/);
  });

  it('prevents duplicate submissions from a double tap', async () => {
    let resolveCall: (v: any) => void = () => {};
    analyzeParkingSign.mockImplementation(() => new Promise(res => { resolveCall = res; }));
    const r = await mount();
    await click(r, 'Scan a Sign');
    await takePhoto(r);
    const read = buttonWith(r, 'Read this sign');
    await act(async () => { read.props.onClick(); read.props.onClick(); });
    expect(analyzeParkingSign).toHaveBeenCalledTimes(1);
    await act(async () => { resolveCall(answer({ status: 'YES', explanation: 'ok' })); await flush(); });
  });

  it('announces the reading state politely for screen readers', async () => {
    analyzeParkingSign.mockImplementation(() => new Promise(() => {}));
    const r = await mount();
    await click(r, 'Scan a Sign');
    await takePhoto(r);
    await act(async () => { buttonWith(r, 'Read this sign').props.onClick(); });
    const live = r.root.findAll(n => n.props?.['aria-live'] === 'polite');
    expect(live.length).toBeGreaterThan(0);
    expect(collectText(live[0])).toContain('Reading the sign');
  });

  it('cancel while reading returns home and drops the late result', async () => {
    let resolveCall: (v: any) => void = () => {};
    analyzeParkingSign.mockImplementation(() => new Promise(res => { resolveCall = res; }));
    const r = await mount();
    await click(r, 'Scan a Sign');
    await takePhoto(r);
    await act(async () => { buttonWith(r, 'Read this sign').props.onClick(); });
    await click(r, 'Cancel');
    expect(textOf(r)).toContain('Know before you park.');
    await act(async () => { resolveCall(answer({ status: 'YES', explanation: 'Late answer.' })); await flush(); });
    expect(textOf(r)).toContain('Know before you park.');
    expect(textOf(r)).not.toContain('Late answer.');
    expect(loadRecentScans()).toHaveLength(0);
  });

  it('discarding the preview returns home without calling the model', async () => {
    const r = await mount();
    await click(r, 'Scan a Sign');
    await takePhoto(r);
    await click(r, 'Discard photo and go back');
    expect(textOf(r)).toContain('Know before you park.');
    expect(r.root.findAllByType('img')).toHaveLength(0);
    expect(analyzeParkingSign).not.toHaveBeenCalled();
  });
});

/* ── results ─────────────────────────────────────────────────────────────── */
describe('Sign Scanner results', () => {
  it('YES: hedged verdict, the interpretation, then the AI/legal boundary', async () => {
    const r = await mount();
    await scanWith(r, { status: 'YES', explanation: 'The interpreted schedule allows parking.' });
    const text = textOf(r);
    expect(text).toContain('What the sign appears to say');
    expect(text).toContain('Parking appears allowed');
    expect(text).toContain('An AI reading of your photo, not verified legal permission.');
    expect(text).toContain('It can be incomplete or wrong.');
    expect(text.indexOf('The interpreted schedule allows parking.'))
      .toBeLessThan(text.indexOf('An AI reading of your photo'));
    expect(text).not.toMatch(/you can park here|guarantee|legal to park/i);
  });

  it('NO: hedged prohibition, still marked as an interpretation', async () => {
    const r = await mount();
    await scanWith(r, { status: 'NO', explanation: 'No parking 8 AM to 6 PM.', actionableAdvice: 'Find another spot.' });
    const text = textOf(r);
    expect(text).toContain('Parking appears prohibited');
    expect(text).toContain('Find another spot.');
    expect(text).toContain('not verified legal permission');
  });

  it('CONDITIONAL without timestamps stays a conditional interpretation, not an unreadable error', async () => {
    const r = await mount();
    await scanWith(r, { status: 'CONDITIONAL', explanation: 'Depends on the day.', restrictionStartsAt: null, restrictionEndsAt: null });
    const text = textOf(r);
    expect(text).toContain('Depends on conditions');
    expect(text).toContain('Depends on the day.');
    expect(text).toContain('It may depend on the day or time, or part of the sign may be hard to read.');
    expect(text).toContain('not verified legal permission');
    expect(text).not.toContain("We couldn't read that sign.");
    expect(text).not.toContain('Unclear from this photo');
    // Primary action is unchanged; retake is offered, not forced.
    expect(collectText(buttons(r).find(b => b.props.className === 'pq-scan-cta')!)).toContain('Back to map');
    expect(hasButton(r, 'Photo unclear? Retake it')).toBe(true);
    // And it is recorded like any other interpretation.
    expect(loadRecentScans()[0].status).toBe('CONDITIONAL');
  });

  it('never states parking is definitely lawful for a conditional result', async () => {
    // An ordinary weekday: on a major holiday the screen adds a "legal holiday" note.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-10T15:00:00-04:00') });
    const r = await mount();
    await scanWith(r, { status: 'CONDITIONAL', explanation: 'Depends on the day.' });
    const text = textOf(r);
    expect(text).not.toMatch(/you can park|parking is allowed|legal to park|legally park|is legal/i);
    // The only mention of legality is the explicit negation.
    expect(text.match(/legal/gi)).toEqual(['legal']);
    expect(text).toContain('not verified legal permission');
    vi.useRealTimers();
  });

  it('names today, not an unshown date, on a major holiday with no posted time', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T12:00:00-05:00') });
    const r = await mount();
    await scanWith(r, { status: 'YES', explanation: 'Two-hour parking.' });
    expect(textOf(r)).toContain('Today is a major legal holiday. Some rules may not be in effect.');
    expect(textOf(r)).not.toContain('That date');
    vi.useRealTimers();
  });

  it('shows a posted time only when the service returned a usable one', async () => {
    const r = await mount();
    await scanWith(r, { status: 'CONDITIONAL', explanation: 'Cleaning soon.', restrictionStartsAt: nyLocal(Date.now() + 90 * 60_000) });
    expect(textOf(r)).toContain('Posted to start');
    const r2 = await mount();
    await scanWith(r2, { status: 'CONDITIONAL', explanation: 'Old time.', restrictionStartsAt: '2001-01-01T10:00:00' });
    expect(textOf(r2)).not.toContain('Posted to start');
  });

  it('never calls a cleaning suspension absent: unlisted says not checked, listed says suspended', async () => {
    const reading = { status: 'CONDITIONAL', explanation: 'Street cleaning.', restrictionStartsAt: nyLocal(Date.now() + 90 * 60_000) };
    const r = await mount();
    await scanWith(r, reading);
    expect(textOf(r)).toContain('Suspension not checked');
    mocks.findSuspension.mockResolvedValue({ label: 'Holiday' });
    const r2 = await mount();
    await scanWith(r2, reading);
    expect(textOf(r2)).toContain('Street cleaning listed as suspended');
    expect(textOf(r2)).not.toContain('Suspension not checked');
  });

  it('records the scan and highlights it on the home screen afterwards', async () => {
    const r = await mount();
    await scanWith(r, { status: 'YES', explanation: 'Parking allowed after 6pm.' });
    await click(r, 'Back to Sign Scanner');
    expect(textOf(r)).toContain('Parking allowed after 6pm.');
    expect(r.root.findAll(n => n.props?.className === 'pq-scan-row pq-scan-row--new')).toHaveLength(1);
  });

  it('Back to map leaves; Scan another sign opens the camera again', async () => {
    const onBack = vi.fn();
    const inputClick = vi.fn();
    const r = await mount({ onBack }, inputClick);
    await scanWith(r, { status: 'YES', explanation: 'ok' });
    inputClick.mockClear();
    await act(async () => { windowListeners.get('focus')?.forEach(fn => fn()); });
    await click(r, 'Scan another sign');
    expect(inputClick).toHaveBeenCalledTimes(1);
    await click(r, 'Back to map');
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

/* ── reminders: independent phone notifications (approved C1–C3) ─────────── */
describe('Sign Scanner reminders', () => {
  const later = () => ({ status: 'YES', explanation: 'Two-hour parking.', restrictionStartsAt: nyLocal(Date.now() + 3 * 3600_000) });
  const press = async (r: R, label: string) => { await act(async () => { buttonWith(r, label).props.onClick(); await flush(); }); };

  it('schedules the chosen lead and says so only after the phone confirms', async () => {
    mocks.native.value = true;
    const r = await mount();
    await scanWith(r, later());
    await press(r, 'Set a reminder');
    expect(mocks.schedule).not.toHaveBeenCalled();
    await press(r, '30 minutes before');
    const [saved] = listScannerReminders();
    expect(saved.startsAt - saved.at).toBe(30 * 60_000);
    expect(textOf(r)).toContain('Reminder scheduled for');
    await press(r, 'Cancel reminder');
    expect(listScannerReminders()).toHaveLength(0);
  });

  it('records nothing when notifications are off', async () => {
    mocks.native.value = true;
    mocks.schedule.mockResolvedValue('notifications-off');
    const r = await mount();
    await scanWith(r, later());
    await press(r, 'Set a reminder');
    await press(r, '15 minutes before');
    expect(textOf(r)).toContain('Notifications are off, so no reminder was set.');
    expect(listScannerReminders()).toHaveLength(0);
  });

  it('asks before duplicating a reminder for the same restriction', async () => {
    mocks.native.value = true;
    const reading = later();
    const r = await mount();
    await scanWith(r, reading);
    await press(r, 'Set a reminder');
    await press(r, '30 minutes before');
    const r2 = await mount();
    await scanWith(r2, reading);
    await press(r2, 'Set a reminder');
    await press(r2, '15 minutes before');
    expect(mocks.schedule).toHaveBeenCalledTimes(1);
    await press(r2, 'Replace the');
    expect(listScannerReminders()).toHaveLength(1);
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
  });

  it.each(['NO', 'CONDITIONAL'])('offers none for an unsettled or prohibited %s reading', async (status) => {
    mocks.native.value = true;
    const r = await mount();
    await scanWith(r, { ...later(), status });
    expect(hasButton(r, 'Set a reminder')).toBe(false);
  });

  it('on the web says reminders need the phone app', async () => {
    const r = await mount();
    await scanWith(r, later());
    expect(hasButton(r, 'Set a reminder')).toBe(false);
    expect(textOf(r)).toContain('Reminders are available in the ParQueen phone app.');
  });
});

/* ── errors ──────────────────────────────────────────────────────────────── */
describe('Sign Scanner errors', () => {
  const primary = (r: R) => collectText(buttons(r).find(b => b.props.className === 'pq-scan-cta')!);

  it('unreadable: leads with Retake, offers the same photo again, no AI disclaimer, nothing recorded', async () => {
    const r = await mount();
    await scanWith(r, failed('invalid'));
    const text = textOf(r);
    expect(text).toContain("We couldn't read that sign.");
    expect(text.split("We couldn't read that sign.").length - 1).toBe(1);
    expect(text).not.toContain('An AI reading of your photo');
    expect(primary(r)).toContain('Retake photo');
    expect(hasButton(r, 'Try this photo again')).toBe(true);
    expect(loadRecentScans()).toHaveLength(0);
  });

  it('unavailable: leads with Try again on the same photo', async () => {
    const r = await mount();
    await scanWith(r, failed('unavailable'));
    expect(textOf(r)).toContain('Sign reading is unavailable right now.');
    expect(primary(r)).toContain('Try again');
    analyzeParkingSign.mockResolvedValueOnce(answer({ status: 'YES', explanation: 'Now it worked.' }));
    await act(async () => { buttonWith(r, 'Try again').props.onClick(); await flush(); });
    expect(analyzeParkingSign).toHaveBeenCalledTimes(2);
    expect(textOf(r)).toContain('Now it worked.');
  });

  it('a thrown call is treated as unavailable, not as a bad photo', async () => {
    analyzeParkingSign.mockRejectedValueOnce(new Error('network'));
    const r = await mount();
    await click(r, 'Scan a Sign');
    await takePhoto(r);
    await act(async () => { buttonWith(r, 'Read this sign').props.onClick(); await flush(); });
    expect(textOf(r)).toContain('Sign reading is unavailable right now.');
  });

  it('a photo that cannot be prepared is never sent', async () => {
    mocks.prepare.mockResolvedValue(failed('unsupported-image'));
    const r = await mount();
    await click(r, 'Scan a Sign');
    await takePhoto(r);
    expect(textOf(r)).toContain("That image can't be used");
    expect(analyzeParkingSign).not.toHaveBeenCalled();
    expect(hasButton(r, 'Try this photo again')).toBe(false);
  });

  it('a signed-out session offers no pointless retry', async () => {
    const r = await mount();
    await scanWith(r, failed('account'));
    expect(textOf(r)).toContain('Sign in again');
    expect(hasButton(r, 'Try again')).toBe(false);
  });

  it('the dev preview mock keeps the real reader signature', async () => {
    const mock = await import('../../docs/previews/sign-scanner/mockGeminiService');
    const read: typeof geminiService.analyzeParkingSign = mock.analyzeParkingSign;
    expect(typeof read).toBe('function');
  });
});

/* ── Android Back ────────────────────────────────────────────────────────── */
describe('Sign Scanner Android Back', () => {
  it('returns nested scan states to the scanner home without leaving', async () => {
    const onBack = vi.fn();
    const backRef = { current: null as SignScannerAndroidBackHandle | null };
    const r = await mount({ onBack, androidBackRef: backRef });
    await scanWith(r, { status: 'YES', explanation: 'ok' });
    expect(textOf(r)).toContain('Parking appears allowed');
    await act(async () => { expect(backRef.current!.handleAndroidBack()).toBe('handled'); });
    expect(onBack).not.toHaveBeenCalled();
    expect(textOf(r)).toContain('Know before you park.');
  });

  it('from the preview, discards the photo and stays in the scanner', async () => {
    const onBack = vi.fn();
    const backRef = { current: null as SignScannerAndroidBackHandle | null };
    const r = await mount({ onBack, androidBackRef: backRef });
    await click(r, 'Scan a Sign');
    await takePhoto(r);
    await act(async () => { expect(backRef.current!.handleAndroidBack()).toBe('handled'); });
    expect(r.root.findAllByType('img')).toHaveLength(0);
    expect(onBack).not.toHaveBeenCalled();
  });

  it('leaves to the map from the scanner home', async () => {
    const onBack = vi.fn();
    const backRef = { current: null as SignScannerAndroidBackHandle | null };
    await mount({ onBack, androidBackRef: backRef });
    expect(backRef.current!.handleAndroidBack()).toBe('leave');
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

/* ── Spanish ─────────────────────────────────────────────────────────────── */
describe('Sign Scanner in Spanish', () => {
  const englishOnly = Object.keys(en)
    .filter(k => k.startsWith('scanner.') && (en as Record<string, string>)[k] !== (es as Record<string, string>)[k])
    .map(k => (en as Record<string, string>)[k].replace(/\{\w+\}.*$/, '').trim())
    .filter(v => v.length > 3);

  const expectNoEnglish = (text: string) => {
    for (const v of englishOnly) expect(text, v).not.toContain(v);
  };

  it('renders home, result and error screens with no English UI copy', async () => {
    setLang('es');
    recordScan({ status: 'YES', explanation: 'Se permite parquear.' });
    const r = await mount();
    expect(textOf(r)).toContain('Infórmate antes de parquear.');
    expect(textOf(r)).toContain('Escaneos recientes');
    expectNoEnglish(textOf(r));

    await scanWith(r, { status: 'CONDITIONAL', explanation: 'Depende del día.', actionableAdvice: 'Revisa más tarde.' });
    expect(textOf(r)).toContain('Depende de las condiciones');
    expectNoEnglish(textOf(r));

    const r2 = await mount();
    await scanWith(r2, failed('unavailable'));
    expect(textOf(r2)).toContain('La lectura de señales no está disponible en este momento.');
    expectNoEnglish(textOf(r2));
  });
});

/* ── first-use permission ────────────────────────────────────────────────── */
describe('Sign Scanner AI permission', () => {
  async function toQuestion() {
    mocks.consent.value = false;
    const r = await mount();
    await click(r, t('scanner.cta'));
    await takePhoto(r);
    await act(async () => { buttonWith(r, t('scanner.read_cta')).props.onClick(); await flush(); });
    return r;
  }

  it('asks before the first photo is sent, naming Google, in both languages', async () => {
    const r = await toQuestion();
    expect(textOf(r)).toContain(t('scanner.consent_body'));
    expect(analyzeParkingSign).not.toHaveBeenCalled();
    for (const copy of [en, es]) expect(copy['scanner.consent_body']).toContain('Google');
  });

  it('sends nothing after Not now and keeps the photo', async () => {
    const r = await toQuestion();
    await click(r, t('scanner.consent_decline'));
    expect(textOf(r)).not.toContain(t('scanner.consent_body'));
    expect(mocks.grant).not.toHaveBeenCalled();
    expect(analyzeParkingSign).not.toHaveBeenCalled();
    expect(hasButton(r, t('scanner.read_cta'))).toBe(true);
  });

  it('records the agreement and then sends', async () => {
    const r = await toQuestion();
    analyzeParkingSign.mockResolvedValueOnce(answer({ status: 'NO', explanation: 'No parking.' }));
    await act(async () => { buttonWith(r, t('scanner.consent_agree')).props.onClick(); await flush(); });
    expect(mocks.grant).toHaveBeenCalledTimes(1);
    expect(analyzeParkingSign).toHaveBeenCalledTimes(1);
    expect(textOf(r)).toContain('No parking.');
  });
});

/* ── approved states closed in phase 3 ───────────────────────────────────── */
describe('Sign Scanner approved entry and uncertainty states', () => {
  const cleaning = () => ({ status: 'CONDITIONAL', explanation: 'Street cleaning.', restrictionStartsAt: nyLocal(Date.now() + 90 * 60_000) });

  it('heads an unconfirmed cleaning reading "Suspension not checked", and scopes a listed one', async () => {
    const eyebrow = (r: R) => collectText(r.root.findAll(n => n.type === 'p' && n.props.className === 'pq-scan-eyebrow')[0]);
    const r = await mount();
    await scanWith(r, cleaning());
    expect(eyebrow(r)).toBe('Suspension not checked');
    mocks.findSuspension.mockResolvedValue({ label: 'Holiday' });
    const r2 = await mount();
    await scanWith(r2, cleaning());
    expect(textOf(r2)).toContain('street cleaning only');
  });

  it('carries the driving-safety line and names no reading stage it cannot observe', async () => {
    const r = await mount();
    expect(textOf(r)).toContain('never while driving');
    analyzeParkingSign.mockReturnValue(new Promise(() => {}));
    await click(r, t('scanner.cta'));
    await takePhoto(r);
    await click(r, t('scanner.read_cta'));
    expect(textOf(r)).toContain('Reading the sign');
    expect(textOf(r)).not.toContain('Checking the days');
  });

  it.each([
    ['a returning driver whose tap still counts', true, true, 1],
    ['a first-time driver', true, false, 0],
    ['a mount with no tap behind it', false, true, 0],
  ])('goes to the camera only for %s', async (_name, active, consented, opens) => {
    vi.stubGlobal('navigator', { userActivation: { isActive: active }, onLine: true });
    mocks.native.value = true;
    mocks.consent.value = consented;
    const inputClick = vi.fn();
    const r = await mount({}, inputClick);
    expect(inputClick).toHaveBeenCalledTimes(opens);
    // A refused launch must never leave the button dead.
    await click(r, t('scanner.cta'));
    expect(inputClick).toHaveBeenCalledTimes(opens + 1);
    vi.unstubAllGlobals();
  });
});

/* ── reminders after leaving the result (approved B4, F6) ─────────────────── */
describe('Sign Scanner reminder list outside the scanner', () => {
  const settle = async () => { for (let i = 0; i < 12; i++) await act(async () => { await flush(); }); };
  const list = async (props: React.ComponentProps<typeof SignReminderList>) => {
    let r!: R;
    await act(async () => { r = TestRenderer.create(<SignReminderList {...props} />); });
    await settle();
    return r;
  };
  const add = (sessionId?: string) => addScannerReminder({ rule: 'street-cleaning', startsAt: Date.now() + 3 * 3600_000, endsAt: null, lead: 30, suspensionChecked: false, sessionId });

  it('shows the empty Settings section in the app and nothing on the web', async () => {
    mocks.native.value = true;
    expect(textOf(await list({ lang: 'en', place: 'settings' }))).toContain('No Sign Scanner reminders.');
    mocks.native.value = false;
    expect((await list({ lang: 'en', place: 'settings' })).toJSON()).toBeNull();
  });

  it('reports a later suspension without claiming a cancellation, then cancels exactly that reminder', async () => {
    mocks.native.value = true;
    await add();
    mocks.findSuspension.mockResolvedValue({ label: 'Snow' });
    const r = await list({ lang: 'en', place: 'settings' });
    expect(textOf(r)).toContain('now listed as suspended');
    expect(textOf(r)).toContain('still scheduled on this phone');
    await click(r, 'Cancel reminder');
    await settle();
    expect(listScannerReminders()).toHaveLength(0);
    expect(textOf(r)).toContain('Reminder cancelled');
  });

  it('under a parking session lists only that session\'s reminders', async () => {
    mocks.native.value = true;
    await add('session-a');
    await add();
    const r = await list({ lang: 'en', place: 'session', sessionId: 'session-a' });
    expect(r.root.findAllByType('li')).toHaveLength(1);
  });
});

/* ── the parked car (approved C8, addendum 1) ────────────────────────────── */
describe('Sign Scanner and the parked car', () => {
  const car = { sessionId: 'session-a', lat: 40.7, lng: -73.9, address: '1 Demo Street', segmentStreetName: 'Demo Street' };
  const startsAt = () => Math.floor((Date.now() + 3 * 3600_000) / 60_000) * 60_000;
  const reading = (at: number) => ({ status: 'CONDITIONAL', explanation: 'Street cleaning.', restrictionStartsAt: nyLocal(at) });
  const press = async (r: R, label: string) => { await act(async () => { buttonWith(r, label).props.onClick(); await flush(); }); };
  const scanParked = async (at: number, cleaningAt: number | null) => {
    mocks.native.value = true;
    mocks.savedSpot.mockReturnValue(car);
    rememberSessionCleaning('session-a', cleaningAt === null ? null : new Date(cleaningAt));
    const r = await mount();
    await scanWith(r, reading(at));
    return r;
  };

  it('asks before comparing, and ties a reminder to the session only after "Yes"', async () => {
    const at = startsAt();
    const r = await scanParked(at, at);
    expect(textOf(r)).toContain('Is this the sign for your parked car?');
    expect(textOf(r)).not.toContain('Same street-cleaning schedule');
    await press(r, 'Yes, it’s at my car');
    expect(textOf(r)).toContain('Same street-cleaning schedule detected');
    await press(r, 'Set a reminder');
    await press(r, '30 minutes before');
    expect(listScannerReminders()[0]).toMatchObject({ sessionId: 'session-a', source: 'scan-at-parked-car' });
  });

  it('keeps a "No" separate, with an independent reminder', async () => {
    const at = startsAt();
    const r = await scanParked(at, at);
    await press(r, 'No, or not sure');
    expect(textOf(r)).toContain('Kept separate from your parking');
    await press(r, 'Set a reminder');
    await press(r, '30 minutes before');
    expect(listScannerReminders()[0].sessionId).toBeUndefined();
    expect(listScannerReminders()[0].source).toBe('scan');
  });

  it('asks nothing when the phone was clearly elsewhere, or there is nothing to compare', async () => {
    const at = startsAt();
    mocks.position.mockResolvedValue({ coords: { latitude: 40.71, longitude: -73.9, accuracy: 10 } });
    const away = await scanParked(at, at);
    expect(textOf(away)).toContain('Sign applicability not established');
    expect(hasButton(away, 'Yes, it’s at my car')).toBe(false);
    const unknown = await scanParked(at, null);
    expect(textOf(unknown)).toContain('Sign applicability not established');
    mocks.position.mockResolvedValue({ coords: { latitude: 40.7, longitude: -73.9, accuracy: 10 } });
    const noRules = await scanParked(at, null);
    expect(textOf(noRules)).toContain('Street Intelligence unavailable');
    expect(hasButton(noRules, 'Yes, it’s at my car')).toBe(false);
  });

  it('reads no location without a parked car, and never asks for permission', async () => {
    const r = await mount();
    await scanWith(r, { status: 'YES', explanation: 'ok' });
    expect(mocks.position).not.toHaveBeenCalled();
    mocks.permission.mockResolvedValue({ status: 'prompt' });
    await scanParked(startsAt(), startsAt());
    expect(mocks.position).not.toHaveBeenCalled();
  });

  it('offers to keep only the existing parking alert, never to replace it', async () => {
    const at = startsAt();
    rememberSessionCleaning('session-a', new Date(at));
    markSessionAlert('session-a', true);
    const r = await scanParked(at, at);
    await press(r, 'Yes, it’s at my car');
    await press(r, 'Set a reminder');
    await press(r, '30 minutes before');
    expect(textOf(r)).toContain('already has a cleaning alert');
    await press(r, 'Keep only my existing alert');
    expect(mocks.schedule).not.toHaveBeenCalled();
  });

  it('compares only an upcoming posted time with the next cleaning', () => {
    const cleaning = { sessionId: 's', nextCleaningAt: 10_000_000, alertSet: false };
    const sign = { rule: 'street-cleaning' as const, status: 'CONDITIONAL', startsAt: 10_000_000, endsAt: null };
    expect(compareSignWithParking(sign, cleaning, 0)).toBe('same');
    expect(compareSignWithParking({ ...sign, startsAt: 20_000_000 }, cleaning, 0)).toBe('differs');
    expect(compareSignWithParking(sign, cleaning, 30_000_000)).toBe('none');
    expect(compareSignWithParking({ ...sign, rule: 'posted-restriction', status: 'NO', startsAt: null }, cleaning, 0)).toBe('additional');
    expect(compareSignWithParking({ ...sign, rule: 'posted-restriction', status: 'YES', startsAt: null }, cleaning, 0)).toBe('none');
    expect(compareSignWithParking(sign, null, 0)).toBe('unavailable');
  });
});
