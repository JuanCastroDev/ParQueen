// The per-test evidence gate (FD-R2-1) on synthetic vitest reports, and its place in the PR gate.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, requiredFiles, readInventory, inventoryFrom, EXPECTED_REPORTS, INVENTORY_SCHEMA } from './functions-test-evidence.mjs';
import { REQUIRED_WORKFLOWS } from './functions-deploy-policy.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = p => readFileSync(join(ROOT, ...p.split('/')), 'utf8').replace(/\r\n/g, '\n');
const head = 'a'.repeat(40);
const report = (files, { success = true } = {}) => JSON.stringify({ success, testResults: files.map(([file, statuses]) => ({
  name: join(ROOT, file), status: 'passed', assertionResults: statuses.map((status, i) => ({ status, title: `t${i}`, ancestorTitles: [] })) })) });
const complete = () => Object.fromEntries(EXPECTED_REPORTS.map((n, i) => [n,
  report(i === 0 ? requiredFiles().map(f => [f, ['passed', 'passed']]) : [[`functions/other-${i}.test.js`, ['passed']]])]));
// The synthetic reports name their cases t0, t1: this is their inventory.
const inventory = (titles = ['t0', 't1'], files = requiredFiles()) => ({ schema: INVENTORY_SCHEMA, files: Object.fromEntries(files.map(f => [f, titles])) });
const check = (reports, o = {}) => evaluate(reports, { head, inventory: inventory(), ...o });
// The integration report with the first required file's cases replaced.
const withCases = titles => ({ ...complete(), integration: JSON.stringify({ success: true, testResults: requiredFiles().map((file, n) => ({
  name: join(ROOT, file), status: 'passed', assertionResults: (n === 0 ? titles : ['t0', 't1']).map(title => ({ status: 'passed', title, ancestorTitles: [] })) })) }) });

describe('Functions test evidence', () => {
  it('passes when every report passed and every required file ran in full', () => {
    const { problems, summary } = check(complete());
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
    ]) expect(check(change(complete())).problems.join(' ')).toMatch(want);
    expect(check(complete(), { head: 'main' }).problems).toEqual(['no exact head SHA']);
  });
  it('fails when an inventoried case is deleted or renamed although everything that ran passed', () => {
    const file = requiredFiles()[0];
    expect(check(withCases(['t0'])).problems).toEqual([`required test case did not run and pass: ${file} > t1`]);
    expect(check(withCases(['t0', 'renamed'])).problems).toEqual([`required test case did not run and pass: ${file} > t1`]);
    // A new case beside the inventoried ones is not a problem; it only has to pass like any other.
    expect(check(withCases(['t0', 't1', 'new'])).problems).toEqual([]);
  });
  it('counts cases that share a title, so one of the two cannot go missing', () => {
    const file = requiredFiles()[0];
    const twice = { ...inventory(), files: { ...inventory().files, [file]: ['t0', 't0'] } };
    expect(check(withCases(['t0', 't0']), { inventory: twice }).problems).toEqual([]);
    expect(check(withCases(['t0', 't1']), { inventory: twice }).problems).toEqual([`required test case did not run and pass: ${file} > t0`]);
  });
  it('fails on a missing or malformed inventory, or one that does not cover exactly the required files', () => {
    for (const [bad, want] of [
      [null, /missing or malformed/], [{ ...inventory(), schema: 'other' }, /missing or malformed/],
      [inventory(undefined, requiredFiles().slice(1)), /exactly the required files/],
      [inventory(undefined, [...requiredFiles(), 'functions/extra.test.js']), /exactly the required files/],
      [inventory([]), /a required file with no cases/],
    ]) expect(evaluate(complete(), { head, inventory: bad }).problems.join(' ')).toMatch(want);
  });
  it('uses the reviewed inventory by default, which names cases for every required file', () => {
    const shipped = readInventory();
    expect(shipped.schema).toBe(INVENTORY_SCHEMA);
    expect(Object.keys(shipped.files).sort()).toEqual(requiredFiles());
    const missing = evaluate(complete(), { head }).problems.filter(p => p.startsWith('required test case did not run and pass'));
    expect(missing).toHaveLength(Object.values(shipped.files).flat().length);
  });
  it('prints an inventory that the same reports then satisfy', () => {
    const printed = inventoryFrom(complete());
    expect(printed).toEqual(inventory());
    expect(check(complete(), { inventory: printed }).problems).toEqual([]);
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
