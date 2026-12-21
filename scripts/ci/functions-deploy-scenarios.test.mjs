// G14 round 2: the required-scenario gate fails on a missing, skipped, filtered or failed scenario.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, manifestFrom, MANIFEST_PATH, MANIFEST_SCHEMA } from './functions-deploy-scenarios.mjs';
import { DEPLOY_GUARD_SUITES } from './functions-deploy.vitest.config.mjs';
import { REPO } from './functions-deploy-fixtures.mjs';

const abs = f => join(REPO, ...f.split('/'));
const report = (tests, fileStatus = 'passed') => ({
  testResults: ['scripts/ci/a.test.mjs', 'scripts/ci/b.e2e.mjs'].map(f => ({ name: abs(f), status: fileStatus,
    assertionResults: tests.filter(t => t.file === f).map(t => ({ ancestorTitles: ['suite'], title: t.title, status: t.status || 'passed' })) })),
});
const base = [{ file: 'scripts/ci/a.test.mjs', title: 'one' }, { file: 'scripts/ci/b.e2e.mjs', title: 'two' }];
const suites = ['scripts/ci/a.test.mjs', 'scripts/ci/b.e2e.mjs'];
const manifest = manifestFrom(report(base));

describe('G14 round 2 required-scenario gate', () => {
  it('passes when every required scenario ran and passed', () => {
    expect(manifest.scenarios.map(s => s.title)).toEqual(['suite > one', 'suite > two']);
    expect(check(report(base), manifest, suites)).toEqual([]);
  });
  it('fails on a deleted test, a skipped or todo test, a failed file, a missing suite and a malformed manifest', () => {
    expect(check(report([base[0]]), manifest, suites)).toEqual(['required scenario did not run and pass: scripts/ci/b.e2e.mjs > suite > two']);
    expect(check(report([base[0], { ...base[1], status: 'skipped' }]), manifest, suites)).toContain('skipped: scripts/ci/b.e2e.mjs > suite > two');
    expect(check(report([base[0], { ...base[1], status: 'todo' }]), manifest, suites)).toContain('todo: scripts/ci/b.e2e.mjs > suite > two');
    expect(check(report(base, 'failed'), manifest, suites)[0]).toMatch(/^scripts\/ci\/a\.test\.mjs failed/);
    expect(check(report(base), manifest, [...suites, 'scripts/ci/c.test.mjs'])).toEqual(['no results from scripts/ci/c.test.mjs']);
    expect(check(report(base), { schema: MANIFEST_SCHEMA, scenarios: [] }, suites)).toEqual(['scenario manifest missing or malformed']);
    expect(check({}, manifest, suites)).toEqual(['not a vitest JSON report']);
  });
  it('the committed manifest names scenarios only from the guard suites, including every Stage 3 reproduction', () => {
    const m = JSON.parse(readFileSync(abs(MANIFEST_PATH), 'utf8'));
    expect(m.schema).toBe(MANIFEST_SCHEMA);
    for (const s of m.scenarios) expect(DEPLOY_GUARD_SUITES).toContain(s.file);
    for (const f of DEPLOY_GUARD_SUITES) expect(m.scenarios.some(s => s.file === f)).toBe(true);
    for (const tag of ['Stage 3 D1', 'Stage 3 D2', 'Stage 3 D3', 'Stage 3 D4', 'Stage 3 D5']) expect(m.scenarios.some(s => s.title.includes(tag))).toBe(true);
  });
});
