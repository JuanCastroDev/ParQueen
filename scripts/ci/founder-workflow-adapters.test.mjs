import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executionCommand, verifyExecutionEvidence } from './founder-workflow-adapters.mjs';
import { physical, recordedProcess } from './founder-workflow-core.mjs';
import { classifyRepositoryLocation, repositoryLocation, OUTSIDE, INSIDE, INDETERMINATE } from './founder-repository-location.mjs';
import { reportArguments } from './private-provenance-report.mjs';
import {
  ARTIFACT_SHA256, ARTIFACT_SIZE, EVIDENCE_CLASS, EVIDENCE_SCHEMA, REPOSITORY, REQUIRED_TESTS,
  RUNNER_PATH, SIGNING_KEY_ENV, SUITE_PATH, TRUST_ANCHOR_SCHEMA, loadTrustAnchor, signFounderPayload,
} from './provenance-evidence.mjs';

const dirs = [];
function temp() { const dir = physical(mkdtempSync(path.join(tmpdir(), 'parqueen-adapter-fixture-'))); dirs.push(dir); return dir; }
function file(root, name, body) { const full = path.join(root, name); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, body); return full; }
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('repository location certainty', () => {
  it.each([
    ['repository', { status: 0, stdout: '.git\n', stderr: '' }, INSIDE],
    ['bare repository', { status: 0, stdout: '.\n', stderr: '' }, INSIDE],
    ['confirmed outside', { status: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }, OUTSIDE],
    ['missing executable', { status: null, error: { code: 'ENOENT' } }, INDETERMINATE],
    ['signal', { status: null, signal: 'SIGTERM' }, INDETERMINATE],
    ['permission failure', { status: 128, stdout: '', stderr: 'fatal: permission denied' }, INDETERMINATE],
    ['unsafe ownership', { status: 128, stdout: '', stderr: 'fatal: detected dubious ownership' }, INDETERMINATE],
    ['configuration failure', { status: 128, stdout: '', stderr: 'fatal: bad config file' }, INDETERMINATE],
    ['unknown failure', { status: 2, stdout: '', stderr: '' }, INDETERMINATE],
    ['empty success', { status: 0, stdout: '', stderr: '' }, INDETERMINATE],
    ['missing diagnostic', { status: 128, stdout: '', stderr: '' }, INDETERMINATE],
    ['contradictory diagnostic', { status: 128, stdout: 'unexpected', stderr: 'fatal: not a git repository (or any of the parent directories): .git' }, INDETERMINATE],
  ])('classifies %s', (_name, outcome, expected) => { expect(classifyRepositoryLocation(outcome)).toBe(expected); });
  it('probes real disposable ordinary and bare Git directories and a real non-repository', () => {
    const parent = temp(), ordinary = path.join(parent, 'ordinary'), bare = path.join(parent, 'bare');
    expect(repositoryLocation(parent)).toBe(OUTSIDE);
    expect(spawnSync('git', ['init', '--quiet', ordinary]).status).toBe(0);
    expect(spawnSync('git', ['init', '--quiet', '--bare', bare]).status).toBe(0);
    expect(repositoryLocation(ordinary)).toBe(INSIDE);
    expect(repositoryLocation(path.join(ordinary, '.git'))).toBe(INSIDE);
    expect(repositoryLocation(bare)).toBe(INSIDE);
  });
  it('ignores inherited Git discovery overrides and blocks when Git cannot start', () => {
    const parent = temp();
    vi.stubEnv('GIT_DIR', path.join(parent, 'nonexistent'));
    vi.stubEnv('GIT_CEILING_DIRECTORIES', parent);
    expect(repositoryLocation(parent)).toBe(OUTSIDE);
    vi.stubEnv('PATH', parent);
    expect(repositoryLocation(parent)).toBe(INDETERMINATE);
  });
  it.each([INSIDE, INDETERMINATE, undefined])('reporting creates nothing for unapproved location %s', (location) => {
    const parent = temp(), checkout = temp(), target = path.join(parent, 'report');
    expect(() => reportArguments(['--report-dir', target], checkout, () => location)).toThrow();
    expect(existsSync(target)).toBe(false);
  });
  it('reporting retains exclusive creation after confirmed outside classification', () => {
    const parent = temp(), checkout = temp(), target = path.join(parent, 'report');
    expect(reportArguments(['--report-dir', target], checkout, () => OUTSIDE)).toContain('--reporter=json');
    expect(() => reportArguments(['--report-dir', target], checkout, () => OUTSIDE)).toThrow('REPORT_DIRECTORY_EXISTS');
  });
});

