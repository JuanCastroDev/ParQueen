// T14: every tracked file that can register or scope a deploy is pinned. Runs against an in-memory
// copy of this repository's tracked deploy files; nothing on disk is edited.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, measure, trackedFiles, PINS_FILE, PINS_SCHEMA, HOOK_FILES } from './deploy-surface-check.mjs';
import { REPO_ROOT } from './functions-single-deploy.mjs';

const tracked = trackedFiles(REPO_ROOT);
const readReal = p => readFileSync(join(REPO_ROOT, ...p.split('/')), 'utf8');
const PINS = JSON.parse(readReal(PINS_FILE));
// Only JSON and the hook files are ever read; keep an in-memory copy a case can edit.
const BASE = new Map(tracked.filter(p => /\.json$/i.test(p) || /(^|\/)\.firebaserc$/.test(p) || HOOK_FILES.includes(p)).map(p => [p, readReal(p)]));
function repo(edit = () => {}) {
  const files = new Map(BASE);
  edit({
    set: (p, v) => files.set(p, typeof v === 'string' ? v : JSON.stringify(v, null, 2)),
    json: (p, fn) => { const j = JSON.parse(files.get(p)); fn(j); files.set(p, JSON.stringify(j, null, 2)); },
    del: p => files.delete(p),
  });
  const list = [...new Set([...tracked.filter(p => files.has(p) || !BASE.has(p)), ...files.keys()])].filter(p => files.has(p) || !BASE.has(p));
  return [list, p => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); }];
}
const run = (edit, pins = PINS) => check(...repo(edit), pins);
const hosting = j => (Array.isArray(j.hosting) ? j.hosting[0] : j.hosting);

