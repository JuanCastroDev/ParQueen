import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { cleaningReminderBody, cleaningReminderTitle, isCleaningSuspended } = require('./cleaningReminderMessage');

const NOW = Date.parse('2026-12-07T07:30:00-05:00');
const body = (minutes, over = {}) => cleaningReminderBody({
  street: 'Broadway', nextCleaningMs: NOW + minutes * 60000, nowMs: NOW, fallbackMinutes: 60, ...over,
});

describe('cleaning reminder text', () => {
  it('states the time that is actually left', () => {
    expect(body(60)).toBe('Street cleaning on Broadway starts in 60 minutes');
    expect(body(47)).toBe('Street cleaning on Broadway starts in 47 minutes');
    expect(body(12, { street: null })).toBe('Street cleaning starts in 12 minutes');
    expect(body(0.4)).toBe('Street cleaning on Broadway starts in 1 minute');
  });

  it('never says "starts in" once the posted start has passed, and stays silent when it is long past', () => {
    expect(body(0)).toBe('Street cleaning on Broadway was scheduled to start already. Check posted signs');
    expect(body(-29)).toContain('was scheduled to start already');
    expect(body(-30)).toBeNull();
    expect(body(-600)).toBeNull();
  });

  it('keeps the stored lead time for an older session with no cleaning time', () => {
    expect(body(0, { nextCleaningMs: null })).toBe('Street cleaning on Broadway starts in 60 minutes');
  });
});

describe('Spanish cleaning reminder', () => {
  it('translates the whole sentence and the title', () => {
    expect(body(47, { lang: 'es' })).toBe('Limpieza de calle en Broadway empieza en 47 minutos');
    expect(body(1, { lang: 'es', street: null })).toBe('Limpieza de calle empieza en 1 minuto');
    expect(body(-5, { lang: 'es' })).toBe('Limpieza de calle en Broadway ya debía haber empezado. Revisa los letreros');
    expect(body(-30, { lang: 'es' })).toBeNull();
    expect(cleaningReminderTitle('es')).toBe('Mueve tu carro');
    expect(cleaningReminderTitle(undefined)).toBe('Move Your Car');
  });
});

describe('suspended cleaning', () => {
  const dbWith = (rows) => {
    const where = vi.fn(() => ({ get: async () => ({ docs: rows.map(row => ({ data: () => row })) }) }));
    return { db: { collection: () => ({ where }) }, where };
  };

  it('asks for the New York calendar day the cleaning starts on', async () => {
    const { db, where } = dbWith([]);
    // 11 PM in New York is already the next day in UTC.
    expect(await isCleaningSuspended(db, Date.parse('2026-12-24T23:00:00-05:00'))).toBe(false);
    expect(where).toHaveBeenCalledWith('date', '==', '2026-12-24');
  });

  it.each([
    [{ affectsTypes: ['streetCleaning'], status: 'active' }, true],
    [{ affectsTypes: ['streetCleaning'] }, true],
    [{ affectsTypes: ['streetCleaning'], status: 'archived' }, false],
    [{ affectsTypes: ['meter'] }, false],
    [{}, false],
  ])('%j suspends cleaning: %s', async (row, expected) => {
    expect(await isCleaningSuspended(dbWith([row]).db, NOW)).toBe(expected);
  });

  it('does not query for a session with no cleaning time', async () => {
    const { db, where } = dbWith([]);
    expect(await isCleaningSuspended(db, null)).toBe(false);
    expect(where).not.toHaveBeenCalled();
  });
});
