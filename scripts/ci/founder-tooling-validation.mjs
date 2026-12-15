// Explicit exact-head CI validation. No private provenance execution or signing.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnvironment, hash, recordedProcess, safeReason } from './founder-workflow-core.mjs';
import { repositoryLocation, requireOutsideRepository } from './founder-repository-location.mjs';
import { parseStrictJson } from './provenance-evidence.mjs';

export const SELECTED_SUITES = Object.freeze({
  'scripts/ci/founder-workflow.test.mjs': 73,
  'scripts/ci/founder-workflow-adapters.test.mjs': 23,
  'scripts/ci/provenance-evidence.test.mjs': 16,
  'scripts/ci/provenance-change-guard.test.mjs': 15,
  'scripts/ci/founder-tooling-validation.test.mjs': 12,
  'scripts/ci/founder-workflow-file-read.test.mjs': 9,
});
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHA = /^[0-9a-f]{40}$/;
function requireValue(value, reason) { if (!value) throw new Error(reason); }
function writeNew(file, value) { writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); }
function environment() {
  const env = cleanEnvironment();
  delete env.PARQUEEN_PROVENANCE_SUCCESSOR;
  return env;
}
export function assertLinux(platform) { requireValue(platform === 'linux', 'LINUX_EXECUTION_REQUIRED'); }
export function assertNative(native) {
  requireValue(native?.exitCode === 0 && native.signal === null && native.error === null, 'NATIVE_PROCESS_FAILED');
}
function git(cwd, ...args) {
  const child = spawnSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', windowsHide: true, env: environment() });
  requireValue(child.status === 0 && !child.signal && !child.error, 'GIT_IDENTITY_FAILED');
  return child.stdout.trim();
}
export function prepareExactCheckout(source, expected, checkout) {
  requireValue(SHA.test(expected.sha) && SHA.test(expected.tree), 'INVALID_CANDIDATE_IDENTITY');
  git(source, 'worktree', 'add', '--detach', checkout, expected.sha);
  requireValue(git(checkout, 'rev-parse', 'HEAD') === expected.sha
    && git(checkout, 'rev-parse', 'HEAD^{tree}') === expected.tree
    && git(checkout, 'status', '--porcelain', '--untracked-files=all') === '', 'EXACT_CLEAN_CANDIDATE_REQUIRED');
}
export function validateFocusedReport(report, checkout) {
  const total = Object.values(SELECTED_SUITES).reduce((a, b) => a + b, 0);
  requireValue(report?.success === true && report.numTotalTests === total && report.numPassedTests === total
    && report.numFailedTests === 0 && report.numPendingTests === 0 && report.numTodoTests === 0
    && Number.isSafeInteger(report.numTotalTestSuites) && report.numTotalTestSuites >= Object.keys(SELECTED_SUITES).length
    && report.numPassedTestSuites === report.numTotalTestSuites && report.numFailedTestSuites === 0 && report.numPendingTestSuites === 0,
  'FOCUSED_TOTALS_INCONSISTENT');
  requireValue(Array.isArray(report.testResults) && report.testResults.length === Object.keys(SELECTED_SUITES).length,
    'FOCUSED_FILES_INCONSISTENT');
  const seen = new Set();
  for (const suite of report.testResults) {
    const file = path.relative(checkout, path.resolve(suite.name)).replaceAll(path.sep, '/');
    requireValue(Object.hasOwn(SELECTED_SUITES, file) && !seen.has(file) && suite.status === 'passed'
      && Array.isArray(suite.assertionResults) && suite.assertionResults.length === SELECTED_SUITES[file]
      && suite.assertionResults.every((item) => item.status === 'passed'), 'FOCUSED_FILES_INCONSISTENT');
    seen.add(file);
  }
  return { executed: total, passed: total, failed: 0, skipped: 0, files: Object.keys(SELECTED_SUITES) };
}

