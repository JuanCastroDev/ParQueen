import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_SHA256, ARTIFACT_SIZE, EVIDENCE_CLASS, EVIDENCE_SCHEMA, REPOSITORY,
  REQUIRED_TESTS, RUNNER_PATH, SUITE_PATH, TRUST_ANCHOR_SCHEMA,
  loadTrustAnchor, signFounderPayload, verifyFounderEvidence,
} from './provenance-evidence.mjs';
import { DEFAULT_EVIDENCE_LIFETIME_MS, assertRemote, cleanEnvironment, createWorkflow, hash, physical, privateCounts, recordedProcess } from './founder-workflow-core.mjs';
import { reportArguments } from './private-provenance-report.mjs';
import { OUTSIDE, INSIDE, INDETERMINATE } from './founder-repository-location.mjs';

const temporary = [];
const here = path.dirname(fileURLToPath(import.meta.url));
function temp() { const dir = physical(mkdtempSync(path.join(tmpdir(), 'parqueen-founder-fixture-'))); temporary.push(dir); return dir; }
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.PARQUEEN_PROVENANCE_SIGNING_KEY;
  vi.restoreAllMocks();
});
function report(candidate) {
  return { success: true, numTotalTests: 11, numPassedTests: 11, numFailedTests: 0,
    numPendingTests: 0, numTodoTests: 0, testResults: [{
      name: path.join(candidate, SUITE_PATH), status: 'passed',
      assertionResults: Array.from({ length: 11 }, (_, i) => ({ title: `synthetic-${i}`, status: 'passed' })),
    }] };
}
function native(overrides = {}) {
  const time = new Date().toISOString();
  return { exitCode: 0, signal: null, error: null, startedAt: time, completedAt: time, elapsedMs: 0, ...overrides };
}
async function fixture(options = {}) {
  const parent = temp();
  const candidate = path.join(parent, 'candidate'), trusted = path.join(parent, 'trusted');
  mkdirSync(candidate); mkdirSync(trusted);
  const inputs = { candidate, trusted, head: 'a'.repeat(40), base: 'b'.repeat(40), tree: 'c'.repeat(40),
    criticalPaths: ['functions/index.js'], hashes: { runner: 'd'.repeat(64), suite: 'e'.repeat(64) } };
  const request = { pr: 900001, candidate, head: inputs.head, base: inputs.base, tree: inputs.tree };
  const keys = generateKeyPairSync('ed25519'); // Ephemeral synthetic test key, never a real founder key.
  const anchor = loadTrustAnchor(JSON.stringify({ schema: TRUST_ANCHOR_SCHEMA, repository: REPOSITORY,
    founderIdentity: 'synthetic-founder', keys: [{ id: 'synthetic-only', status: 'active',
      publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }) }] }));
  const prompt = vi.fn(async (label) => label.startsWith('CONFIRMATION') ? 'SIGN PR900001' : path.join(parent, 'synthetic-key-locator'));
  const ports = {
    snapshot: vi.fn(async () => structuredClone(inputs)), repositoryLocation: () => OUTSIDE, prompt,
    run: vi.fn(async (kind, input, dir, args) => {
      expect(process.env.PARQUEEN_PROVENANCE_SIGNING_KEY).toBeUndefined();
      writeFileSync(path.join(dir, 'output.log'), kind === 'sign' ? 'FOUNDER_EVIDENCE_SIGNED\n' : 'synthetic worker\n');
      if (kind === 'validate') {
        mkdirSync(path.join(dir, 'report'));
        write(path.join(dir, 'report', 'vitest.json'), report(candidate));
      } else {
        const payload = { schema: EVIDENCE_SCHEMA, evidenceClass: EVIDENCE_CLASS, repository: REPOSITORY,
          founderIdentity: anchor.founderIdentity, head: input.head, base: input.base, tree: input.tree,
          criticalPaths: input.criticalPaths, runner: { path: RUNNER_PATH, sha256: input.hashes.runner },
          suite: { path: SUITE_PATH, sha256: input.hashes.suite }, artifact: { size: ARTIFACT_SIZE, sha256: ARTIFACT_SHA256 },
          tests: REQUIRED_TESTS, executedAt: args.receipt.completedAt,
          expiresAt: new Date(Date.parse(args.receipt.completedAt) + 86400000).toISOString(), attestationId: 'synthetic-attestation-01' };
        write(path.join(dir, 'signed.json'), signFounderPayload(payload, keys.privateKey, 'synthetic-only'));
      }
      return native();
    }),
    verify: vi.fn(async (input, bytes, receipt) => {
      expect(process.env.PARQUEEN_PROVENANCE_SIGNING_KEY).toBeUndefined();
      const verdict = verifyFounderEvidence(bytes.toString('utf8'), { head: input.head, base: input.base, tree: input.tree,
        criticalPaths: input.criticalPaths, runnerSha256: input.hashes.runner, suiteSha256: input.hashes.suite,
        trustAnchor: anchor, now: Date.now() });
      if (JSON.parse(bytes.toString('utf8')).payload.executedAt !== receipt.completedAt) return { ok: false };
      return verdict;
    }), ...options,
  };
  const workflow = createWorkflow(ports);
  const { session } = await workflow.prepare(request, parent);
  return { workflow, ports, parent, candidate, inputs, request, session,
    validation: () => workflow.validate(session) };
}
function directories(session, prefix) { return readdirSync(session).filter((name) => name.startsWith(prefix)).map((name) => path.join(session, name)); }

