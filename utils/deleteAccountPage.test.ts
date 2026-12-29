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

  it('says in both languages that nobody can delete an account from an e-mail', () => {
    expect(page).toContain('we cannot delete an account from an e-mail');
    expect(page).toContain('no podemos eliminar una cuenta a partir de un correo electrónico');
    expect(page).not.toMatch(/subject|asunto/i);
  });

  it('uses only the published contact address and states no retention period', () => {
    expect(new Set(page.match(/[\w.-]+@[\w-]+\.\w+/g))).toEqual(new Set(['privacy@parqueen.app']));
    expect(read('views/PrivacyPolicyView.tsx')).toContain('privacy@parqueen.app');
    expect(page).not.toMatch(/\b\d+\s+(days?|months?|years?|días?|mes(es)?|años?)\b/i);
  });
});