// Test seams are module-only; the CLI has no fake worker or identity overrides.
export function runFocused(checkout, expected, records, ports = {}) {
  const identify = ports.identify || ((cwd) => ({ sha: git(cwd, 'rev-parse', 'HEAD'),
    tree: git(cwd, 'rev-parse', 'HEAD^{tree}'), clean: git(cwd, 'status', '--porcelain', '--untracked-files=all') === '' }));
  const capture = ports.capture || recordedProcess;
  const metadata = { schema: 'parqueen-founder-tooling-validation/v1', platform: process.platform,
    node: process.version, expected, selectedSuites: SELECTED_SUITES, actual: null, native: null,
    results: null, status: 'FAILED', reason: null };
  try {
    const before = identify(checkout);
    metadata.actual = before;
    requireValue(SHA.test(expected.sha) && SHA.test(expected.tree) && before.clean
      && before.sha === expected.sha && before.tree === expected.tree, 'EXACT_CLEAN_CANDIDATE_REQUIRED');
    metadata.packageLockSha256 = hash(readFileSync(path.join(checkout, 'package-lock.json')));
    metadata.native = capture(process.execPath, [path.join(checkout, 'node_modules/vitest/vitest.mjs'), 'run',
      ...Object.keys(SELECTED_SUITES), '--maxWorkers=2', '--reporter=default', '--reporter=json',
      `--outputFile=${path.join(records, 'focused.json')}`], checkout, records, environment());
    assertNative(metadata.native);
    let bytes, report;
    try { bytes = readFileSync(path.join(records, 'focused.json')); }
    catch { throw new Error('FOCUSED_REPORT_MISSING'); }
    try { report = parseStrictJson(bytes.toString('utf8')); }
    catch { throw new Error('FOCUSED_REPORT_MALFORMED'); }
    metadata.results = validateFocusedReport(report, checkout);
    metadata.reportSha256 = hash(bytes);
    metadata.logSha256 = hash(readFileSync(path.join(records, 'output.log')));
    const after = identify(checkout);
    requireValue(after.clean && after.sha === before.sha && after.tree === before.tree
      && metadata.packageLockSha256 === hash(readFileSync(path.join(checkout, 'package-lock.json'))), 'CANDIDATE_CHANGED_DURING_VALIDATION');
    metadata.status = 'PASSED';
    return metadata;
  } catch (error) { metadata.reason = safeReason(error); throw error; }
  finally { writeNew(path.join(records, 'validation.json'), metadata); }
}

function main(argv) {
  assertLinux(process.platform);
  requireValue(argv.length === 4 && argv[0] === '--head' && SHA.test(argv[1]) && argv[2] === '--output-parent'
    && path.isAbsolute(argv[3]) && !/[\r\n]/.test(argv[3]), 'INVALID_TOOLING_ARGUMENTS');
  const head = argv[1], parent = realpathSync.native(argv[3]);
  requireOutsideRepository(repositoryLocation(parent));
  const root = mkdtempSync(path.join(parent, 'parqueen-founder-tooling-'));
  const records = path.join(root, 'records'), checkout = path.join(root, 'candidate');
  mkdirSync(records, { mode: 0o700 });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `report-directory=${records}\n`);
  const expected = { sha: head, tree: git(ROOT, 'rev-parse', `${head}^{tree}`) };
  writeNew(path.join(records, 'requested.json'), { expected, platform: process.platform, node: process.version });
  prepareExactCheckout(ROOT, expected, checkout);
  const installDir = path.join(records, 'install'); mkdirSync(installDir);
  const lock = hash(readFileSync(path.join(checkout, 'package-lock.json')));
  const install = recordedProcess('npm', ['ci'], checkout, installDir, environment());
  writeNew(path.join(installDir, 'native.json'), { ...install, packageLockSha256: lock });
  assertNative(install);
  requireValue(lock === hash(readFileSync(path.join(checkout, 'package-lock.json'))), 'LOCK_CHANGED_DURING_INSTALL');
  const result = runFocused(checkout, expected, records);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `### Founder tooling — Linux exact-head validation\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`);
  console.log(JSON.stringify(result, null, 2));
  console.log('FOUNDER_TOOLING_LINUX_VALIDATED');
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`FOUNDER_TOOLING_VALIDATION_FAILED: ${safeReason(error)}`); process.exitCode = 1; }
}
