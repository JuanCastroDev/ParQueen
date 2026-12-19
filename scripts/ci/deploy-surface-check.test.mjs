import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { check, measure, SURFACE, PINS_FILE, PINS_SCHEMA } from './deploy-surface-check.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PINS = JSON.parse(readFileSync(join(ROOT, PINS_FILE), 'utf8'));
const FILES = ['firebase.json', '.firebaserc', 'scripts/release-preflight/waitlist-deploy-guard.mjs',
  'firebase.interim-rules.json', 'firebase.ping-delete-test.json'];

// A copy of this repository's deploy surface that a case can edit.
function copy(edit = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pq-surface-'));
  mkdirSync(join(dir, 'scripts', 'release-preflight'), { recursive: true });
  for (const f of FILES) copyFileSync(join(ROOT, f), join(dir, f));
  edit(dir);
  return dir;
}
const editJson = (dir, f, fn) => { const j = JSON.parse(readFileSync(join(dir, f), 'utf8')); fn(j); writeFileSync(join(dir, f), JSON.stringify(j, null, 2)); };

describe('deploy-surface pins', () => {
  it('the committed pins match this repository', () => {
    expect(check(ROOT, PINS)).toMatchObject({ ok: true, problems: [] });
    expect(Object.keys(PINS.pins).sort()).toEqual(Object.keys(SURFACE).sort());
  });
  it('ignores line endings, key order and Hosting-only edits (the narrow Hosting route stays open)', () => {
    expect(check(copy(d => writeFileSync(join(d, 'scripts/release-preflight/waitlist-deploy-guard.mjs'),
      readFileSync(join(d, 'scripts/release-preflight/waitlist-deploy-guard.mjs'), 'utf8').replace(/\r?\n/g, '\r\n'))), PINS).ok).toBe(true);
    expect(check(copy(d => editJson(d, 'firebase.json', j => { j.hosting.headers = [...(j.hosting.headers || []), { source: '/x', headers: [{ key: 'X-Test', value: '1' }] }]; })), PINS).ok).toBe(true);
    expect(check(copy(d => editJson(d, '.firebaserc', j => { const p = j.projects; delete j.projects; j.projects = p; })), PINS).ok).toBe(true);
  });
  it.each([
    ['the session-guard predeploy hook is removed', d => editJson(d, 'firebase.json', j => { j.functions.predeploy = j.functions.predeploy.slice(0, 1); }), 'firebase.json#non-hosting'],
    ['a second functions codebase is added', d => editJson(d, 'firebase.json', j => { j.functions = [j.functions, { source: 'other', codebase: 'b' }]; }), 'firebase.json#non-hosting'],
    ['the functions source directory changes', d => editJson(d, 'firebase.json', j => { j.functions.source = 'functions-alt'; }), 'firebase.json#non-hosting'],
    ['a project alias is added', d => editJson(d, '.firebaserc', j => { j.projects.extra = 'other-project-123'; }), '.firebaserc'],
    ['the waitlist guard is edited', d => writeFileSync(join(d, 'scripts/release-preflight/waitlist-deploy-guard.mjs'), '// gone\n'), 'scripts/release-preflight/waitlist-deploy-guard.mjs'],
    ['an alternate config that deploys Functions is added', d => writeFileSync(join(d, 'firebase.nohooks.json'), JSON.stringify({ functions: { source: 'functions' } })), 'firebase.*.json#non-hosting'],
    ['an existing alternate config gains a functions section', d => editJson(d, 'firebase.interim-rules.json', j => { j.functions = { source: 'functions' }; }), 'firebase.*.json#non-hosting'],
  ])('fails when %s', (_, edit, key) => {
    const r = check(copy(edit), PINS);
    expect(r.ok).toBe(false);
    expect(r.problems).toContain(`${key} differs from the reviewed pin`);
  });
  it('fails closed on unreadable files, malformed pins and unknown pins', () => {
    expect(check(copy(d => writeFileSync(join(d, 'firebase.json'), '{ not json')), PINS).problems).toContain('firebase.json#non-hosting unreadable (invalid)');
    expect(check(ROOT, null).ok).toBe(false);
    expect(check(ROOT, { schema: 'other', pins: PINS.pins }).ok).toBe(false);
    expect(check(ROOT, { schema: PINS_SCHEMA, pins: { ...PINS.pins, extra: 'x' } }).problems).toContain('unknown pin extra');
    expect(Object.keys(measure(ROOT).got)).toHaveLength(Object.keys(SURFACE).length);
  });
});