describe('founder workflow synthetic lifecycle', () => {
  it('completes independent phases with actual public verification, exclusive canonical bytes and no publication', async () => {
    const f = await fixture();
    expect((await f.workflow.status(f.session)).status).toBe('CURRENT');
    const validation = await f.validation();
    expect(validation.status).toBe('VALIDATED');
    const receipt = read(path.join(validation.attempt, 'receipt.json'));
    expect(receipt.tests).toEqual(REQUIRED_TESTS);
    expect(receipt.native).toEqual({ exitCode: 0, signal: null, error: null });
    const result = await f.workflow.sign(f.session, validation.attempt);
    expect(result.status).toBe('VERIFIED');
    expect(hash(readFileSync(result.artifact))).toBe(result.evidenceSha256);
    expect(f.ports.verify).toHaveBeenCalledTimes(2);
    expect(f.ports.run.mock.calls.map((call) => call[0])).toEqual(['validate', 'sign']);
    expect((await f.workflow.status(f.session)).attempts.map((a) => a.state)).toEqual(['VALIDATED', 'VERIFIED']);
  });
  it('reuses complete validation after declined consent without asking for a key or rerunning', async () => {
    const f = await fixture(); const v = await f.validation();
    f.ports.prompt.mockResolvedValueOnce('/a/path/is/not/consent');
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow('SIGNING_NOT_AUTHORIZED');
    expect(f.ports.prompt).toHaveBeenCalledTimes(1);
    expect((await f.validation()).reused).toBe(true);
    expect(f.ports.run).toHaveBeenCalledTimes(1);
    expect(directories(f.session, 'signing-')).toHaveLength(0);
    expect((await f.workflow.sign(f.session, v.attempt)).status).toBe('VERIFIED');
  });
  it('labels incomplete attempts unknown, preserves them, and creates new validation attempts', async () => {
    const f = await fixture();
    const dir = path.join(f.session, 'validation-interrupted'); mkdirSync(dir);
    writeFileSync(path.join(dir, 'partial.log'), 'retained');
    expect((await f.workflow.status(f.session)).attempts[0].state).toBe('OUTCOME_UNKNOWN');
    await expect(f.workflow.sign(f.session, dir)).rejects.toThrow();
    const v = await f.validation();
    expect(v.attempt).not.toBe(dir);
    expect(readFileSync(path.join(dir, 'partial.log'), 'utf8')).toBe('retained');
  });
  it('does not steal a phase lock after interruption', async () => {
    const f = await fixture(); writeFileSync(path.join(f.session, 'phase.lock'), 'retained owner');
    await expect(f.validation()).rejects.toThrow();
    expect((await f.workflow.status(f.session)).locked).toBe(true);
    expect(readFileSync(path.join(f.session, 'phase.lock'), 'utf8')).toBe('retained owner');
  });
  it('blocks ambiguous prior signer attempts instead of blindly signing again', async () => {
    const f = await fixture(); const v = await f.validation();
    mkdirSync(path.join(f.session, 'signing-interrupted'));
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow('SIGNING_ATTEMPT_EXISTS');
    expect(f.ports.prompt).not.toHaveBeenCalled();
  });
  it('recovers an existing valid artifact without invoking signing again', async () => {
    const f = await fixture(); const v = await f.validation();
    const original = f.ports.verify.getMockImplementation();
    f.ports.verify.mockRejectedValueOnce(new Error('synthetic interruption before verification'));
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow();
    f.ports.verify.mockImplementation(original);
    const [s] = directories(f.session, 'signing-');
    expect((await f.workflow.verify(f.session, s)).status).toBe('VERIFIED');
    expect(f.ports.run).toHaveBeenCalledTimes(2);
  });
  it('preserves a preexisting canonical artifact on a mismatch', async () => {
    const f = await fixture(); const v = await f.validation();
    const canonical = path.join(f.session, `evidence-${f.inputs.head}.json`);
    writeFileSync(canonical, 'do not overwrite');
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow('CANONICAL_BYTES_DIFFER');
    expect(readFileSync(canonical, 'utf8')).toBe('do not overwrite');
  });
  it('retires without deleting evidence and refuses later execution', async () => {
    const f = await fixture(); const v = await f.validation();
    const before = readFileSync(path.join(v.attempt, 'receipt.json'));
    expect(await f.workflow.retire(f.session)).toEqual({ status: 'RETIRED' });
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow('RETIRED');
    expect((await f.workflow.status(f.session)).status).toBe('RETIRED');
    expect(readFileSync(path.join(v.attempt, 'receipt.json')).equals(before)).toBe(true);
  });
  it('clears inherited signing variables before validation and public verification', async () => {
    const f = await fixture(); process.env.PARQUEEN_PROVENANCE_SIGNING_KEY = 'SYNTHETIC_SENSITIVE_LOCATOR';
    const v = await f.validation(); await f.workflow.sign(f.session, v.attempt);
    expect(cleanEnvironment({ PATH: 'ok', PARQUEEN_OTHER_SIGNING_PRIVATE_KEY: 'synthetic' })).toEqual({ PATH: 'ok' });
    expect(process.env.PARQUEEN_PROVENANCE_SIGNING_KEY).toBeUndefined();
  });
});