describe('real production command builders with synthetic executables', () => {
  function inputs() {
    const parent = temp(), candidate = path.join(parent, 'candidate'), trusted = path.join(parent, 'trusted');
    mkdirSync(candidate); mkdirSync(trusted);
    const dir = path.join(parent, 'session', 'attempt'); mkdirSync(dir, { recursive: true });
    const key = file(parent, 'synthetic-locator.txt', 'NOT SIGNING MATERIAL');
    const echo = "console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),hasSigningEnv:!!process.env.PARQUEEN_PROVENANCE_SIGNING_KEY,successor:process.env.PARQUEEN_PROVENANCE_SUCCESSOR||null}));";
    file(candidate, RUNNER_PATH, echo); file(trusted, 'scripts/ci/provenance-evidence.mjs', echo);
    return { parent, dir, key, input: { candidate, trusted, artifact: path.join(parent, 'synthetic-successor-locator'),
      head: 'a'.repeat(40), base: 'b'.repeat(40), keyId: 'synthetic-only' } };
  }
  it('uses the fixed candidate runner and actual subprocess cwd/argv with no signing environment', () => {
    const f = inputs(); vi.stubEnv(SIGNING_KEY_ENV, 'SYNTHETIC_INHERITED_LOCATOR');
    const command = executionCommand('validate', f.input, f.dir);
    const result = recordedProcess(process.execPath, command.args, command.cwd, f.dir, command.env);
    expect(result.exitCode).toBe(0);
    const observed = JSON.parse(readFileSync(path.join(f.dir, 'output.log'), 'utf8'));
    expect(observed.cwd).toBe(f.input.candidate); expect(observed.hasSigningEnv).toBe(false);
    expect(observed.args).toEqual(['--report-dir', path.join(f.dir, 'report')]);
    expect(observed.successor).toBe(f.input.artifact);
  });
  it('uses the physical trusted signer, exact receipt time and native argv; key locator stays out of argv/output', () => {
    const f = inputs(); const receipt = { completedAt: '2026-12-14T13:25:05.959Z' };
    // This fixed-path executable is an echo fixture, not a signer. No key is read.
    const command = executionCommand('sign', f.input, f.dir, { key: f.key, receipt });
    expect(command.args[0]).toBe(physical(path.join(f.input.trusted, 'scripts/ci/provenance-evidence.mjs')));
    expect(command.args).not.toContain(f.key); expect(command.args).not.toContain('--expires-at');
    const result = recordedProcess(process.execPath, command.args, command.cwd, f.dir, command.env);
    delete command.env[SIGNING_KEY_ENV];
    expect(result.exitCode).toBe(0);
    const output = readFileSync(path.join(f.dir, 'output.log'), 'utf8');
    const observed = JSON.parse(output); expect(observed.cwd).toBe(f.input.trusted);
    expect(observed.hasSigningEnv).toBe(true); expect(output).not.toContain(f.key);
    const args = observed.args;
    expect(args[args.indexOf('--executed-at') + 1]).toBe(receipt.completedAt);
    for (const [name, value] of Object.entries(REQUIRED_TESTS)) {
      expect(args[args.indexOf(name === 'exitCode' ? '--exit-code' : `--${name}`) + 1]).toBe(String(value));
    }
  });
  it('rejects key locators inside a checkout/session and unknown phases without invoking anything', () => {
    const f = inputs();
    for (const root of [f.input.candidate, f.input.trusted, path.dirname(f.dir)]) {
      const key = file(root, 'synthetic-locator', 'NOT A KEY');
      expect(() => executionCommand('sign', f.input, f.dir, { key, receipt: {} })).toThrow('KEY_MUST_STAY_OUTSIDE');
    }
    expect(() => executionCommand('unknown', f.input, f.dir)).toThrow('UNKNOWN_EXECUTION_PHASE');
  });
});

describe('production public-verification adapter with ephemeral synthetic signatures', () => {
  function evidence() {
    const key = generateKeyPairSync('ed25519');
    const anchor = loadTrustAnchor(JSON.stringify({ schema: TRUST_ANCHOR_SCHEMA, repository: REPOSITORY,
      founderIdentity: 'synthetic-founder', keys: [{ id: 'synthetic-only', status: 'active',
        publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }) }] }));
    const completedAt = new Date().toISOString();
    const inputs = { head: 'a'.repeat(40), base: 'b'.repeat(40), tree: 'c'.repeat(40), keyId: 'synthetic-only',
      criticalPaths: ['scripts/ci/example.mjs'], hashes: { [`candidate:${RUNNER_PATH}`]: 'd'.repeat(64), [`candidate:${SUITE_PATH}`]: 'e'.repeat(64) } };
    const payload = { schema: EVIDENCE_SCHEMA, evidenceClass: EVIDENCE_CLASS, repository: REPOSITORY,
      founderIdentity: anchor.founderIdentity, head: inputs.head, base: inputs.base, tree: inputs.tree,
      criticalPaths: inputs.criticalPaths, runner: { path: RUNNER_PATH, sha256: inputs.hashes[`candidate:${RUNNER_PATH}`] },
      suite: { path: SUITE_PATH, sha256: inputs.hashes[`candidate:${SUITE_PATH}`] },
      artifact: { size: ARTIFACT_SIZE, sha256: ARTIFACT_SHA256 }, tests: REQUIRED_TESTS, executedAt: completedAt,
      expiresAt: new Date(Date.parse(completedAt) + 86400000).toISOString(), attestationId: 'synthetic-adapter-attestation' };
    return { inputs, anchor, receipt: { completedAt }, bytes: Buffer.from(JSON.stringify(signFounderPayload(payload, key.privateKey, 'synthetic-only'))) };
  }
  it('delegates to the existing verifier and additionally binds the actual receipt timestamp', () => {
    const f = evidence();
    expect(verifyExecutionEvidence(f.inputs, f.bytes, f.receipt, f.anchor).ok).toBe(true);
    expect(() => verifyExecutionEvidence(f.inputs, f.bytes, { completedAt: '2000-01-01T00:00:00.000Z' }, f.anchor)).toThrow('RECEIPT_BINDING');
  });
  it('rejects a different selected key and altered runner identity', () => {
    const f = evidence();
    expect(() => verifyExecutionEvidence({ ...f.inputs, keyId: 'other-key' }, f.bytes, f.receipt, f.anchor)).toThrow('RECEIPT_BINDING');
    expect(() => verifyExecutionEvidence({ ...f.inputs, hashes: { ...f.inputs.hashes, [`candidate:${RUNNER_PATH}`]: 'f'.repeat(64) } }, f.bytes, f.receipt, f.anchor)).toThrow('PUBLIC_VERIFICATION');
  });
});
