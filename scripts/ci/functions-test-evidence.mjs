// Per-test evidence for the Functions suites (FD-R2-1), from the existing vitest JSON reporter.
//
//   node scripts/ci/functions-test-evidence.mjs <report directory> <head sha>
//
// Fails unless every expected report is there and passed, and every file a deployment depends on
// (the policy's requiredTests) ran with every one of its tests passed: not failed, skipped, todo or
// filtered out. Writes summary.json beside the reports: what ran, its digests and the head.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testsOf } from './functions-deploy-scenarios.mjs';
import { OPERATIONS } from './functions-deploy-policy.mjs';

export const SUMMARY_SCHEMA = 'parqueen-functions-test-evidence/v1';
export const EXPECTED_REPORTS = Object.freeze(['integration', 'isolated', 'isolated-account-deletion', 'isolated-pagination', 'transport-and-output']);
export const requiredFiles = () => [...new Set(Object.values(OPERATIONS).flatMap(o => o.requiredTests))].sort();

// reports: { name: text | null }
export function evaluate(reports, { head, required = requiredFiles() }) {
  const problems = []; const summary = []; const byFile = new Map();
  if (!/^[0-9a-f]{40}$/.test(String(head))) problems.push('no exact head SHA');
  for (const name of EXPECTED_REPORTS) {
    let report; let tests;
    try { report = JSON.parse(reports[name]); tests = testsOf(report); } catch { problems.push(`report ${name} is missing or unreadable`); continue; }
    if (report.success !== true || !tests.length) problems.push(`report ${name} did not pass`);
    for (const t of tests) byFile.set(t.file, [...(byFile.get(t.file) || []), t.status]);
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
  return { problems, summary: { schema: SUMMARY_SCHEMA, head, reports: summary, required: files, passed: problems.length === 0 } };
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const [dir, head] = process.argv.slice(2);
  const read = (name) => { try { return readFileSync(join(resolve(dir), `${name}.json`), 'utf8'); } catch { return null; } };
  const { problems, summary } = evaluate(Object.fromEntries(EXPECTED_REPORTS.map(n => [n, dir ? read(n) : null])), { head });
  if (dir && existsSync(dir)) writeFileSync(join(resolve(dir), 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  if (problems.length) {
    console.error(`FUNCTIONS TEST EVIDENCE: INCOMPLETE (${relative(process.cwd(), resolve(dir || '.'))})`);
    for (const p of problems) console.error(`- ${p}`);
    process.exitCode = 1;
  } else console.log(`FUNCTIONS TEST EVIDENCE: ${summary.required.length} required files ran and passed at ${head}`);
}