describe('inconsistent and stale records fail closed', () => {
  it.each(['output.log', 'native.json', 'report/vitest.json'])('rejects changed retained %s', async (file) => {
    const f = await fixture(); const v = await f.validation(); writeFileSync(path.join(v.attempt, file), '{}');
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow(); expect(f.ports.prompt).not.toHaveBeenCalled();
    expect((await f.workflow.status(f.session)).attempts[0].state).toBe('BLOCKED');
  });
  it.each(['native', 'completedAt', 'startedAt', 'elapsedMs', 'manifestSha256', 'schema', 'tests'])('rejects invalid receipt field %s', async (field) => {
    const f = await fixture(); const v = await f.validation(); const file = path.join(v.attempt, 'receipt.json');
    const receipt = read(file); receipt[field] = null; write(file, receipt);
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow(); expect(f.ports.prompt).not.toHaveBeenCalled();
  });
  it('rejects stale receipts rather than changing their executed time', async () => {
    const f = await fixture(); const v = await f.validation(); const file = path.join(v.attempt, 'receipt.json');
    const receipt = read(file); receipt.startedAt = receipt.completedAt = '2020-01-01T00:00:00.000Z'; write(file, receipt);
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow();
  });
  it('uses the existing signer default lifetime to block an old validation before requesting a key', async () => {
    expect(DEFAULT_EVIDENCE_LIFETIME_MS).toBe(14 * 86400000);
    const f = await fixture(); const v = await f.validation();
    const now = Date.now(); const clock = vi.spyOn(Date, 'now').mockReturnValue(now + DEFAULT_EVIDENCE_LIFETIME_MS + 1000);
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow('VALIDATION_RECEIPT_BLOCKED');
    expect(f.ports.prompt).not.toHaveBeenCalled(); clock.mockRestore();
  });
  it('blocks a failed eligibility snapshot without asking for a key', async () => {
    const f = await fixture(); const v = await f.validation();
    f.ports.snapshot.mockRejectedValue(new Error('synthetic eligibility refusal'));
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow();
    expect(f.ports.prompt).not.toHaveBeenCalled(); expect((await f.workflow.status(f.session)).status).toBe('STALE_OR_UNAVAILABLE');
  });
  it('rejects changed input identities even when the tree is unchanged', async () => {
    const f = await fixture(); const v = await f.validation();
    f.ports.snapshot.mockResolvedValue({ ...f.inputs, head: 'f'.repeat(40) });
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow('STALE_INPUTS');
  });
  it('rechecks identity after the key prompt before invoking the signer', async () => {
    const f = await fixture(); const v = await f.validation();
    f.ports.prompt.mockImplementation(async (label) => {
      if (label.startsWith('KEY')) { f.ports.snapshot.mockRejectedValue(new Error('changed while prompting')); return path.join(f.parent, 'locator'); }
      return 'SIGN PR900001';
    });
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow();
    expect(f.ports.run).toHaveBeenCalledTimes(1);
  });
  it('refuses an output parent inside a checkout or any detected repository', async () => {
    const f = await fixture();
    await expect(f.workflow.prepare(f.request, f.candidate)).rejects.toThrow('OUTPUT_IN_CHECKOUT');
    const blocked = createWorkflow({ ...f.ports, repositoryLocation: () => INSIDE });
    await expect(blocked.prepare(f.request, f.parent)).rejects.toThrow('OUTPUT_MUST_BE_OUTSIDE_REPOSITORIES');
  });
  it('never accepts arbitrary validation paths or a symlinked receipt', async () => {
    const f = await fixture(); await f.validation();
    await expect(f.workflow.sign(f.session, f.parent)).rejects.toThrow('INVALID_ATTEMPT');
    const real = path.join(f.parent, 'target'); mkdirSync(real);
    const link = path.join(f.session, 'validation-junction'); symlinkSync(real, link, 'junction');
    await expect(f.workflow.sign(f.session, link)).rejects.toThrow('UNSAFE_ATTEMPT');
  });
});

