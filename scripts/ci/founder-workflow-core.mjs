// Local orchestration only. Existing provenance code remains the authority.
import {
  closeSync, copyFileSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { requireOutsideRepository } from './founder-repository-location.mjs';
import {
  ARTIFACT_SHA256, ARTIFACT_SIZE, REQUIRED_TESTS,
  SUITE_PATH, REPOSITORY, parseStrictJson,
} from './provenance-evidence.mjs';

// Conservative receipt-reuse cap matching the trusted signer's existing 14-day
// default. Keep this local: signer/verifier bytes are release-policy pinned.
// Signing and public verification remain authoritative for evidence validity.
export const DEFAULT_EVIDENCE_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

const SCHEMA = 'parqueen-founder-workflow/v2';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const cleanEnvironment = (source = process.env) => Object.fromEntries(
  Object.entries(source).filter(([key]) => !/^PARQUEEN.*SIGNING.*KEY/i.test(key)),
);
export function clearSigningEnvironment() {
  for (const key of Object.keys(process.env)) if (/^PARQUEEN.*SIGNING.*KEY/i.test(key)) delete process.env[key];
}
function requireValue(value, reason) { if (!value) throw new Error(reason); }
export function inside(root, file) {
  const rel = path.relative(root, file);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}
export function physical(file) { return realpathSync.native(file); }
export function regular(file) {
  // Pin the object being read. POSIX flags are conditional; Windows still
  // requires the same fail-closed path/type/identity checks before any read.
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd, { bigint: true });
    requireValue(before.isFile() && typeof before.ino === 'bigint' && before.ino > 0n
      && typeof before.dev === 'bigint' && typeof before.size === 'bigint'
      && typeof before.mtimeNs === 'bigint' && typeof before.ctimeNs === 'bigint', 'UNSAFE_FILE');
    const checkName = () => {
      const named = lstatSync(file, { bigint: true });
      requireValue(named.isFile() && !named.isSymbolicLink() && named.dev === before.dev && named.ino === before.ino
        && physical(file) === path.resolve(file), 'UNSAFE_FILE');
    };
    checkName();
    const bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    requireValue(after.isFile() && after.dev === before.dev && after.ino === before.ino
      && after.size === before.size && after.size === BigInt(bytes.length)
      && after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs, 'FILE_CHANGED_DURING_READ');
    checkName();
    return bytes;
  } finally { closeSync(fd); }
}
function json(file) { return parseStrictJson(regular(file).toString('utf8')); }
function newFile(file, bytes) {
  const fd = openSync(file, 'wx', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}
function newJson(file, value) { newFile(file, `${JSON.stringify(value, null, 2)}\n`); }
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function utc(value) { return typeof value === 'string' && ISO.test(value) && new Date(value).toISOString() === value; }
export const safeReason = (error) => /^[A-Z][A-Z0-9_]+$/.test(error?.message) ? error.message : 'OPERATION_FAILED';

export function recordedProcess(binary, args, cwd, dir, env = cleanEnvironment()) {
  const output = openSync(path.join(dir, 'output.log'), 'wx', 0o600);
  const startedAt = new Date().toISOString(), start = performance.now();
  try {
    const child = spawnSync(binary, args, { cwd, env, stdio: ['ignore', output, output], windowsHide: true });
    return { startedAt, completedAt: new Date().toISOString(), elapsedMs: performance.now() - start,
      exitCode: child.status, signal: child.signal ?? null, error: child.error ? 'SPAWN_FAILED' : null };
  } finally { fsyncSync(output); closeSync(output); }
}

// A malformed or internally inconsistent report cannot grant signing eligibility.
export function privateCounts(report, candidate) {
  requireValue(report?.success === true && report.numTotalTests === REQUIRED_TESTS.executed
    && report.numPassedTests === REQUIRED_TESTS.passed && report.numFailedTests === 0
    && report.numPendingTests === 0 && report.numTodoTests === 0, 'PRIVATE_REPORT_REJECTED');
  requireValue(Array.isArray(report.testResults) && report.testResults.length === 1, 'PRIVATE_REPORT_REJECTED');
  const suite = report.testResults[0];
  requireValue(path.resolve(suite.name) === path.join(candidate, SUITE_PATH)
    && suite.status === 'passed' && Array.isArray(suite.assertionResults)
    && suite.assertionResults.length === REQUIRED_TESTS.executed
    && suite.assertionResults.every((entry) => entry.status === 'passed'), 'PRIVATE_REPORT_REJECTED');
  return { ...REQUIRED_TESTS };
}

function loadSession(root, profile = CANDIDATE) {
  requireValue(physical(root) === path.resolve(root), 'USE_PHYSICAL_SESSION_PATH');
  const manifest = json(path.join(root, 'manifest.json'));
  requireValue(manifest.schema === SCHEMA && manifest.root === root
    && /^[0-9a-f]{40}$/.test(manifest.inputs?.head)
    && profile.isDirectory(path.basename(root), manifest.inputs), 'MANIFEST_REJECTED');
  return { root, manifest, digest: hash(regular(path.join(root, 'manifest.json'))) };
}
function attempts(root, kind) {
  return readdirSync(root).filter((name) => name.startsWith(`${kind}-`)).sort().map((name) => {
    const dir = path.join(root, name);
    requireValue(lstatSync(dir).isDirectory() && !lstatSync(dir).isSymbolicLink(), 'UNSAFE_ATTEMPT');
    return dir;
  });
}
function rejectDuplicateHistory(parent, { head }, expectedRoot) {
  // Recognize both this layout and the unreleased T938A PR/UUID layout.
  // Unknown or redirected session history is not permission to start again.
  for (const name of readdirSync(parent)) {
    if (!name.startsWith('candidate-') && !/^pr\d+-/.test(name)) continue;
    const dir = path.join(parent, name);
    if (dir === expectedRoot) continue;
    requireValue(lstatSync(dir).isDirectory() && physical(dir) === dir, 'AMBIGUOUS_SESSION_HISTORY');
    const manifest = json(path.join(dir, 'manifest.json'));
    requireValue(/^[0-9a-f]{40}$/.test(manifest.inputs?.head), 'AMBIGUOUS_SESSION_HISTORY');
    requireValue(manifest.inputs.head !== head, 'DUPLICATE_OR_LEGACY_CANDIDATE_HISTORY');
  }
}
function freshReceipt(session, dir, now) {
  requireValue(path.dirname(dir) === session.root && path.basename(dir).startsWith('validation-'), 'INVALID_ATTEMPT');
  requireValue(physical(dir) === dir, 'UNSAFE_ATTEMPT');
  const receipt = json(path.join(dir, 'receipt.json'));
  requireValue(receipt.schema === SCHEMA && receipt.phase === 'VALIDATED'
    && receipt.manifestSha256 === session.digest && receipt.attempt === path.basename(dir)
    && receipt.native.exitCode === 0 && receipt.native.signal === null && receipt.native.error === null
    && same(receipt.tests, REQUIRED_TESTS) && utc(receipt.startedAt) && utc(receipt.completedAt)
    && Date.parse(receipt.startedAt) <= Date.parse(receipt.completedAt)
    && Date.parse(receipt.completedAt) <= now
    && now - Date.parse(receipt.completedAt) < DEFAULT_EVIDENCE_LIFETIME_MS
    && Number.isFinite(receipt.elapsedMs) && receipt.elapsedMs >= 0, 'VALIDATION_RECEIPT_BLOCKED');
  requireValue(hash(regular(path.join(dir, 'output.log'))) === receipt.logSha256
    && hash(regular(path.join(dir, 'report', 'vitest.json'))) === receipt.reportSha256
    && hash(regular(path.join(dir, 'native.json'))) === receipt.nativeSha256, 'VALIDATION_RECEIPT_BLOCKED');
  const native = json(path.join(dir, 'native.json'));
  requireValue(native.startedAt === receipt.startedAt && native.completedAt === receipt.completedAt
    && native.elapsedMs === receipt.elapsedMs && native.exitCode === receipt.native.exitCode
    && native.signal === receipt.native.signal && native.error === receipt.native.error, 'VALIDATION_RECEIPT_BLOCKED');
  privateCounts(json(path.join(dir, 'report', 'vitest.json')), session.manifest.inputs.candidate);
  return receipt;
}

// What differs between signing an open candidate and renewing a merged one. Everything else (receipts,
// locks, attempts, confirmation before the key, verification) is the same code.
export const CANDIDATE = Object.freeze({ directory: (inputs) => `candidate-${inputs.head}`, isDirectory: (name, inputs) => name === CANDIDATE.directory(inputs), artifact: (inputs) => `evidence-${inputs.head}.json`,
  verb: 'SIGN', marker: 'FOUNDER_EVIDENCE_SIGNED', evidenceClass: 'FOUNDER-EXECUTED', history: rejectDuplicateHistory });
// A retired renewal session may be followed by another one on the same main: <directory>-r2, -r3, ...
export const RENEWAL = Object.freeze({ directory: (inputs, parent) => {
  const name = `renewal-${inputs.sequence}-${inputs.head}-${inputs.main.slice(0, 12)}`;
  let next = name; for (let n = 2; parent && existsSync(path.join(parent, next, 'retired.json')); n += 1) next = `${name}-r${n}`;
  return next;
}, isDirectory: (name, inputs) => name.replace(/-r([2-9]|[1-9]\d+)$/, '') === RENEWAL.directory(inputs),
  artifact: (inputs) => `renewal-${inputs.sequence}-${inputs.head}.json`,
  verb: 'RENEW', marker: 'FOUNDER_RENEWAL_SIGNED', evidenceClass: 'FOUNDER-EXECUTED-RENEWAL', history: rejectSignedRenewal });
function rejectSignedRenewal(parent, inputs, expectedRoot) {
  // Main moves between renewals, so an unsigned session may be replaced. One that reached signing may not:
  // its document may exist, and two documents must never compete for one sequence number. Retiring it settles
  // that: a retired session never verifies or publishes again. (A published one moves the sequence on.)
  for (const name of readdirSync(parent)) {
    const dir = path.join(parent, name);
    if (!name.startsWith(`renewal-${inputs.sequence}-${inputs.head}-`) || dir === expectedRoot) continue;
    requireValue(lstatSync(dir).isDirectory() && physical(dir) === dir, 'AMBIGUOUS_SESSION_HISTORY');
    if (existsSync(path.join(dir, 'retired.json'))) continue;
    requireValue(attempts(dir, 'signing').length === 0, 'RENEWAL_ALREADY_REACHED_SIGNING');
  }
}

// Ports are module-level test seams, never exposed as CLI bypass/configuration flags.
// The production adapter always uses the existing fixed runner/signer/verifier.
export function createWorkflow(ports, profile = CANDIDATE) {
  const load = (root) => loadSession(root, profile);
  async function current(session) {
    requireValue(!existsSync(path.join(session.root, 'retired.json')), 'RETIRED');
    profile.history(path.dirname(session.root), session.manifest.inputs, session.root);
    const observed = await ports.snapshot(session.manifest.request);
    requireValue(same(observed, session.manifest.inputs), 'STALE_INPUTS');
  }
  async function locked(root, task) {
    clearSigningEnvironment();
    const lock = path.join(root, 'phase.lock');
    newJson(lock, { pid: process.pid, createdAt: new Date().toISOString() });
    try { return await task(); } finally { clearSigningEnvironment(); unlinkSync(lock); }
  }
  function attempt(session, kind, extra = {}) {
    const dir = path.join(session.root, `${kind}-${randomUUID()}`);
    mkdirSync(dir, { mode: 0o700 });
    newJson(path.join(dir, 'started.json'), {
      schema: SCHEMA, manifestSha256: session.digest, startedAt: new Date().toISOString(), ...extra,
    });
    return dir;
  }
  function fail(dir, error) {
    // Generic, value-free failure; raw child output is separately retained locally.
    newJson(path.join(dir, 'blocked.json'), { status: 'BLOCKED', reason: safeReason(error), observedAt: new Date().toISOString() });
  }
  function signingAttempts(session) {
    const dirs = attempts(session.root, 'signing');
    requireValue(dirs.length === 0, 'SIGNING_ATTEMPT_EXISTS_USE_VERIFY_OR_REVIEW');
  }
  function signedState(session, dir) {
    requireValue(path.dirname(dir) === session.root && path.basename(dir).startsWith('signing-') && physical(dir) === dir,
      'INVALID_ATTEMPT');
    const start = json(path.join(dir, 'started.json'));
    requireValue(start.manifestSha256 === session.digest && typeof start.validation === 'string', 'SIGNING_RECORD_BLOCKED');
    const receipt = freshReceipt(session, path.join(session.root, start.validation), Date.now());
    const native = json(path.join(dir, 'native.json'));
    requireValue(native.exitCode === 0 && native.signal === null && native.error === null
      && utc(native.startedAt) && utc(native.completedAt) && Date.parse(native.startedAt) <= Date.parse(native.completedAt),
    'SIGNER_OUTCOME_INCOMPLETE_OR_FAILED');
    requireValue(regular(path.join(dir, 'output.log')).toString('utf8').split(/\r?\n/).includes(profile.marker),
      'SIGNER_MARKER_MISSING');
    const output = path.join(dir, 'signed.json');
    const bytes = regular(output);
    requireValue(bytes.length > 0, 'SIGNED_ARTIFACT_MISSING');
    return { receipt, bytes, output };
  }
  async function verifyAt(session, dir) {
    const { receipt, bytes, output } = signedState(session, dir);
    const verdict = await ports.verify(session.manifest.inputs, bytes, receipt);
    requireValue(verdict?.ok === true && verdict.head === session.manifest.inputs.head
      && verdict.evidenceClass === profile.evidenceClass, 'PUBLIC_VERIFICATION_REJECTED');
    const canonical = path.join(session.root, profile.artifact(session.manifest.inputs));
    if (!existsSync(canonical)) copyFileSync(output, canonical, constants.COPYFILE_EXCL);
    requireValue(regular(canonical).equals(bytes), 'CANONICAL_BYTES_DIFFER');
    const second = await ports.verify(session.manifest.inputs, regular(canonical), receipt);
    requireValue(second?.ok === true && second.head === verdict.head, 'PUBLIC_VERIFICATION_REJECTED');
    const record = { status: 'VERIFIED', evidenceSha256: hash(bytes), verdict, artifact: canonical };
    if (!existsSync(path.join(dir, 'verified.json'))) newJson(path.join(dir, 'verified.json'), record);
    else requireValue(same(json(path.join(dir, 'verified.json')), record), 'VERIFICATION_RECORD_CHANGED');
    return record;
  }
  return {
    async prepare(request, outputRoot) {
      clearSigningEnvironment();
      requireValue(path.isAbsolute(outputRoot), 'ABSOLUTE_OUTPUT_ROOT_REQUIRED');
      const parent = physical(outputRoot);
      requireOutsideRepository(ports.repositoryLocation(parent));
      const inputs = await ports.snapshot(request);
      requireValue(/^[0-9a-f]{40}$/.test(inputs.head), 'INVALID_CANDIDATE_IDENTITY');
      for (const checkout of [inputs.candidate, inputs.trusted]) requireValue(!inside(checkout, parent), 'OUTPUT_IN_CHECKOUT');
      const root = path.join(parent, profile.directory(inputs, parent));
      profile.history(parent, inputs, root);
      try { mkdirSync(root, { mode: 0o700 }); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const session = load(root);
        requireValue(!existsSync(path.join(root, 'retired.json')), 'RETIRED');
        requireValue(!existsSync(path.join(root, 'phase.lock')), 'CANDIDATE_SESSION_LOCKED');
        requireValue(same(session.manifest.request, request) && same(session.manifest.inputs, inputs), 'STALE_EXISTING_SESSION');
        return { status: 'EXISTING_SESSION', session: root };
      }
      newJson(path.join(root, 'manifest.json'), { schema: SCHEMA, root, request, inputs });
      return { status: 'PREPARED', session: root };
    },
    async validate(root) {
      const session = load(root);
      return locked(root, async () => {
        await current(session);
        requireValue(attempts(root, 'signing').length === 0, 'SIGNING_ATTEMPT_EXISTS_USE_VERIFY_OR_REVIEW');
        // Retain successful validation rather than rerunning it inadvertently.
        for (const dir of attempts(root, 'validation')) {
          if (existsSync(path.join(dir, 'receipt.json'))) {
            freshReceipt(session, dir, Date.now());
            return { status: 'VALIDATED', attempt: dir, reused: true };
          }
        }
        const dir = attempt(session, 'validation');
        try {
          const native = await ports.run('validate', session.manifest.inputs, dir);
          newJson(path.join(dir, 'native.json'), native);
          requireValue(native.exitCode === 0 && native.signal === null && native.error === null, 'PRIVATE_PROCESS_FAILED');
          const report = path.join(dir, 'report', 'vitest.json');
          const tests = privateCounts(json(report), session.manifest.inputs.candidate);
          await current(session);
          const receipt = {
            schema: SCHEMA, phase: 'VALIDATED', attempt: path.basename(dir), manifestSha256: session.digest,
            startedAt: native.startedAt, completedAt: native.completedAt, elapsedMs: native.elapsedMs,
            native: { exitCode: native.exitCode, signal: native.signal, error: native.error }, tests,
            logSha256: hash(regular(path.join(dir, 'output.log'))), reportSha256: hash(regular(report)),
            nativeSha256: hash(regular(path.join(dir, 'native.json'))),
          };
          newJson(path.join(dir, 'receipt.json'), receipt);
          freshReceipt(session, dir, Date.now());
          return { status: 'VALIDATED', attempt: dir, reused: false };
        } catch (error) { fail(dir, error); throw error; }
      });
    },
    async sign(root, validation) {
      const session = load(root);
      return locked(root, async () => {
        await current(session);
        signingAttempts(session);
        const receipt = freshReceipt(session, path.resolve(validation), Date.now());
        const confirmation = await ports.prompt(`CONFIRMATION ONLY: type ${profile.verb} PR${session.manifest.request.pr}; do not enter a path: `);
        requireValue(confirmation === `${profile.verb} PR${session.manifest.request.pr}`, 'SIGNING_NOT_AUTHORIZED_NO_KEY_REQUESTED');
        await current(session);
        freshReceipt(session, path.resolve(validation), Date.now());
        const key = await ports.prompt('KEY PATH ONLY: enter the founder-controlled existing key path, never key contents: ');
        requireValue(path.isAbsolute(key) && !key.includes('\n') && !key.includes('PRIVATE KEY'), 'INVALID_KEY_LOCATOR');
        await current(session);
        freshReceipt(session, path.resolve(validation), Date.now());
        const dir = attempt(session, 'signing', { validation: path.basename(validation) });
        try {
          // No key locator is persisted; only the existing signer receives it.
          const native = await ports.run('sign', session.manifest.inputs, dir, { key, receipt });
          clearSigningEnvironment();
          newJson(path.join(dir, 'native.json'), native);
          requireValue(native.exitCode === 0 && native.signal === null && native.error === null, 'SIGNER_PROCESS_FAILED');
          const lines = regular(path.join(dir, 'output.log')).toString('utf8').split(/\r?\n/);
          requireValue(lines.includes(profile.marker), 'SIGNER_MARKER_MISSING');
          await current(session);
          return await verifyAt(session, dir);
        } catch (error) { fail(dir, error); throw error; }
        finally { clearSigningEnvironment(); }
      });
    },
    async verify(root, signing) {
      const session = load(root);
      return locked(root, async () => { await current(session); return verifyAt(session, path.resolve(signing)); });
    },
    async status(root) {
      clearSigningEnvironment();
      const session = load(root);
      if (existsSync(path.join(root, 'retired.json'))) return { status: 'RETIRED' };
      let eligibility = 'CURRENT';
      try { await current(session); } catch { eligibility = 'STALE_OR_UNAVAILABLE'; }
      const all = ['validation', 'signing'].flatMap((kind) => attempts(root, kind));
      const records = [];
      for (const dir of all) {
        let state = 'OUTCOME_UNKNOWN';
        try {
          if (existsSync(path.join(dir, 'verified.json'))) {
            const { receipt, bytes } = signedState(session, dir);
            const record = json(path.join(dir, 'verified.json'));
            const canonical = regular(path.join(root, profile.artifact(session.manifest.inputs)));
            requireValue(record.evidenceSha256 === hash(bytes) && canonical.equals(bytes), 'VERIFICATION_RECORD_CHANGED');
            const verdict = await ports.verify(session.manifest.inputs, bytes, receipt);
            requireValue(verdict?.ok === true, 'PUBLIC_VERIFICATION_REJECTED');
            state = 'VERIFIED';
          } else if (existsSync(path.join(dir, 'blocked.json'))) state = 'BLOCKED';
          else if (existsSync(path.join(dir, 'receipt.json'))) { freshReceipt(session, dir, Date.now()); state = 'VALIDATED'; }
        } catch { state = 'BLOCKED'; }
        records.push({ attempt: dir, state });
      }
      return { status: eligibility, locked: existsSync(path.join(root, 'phase.lock')), attempts: records };
    },
    async retire(root) {
      load(root);
      return locked(root, async () => {
        newJson(path.join(root, 'retired.json'), { status: 'RETIRED', observedAt: new Date().toISOString() });
        return { status: 'RETIRED' };
      });
    },
  };
}

export function assertArtifact(bytes) {
  requireValue(bytes.length === ARTIFACT_SIZE && hash(bytes) === ARTIFACT_SHA256, 'GENUINE_SUCCESSOR_REQUIRED');
}

export function assertRemote(request, main, pr, tree) {
  requireValue(main === request.base, 'AUTHORITATIVE_MAIN_CHANGED');
  requireValue(pr?.state === 'open' && pr.merged === false && pr.base?.ref === 'main'
    && pr.base.repo?.full_name === REPOSITORY && pr.head?.repo?.full_name === REPOSITORY
    && pr.base.sha === request.base && pr.head.sha === request.head, 'OBSOLETE_OR_CHANGED_CANDIDATE');
  requireValue(tree === request.tree, 'REMOTE_TREE_CHANGED');
}
