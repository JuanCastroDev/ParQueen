import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const phone = vi.hoisted(() => ({ platform: 'ios', check: vi.fn(), request: vi.fn() }));
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => phone.platform },
  registerPlugin: () => ({ check: phone.check, request: phone.request }),
}));

import { AGE_RANGE_ASK_AGAIN_DAYS, askAgeRange, mustAskAgeRange, requestAgeRange } from './ageRange';

const KEY = 'parqueen_age_range_asked_v1';
const DAY = '2027-01-15';
const MARK = [KEY, DAY];
const store = new Map<string, string>();
const stored = () => [...store];
/** One start of the app: 'not asked' when the mark is still good. */
const startApp = async () => (mustAskAgeRange() ? askAgeRange() : 'not asked');
const onDay = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onDay(DAY);
  store.clear();
  phone.platform = 'ios';
  phone.check.mockReset().mockResolvedValue({ required: true });
  phone.request.mockReset();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  });
});

afterEach(() => { vi.useRealTimers(); });

describe('Apple age range', () => {
  // Bounds as Apple returns them: one gate at 18, or the age groups that some laws prescribe.
  it.each([
    ['18 or older', { lowerBound: 18 }, 'adult', [MARK]],
    ['21 or older', { lowerBound: 21 }, 'adult', [MARK]],
    ['declined', { declined: true }, 'declined', [MARK]],
    ['under 18, given as the gate', { upperBound: 18 }, 'under18', []],
    ['under 18, given as the last year', { upperBound: 17 }, 'under18', []],
    ['16 to 17', { lowerBound: 16, upperBound: 17 }, 'under18', []],
    ['13 to 15', { lowerBound: 13, upperBound: 15 }, 'under18', []],
    ['under 13', { upperBound: 12 }, 'under18', []],
    ['no bounds at all', {}, 'unavailable', []],
    ['16 or older, which does not settle 18', { lowerBound: 16 }, 'unavailable', []],
  ] as const)('%s', async (_name, reply, answer, marks) => {
    phone.request.mockResolvedValue(reply);
    expect(await requestAgeRange()).toBe(answer);
    expect(stored()).toEqual([]);
    expect(await askAgeRange()).toBe(answer);
    expect(stored()).toEqual(marks);
  });

  it('asks Apple nothing about the person where no such law may apply, and checks again at the next start', async () => {
    phone.check.mockResolvedValue({ required: false });
    const onAsking = vi.fn();
    expect(await askAgeRange(onAsking)).toBe('notRequired');
    expect([phone.request.mock.calls.length, onAsking.mock.calls.length, stored(), mustAskAgeRange()]).toEqual([0, 0, [], true]);
    // The person moved, or a law began.
    phone.check.mockResolvedValue({ required: true });
    phone.request.mockResolvedValue({ upperBound: 17 });
    expect(await startApp()).toBe('under18');
  });

  it('says when Apple’s sheet may be open: after the check, before the request', async () => {
    const steps: string[] = [];
    phone.check.mockImplementation(async () => { steps.push('check'); return { required: true }; });
    phone.request.mockImplementation(async () => { steps.push('request'); return { lowerBound: 18 }; });
    await askAgeRange(() => { steps.push('asking'); });
    expect(steps).toEqual(['check', 'asking', 'request']);
  });

  it.each([
    ['ios', null, true], ['ios', DAY, false], ['web', null, false], ['android', null, false],
    // A mark that cannot be a day of the past is no reason to skip the question.
    ['ios', '1', true], ['ios', '', true], ['ios', '2027-01-17', true],
  ] as const)('on %s, with the mark %s, there is a question to wait for: %s', (platform, mark, waits) => {
    phone.platform = platform;
    if (mark !== null) store.set(KEY, mark);
    expect(mustAskAgeRange()).toBe(waits);
    expect([phone.check.mock.calls.length, phone.request.mock.calls.length]).toEqual([0, 0]);
  });

  it.each(['check', 'request'] as const)('goes on without a mark when the phone has no answer (%s)', async step => {
    phone[step].mockRejectedValue(new Error('Age range is not available.'));
    expect(await askAgeRange()).toBe('unavailable');
    expect(stored()).toEqual([]);
  });

  it.each([
    ['an adult', { lowerBound: 18 }, 1],
    ['someone who declined', { declined: true }, 1],
    ['someone under 18', { upperBound: 17 }, 3],
  ])('asks %s again at the next starts only without a mark', async (_name, reply, questions) => {
    phone.request.mockResolvedValue(reply);
    for (let start = 0; start < 3; start++) await startApp();
    expect(phone.request).toHaveBeenCalledTimes(questions);
  });

  // The phone does not say whose Apple Account it is, where the person is, or whether they changed their mind.
  it.each([
    ['an adult, then another person', { lowerBound: 18 }, { upperBound: 17 }, 'under18'],
    ['someone who declined, and now shares', { declined: true }, { upperBound: 17 }, 'under18'],
    ['someone who declined, and is an adult', { declined: true }, { lowerBound: 18 }, 'adult'],
  ] as const)('asks once more after %i days: %s'.replace('%i', String(AGE_RANGE_ASK_AGAIN_DAYS)), async (_name, first, second, answer) => {
    phone.request.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    await startApp();
    onDay('2027-02-13'); // 29 days
    expect(await startApp()).toBe('not asked');
    onDay('2027-02-14'); // 30 days
    expect(await startApp()).toBe(answer);
    expect(phone.request).toHaveBeenCalledTimes(2);
    expect(stored()).toEqual(answer === 'adult' ? [[KEY, '2027-02-14']] : [MARK]);
  });

  it('keeps the day and nothing about the answer', async () => {
    const marks = [];
    for (const reply of [{ lowerBound: 18 }, { declined: true }]) {
      store.clear();
      phone.request.mockResolvedValue(reply);
      await askAgeRange();
      marks.push(stored());
    }
    expect(marks).toEqual([[MARK], [MARK]]);
  });

  it('lets someone in once a later start brings another answer', async () => {
    phone.request.mockResolvedValueOnce({ upperBound: 17 }).mockResolvedValueOnce({ lowerBound: 18 });
    expect([await startApp(), await startApp()]).toEqual(['under18', 'adult']);
  });

  it.each(['web', 'android'])('never asks on %s', async platform => {
    phone.platform = platform;
    phone.request.mockResolvedValue({ upperBound: 17 });
    expect(await askAgeRange()).toBe('unavailable');
    expect([phone.check.mock.calls.length, phone.request.mock.calls.length, stored()]).toEqual([0, 0, []]);
  });

  it('works when storage is blocked, and asks again', async () => {
    const blocked = () => { throw new Error('blocked'); };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
    phone.request.mockResolvedValue({ lowerBound: 18 });
    expect(await startApp()).toBe('adult');
    phone.request.mockResolvedValue({ upperBound: 17 });
    expect(await startApp()).toBe('under18');
  });

  it('writes nothing to the console and sends nothing', async () => {
    const spies = (['log', 'info', 'debug', 'warn', 'error'] as const).map(method => vi.spyOn(console, method).mockImplementation(() => {}));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    for (const reply of [{ lowerBound: 18 }, { upperBound: 17 }, { declined: true }]) {
      store.clear();
      phone.request.mockResolvedValue(reply);
      await askAgeRange();
    }
    phone.request.mockRejectedValue(new Error('no answer'));
    store.clear();
    await askAgeRange();
    for (const spy of [...spies, fetchSpy]) expect(spy).not.toHaveBeenCalled();
    for (const spy of spies) spy.mockRestore();
  });
});