describe('candidate lifecycle across controller instances in one storage root', () => {
  it('returns the same immutable session on repeated preparation', async () => {
    const f = await fixture(); const before = readFileSync(path.join(f.session, 'manifest.json'));
    const other = createWorkflow(f.ports);
    expect(await other.prepare(f.request, f.parent)).toEqual({ status: 'EXISTING_SESSION', session: f.session });
    expect(readFileSync(path.join(f.session, 'manifest.json')).equals(before)).toBe(true);
    expect(readdirSync(f.parent).filter((name) => name.startsWith('candidate-'))).toHaveLength(1);
  });
  it('retirement cannot be bypassed by another prepare in the same root', async () => {
    const f = await fixture(); await f.workflow.retire(f.session);
    await expect(createWorkflow(f.ports).prepare(f.request, f.parent)).rejects.toThrow('RETIRED');
    expect(f.ports.run).not.toHaveBeenCalled();
  });
  it('an interrupted lock remains binding across another preparation', async () => {
    const f = await fixture(); writeFileSync(path.join(f.session, 'phase.lock'), 'preserved lock');
    await expect(createWorkflow(f.ports).prepare(f.request, f.parent)).rejects.toThrow('CANDIDATE_SESSION_LOCKED');
    expect(readFileSync(path.join(f.session, 'phase.lock'), 'utf8')).toBe('preserved lock');
  });
  it('unknown signing history remains binding after repeated preparation', async () => {
    const f = await fixture(); const v = await f.validation();
    const unknown = path.join(f.session, 'signing-unknown'); mkdirSync(unknown); writeFileSync(path.join(unknown, 'partial.log'), 'preserve');
    const other = createWorkflow(f.ports);
    expect((await other.prepare(f.request, f.parent)).session).toBe(f.session);
    await expect(other.sign(f.session, v.attempt)).rejects.toThrow('SIGNING_ATTEMPT_EXISTS');
    expect(f.ports.prompt).not.toHaveBeenCalled(); expect(readFileSync(path.join(unknown, 'partial.log'), 'utf8')).toBe('preserve');
  });
  it('rejects changed request inputs instead of creating another candidate session', async () => {
    const f = await fixture();
    await expect(f.workflow.prepare({ ...f.request, pr: 900002 }, f.parent)).rejects.toThrow('STALE_EXISTING_SESSION');
    expect(readdirSync(f.parent).filter((name) => name.startsWith('candidate-'))).toHaveLength(1);
  });
  it('blocks duplicate legacy same-candidate history without rewriting it', async () => {
    const f = await fixture(); const v = await f.validation();
    const legacy = path.join(f.parent, 'pr900001-retained'); mkdirSync(legacy);
    const bytes = JSON.stringify({ schema: 'parqueen-founder-workflow/v1', root: legacy, inputs: f.inputs });
    writeFileSync(path.join(legacy, 'manifest.json'), bytes);
    await expect(f.workflow.prepare(f.request, f.parent)).rejects.toThrow('DUPLICATE_OR_LEGACY_CANDIDATE_HISTORY');
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow('DUPLICATE_OR_LEGACY_CANDIDATE_HISTORY');
    expect(readFileSync(path.join(legacy, 'manifest.json'), 'utf8')).toBe(bytes);
  });
  it('blocks incomplete preparation rather than overwriting or repairing its manifest', async () => {
    const f = await fixture(); const parent = temp();
    const incomplete = path.join(parent, `candidate-${f.inputs.head}`); mkdirSync(incomplete);
    await expect(f.workflow.prepare(f.request, parent)).rejects.toThrow();
    expect(readdirSync(incomplete)).toEqual([]);
  });
  it.each([INDETERMINATE, null, undefined])('does not prepare when external location is unconfirmed: %s', async (location) => {
    const f = await fixture(); const blocked = createWorkflow({ ...f.ports, repositoryLocation: () => location });
    await expect(blocked.prepare(f.request, f.parent)).rejects.toThrow('REPOSITORY_LOCATION_INDETERMINATE');
  });
});

