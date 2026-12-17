import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';
import { cleanEnvironment, physical, recordedProcess } from './founder-workflow-core.mjs';
import { assertLinux, assertNative, prepareExactCheckout, runFocused, SELECTED_SUITES, validateFocusedReport } from './founder-tooling-validation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const prior = spawnSync('git', ['show', '1f58fe86bca705b001f64efaf2a701d52666fa62:.github/workflows/pr-gate.yml'], { cwd: root, encoding: 'utf8' });
if (prior.status !== 0) throw new Error('Frozen workflow baseline unavailable');
const oldDoc = parseDocument(prior.stdout), doc = parseDocument(readFileSync(path.join(root, '.github/workflows/pr-gate.yml'), 'utf8'));
const oldWorkflow = oldDoc.toJS(), workflow = doc.toJS();
const steps = workflow.jobs.gate.steps, oldSteps = oldWorkflow.jobs.gate.steps;
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/bash.exe' : 'bash';
const temporary = [];
function temp() { const dir = physical(mkdtempSync(path.join(tmpdir(), 'parqueen-tooling-contract-'))); temporary.push(dir); return dir; }
afterEach(() => { vi.unstubAllEnvs(); for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function render(run, fixture) {
  return run.replaceAll('${{ github.event_name }}', fixture.event || 'pull_request')
    .replaceAll('${{ github.event.pull_request.base.sha }}', fixture.base ?? 'a'.repeat(40))
    .replaceAll('${{ github.event.pull_request.head.sha }}', 'b'.repeat(40));
}
function classify(sourceSteps, fixture) {
  const dir = temp();
  const script = render(sourceSteps.find((step) => step.id === 'classify').run, fixture);
  const output = path.join(dir, 'output').replaceAll('\\', '/');
  const summary = path.join(dir, 'summary').replaceAll('\\', '/');
  const child = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    cwd: dir, encoding: 'utf8', input: `git() { printf '%s\\n' "$CASE_FILES"; return "$CASE_GIT_STATUS"; }\n${script}`,
    env: { ...cleanEnvironment(), CASE_FILES: fixture.files || '', CASE_GIT_STATUS: String(fixture.gitStatus || 0), GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
  });
  expect(child.status, child.stderr).toBe(0);
  return Object.fromEntries(readFileSync(output, 'utf8').trim().split(/\r?\n/).map((line) => line.split('=')));
}
function checkRouting(fixtures) {
  for (const fixture of fixtures) {
    const old = classify(oldSteps, fixture), current = classify(steps, fixture);
    for (const category of ['run_client', 'run_functions', 'run_firestore', 'run_storage']) expect(current[category], fixture.files).toBe(old[category]);
    expect(current.run_tooling, fixture.files || fixture.event).toBe(String(fixture.tooling));
  }
}
function sample(checkout) {
  const total = Object.values(SELECTED_SUITES).reduce((a, b) => a + b, 0);
  return { success: true, numTotalTests: total, numPassedTests: total, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    numTotalTestSuites: Object.keys(SELECTED_SUITES).length, numPassedTestSuites: Object.keys(SELECTED_SUITES).length,
    numFailedTestSuites: 0, numPendingTestSuites: 0,
    testResults: Object.entries(SELECTED_SUITES).map(([file, count]) => ({ name: path.join(checkout, file), status: 'passed',
      assertionResults: Array.from({ length: count }, () => ({ status: 'passed' })) })) };
}
function fixture() {
  const checkout = temp(), records = temp(), expected = { sha: 'a'.repeat(40), tree: 'b'.repeat(40) };
  writeFileSync(path.join(checkout, 'package-lock.json'), '{}');
  const identify = () => ({ ...expected, clean: true });
  return { checkout, records, expected, identify };
}

describe('explicit Linux tooling integration contracts', () => {
  it('parses the workflow and preserves every existing permission, pin, required job and unaffected step', () => {
    expect(doc.errors).toEqual([]); expect(oldDoc.errors).toEqual([]);
    for (const key of ['name', 'on', 'permissions']) expect(workflow[key]).toEqual(oldWorkflow[key]);
    for (const key of ['name', 'runs-on', 'timeout-minutes']) expect(workflow.jobs.gate[key]).toEqual(oldWorkflow.jobs.gate[key]);
    const originalIndices = [];
    for (const original of oldSteps) {
      const index = steps.findIndex((step) => original.name ? step.name === original.name : step.uses === original.uses);
      expect(index).toBeGreaterThanOrEqual(0); originalIndices.push(index);
      if (original.id === 'classify' || original.name === 'Nothing applicable') continue;
      if (original.uses?.startsWith('actions/setup-node@')) {
        expect(steps[index]).toEqual({ ...original, if: `${original.if} || steps.classify.outputs.run_tooling == 'true'` });
      } else expect(steps[index]).toEqual(original);
    }
    expect(originalIndices).toEqual([...originalIndices].sort((a, b) => a - b));
    for (const script of [oldSteps, steps]) {
      const check = spawnSync(bash, ['-n'], { encoding: 'utf8', input: render(script.find((step) => step.id === 'classify').run, {}) });
      expect(check.status, check.stderr).toBe(0);
    }
  });
  it.each(['scripts/ci/new.mjs', '.github/workflows/pr-gate.yml', 'package.json', 'package-lock.json'])(
    'routes tooling, shared and relevant configuration paths without reducing any old category: %s', (files) => {
      checkRouting([{ files, tooling: true }]);
    });
  it.each(['vite.config.ts', 'productionBuildConfig.ts', 'sentryRelease.ts', 'tsconfig.json'])(
    'routes each relevant root configuration path with the same baseline category assertions: %s', (files) => {
      checkRouting([{ files, tooling: true }]);
    });
  it.each(['utils/example.ts', 'functions/example.js', 'firestore.rules', 'storage.rules', 'firebase.json',
    'README.md', 'docs/FOUNDER_EXECUTION.md'])(
    'preserves legacy application categories and does not claim tooling for unrelated paths: %s', (files) => {
      checkRouting([{ files, tooling: false }]);
    });
  it('keeps all old categories and tooling enabled for failure, empty diff, missing base and dispatch', () => {
    checkRouting([{ files: 'README.md', gitStatus: 1, tooling: true }, { files: '', tooling: true },
      { files: 'README.md', base: '', tooling: true }, { event: 'workflow_dispatch', tooling: true }]);
  });
  it('uses an explicitly conditional Linux step, preserves records, and never treats skip as a pass', () => {
    const step = steps.find((item) => item.id === 'tooling');
    expect(step.name).toBe('TOOLING — Linux founder validation (exact candidate)');
    expect(step.if).toBe("steps.classify.outputs.run_tooling == 'true'");
    expect(step.env.TOOLING_HEAD_SHA).toContain('inputs.head_sha || github.event.pull_request.head.sha');
    expect(step.run).toContain('set -euo pipefail');
    expect(step.run).toContain('--head "$TOOLING_HEAD_SHA" --output-parent "$RUNNER_TEMP"');
    const syntax = spawnSync(bash, ['-n'], { encoding: 'utf8', input: step.run });
    expect(syntax.status, syntax.stderr).toBe(0);
    expect(steps.findIndex((item) => item.name === 'Provenance change guard')).toBeLessThan(steps.indexOf(step));
    const upload = steps.find((item) => item.name === 'TOOLING — Preserve exact-head validation records');
    expect(upload.uses).toBe('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
    expect(upload.if).toContain('(success() || failure())'); expect(upload.if).toContain("run_tooling == 'true'");
    expect(upload.with.path).toBe('${{ steps.tooling.outputs.report-directory }}'); expect(upload.with['if-no-files-found']).toBe('error');
    expect(steps.find((item) => item.name === 'Nothing applicable').if).toContain("run_tooling == 'false'");
    expect(Object.values(SELECTED_SUITES).slice(0, 4).reduce((a, b) => a + b, 0)).toBe(127);
    expect(Object.values(SELECTED_SUITES).reduce((a, b) => a + b, 0)).toBe(160);
  });
  it('accepts only the complete fixed selection and records all actual counts', () => {
    const dir = temp(); expect(validateFocusedReport(sample(dir), dir)).toEqual({
      executed: 160, passed: 160, failed: 0, skipped: 0, files: Object.keys(SELECTED_SUITES),
    });
  });
  it('rejects missing, failed, skipped, duplicate, wrong-file and inconsistent structured results', () => {
    const dir = temp();
    expect(() => validateFocusedReport(null, dir)).toThrow();
    for (const field of ['numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests', 'numFailedTestSuites']) {
      const report = sample(dir); report[field] += 1; expect(() => validateFocusedReport(report, dir)).toThrow();
    }
    const variants = [
      (r) => { r.testResults.pop(); }, (r) => { r.testResults[1] = r.testResults[0]; },
      (r) => { r.testResults[0].name = path.join(dir, 'unselected.test.mjs'); },
      (r) => { r.testResults[0].assertionResults.pop(); }, (r) => { r.testResults[0].assertionResults[0].status = 'skipped'; },
      (r) => { r.success = false; },
    ];
    for (const mutate of variants) { const report = sample(dir); mutate(report); expect(() => validateFocusedReport(report, dir)).toThrow(); }
  });
  it('rejects non-Linux claims and nonzero, missing, signaled or errored native outcomes', () => {
    expect(() => assertLinux('win32')).toThrow('LINUX_EXECUTION_REQUIRED'); expect(() => assertLinux('linux')).not.toThrow();
    for (const native of [null, { exitCode: 1, signal: null, error: null }, { exitCode: null, signal: null, error: null },
      { exitCode: 0, signal: 'SIGTERM', error: null }, { exitCode: 0, signal: null, error: 'SPAWN_FAILED' }]) expect(() => assertNative(native)).toThrow();
  });
  it('records the real fixed runner command and actual local platform using only a synthetic report worker', () => {
    const f = fixture();
    vi.stubEnv('PARQUEEN_PROVENANCE_SIGNING_KEY', 'SYNTHETIC'); vi.stubEnv('PARQUEEN_PROVENANCE_SUCCESSOR', 'SYNTHETIC');
    const capture = (binary, args, cwd, records, env) => {
      expect(binary).toBe(process.execPath); expect(cwd).toBe(f.checkout);
      expect(args.slice(2, 2 + Object.keys(SELECTED_SUITES).length)).toEqual(Object.keys(SELECTED_SUITES)); expect(args).toContain('--maxWorkers=2');
      expect(env.PARQUEEN_PROVENANCE_SIGNING_KEY).toBeUndefined(); expect(env.PARQUEEN_PROVENANCE_SUCCESSOR).toBeUndefined();
      const code = `require('node:fs').writeFileSync(${JSON.stringify(path.join(records, 'focused.json'))},${JSON.stringify(JSON.stringify(sample(cwd)))});console.log('synthetic report worker');`;
      return recordedProcess(binary, ['-e', code], cwd, records, env);
    };
    const result = runFocused(f.checkout, f.expected, f.records, { identify: f.identify, capture });
    expect(result.status).toBe('PASSED'); expect(result.platform).toBe(process.platform); expect(result.native.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(path.join(f.records, 'validation.json'), 'utf8')).reportSha256).toHaveLength(64);
  });
  it('persists failure when exit zero has no report and when a real synthetic child exits nonzero', () => {
    for (const code of [0, 9]) {
      const f = fixture();
      const capture = (_binary, _args, cwd, records, env) => recordedProcess(process.execPath, ['-e', `process.exit(${code})`], cwd, records, env);
      expect(() => runFocused(f.checkout, f.expected, f.records, { identify: f.identify, capture })).toThrow();
      const record = JSON.parse(readFileSync(path.join(f.records, 'validation.json'), 'utf8'));
      expect(record.status).toBe('FAILED'); expect(record.native.exitCode).toBe(code); expect(record.results).toBeNull();
    }
  });
  it('rejects incorrect, dirty or changed candidate identity and preserves failed records', () => {
    const source = temp(), parent = temp(), detached = path.join(parent, 'exact');
    const fixtureGit = (...args) => {
      const child = spawnSync('git', ['-c', 'user.name=synthetic', '-c', 'user.email=synthetic@example.invalid',
        '-c', 'commit.gpgsign=false', ...args], { cwd: source, encoding: 'utf8', env: cleanEnvironment() });
      expect(child.status, child.stderr).toBe(0); return child.stdout.trim();
    };
    fixtureGit('init', '-b', 'main'); writeFileSync(path.join(source, 'package-lock.json'), '{}');
    fixtureGit('add', '.'); fixtureGit('commit', '-m', 'synthetic isolation fixture');
    const expected = { sha: fixtureGit('rev-parse', 'HEAD'), tree: fixtureGit('rev-parse', 'HEAD^{tree}') };
    prepareExactCheckout(source, expected, detached);
    expect(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: detached, encoding: 'utf8' }).stdout.trim()).toBe(expected.sha);
    expect(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: detached }).status).toBe(1);
    const f = fixture();
    expect(() => runFocused(f.checkout, f.expected, f.records, { identify: () => ({ ...f.expected, clean: false }) })).toThrow('EXACT_CLEAN');
    expect(existsSync(path.join(f.records, 'output.log'))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(f.records, 'validation.json'), 'utf8')).status).toBe('FAILED');
    const changed = fixture(); let reads = 0;
    const identify = () => ({ ...changed.expected, sha: ++reads === 1 ? changed.expected.sha : 'c'.repeat(40), clean: true });
    const capture = () => {
      writeFileSync(path.join(changed.records, 'focused.json'), JSON.stringify(sample(changed.checkout)));
      writeFileSync(path.join(changed.records, 'output.log'), 'synthetic');
      return { exitCode: 0, signal: null, error: null };
    };
    expect(() => runFocused(changed.checkout, changed.expected, changed.records, { identify, capture })).toThrow('CANDIDATE_CHANGED');
  });
});
