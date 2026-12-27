// The per-test evidence gate (FD-R2-1) on synthetic vitest reports, and its place in the PR gate.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, requiredFiles, EXPECTED_REPORTS } from './functions-test-evidence.mjs';
import { REQUIRED_WORKFLOWS } from './functions-deploy-policy.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = p => readFileSync(join(ROOT, ...p.split('/')), 'utf8').replace(/\r\n/g, '\n');
const head = 'a'.repeat(40);
const report = (files, { success = true } = {}) => JSON.stringify({ success, testResults: files.map(([file, statuses]) => ({
  name: join(ROOT, file), status: 'passed', assertionResults: statuses.map((status, i) => ({ status, title: `t${i}`, ancestorTitles: [] })) })) });
const complete = () => Object.fromEntries(EXPECTED_REPORTS.map((n, i) => [n,
  report(i === 0 ? requiredFiles().map(f => [f, ['passed', 'passed']]) : [[`functions/other-${i}.test.js`, ['passed']]])]));

describe('Functions test evidence', () => {
  it('passes when every report passed and every required file ran in full', () => {
    const { problems, summary } = evaluate(complete(), { head });
    expect(problems).toEqual([]);
    expect(summary.required.map(r => r.file)).toEqual(requiredFiles());
    expect(summary.reports.map(r => r.name)).toEqual([...EXPECTED_REPORTS]);
    expect(requiredFiles()).toHaveLength(5);
  });
  it('fails on a missing or failed report, a skipped or absent required test, and no head', () => {
    const file = requiredFiles()[0];
    for (const [change, want] of [
      [r => ({ ...r, isolated: null }), /isolated is missing/], [r => ({ ...r, isolated: '{' }), /isolated is missing/],
      [r => ({ ...r, isolated: report([['functions/x.test.js', ['passed']]], { success: false }) }), /did not pass/],
      [r => ({ ...r, integration: report(requiredFiles().slice(1).map(f => [f, ['passed']])) }), /did not run/],
      [r => ({ ...r, integration: report(requiredFiles().map(f => [f, f === file ? ['passed', 'skipped'] : ['passed']])) }), /1 of 2 tests did not pass/],
    ]) expect(evaluate(change(complete()), { head }).problems.join(' ')).toMatch(want);
    expect(evaluate(complete(), { head: 'main' }).problems).toEqual(['no exact head SHA']);
  });
  it('is fed by both CI runners and required by the deploy runner as a step that ran', () => {
    const gate = read('.github/workflows/pr-gate.yml');
    expect(gate).toContain('- name: FUNCTIONS — Verify required test evidence\n');
    expect(REQUIRED_WORKFLOWS.source[0].steps).toContain('FUNCTIONS — Verify required test evidence');
    const runners = read('scripts/release-preflight/run-functions-integration-ci.mjs') + read('scripts/release-preflight/run-functions-isolated-ci.mjs');
    for (const name of EXPECTED_REPORTS.filter(n => n !== 'transport-and-output')) expect(runners).toContain(`reportFlags('${name}')`);
    expect(gate).toContain('parqueen-test-evidence/transport-and-output.json');
  });
});
