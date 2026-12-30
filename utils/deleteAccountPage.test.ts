import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(__dirname, '..', path), 'utf-8');
const page = read('public/delete-account/index.html');

describe('public account deletion page', () => {
  // Hosting serves existing static files before any rewrite, so the directory index
  // answers /delete-account without touching the SPA fallback or firebase.json.
  it('is a static directory index that no redirect shadows', () => {
    const { hosting } = JSON.parse(read('firebase.json'));
    expect(hosting.public).toBe('dist');
    expect(hosting.redirects).toBeUndefined();
    expect(hosting.trailingSlash).toBeUndefined();
    expect(page).toContain('<!doctype html>');
  });

  it('works signed out: static, no scripts, in English and Spanish', () => {
    expect(page).not.toMatch(/<script/i);
    expect(page).toContain('Delete your ParQueen account');
    expect(page).toContain('Eliminar tu cuenta de ParQueen');
  });

  it('offers help in both languages to somebody who cannot sign in, after a check, a notice and a wait', () => {
    expect(page).toContain('We check that the account is yours, send a notice to the contact details on the account, wait 14 days');
    expect(page).toContain('Comprobamos que la cuenta es tuya, enviamos un aviso a los datos de contacto de la cuenta, esperamos 14 días');
    expect(page).toContain('do not send ID documents or sign-in codes');
    expect(page).toContain('No envíes documentos de identidad ni códigos de acceso');
    expect(page).not.toMatch(/subject|asunto/i);
  });

  it('says in the app and here, in both languages, that a deleted account cannot be recovered', () => {
    for (const words of [page, read('i18n/en.ts')]) expect(words).toMatch(/[Oo]nce (that is done|your account is deleted), it cannot be recovered/);
    for (const words of [page, read('i18n/es.ts')]) expect(words).toMatch(/Una vez eliminada, (tu cuenta )?no se puede recuperar/);
  });

  it('uses only the published contact addresses and states only the promised times', () => {
    expect(new Set(page.match(/[\w.-]+@[\w-]+\.\w+/g))).toEqual(new Set(['privacy@parqueen.app', 'hello@parqueen.app']));
    expect(read('views/legal/privacyText.ts')).toContain('privacy@parqueen.app');
    // The answer to a request, the wait before a deletion on request, and an account of a minor. Nothing about how long
    // the kept records stay: they have no automatic end date.
    expect(new Set(page.match(/\b\d+\s+(days?|months?|years?|días?|mes(es)?|años?)\b/gi))).toEqual(
      new Set(['45 days', '14 days', '30 days', '45 días', '14 días', '30 días', '18 años']));
  });
});