describe('native and report failure contracts', () => {
  it('records actual child exit, UTC instants, monotonic duration and retained output for synthetic workers', () => {
    const dir = temp();
    const result = recordedProcess(process.execPath, ['-e', "console.log('synthetic worker'); process.exit(9)"], dir, dir);
    expect(result.exitCode).toBe(9); expect(result.error).toBeNull(); expect(result.signal).toBeNull();
    expect(Date.parse(result.completedAt)).toBeGreaterThanOrEqual(Date.parse(result.startedAt));
    expect(result.elapsedMs).toBeGreaterThan(0);
    expect(readFileSync(path.join(dir, 'output.log'), 'utf8')).toContain('synthetic worker');
    expect(() => recordedProcess(process.execPath, [], dir, dir)).toThrow(); // Never overwrite the log.
  });
  it('records actual missing-executable failure without manufacturing an exit status', () => {
    const dir = temp(); const result = recordedProcess(path.join(dir, 'nonexistent-executable'), [], dir, dir);
    expect(result.exitCode).toBeNull(); expect(result.error).toBe('SPAWN_FAILED');
  });
  it.each(['missing', 'malformed'])('blocks %s structured reports without a successful receipt', async (mode) => {
    const f = await fixture(); const original = f.ports.run.getMockImplementation();
    f.ports.run.mockImplementation(async (...args) => {
      const result = await original(...args); const file = path.join(args[2], 'report', 'vitest.json');
      if (mode === 'missing') rmSync(file); else writeFileSync(file, '{broken');
      return result;
    });
    await expect(f.validation()).rejects.toThrow();
    expect(existsSync(path.join(directories(f.session, 'validation-')[0], 'receipt.json'))).toBe(false);
  });
  it.each([
    { exitCode: 2 }, { exitCode: null }, { signal: 'SIGTERM', exitCode: null }, { error: 'SPAWN_FAILED', exitCode: null },
  ])('does not accept success-like output with native result %j', async (outcome) => {
    const f = await fixture(); const original = f.ports.run.getMockImplementation();
    f.ports.run.mockImplementation(async (...args) => { await original(...args); return native(outcome); });
    await expect(f.validation()).rejects.toThrow('PRIVATE_PROCESS_FAILED');
    const [dir] = directories(f.session, 'validation-');
    expect(read(path.join(dir, 'native.json'))).toMatchObject(outcome);
    expect(existsSync(path.join(dir, 'receipt.json'))).toBe(false);
    expect(existsSync(path.join(f.session, 'phase.lock'))).toBe(false);
  });
  it('preserves failure when the worker throws', async () => {
    const f = await fixture({ run: vi.fn(async () => { throw new Error('synthetic spawn interruption'); }) });
    await expect(f.validation()).rejects.toThrow();
    expect((await f.workflow.status(f.session)).attempts[0].state).toBe('BLOCKED');
  });
  it.each(['missing', 'empty', 'marker', 'bad-signature', 'wrong-head', 'nonzero'])('refuses signing outcome %s', async (mode) => {
    const f = await fixture(); const v = await f.validation(); const original = f.ports.run.getMockImplementation();
    f.ports.run.mockImplementation(async (...args) => {
      const result = await original(...args); const dir = args[2];
      if (mode === 'missing') rmSync(path.join(dir, 'signed.json'));
      if (mode === 'empty') writeFileSync(path.join(dir, 'signed.json'), '');
      if (mode === 'marker') writeFileSync(path.join(dir, 'output.log'), 'exit zero only');
      if (mode === 'bad-signature' || mode === 'wrong-head') {
        const file = path.join(dir, 'signed.json'); const signed = read(file);
        if (mode === 'bad-signature') signed.signature = 'a'.repeat(88); else signed.payload.head = 'f'.repeat(40);
        write(file, signed);
      }
      return mode === 'nonzero' ? native({ exitCode: 2 }) : result;
    });
    await expect(f.workflow.sign(f.session, v.attempt)).rejects.toThrow();
    expect(existsSync(path.join(f.session, `evidence-${f.inputs.head}.json`))).toBe(false);
    if (mode === 'nonzero') {
      const [s] = directories(f.session, 'signing-');
      await expect(f.workflow.verify(f.session, s)).rejects.toThrow('SIGNER_OUTCOME');
    }
  });
  it.each(['numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests'])('rejects inconsistent report count %s', (field) => {
    const r = report('/synthetic'); r[field] += 1;
    expect(() => privateCounts(r, '/synthetic')).toThrow();
  });
  it('rejects extra suites, incorrect suite names and skipped assertions', () => {
    const r = report('/synthetic'); r.testResults.push(r.testResults[0]); expect(() => privateCounts(r, '/synthetic')).toThrow();
    const wrong = report('/other'); expect(() => privateCounts(wrong, '/synthetic')).toThrow();
    const skipped = report('/synthetic'); skipped.testResults[0].assertionResults[0].status = 'skipped';
    expect(() => privateCounts(skipped, '/synthetic')).toThrow();
  });
  it('blocks a synthetic successor at the real private runner without ever running the private suite', () => {
    const dir = temp(), artifact = path.join(dir, 'synthetic-not-successor'); writeFileSync(artifact, 'synthetic');
    const result = spawnSync(process.execPath, [path.join(here, 'private-provenance-suite.mjs')], {
      env: { ...cleanEnvironment(), PARQUEEN_PROVENANCE_SUCCESSOR: artifact }, encoding: 'utf8',
    });
    expect(result.status).toBe(1); expect(result.stderr).toContain('genuine successor SHA256 mismatch');
    expect(result.stdout).not.toContain('Running the 11 genuine provenance cases');
  });
});

