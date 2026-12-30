import { beforeEach, describe, expect, it, vi } from 'vitest';

const phone = vi.hoisted(() => ({ platform: 'ios', request: vi.fn() }));
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => phone.platform },
  registerPlugin: () => ({ request: phone.request }),
}));

import { isRefusedByAgeRange, mustAskAgeRange, requestAgeRange } from './ageRange';

const MARK = ['parqueen_age_range_asked_v1', '1'];
const store = new Map<string, string>();
const stored = () => [...store];

beforeEach(() => {
  store.clear();
  phone.platform = 'ios';
  phone.request.mockReset();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  });
});

describe('Apple age range', () => {
  // Bounds as Apple returns them: one gate at 18, or the age groups that some laws prescribe.
  it.each([
    ['18 or older', { lowerBound: 18 }, 'adult', false, [MARK]],
    ['21 or older', { lowerBound: 21 }, 'adult', false, [MARK]],
    ['declined', { declined: true }, 'declined', false, [MARK]],
    ['under 18, given as the gate', { upperBound: 18 }, 'under18', true, []],
    ['under 18, given as the last year', { upperBound: 17 }, 'under18', true, []],
    ['16 to 17', { lowerBound: 16, upperBound: 17 }, 'under18', true, []],
    ['13 to 15', { lowerBound: 13, upperBound: 15 }, 'under18', true, []],
    ['under 13', { upperBound: 12 }, 'under18', true, []],
    ['no bounds at all', {}, 'unavailable', false, []],
    ['16 or older, which does not settle 18', { lowerBound: 16 }, 'unavailable', false, []],
  ] as const)('%s', async (_name, reply, answer, refused, marks) => {
    phone.request.mockResolvedValue(reply);
    expect(await requestAgeRange()).toBe(answer);
    expect(await isRefusedByAgeRange()).toBe(refused);
    expect(stored()).toEqual(marks);
  });

  it('goes on without a mark where no law asks for it, and checks again at the next start', async () => {
    phone.request.mockResolvedValue({ notRequired: true });
    expect(await requestAgeRange()).toBe('notRequired');
    expect(await isRefusedByAgeRange()).toBe(false);
    expect([stored(), mustAskAgeRange()]).toEqual([[], true]);
    // The person moved, or a law began.
    phone.request.mockResolvedValue({ upperBound: 17 });
    expect(await isRefusedByAgeRange()).toBe(true);
  });

  it.each([['ios', false, true], ['ios', true, false], ['web', false, false], ['android', false, false]] as const)(
    'on %s, with the mark set: %s, there is a question to wait for: %s', (platform, marked, waits) => {
      phone.platform = platform;
      if (marked) store.set(MARK[0], MARK[1]);
      expect(mustAskAgeRange()).toBe(waits);
      expect(phone.request).not.toHaveBeenCalled();
    });

  it('goes on without a mark when the phone has no answer', async () => {
    phone.request.mockRejectedValue(new Error('Age range is not available.'));
    expect(await requestAgeRange()).toBe('unavailable');
    expect(await isRefusedByAgeRange()).toBe(false);
    expect(stored()).toEqual([]);
  });

  it.each([
    ['an adult', { lowerBound: 18 }, 1],
    ['someone who declined', { declined: true }, 1],
    ['someone under 18', { upperBound: 17 }, 3],
  ])('asks %s again at the next starts only without a mark', async (_name, reply, questions) => {
    phone.request.mockResolvedValue(reply);
    for (let start = 0; start < 3; start++) await isRefusedByAgeRange();
    expect(phone.request).toHaveBeenCalledTimes(questions);
  });

  it('lets someone in once a later start brings another answer', async () => {
    phone.request.mockResolvedValueOnce({ upperBound: 17 }).mockResolvedValueOnce({ lowerBound: 18 });
    expect([await isRefusedByAgeRange(), await isRefusedByAgeRange()]).toEqual([true, false]);
  });

  it.each(['web', 'android'])('never asks on %s', async platform => {
    phone.platform = platform;
    phone.request.mockResolvedValue({ upperBound: 17 });
    expect(await requestAgeRange()).toBe('unavailable');
    expect(await isRefusedByAgeRange()).toBe(false);
    expect(phone.request).not.toHaveBeenCalled();
    expect(stored()).toEqual([]);
  });

  it('works when storage is blocked, and asks again', async () => {
    const blocked = () => { throw new Error('blocked'); };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
    phone.request.mockResolvedValue({ lowerBound: 18 });
    expect(await isRefusedByAgeRange()).toBe(false);
    phone.request.mockResolvedValue({ upperBound: 17 });
    expect(await isRefusedByAgeRange()).toBe(true);
  });

  it('writes nothing to the console and sends nothing', async () => {
    const spies = (['log', 'info', 'debug', 'warn', 'error'] as const).map(method => vi.spyOn(console, method).mockImplementation(() => {}));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    for (const reply of [{ lowerBound: 18 }, { upperBound: 17 }, { declined: true }]) {
      store.clear();
      phone.request.mockResolvedValue(reply);
      await isRefusedByAgeRange();
    }
    phone.request.mockRejectedValue(new Error('no answer'));
    store.clear();
    await isRefusedByAgeRange();
    for (const spy of [...spies, fetchSpy]) expect(spy).not.toHaveBeenCalled();
    for (const spy of spies) spy.mockRestore();
  });
});
