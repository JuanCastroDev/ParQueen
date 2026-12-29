// Per-test evidence for the Functions suites (FD-R2-1), from the existing vitest JSON reporter.
//
//   node scripts/ci/functions-test-evidence.mjs <report directory> <head sha>
//   node scripts/ci/functions-test-evidence.mjs --print <report directory>   (inventory for a reviewed update)
//
// Fails unless every expected report is there and passed, every file a deployment depends on (the
// policy's requiredTests) ran with every one of its tests passed (not failed, skipped, todo or
// filtered out), and every case named for that file in the reviewed inventory
// (scripts/ci/functions-test-inventory.json) ran and passed. The inventory is what notices a deleted
// or renamed case: those test files are not provenance-critical, the inventory is. It checks names,
// not what a case asserts. Writes summary.json beside the reports: what ran, its digests and the head.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testsOf } from './functions-deploy-scenarios.mjs';
import { OPERATIONS } from './functions-deploy-policy.mjs';

export const SUMMARY_SCHEMA = 'parqueen-functions-test-evidence/v1';
export const EXPECTED_REPORTS = Object.freeze(['integration', 'isolated', 'isolated-account-deletion', 'isolated-pagination', 'transport-and-output']);
export const requiredFiles = () => [...new Set(Object.values(OPERATIONS).flatMap(o => o.requiredTests))].sort();
export const INVENTORY_PATH = 'scripts/ci/functions-test-inventory.json';
export const INVENTORY_SCHEMA = 'parqueen-functions-test-inventory/v1';
export const readInventory = () => {
  try { return JSON.parse(readFileSync(new URL('./functions-test-inventory.json', import.meta.url), 'utf8')); } catch { return null; }
};
// The inventory must list cases for exactly the required files.
const inventoryProblem = (inventory, required) => {
  if (inventory?.schema !== INVENTORY_SCHEMA || !inventory.files) return 'test-case inventory is missing or malformed';
  if (Object.keys(inventory.files).sort().join('\n') !== [...required].sort().join('\n')) return 'test-case inventory does not list exactly the required files';
  if (!required.every(f => Array.isArray(inventory.files[f]) && inventory.files[f].length)) return 'test-case inventory has a required file with no cases';
  return null;
};
export function inventoryFrom(reports, { required = requiredFiles() } = {}) {
  const tests = EXPECTED_REPORTS.flatMap(n => testsOf(JSON.parse(reports[n]))).filter(t => t.status === 'passed');
  return { schema: INVENTORY_SCHEMA, files: Object.fromEntries(required.map(f => [f, tests.filter(t => t.file === f).map(t => t.title).sort()])) };
}

// reports: { name: text | null }
export function evaluate(reports, { head, required = requiredFiles(), inventory = readInventory() }) {
  const problems = []; const summary = []; const byFile = new Map(); const passed = new Map();
  if (!/^[0-9a-f]{40}$/.test(String(head))) problems.push('no exact head SHA');
  for (const name of EXPECTED_REPORTS) {
    let report; let tests;
    try { report = JSON.parse(reports[name]); tests = testsOf(report); } catch { problems.push(`report ${name} is missing or unreadable`); continue; }
    if (report.success !== true || !tests.length) problems.push(`report ${name} did not pass`);
    for (const t of tests) {
      byFile.set(t.file, [...(byFile.get(t.file) || []), t.status]);
      if (t.status === 'passed') passed.set(`${t.file}\n${t.title}`, (passed.get(`${t.file}\n${t.title}`) || 0) + 1);
    }
    summary.push({ name, sha256: createHash('sha256').update(reports[name]).digest('hex'), tests: tests.length,
      passed: tests.filter(t => t.status === 'passed').length, failed: tests.filter(t => t.status === 'failed').length,
      notRun: tests.filter(t => !['passed', 'failed'].includes(t.status)).length });
  }
  const files = required.map((file) => {
    const statuses = byFile.get(file) || [];
    const other = statuses.filter(s => s !== 'passed').length;
    if (!statuses.length) problems.push(`${file} did not run`);
    else if (other) problems.push(`${file}: ${other} of ${statuses.length} tests did not pass`);
    return { file, tests: statuses.length, passed: statuses.length - other };
  });
  const malformed = inventoryProblem(inventory, required);
  if (malformed) problems.push(malformed);
  else for (const row of files) {
    // Counted, so that one of two cases sharing a title cannot go missing unnoticed.
    const want = new Map();
    for (const title of inventory.files[row.file]) want.set(title, (want.get(title) || 0) + 1);
    for (const [title, n] of want) {
      if ((passed.get(`${row.file}\n${title}`) || 0) < n) problems.push(`required test case did not run and pass: ${row.file} > ${title}`);
    }
    row.inventoried = inventory.files[row.file].length;
  }
  return { problems, summary: { schema: SUMMARY_SCHEMA, head, reports: summary, required: files, passed: problems.length === 0 } };
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const print = args[0] === '--print';
  const [dir, head] = print ? [args[1]] : args;
  const read = (name) => { try { return readFileSync(join(resolve(dir), `${name}.json`), 'utf8'); } catch { return null; } };
  const reports = Object.fromEntries(EXPECTED_REPORTS.map(n => [n, dir ? read(n) : null]));
  if (print) console.log(JSON.stringify(inventoryFrom(reports), null, 2));
  else {
    const { problems, summary } = evaluate(reports, { head });
    if (dir && existsSync(dir)) writeFileSync(join(resolve(dir), 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    if (problems.length) {
      console.error(`FUNCTIONS TEST EVIDENCE: INCOMPLETE (${relative(process.cwd(), resolve(dir || '.'))})`);
      for (const p of problems) console.error(`- ${p}`);
      process.exitCode = 1;
    } else console.log(`FUNCTIONS TEST EVIDENCE: ${summary.required.length} required files and ${summary.required.reduce((n, r) => n + r.inventoried, 0)} inventoried cases ran and passed at ${head}`);
  }
}
