import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import en from './en';
import es from './es';

const require = createRequire(import.meta.url);
const { PUSH_COPY } = require('../functions/pushCopy') as { PUSH_COPY: Record<string, { en: string; es: string }> };

/** A claim coordinates a handoff. It never reserves the public street space, so no text may say it does. */
const RESERVATION = /reserv|apartad[oa]/i;
const DISCLAIMERS = new Set(['onboarding_v2.m2_note']); // "A heads-up, not a reservation."

describe('claim wording', () => {
    it.each([['en', en], ['es', es]] as const)('%s never describes a claim as a reservation', (_, strings) => {
        const offending = Object.entries(strings).filter(([key, value]) => !DISCLAIMERS.has(key) && RESERVATION.test(value));
        expect(offending).toEqual([]);
    });

    it('push text never describes a claim as a reservation', () => {
        const offending = Object.entries(PUSH_COPY).filter(([, copy]) => RESERVATION.test(copy.en) || RESERVATION.test(copy.es));
        expect(offending).toEqual([]);
    });

    it('uses the request wording in Spanish, never the complaint-like “reclamo”', () => {
        const all = [...Object.values(es), ...Object.values(PUSH_COPY).map(copy => copy.es)];
        expect(all.filter(value => /reclam/i.test(value))).toEqual([]);
    });

    it('labels the driver’s own claim the same way in both places it appears', () => {
        expect([en['map.pin_reserved'], en['finder.reserved_for_you']]).toEqual(['Your claim', 'Your claim']);
        expect([es['map.pin_reserved'], es['finder.reserved_for_you']]).toEqual(['Tu solicitud', 'Tu solicitud']);
    });
});