describe('physical paths and optional private reporting', () => {
  it('keeps the original private-runner invocation unchanged', () => { expect(reportArguments([], temp())).toEqual([]); });
  it('creates a new external report directory with the installed reporter CLI contract', () => {
    const parent = temp(), checkout = temp(), dir = path.join(parent, 'report space 漢字');
    expect(reportArguments(['--report-dir', dir], checkout)).toEqual([
      '--reporter=default', '--reporter=json', `--outputFile=${path.join(dir, 'vitest.json')}`,
    ]);
    expect(() => reportArguments(['--report-dir', dir], checkout)).toThrow('DIRECTORY_EXISTS');
  });
  it('rejects relative paths, arbitrary runner flags and report paths inside a checkout', () => {
    const checkout = temp();
    expect(() => reportArguments(['--report-dir', 'relative'], checkout)).toThrow();
    expect(() => reportArguments(['--suite', '/not-allowed'], checkout)).toThrow();
    expect(() => reportArguments(['--report-dir', path.join(checkout, 'report')], checkout)).toThrow();
  });
  it('resolves Windows junctions and refuses redirected report parents', () => {
    const parent = temp(), checkout = temp(), real = path.join(parent, 'real space 漢字'), link = path.join(parent, 'junction');
    mkdirSync(real); symlinkSync(real, link, 'junction');
    expect(physical(link)).toBe(physical(real));
    expect(() => reportArguments(['--report-dir', path.join(link, 'report')], checkout)).toThrow('PHYSICAL_REPORT_PARENT_REQUIRED');
  });
  it('preserves native argv timestamps, spaces and Unicode without PowerShell conversion', () => {
    const values = ['2026-12-14T13:25:05.959Z', 'space path 漢字'];
    const child = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...values], { encoding: 'utf8' });
    expect(child.status).toBe(0); expect(JSON.parse(child.stdout)).toEqual(values);
  });
  it('launches the CLI through a directory junction without a false successful no-op', () => {
    const parent = temp(), link = path.join(parent, 'controller junction'); symlinkSync(here, link, 'junction');
    const child = spawnSync(process.execPath, [path.join(link, 'founder-workflow.mjs'), '--help'], { cwd: parent, encoding: 'utf8' });
    expect(child.status).toBe(0); expect(child.stdout).toContain('Founder workflow:');
    const invalid = spawnSync(process.execPath, [path.join(link, 'founder-workflow.mjs'), 'sign', '--key', 'synthetic'], { encoding: 'utf8' });
    expect(invalid.status).toBe(1); expect(invalid.stderr).toContain('FOUNDER_WORKFLOW_BLOCKED');
  });
  it('validates the locked Vitest reporter contract on 11 entirely synthetic cases', () => {
    const candidate = temp(), output = temp();
    const suite = path.join(candidate, SUITE_PATH); mkdirSync(path.dirname(suite), { recursive: true });
    symlinkSync(physical(path.resolve(here, '../../node_modules')), path.join(candidate, 'node_modules'), 'junction');
    writeFileSync(suite, "for(let i=0;i<11;i++)it('synthetic report '+i,()=>expect(i).toBe(i));");
    const config = path.join(candidate, 'vitest.config.mjs');
    writeFileSync(config, `export default {root:${JSON.stringify(candidate)},test:{globals:true,include:[${JSON.stringify(SUITE_PATH)}],maxWorkers:2}};`);
    const args = reportArguments(['--report-dir', path.join(output, 'report')], candidate);
    const child = spawnSync(process.execPath, [path.resolve(here, '../../node_modules/vitest/vitest.mjs'), 'run', '--config', config, ...args], {
      env: cleanEnvironment(), cwd: candidate, encoding: 'utf8',
    });
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(privateCounts(read(path.join(output, 'report/vitest.json')), candidate)).toEqual(REQUIRED_TESTS);
  });
});