describe('T14 deploy surface', () => {
  it('the committed pins match this repository exactly', () => {
    const r = check(tracked, readReal, PINS);
    expect(r).toMatchObject({ ok: true, problems: [] });
    expect(Object.keys(r.got).sort()).toEqual(Object.keys(PINS.pins).sort());
    expect(Object.keys(PINS.pins)).toContain('firebase.json');
  });
  // Measures the whole tracked repository several times: over the root suite's 5 s default on
  // a loaded Windows host (Stage 5). The guard config already allows 120 s; assertions unchanged.
  it('accepts a reviewed pin update, line endings, key order and a header-only Hosting edit', () => {
    const edited = repo(f => f.json('firebase.json', j => { j.functions.ignore = ['x']; }));
    expect(check(...edited, PINS).ok).toBe(false);
    expect(check(...edited, { schema: PINS_SCHEMA, pins: measure(...edited).got }).ok).toBe(true);
    expect(run(f => f.set(HOOK_FILES[0], BASE.get(HOOK_FILES[0]).replace(/\r?\n/g, '\r\n'))).ok).toBe(true);
    expect(run(f => f.json('.firebaserc', j => { const p = j.projects; delete j.projects; j.projects = p; })).ok).toBe(true);
    expect(run(f => f.json('firebase.json', j => { hosting(j).headers = [...(hosting(j).headers || []), { source: '/x', headers: [{ key: 'X-T', value: '1' }] }]; })).ok).toBe(true);
  }, 30_000);
  it.each([
    ['the session hook is removed', f => f.json('firebase.json', j => { j.functions.predeploy = j.functions.predeploy.slice(0, 1); }), 'firebase.json differs from the reviewed pin'],
    ['the hooks are reordered', f => f.json('firebase.json', j => { j.functions.predeploy = [...j.functions.predeploy].reverse(); }), 'firebase.json differs from the reviewed pin'],
    ['a Hosting lifecycle command is added', f => f.json('firebase.json', j => { hosting(j).predeploy = ['node build.mjs']; }), 'firebase.json differs from the reviewed pin'],
    ['a Hosting rewrite to a function is added', f => f.json('firebase.json', j => { hosting(j).rewrites = [...(hosting(j).rewrites || []), { source: '/api', function: 'sendMessage' }]; }), 'firebase.json differs from the reviewed pin'],
    ['firebase-prod.json is added', f => f.set('firebase-prod.json', { functions: { source: 'functions' } }), 'firebase-prod.json is an unpinned deploy surface'],
    ['deploy.json is added', f => f.set('deploy.json', { targets: ['sendMessage'] }), 'deploy.json is an unpinned deploy surface'],
    ['a nested config/firebase.json is added', f => f.set('config/firebase.json', { functions: { source: '../functions' } }), 'config/firebase.json is an unpinned deploy surface'],
    ['a generated config under another name is added', f => f.set('tools/generated/site.json', { functions: [{ source: 'functions', codebase: 'b' }] }), 'tools/generated/site.json is an unpinned deploy surface'],
    ['a config hides hooks deeper down', f => f.set('tools/hooks.json', { a: { b: { postdeploy: 'node x' } } }), 'tools/hooks.json is an unpinned deploy surface'],
    ['a project alias changes', f => f.json('.firebaserc', j => { j.projects.extra = 'other-project-123'; }), '.firebaserc differs from the reviewed pin'],
    ['a package script gains firebase deploy', f => f.json('package.json', j => { j.scripts['ship'] = 'firebase deploy --only functions'; }), 'package.json#deploy-scripts differs from the reviewed pin'],
    // G14 round 2: any script that mentions firebase or deploy is pinned, however the CLI is spelled.
    ['a package script runs the CLI through another spelling', f => f.json('package.json', j => { j.scripts['ship'] = 'npx --yes firebase-tools@15 --project p deploy'; }), 'package.json#deploy-scripts differs from the reviewed pin'],
    ['a script only names a deploy wrapper', f => f.json('package.json', j => { j.scripts['release:prod'] = 'node tools/deploy.js'; }), 'package.json#deploy-scripts differs from the reviewed pin'],
    ['an unrelated package gains a firebase script', f => f.set('tools/pkg/package.json', { name: 'x', scripts: { go: 'FIREBASE_CLI=1 node run.js' } }), 'tools/pkg/package.json#deploy-scripts is an unpinned deploy surface'],
    ['the waitlist hook is edited', f => f.set(HOOK_FILES[0], '// gone\n'), `${HOOK_FILES[0]} differs from the reviewed pin`],
    ['a pinned config is deleted', f => f.del('firebase.ping-delete-test.json'), 'firebase.ping-delete-test.json is pinned but no longer present'],
  ])('fails when %s', (_, edit, problem) => {
    const r = run(edit);
    expect(r.ok).toBe(false);
    expect(r.problems).toContain(problem);
  });
  // Measures the whole tracked repository several times: over the root suite's 5 s default on
  // a loaded Windows host (Stage 5). The guard config already allows 120 s; assertions unchanged.
  it('fails closed on unreadable or invalid surfaces and malformed or unknown pins', () => {
    expect(run(f => f.set('firebase.json', '{ not json')).problems).toContain('firebase.json is not valid JSON');
    // G14 round 2: an arbitrarily named file the CLI could be pointed at with --config is refused, not skipped.
    expect(run(f => f.set('tools/alt-config.json', '{ "functions": { "source": "functions" }, // comment\n }')).problems).toContain('tools/alt-config.json is not valid JSON');
    expect(run(f => f.set('tools/alt.jsonc', '{ /* c */ "hosting": {} }')).problems).toContain('tools/alt.jsonc is not valid JSON');
    expect(run(f => f.del(HOOK_FILES[0])).problems).toContain(`${HOOK_FILES[0]} unreadable`);
    expect(run(undefined, null).ok).toBe(false);
    expect(run(undefined, { schema: 'parqueen-deploy-surface-pins/v1', pins: PINS.pins }).ok).toBe(false);
    expect(run(undefined, { schema: PINS_SCHEMA, pins: { ...PINS.pins, extra: 'x' } }).problems).toContain('extra is pinned but no longer present');
  }, 30_000);
  it('never selects untracked files: only the tracked list is measured', () => {
    const [list, read] = repo();
    expect(Object.keys(measure(list.filter(p => p !== 'firebase.interim-rules.json'), read).got)).not.toContain('firebase.interim-rules.json');
  });
});