describe('remote eligibility assertions use synthetic GitHub documents', () => {
  const request = { base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40) };
  const pr = () => ({ state: 'open', merged: false, base: { ref: 'main', sha: request.base, repo: { full_name: REPOSITORY } },
    head: { sha: request.head, repo: { full_name: REPOSITORY } } });
  it('accepts exact open candidate identities', () => { expect(() => assertRemote(request, request.base, pr(), request.tree)).not.toThrow(); });
  it.each(['merged', 'closed', 'base', 'head', 'fork', 'non-main'])('rejects %s candidates', (mode) => {
    const value = pr();
    if (mode === 'merged') value.merged = true;
    if (mode === 'closed') value.state = 'closed';
    if (mode === 'base') value.base.sha = 'd'.repeat(40);
    if (mode === 'head') value.head.sha = 'd'.repeat(40);
    if (mode === 'fork') value.head.repo.full_name = 'synthetic/other';
    if (mode === 'non-main') value.base.ref = 'other';
    expect(() => assertRemote(request, request.base, value, request.tree)).toThrow();
  });
  it('rejects main or tree drift even with otherwise matching identities', () => {
    expect(() => assertRemote(request, 'd'.repeat(40), pr(), request.tree)).toThrow();
    expect(() => assertRemote(request, request.base, pr(), 'd'.repeat(40))).toThrow();
  });
});
