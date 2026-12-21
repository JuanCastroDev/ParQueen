// Functions single-function deployment runner: Operations A and B only. The one entry point.
//
//   node scripts/ci/functions-single-deploy.mjs inspect   --operation A|B --plan <path> --plan-pr <n> [--device-proof <file>]
//   node scripts/ci/functions-single-deploy.mjs execute   --operation A|B --plan <path> --plan-pr <n> --decision <file> [--device-proof <file>]
//   node scripts/ci/functions-single-deploy.mjs reconcile --attempt <id> [--process-gone]
//   node scripts/ci/functions-single-deploy.mjs status
//
// Any other invocation exits 2. Production `execute` is disabled by policy
// (PRODUCTION_EXECUTION_ENABLED in functions-deploy-policy.mjs) until founder decisions FD-G1..G4
// exist; `inspect`, `status` and `reconcile` are read-only (reconcile only appends to the journal).
//
// Order of trust, every run (docs/FUNCTIONS_SINGLE_DEPLOY.md):
//   1. environment: refuse ambient credentials, tokens, proxies, API overrides, Node injection;
//      Node, Firebase CLI and npm verified by content digest;
//   2. main: resolved from the GitHub API, fetched from the canonical URL into a runner-owned object
//      cache (no local refs, no replacement objects), tree id checked, trusted clock from GitHub;
//   3. controller: every guard module and the trust anchor equal main's blobs byte for byte;
//   4. provenance: the plan's PR and the source PR each resolved from the API, merged into main,
//      founder evidence verified with CI's exact semantics, covered paths mapped into main,
//      required CI checks successful;
//   5. artifact: a disposable workspace of main's exact blobs, a locked dependency install, a
//      sealed path-aware manifest; discovery runs only now, inside it;
//   6. policy: one target, one region, one project, the operation's runtime and source invariants;
//   7. production: a complete, stable inventory; the operation's exact start state;
//   8. authority (execute only): a founder-signed decision bound to all of the above, the device
//      proof (A) or A's verified receipt (B), consumed once through the journal;
//   9. dispatch: rechecks, write-ahead journal records, a fixed argv, an allowlisted environment,
//      the predeploy session; then a stable after-read, the transition check and artifact linkage.
// Every external effect is injected through `deps`; tests use isolated transports.
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as P from './functions-deploy-policy.mjs';
import {
  cliSourceHash, digestOf, expectedUpload, compareUpload, git as rawGit, materialize, readBlobs, readZip, sealManifest,
  sha256, stableJson, treeDigest, verifyLockedInstall, verifyWorkspace,
} from './functions-deploy-artifact.mjs';
import { openJournal } from './functions-deploy-journal.mjs';
import { verifyDecision, verifyDeviceProof, decisionTemplate } from './functions-deploy-authority.mjs';
import { liveAdapters, cliGet, envDigest, CLI_ENV } from './functions-deploy-live.mjs';
import { verifyFounderEvidence, loadTrustAnchor, parseStrictJson, RUNNER_PATH, SUITE_PATH, EVIDENCE_REF_PREFIX, EVIDENCE_FILE } from './provenance-evidence.mjs';
import { decisionForPath, pathsFromNameStatus } from './provenance-change-guard.mjs';
import { decide as waitlistDecide } from '../release-preflight/waitlist-deploy-guard.mjs';
import { SESSION_ENV, BINDING_KEYS } from './functions-deploy-session-guard.mjs';

export { SESSION_ENV };
export const MODES = Object.freeze(['inspect', 'execute', 'reconcile', 'status']);
export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const DISCOVER_SCRIPT = fileURLToPath(new URL('./functions-deploy-discover.cjs', import.meta.url));
export const HOOKS = Object.freeze([
  'node "$PROJECT_DIR/scripts/release-preflight/waitlist-deploy-guard.mjs"',
  'node "$PROJECT_DIR/scripts/ci/functions-deploy-session-guard.mjs"',
]);
export const RECEIPT_SCHEMA = 'parqueen-functions-deploy-receipt/v2';
const H40 = /^[0-9a-f]{40}$/;
const sha1 = b => createHash('sha1').update(b).digest('hex');
const lf = s => String(s).replace(/\r\n/g, '\n');

export class Refusal extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
export const refuse = (code, detail) => { throw new Refusal(code, detail); };
const exactKeys = (obj, keys, code) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) refuse(code, 'not an object');
  const got = Object.keys(obj).sort(); const want = [...keys].sort();
  if (got.join() !== want.join()) refuse(code, `keys ${got.join(',')}`);
};
const problemsOr = (code, problems) => { if (problems.length) refuse(code, problems.join('; ')); };

// ── Selector, declared endpoint and source invariants (G08, G09) ──────────────────────────────────
// Firebase CLI 15.31.0 endpointMatchesFilter: `functions:<x>` matches id x and every id starting
// `x-` (a group). The selector is used only if it matches exactly the one target.
export function selectorFor(op, discovered) {
  const ids = discovered.map(d => d.id);
  if (new Set(ids).size !== ids.length) refuse('discovery-duplicate');
  const matches = ids.filter(d => d === op.function || d.startsWith(`${op.function}-`));
  if (matches.length !== 1 || matches[0] !== op.function) refuse('target-ambiguous', matches.join(',') || 'not exported');
  return `functions:${op.function}`;
}

const isReset = v => v === null || (v && typeof v === 'object' && v.nonLiteral === 'ResetValue');
const isAbsent = v => Boolean(v && typeof v === 'object' && v.absent === true);
// Declared options the pinned CLI resets to its defaults, and the live field each one sets.
export const DEFAULTED_OPTIONS = Object.freeze({
  availableMemoryMb: 'availableMemory', cpu: 'availableCpu', timeoutSeconds: 'timeoutSeconds',
  minInstances: 'minInstanceCount', concurrency: 'maxInstanceRequestConcurrency', ingressSettings: 'ingressSettings',
});
export function declaredProblems(op, ep) {
  const p = [];
  if (!ep) return ['target not discovered'];
  if (ep.platform !== 'gcfv2') p.push(`platform ${JSON.stringify(ep.platform)}`);
  if (ep.trigger !== 'callable') p.push(`trigger ${JSON.stringify(ep.trigger)}`);
  if ((ep.unknownKeys || []).length) p.push(`unknown endpoint keys ${ep.unknownKeys.join(',')}`);
  if (!(isAbsent(ep.region) || stableJson(ep.region) === stableJson([P.REGION]))) p.push(`region ${JSON.stringify(ep.region)}`);
  const o = ep.options || {};
  const allowed = new Set(['serviceAccountEmail', 'maxInstances', 'labels', 'vpc', 'secretEnvironmentVariables', ...Object.keys(DEFAULTED_OPTIONS)]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) p.push(`option ${k} declared`);
  if (o.serviceAccountEmail !== op.declared.serviceAccount) p.push('serviceAccount differs from policy');
  if (o.maxInstances !== op.declared.maxInstances) p.push(`maxInstances ${JSON.stringify(o.maxInstances)} is not ${op.declared.maxInstances}`);
  if ('secretEnvironmentVariables' in o && stableJson(o.secretEnvironmentVariables) !== stableJson(op.declared.secretKeys)) p.push('secrets declared');
  if ('labels' in o && stableJson(o.labels) !== '{}') p.push('labels declared');
  if ('vpc' in o && !isReset(o.vpc)) p.push('vpc declared');
  for (const k of Object.keys(DEFAULTED_OPTIONS)) if (k in o && !isReset(o[k])) p.push(`${k} declared`);
  return p;
}

function uniqueSlice(src, marker, endMarker, what) {
  const start = src.indexOf(marker);
  if (start < 0) refuse('source-invariant', `${what} not found`);
  if (src.indexOf(marker, start + 1) >= 0) refuse('source-invariant', `${what} defined twice`);
  const end = src.indexOf(endMarker, start);
  if (end < 0) refuse('source-invariant', `${what} has no end`);
  return src.slice(start, end + endMarker.length);
}
const withoutLineComments = s => s.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
// Static checks on functions/index.js for one operation. Behaviour itself is covered by the
// required test files and CI checks; these make sure the artifact is the reviewed shape.
export function sourceInvariantProblems(op, indexText) {
  const src = lf(indexText); const s = op.source; const p = [];
  const exp = withoutLineComments(uniqueSlice(src, `\nexports.${s.exportName} = onCall(`, '\n);\n', `exports.${s.exportName}`));
  let opts; let body;
  if (s.handler) {
    if (!exp.trimEnd().endsWith(`  ${s.handler}\n);`)) p.push(`${s.exportName} does not pass ${s.handler} directly`);
    opts = exp.slice(0, exp.lastIndexOf(s.handler));
    body = withoutLineComments(uniqueSlice(src, `\nasync function ${s.handler}(`, '\n}\n', s.handler));
  } else {
    const at = exp.indexOf('async (request) => {');
    if (at < 0) refuse('source-invariant', `${s.exportName} handler shape`);
    opts = exp.slice(0, at); body = exp.slice(at);
    const lines = body.split('\n').map(l => l.trim()).filter(Boolean);
    const want = ['async (request) => {', null, 'await assertProductAccess(request.auth.uid);', 'return { replies: [] };', '}', ');'];
    if (lines.length !== want.length || !lines[1].startsWith(s.handlerOrder[0]) || want.some((w, i) => w !== null && lines[i] !== w)) {
      p.push(`${s.exportName} is not exactly the retired empty-response handler`);
    }
  }
  for (const o of s.options) if (!opts.includes(o)) p.push(`${s.exportName} options lack ${o}`);
  for (const o of s.optionsForbidden) if (opts.includes(o)) p.push(`${s.exportName} options contain ${o}`);
  let at = -1;
  for (const step of s.handlerOrder) {
    const i = body.indexOf(step, at + 1);
    if (i < 0) { p.push(`${s.exportName} handler lacks, or reorders, ${step}`); break; }
    at = i;
  }
  for (const f of s.handlerForbidden) if (body.toLowerCase().includes(f.toLowerCase())) p.push(`${s.exportName} handler contains ${f}`);
  for (const line of P.REQUIRED_SOURCE_LINES) if (src.split('\n').filter(l => l === line).length !== 1) p.push(`index.js lacks ${line}`);
  return p;
}
export function requiredTestProblems(op, manifest) {
  const paths = new Set(manifest.entries.map(e => e.path));
  return [...op.requiredTests, ...P.REQUIRED_SOURCE_FILES].filter(t => !paths.has(t)).map(t => `required file ${t} missing`);
}
export function liveRuntimeProblems(op, row) {
  const p = []; const r = row.runtime;
  if (r.serviceAccountEmail !== op.runtime.serviceAccountEmail) p.push(`${op.function} service account differs from policy`);
  if (r.maxInstanceCount !== op.runtime.maxInstanceCount) p.push(`${op.function} maxInstanceCount ${r.maxInstanceCount}`);
  for (const [k, v] of Object.entries(P.CLI_DEFAULTS)) if (r[k] !== v) p.push(`${op.function}.${k} ${r[k]} is not the CLI default ${v}: a deploy would change it`);
  const keys = r.secrets.map(s => s.split('=')[0]);
  for (const k of keys) if (!op.secretsRemovable.includes(k)) p.push(`${op.function} has secret ${k} the policy does not remove`);
  if (r.secretVolumes) p.push(`${op.function} has secret volumes`);
  if (!row.callable) p.push(`${op.function} is not a callable`);
  return p;
}

// ── Transition model (G07, G10) ───────────────────────────────────────────────────────────────────
const svcOf = (snap, f) => snap.services.find(s => s.name === f.runtime.service);
export function deniedOccurrences(snap) {
  const out = new Set();
  const denyRev = r => r && P.DENIED.revisions.includes(String(r).split('/').pop());
  for (const f of snap.functions) {
    if (P.DENIED.hashes.includes(f.hash)) out.add(`${f.name}#hash`);
    if (denyRev(f.runtime.revision)) out.add(`${f.name}#revision`);
  }
  for (const s of snap.services) {
    for (const t of [...s.traffic, ...s.trafficStatuses]) if (denyRev(t.revision)) out.add(`${s.name}#route:${t.revision}${t.tag ? `@${t.tag}` : ''}`);
    for (const r of s.revisions) if (denyRev(r.name)) out.add(`${s.name}#serving:${r.name.split('/').pop()}`);
  }
  return [...out].sort();
}
const restrict = (snap, fns) => ({ ...snap, functions: fns, services: fns.map(f => svcOf(snap, f)).filter(Boolean) });
const LATEST_SPEC = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', revision: null, percent: 100, tag: null }];
const latestStatus = rev => [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', revision: rev, percent: 100, tag: null, uri: null }];

export function onlyFunction(snap, id) {
  const rows = snap.functions.filter(f => f.id === id);
  if (rows.length !== 1) refuse('target-not-unique', `${id} exists ${rows.length} times across regions`);
  if (rows[0].region !== P.REGION) refuse('target-region', rows[0].region);
  return rows[0];
}
function servingProblems(snap, f, revision) {
  const p = []; const s = svcOf(snap, f);
  if (!s) return [`${f.id} service missing`];
  if (f.state !== 'ACTIVE') p.push(`${f.id} state ${f.state}`);
  if (f.runtime.revision !== revision) p.push(`${f.id} revision ${f.runtime.revision}`);
  if (stableJson(s.traffic) !== stableJson(LATEST_SPEC)) p.push(`${f.id} traffic is not 100% latest`);
  if (stableJson(s.trafficStatuses) !== stableJson(latestStatus(revision))) p.push(`${f.id} serves other or tagged routes`);
  if (s.revisions.length !== 1 || s.revisions[0].name.split('/').pop() !== revision || !s.revisions[0].ready) p.push(`${f.id} serving revision not ready or not alone`);
  if (!f.runtime.allTrafficOnLatestRevision) p.push(`${f.id} not all traffic on latest`);
  if (!s.ready || s.generation !== s.observedGeneration || s.reconciling) p.push(`${f.id} service not settled`);
  return p;
}
function atStartProblems(snap, id, start) {
  const f = onlyFunction(snap, id);
  const p = servingProblems(snap, f, start.revision);
  if (f.hash !== start.hash) p.push(`${id} hash ${f.hash.slice(0, 8)} is not its recorded start`);
  return p;
}
// Before an operation. A: A and B both at their recorded denied starts, nothing else denied.
// B: A as its verified receipt left it, B at its recorded denied start, nothing else denied.
export function beforeProblems(op, snap, { predecessorReceipt = null } = {}) {
  const p = [];
  const target = onlyFunction(snap, op.function);
  p.push(...atStartProblems(snap, op.function, op.start), ...liveRuntimeProblems(op, target));
  const allowed = [target];
  if (op.pendingAfter) {
    p.push(...atStartProblems(snap, op.pendingAfter.function, op.pendingAfter));
    allowed.push(onlyFunction(snap, op.pendingAfter.function));
  }
  const extra = deniedOccurrences(snap).filter(d => !deniedOccurrences(restrict(snap, allowed)).includes(d));
  for (const d of extra) p.push(`unexpected denied state ${d}`);
  if (op.predecessor) {
    if (!predecessorReceipt) p.push(`no verified Operation ${op.predecessor} receipt`);
    else {
      const pred = P.operation(op.predecessor);
      const now = onlyFunction(snap, pred.function);
      if (stableJson(now) !== stableJson(predecessorReceipt.after.target)) p.push(`${pred.function} changed since its verified receipt`);
      if (stableJson(svcOf(snap, now)) !== stableJson(predecessorReceipt.after.service)) p.push(`${pred.function} service changed since its verified receipt`);
    }
  }
  return p;
}
// After an operation: only the target changed, exactly as the policy allows.
export function afterProblems(op, before, after, { predictedHash }) {
  const p = [];
  const names = s => s.map(x => x.name).sort().join('\n');
  if (names(before.functions) !== names(after.functions)) p.push('the set of functions changed');
  if (names(before.services) !== names(after.services)) p.push('the set of Cloud Run services changed');
  if (stableJson(before.project) !== stableJson(after.project)) p.push('project changed');
  const tb = onlyFunction(before, op.function);
  let ta; try { ta = onlyFunction(after, op.function); } catch (e) { return [...p, e.message]; }
  for (const f of before.functions) {
    if (f.name === tb.name) continue;
    const a = after.functions.find(x => x.name === f.name);
    if (a && stableJson(a) !== stableJson(f)) p.push(`${f.id} changed`);
  }
  for (const s of before.services) {
    if (s.name === tb.runtime.service) continue;
    const a = after.services.find(x => x.name === s.name);
    if (a && stableJson(a) !== stableJson(s)) p.push(`${s.name.split('/').pop()} service changed`);
  }
  const denyRev = r => P.DENIED.revisions.includes(r);
  if (ta.hash === tb.hash) p.push(`${op.function} hash unchanged`);
  if (P.DENIED.hashes.includes(ta.hash)) p.push(`${op.function} carries a denied hash`);
  if (ta.hash !== predictedHash) p.push(`${op.function} hash is not the predicted label`);
  if (ta.runtime.revision === tb.runtime.revision || denyRev(ta.runtime.revision)) p.push(`${op.function} revision not replaced`);
  if (ta.build.name === tb.build.name || ta.build.source.generation === tb.build.source.generation) p.push(`${op.function} build not replaced`);
  for (const k of ['name', 'id', 'region', 'environment', 'callable', 'labelsSha256']) if (ta[k] !== tb[k]) p.push(`${op.function}.${k} changed`);
  for (const k of ['runtime', 'entryPoint']) if (ta.build[k] !== tb.build[k]) p.push(`${op.function}.build.${k} changed`);
  for (const k of Object.keys(tb.runtime)) {
    if (['revision', 'secrets'].includes(k)) continue;
    if (stableJson(ta.runtime[k]) !== stableJson(tb.runtime[k])) p.push(`${op.function}.${k} changed`);
  }
  const keptSecrets = tb.runtime.secrets.filter(s => !op.secretsRemovable.includes(s.split('=')[0]));
  if (stableJson(ta.runtime.secrets) !== stableJson(keptSecrets) || stableJson(ta.runtime.secrets) !== stableJson(op.runtime.secrets)) p.push(`${op.function} secrets are not exactly the policy's`);
  if (ta.runtime.serviceAccountEmail !== op.runtime.serviceAccountEmail || ta.runtime.maxInstanceCount !== op.runtime.maxInstanceCount) p.push(`${op.function} runtime is not the policy's`);
  p.push(...servingProblems(after, ta, ta.runtime.revision));
  const sb = svcOf(before, tb); const sa = svcOf(after, ta);
  if (sa) for (const k of ['name', 'uri', 'ingress', 'iamSha256', 'invokerPublic', 'invokerSha256']) if (stableJson(sa[k]) !== stableJson(sb[k])) p.push(`${op.function} service ${k} changed`);
  const allowedAfter = op.pendingAfter ? deniedOccurrences(restrict(before, [onlyFunction(before, op.pendingAfter.function)])) : [];
  const deniedAfter = deniedOccurrences(after);
  if (stableJson(deniedAfter) !== stableJson(allowedAfter)) p.push(`denied states after: ${deniedAfter.join(',') || 'none'}; allowed: ${allowedAfter.join(',') || 'none'}`);
  return [...new Set(p)];
}

// The founder-readable change, without env values or secret values.
export function plannedDelta(op, before, predictedHash) {
  const t = onlyFunction(before, op.function);
  return {
    operation: op.id, project: P.PROJECT.id, region: P.REGION, function: t.name,
    change: {
      hash: { from: t.hash, to: predictedHash }, revision: { from: t.runtime.revision, to: 'new revision, 100% of traffic' },
      secrets: { from: t.runtime.secrets.map(s => s.split('=')[0]), to: op.runtime.secrets },
    },
    unchanged: `every other field of ${op.function}, the other ${before.functions.length - 1} functions and the other ${before.services.length - 1} Cloud Run services`,
    deniedLeftAfter: op.pendingAfter ? `${op.pendingAfter.function} ${op.pendingAfter.revision} (Operation B)` : 'none',
  };
}

// ── Environment and toolchain (G11) ───────────────────────────────────────────────────────────────
export function childEnv(env, nodeDir, extra = {}) {
  const out = {};
  for (const k of P.CHILD_ENV_ALLOWLIST) if (typeof env[k] === 'string' && env[k]) out[k] = env[k];
  const root = env.SYSTEMROOT || env.SystemRoot || 'C:\\Windows';
  out.PATH = process.platform === 'win32'
    ? [nodeDir, join(root, 'System32'), root, join(root, 'System32', 'Wbem')].join(delimiter)
    : [nodeDir, '/usr/bin', '/bin'].join(delimiter);
  return { ...out, ...extra };
}
export function verifyToolchain({ execPath = process.execPath, version = process.version, digest = treeDigest } = {}) {
  if (version !== P.TOOLCHAIN.node.version || sha256(readFileSync(execPath)) !== P.TOOLCHAIN.node.sha256) refuse('toolchain-node', 'Node executable is not the pinned build');
  const nodeDir = dirname(execPath);
  const cliRoot = join(nodeDir, 'node_modules', 'firebase-tools'); const npmRoot = join(nodeDir, 'node_modules', 'npm');
  if (!existsSync(join(cliRoot, 'package.json')) || digest(cliRoot).sha256 !== P.TOOLCHAIN.firebaseTools.treeSha256) refuse('toolchain-cli', 'Firebase CLI tree is not the pinned content');
  if (!existsSync(join(npmRoot, 'package.json')) || digest(npmRoot).sha256 !== P.TOOLCHAIN.npm.treeSha256) refuse('toolchain-npm', 'npm tree is not the pinned content');
  return Object.freeze({ nodePath: execPath, nodeDir, cliRoot, cliJs: join(cliRoot, 'lib', 'bin', 'firebase.js'), npmCli: join(npmRoot, 'bin', 'npm-cli.js') });
}

// ── Trusted main, controller and provenance (G03, G04) ────────────────────────────────────────────
function cacheGit(deps) {
  const dir = join(deps.stateDir, 'cache.git');
  if (!existsSync(join(dir, 'HEAD'))) { mkdirSync(dir, { recursive: true }); rawGit(dir, ['init', '--bare', '-q']); }
  const run = (args, opts) => rawGit(dir, args, opts);
  const tryRun = (args) => { try { return run(args).trim(); } catch { return null; } };
  // One tree listing per commit and one batched blob read, instead of a process per file.
  const indexes = new Map();
  const index = (commit) => {
    if (!H40.test(commit || '')) refuse('provenance-commit');
    if (!indexes.has(commit)) {
      const m = new Map();
      for (const line of run(['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0').filter(Boolean)) {
        const x = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/s.exec(line);
        if (x && x[2] === 'blob') m.set(x[4], x[3]);
      }
      indexes.set(commit, m);
    }
    return indexes.get(commit);
  };
  const blobs = (commit, paths) => {
    const ids = [...new Set(paths.map(p => index(commit).get(p)).filter(Boolean))];
    const bytes = ids.length ? readBlobs(dir, ids) : new Map();
    return new Map(paths.map(p => [p, index(commit).has(p) ? bytes.get(index(commit).get(p)) : null]));
  };
  return {
    dir,
    fetch: (refspecs) => { try { run(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', deps.canonicalUrl, ...refspecs]); } catch { refuse('canonical-fetch', refspecs.join(' ')); } },
    rev: ref => tryRun(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]),
    tree: (commit, path = '') => tryRun(['rev-parse', '--verify', '--quiet', path ? `${commit}:${path}` : `${commit}^{tree}`]),
    blobId: (commit, path) => index(commit).get(path) ?? null,
    blobs,
    blob: (commit, path) => blobs(commit, [path]).get(path),
    isAncestor: (a, b) => { try { run(['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; } },
    nameStatus: (base, head) => { try { return run(['diff', '--name-status', '--find-renames', `${base}...${head}`]); } catch { refuse('provenance-diff'); } },
  };
}

async function github(deps, path) {
  const r = await deps.github(path);
  if (!r || r.status !== 200 || !r.body || typeof r.body !== 'object') refuse('github-unavailable', path);
  return r;
}
export async function trustedMain(deps, cache) {
  const r = await github(deps, `/repos/${P.REPOSITORY}/branches/${P.MAIN_BRANCH}`);
  const commit = r.body?.commit?.sha; const tree = r.body?.commit?.commit?.tree?.sha;
  if (!H40.test(commit || '') || !H40.test(tree || '')) refuse('main-unresolved');
  const now = Date.parse(r.date || '');
  if (!Number.isFinite(now)) refuse('clock', 'no GitHub Date');
  if (Math.abs(deps.clock() - now) > P.LIMITS.clockSkewMs) refuse('clock-skew', 'local clock disagrees with GitHub');
  cache.fetch([`+refs/heads/${P.MAIN_BRANCH}:refs/canonical/${P.MAIN_BRANCH}`]);
  if (cache.rev(`refs/canonical/${P.MAIN_BRANCH}`) !== commit) refuse('main-moved', 'canonical main is not the API main');
  if (cache.tree(commit) !== tree) refuse('main-tree-mismatch');
  return Object.freeze({ commit, tree, now });
}
export function verifyController(deps, cache, main) {
  const files = [...P.CONTROLLER_FILES, P.TRUST_ANCHOR_PATH].sort();
  const onMain = cache.blobs(main.commit, files);
  const rows = files.map((f) => {
    const blob = onMain.get(f);
    if (!blob) refuse('controller-mismatch', `${f} is not on main`);
    const running = deps.controllerBytes(f);
    if (sha256(running) !== sha256(blob)) refuse('controller-mismatch', f);
    return [f, sha256(blob)];
  });
  return { sha256: digestOf(rows) };
}
function anchorFor(deps, cache, main) {
  if (deps.environment === 'simulation') {
    if (!deps.simulationAnchor) refuse('simulation-anchor');
    return deps.simulationAnchor;
  }
  if (deps.simulationAnchor) refuse('anchor-override', 'production uses the anchor on verified main only');
  return loadTrustAnchor(cache.blob(main.commit, P.TRUST_ANCHOR_PATH).toString('utf8'));
}
function readEvidence(cache, head) {
  const ref = `${EVIDENCE_REF_PREFIX}${head}`;
  const commit = cache.rev(ref);
  if (!commit) refuse('evidence-missing', head);
  const listing = rawGit(cache.dir, ['ls-tree', '-r', `${commit}^{tree}`]).split('\n').filter(Boolean);
  const m = listing.length === 1 ? new RegExp(`^100644 blob ([0-9a-f]{40})\\t${EVIDENCE_FILE}$`).exec(listing[0]) : null;
  if (!m) refuse('evidence-unexpected-tree', head);
  let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(rawGit(cache.dir, ['cat-file', 'blob', m[1]], { encoding: 'buffer' })); } catch { refuse('evidence-malformed', head); }
  return text;
}
async function requireChecks(deps, sha, names) {
  const r = await github(deps, `/repos/${P.REPOSITORY}/commits/${sha}/check-runs?per_page=100`);
  const runs = r.body.check_runs;
  if (!Array.isArray(runs) || r.body.total_count > runs.length) refuse('checks-unreadable', sha);
  for (const n of names) {
    const mine = runs.filter(x => x.name === n && x.app?.slug === 'github-actions');
    if (!mine.length || mine.some(x => x.status !== 'completed' || x.conclusion !== 'success')) refuse('checks-not-successful', `${n} on ${sha.slice(0, 12)}`);
  }
}
// A merged PR, its founder evidence verified with CI's semantics, and its covered paths mapped
// byte-for-byte into main.
export async function verifiedPr(deps, cache, { pr, expectHead, anchor, main }) {
  if (!Number.isSafeInteger(pr) || pr < 1) refuse('pr-number');
  const r = await github(deps, `/repos/${P.REPOSITORY}/pulls/${pr}`); const b = r.body;
  if (b.number !== pr || b.merged !== true || b.base?.ref !== P.MAIN_BRANCH || b.base?.repo?.full_name !== P.REPOSITORY) refuse('pr-not-merged-to-main', String(pr));
  const head = b.head?.sha; const base = b.base?.sha; const merge = b.merge_commit_sha;
  if (![head, base, merge].every(x => H40.test(x || ''))) refuse('pr-unresolved', String(pr));
  if (expectHead && head !== expectHead) refuse('pr-head-mismatch', String(pr));
  cache.fetch([`+refs/pull/${pr}/head:refs/canonical/pull/${pr}`, `+${EVIDENCE_REF_PREFIX}${head}:${EVIDENCE_REF_PREFIX}${head}`]);
  if (cache.rev(`refs/canonical/pull/${pr}`) !== head) refuse('pr-head-moved', String(pr));
  if (!cache.rev(base) || !cache.isAncestor(merge, main.commit)) refuse('pr-not-in-main', String(pr));
  const changed = pathsFromNameStatus(cache.nameStatus(base, head));
  if (changed.error) refuse('provenance-diff', changed.error);
  const undetermined = changed.files.filter(f => decisionForPath(f) === 'undetermined');
  if (undetermined.length) refuse('provenance-undetermined-path', String(pr));
  const critical = changed.files.filter(f => decisionForPath(f) === 'critical').sort();
  const blobSha = path => { const x = cache.blob(head, path); if (!x) refuse('provenance-blob', path); return sha256(x); };
  const verdict = verifyFounderEvidence(readEvidence(cache, head), {
    head, tree: cache.tree(head), base, criticalPaths: critical, runnerSha256: blobSha(RUNNER_PATH), suiteSha256: blobSha(SUITE_PATH),
    trustAnchor: anchor, now: new Date(main.now),
  });
  if (!verdict.ok) refuse('founder-evidence', `PR ${pr}: ${verdict.reason}`);
  for (const f of changed.files) if (cache.blobId(head, f) !== cache.blobId(main.commit, f)) refuse('pr-mapping', `PR ${pr} ${f} differs on main`);
  return Object.freeze({ pr, head, base, merge, changed: changed.files, critical, attestationId: verdict.attestationId });
}
export function readPlan(cache, main, planPath) {
  if (typeof planPath !== 'string' || !planPath.startsWith(P.PLAN_DIR) || !/^[A-Za-z0-9._/-]+\.json$/.test(planPath) || planPath.includes('..')) refuse('plan-path');
  const bytes = cache.blob(main.commit, planPath);
  if (!bytes) refuse('plan-not-on-main');
  let plan; try { plan = parseStrictJson(bytes.toString('utf8')); } catch { refuse('plan-json'); }
  exactKeys(plan, ['schema', 'operation', 'function', 'project', 'region', 'sourceEvidence', 'rationale'], 'plan-shape');
  if (plan.schema !== P.PLAN_SCHEMA) refuse('plan-schema');
  const op = P.OPERATIONS[plan.operation];
  if (!op || plan.function !== op.function) refuse('plan-operation');
  exactKeys(plan.project, ['id', 'number'], 'plan-project');
  if (plan.project.id !== P.PROJECT.id || plan.project.number !== P.PROJECT.number || plan.region !== P.REGION) refuse('plan-scope');
  exactKeys(plan.sourceEvidence, ['pr', 'head'], 'plan-source');
  if (!Number.isSafeInteger(plan.sourceEvidence.pr) || !H40.test(plan.sourceEvidence.head)) refuse('plan-source');
  if (typeof plan.rationale !== 'string' || plan.rationale.trim().length < 20) refuse('plan-rationale');
  return Object.freeze({ plan, path: planPath, blob: cache.blobId(main.commit, planPath), sha256: sha256(bytes) });
}

// ── Workspace (G01, G02, G08, G14) ────────────────────────────────────────────────────────────────
export function workspaceConfigProblems(bytesOf) {
  const p = [];
  let cfg; try { cfg = JSON.parse(bytesOf('firebase.json').toString('utf8')); } catch { return ['firebase.json unreadable']; }
  if (stableJson(cfg.functions) !== stableJson({ source: P.FUNCTIONS_SOURCE, predeploy: HOOKS })) p.push('firebase.json functions section is not the reviewed one');
  let rc; try { rc = JSON.parse(bytesOf('.firebaserc').toString('utf8')); } catch { return [...p, '.firebaserc unreadable']; }
  if (!Object.values(rc.projects || {}).every(v => v === P.PROJECT.id)) p.push('.firebaserc maps an alias to another project');
  return p;
}
async function buildWorkspace(deps, cache, main, toolchain) {
  const parent = mkdtempSync(join(deps.stateDir, 'workspaces', 'ws-'));
  const root = join(parent, 'ws'); mkdirSync(root);
  const { manifest, bytes } = sealManifest(cache.dir, main.commit, P.WORKSPACE_PATHS);
  const bytesOf = path => bytes.get(manifest.entries.find(e => e.path === path)?.blob);
  problemsOr('workspace-config', workspaceConfigProblems(bytesOf));
  materialize(root, manifest, bytes);
  const manifestPath = join(parent, 'manifest.json');
  writeFileSync(manifestPath, stableJson(manifest), { flag: 'wx' });
  await deps.install(join(root, P.FUNCTIONS_SOURCE), toolchain);
  const locked = verifyLockedInstall(join(root, P.FUNCTIONS_SOURCE), bytesOf('functions/package-lock.json'));
  problemsOr('dependencies-not-locked', locked.problems);
  const ws = verifyWorkspace(root, manifest, { accounted: [P.DEPENDENCY_ROOT] });
  problemsOr('workspace-integrity', ws.problems);
  return Object.freeze({ root, manifest, bytes, manifestPath, manifestSha256: digestOf(manifest), bytesOf });
}

// The CLI's firebase-functions-hash for the after state (cache/hash.js): source hash, the env in
// the CLI's order (dotenv user env, then FIREBASE_CONFIG and GCLOUD_PROJECT), secrets {name: version}.
export function predictLabel({ sourceHash, userEnv, liveHashedEnv, secretVersions = {} }) {
  const env = { ...userEnv, FIREBASE_CONFIG: liveHashedEnv.FIREBASE_CONFIG, GCLOUD_PROJECT: P.PROJECT.id };
  return sha1([sourceHash, sha1(JSON.stringify(env)), sha1(JSON.stringify(secretVersions))].filter(Boolean).join(''));
}

// ── Prepare: everything both modes share, read-only ───────────────────────────────────────────────
export async function prepare(input, deps) {
  exactKeys(input, ['operation', 'plan', 'planPr', 'deviceProof'], 'input-shape');
  const op = P.operation(input.operation);
  problemsOr('ambient-environment', P.ambientProblems(deps.env).map(k => `${k} is set`));
  const toolchain = await deps.toolchain();
  mkdirSync(join(deps.stateDir, 'workspaces'), { recursive: true });
  const cache = cacheGit(deps);
  const main = await trustedMain(deps, cache);
  const controller = verifyController(deps, cache, main);
  const anchor = anchorFor(deps, cache, main);
  const plan = readPlan(cache, main, input.plan);
  if (plan.plan.operation !== op.id) refuse('plan-operation', 'plan is for another operation');
  const planPr = await verifiedPr(deps, cache, { pr: input.planPr, anchor, main });
  if (!planPr.changed.includes(plan.path)) refuse('plan-pr', 'the plan PR did not add or change this plan');
  const source = await verifiedPr(deps, cache, { pr: plan.plan.sourceEvidence.pr, expectHead: plan.plan.sourceEvidence.head, anchor, main });
  if (cache.tree(source.head, P.FUNCTIONS_SOURCE) !== cache.tree(main.commit, P.FUNCTIONS_SOURCE)) refuse('source-tree', 'functions on main differ from the reviewed source');
  await requireChecks(deps, source.head, P.REQUIRED_CHECKS.sourceHead);
  await requireChecks(deps, planPr.head, P.REQUIRED_CHECKS.sourceHead);
  await requireChecks(deps, main.commit, P.REQUIRED_CHECKS.main);

  const ws = await buildWorkspace(deps, cache, main, toolchain);
  const discovered = await deps.discover(ws.root, toolchain);
  if (!Array.isArray(discovered) || !discovered.length) refuse('discovery-output');
  const only = selectorFor(op, discovered);
  problemsOr('declared-runtime', declaredProblems(op, discovered.find(d => d.id === op.function)));
  problemsOr('source-invariant', sourceInvariantProblems(op, ws.bytesOf('functions/index.js').toString('utf8')));
  problemsOr('required-tests', requiredTestProblems(op, ws.manifest));
  const guarded = waitlistDecide({ project: P.PROJECT.id, only, source: ws.root });
  if (!guarded.ok) refuse('waitlist-guard', guarded.message);

  const journal = openJournal(join(deps.stateDir, `journal-${deps.environment}`), { environment: deps.environment });
  let predecessorReceipt = null;
  if (op.predecessor) {
    // The LATEST predecessor attempt must be the verified one: an older verified receipt never
    // stands in for a later attempt that failed, did not apply or is unresolved.
    const attempts = journal.attempts().filter(x => x.operation === op.predecessor);
    const latest = attempts[attempts.length - 1];
    if (!latest) refuse('predecessor-missing', `no Operation ${op.predecessor} attempt in the ${deps.environment} journal`);
    if (latest.status !== 'verified') refuse('predecessor-missing', `the latest Operation ${op.predecessor} attempt ${latest.id} is ${latest.status}`);
    predecessorReceipt = latest.terminal.receipt;
  }
  const { snapshot: before, sha256: beforeSha256 } = await deps.live.stableSnapshot();
  problemsOr('start-state', beforeProblems(op, before, { predecessorReceipt }));
  const target = onlyFunction(before, op.function);
  const liveHashedEnv = await deps.live.hashedEnv(target.name);
  const userEnv = await deps.userEnv(ws.root, toolchain);
  const liveUser = Object.fromEntries(Object.entries(liveHashedEnv).filter(([k]) => !CLI_ENV.includes(k)));
  if (envDigest(liveUser) !== envDigest(userEnv) || envDigest(liveUser) !== target.runtime.envSha256) refuse('env-would-change', 'deployed env differs from the dotenv the CLI would deploy');
  if (liveHashedEnv.GCLOUD_PROJECT !== P.PROJECT.id || typeof liveHashedEnv.FIREBASE_CONFIG !== 'string') refuse('env-cli-vars');
  const predictedHash = predictLabel({ sourceHash: cliSourceHash(ws.manifest, ws.bytes), userEnv, liveHashedEnv });
  if (P.DENIED.hashes.includes(predictedHash) || predictedHash === target.hash) refuse('predicted-hash', 'the artifact would not replace the denied revision');

  let deviceProof = null;
  if (op.requiresDeviceProof && input.deviceProof != null) deviceProof = verifyDeviceProof(input.deviceProof, { anchor, environment: deps.environment, now: main.now });
  if (!op.requiresDeviceProof && input.deviceProof != null) refuse('device-proof-unexpected', `Operation ${op.id} takes no device proof`);
  const delta = plannedDelta(op, before, predictedHash);
  const expected = Object.freeze({
    operation: op.id,
    controller: { sha256: controller.sha256 },
    main: { commit: main.commit, tree: main.tree },
    plan: { path: plan.path, blob: plan.blob, pr: planPr.pr },
    sourceEvidence: { pr: source.pr, head: source.head },
    artifact: { manifestSha256: ws.manifestSha256 },
    inventory: { beforeSha256 },
    delta: { sha256: digestOf(delta) },
    prerequisites: {
      deviceProofSha256: deviceProof ? deviceProof.sha256 : null,
      predecessorReceiptSha256: predecessorReceipt ? digestOf(predecessorReceipt) : null,
    },
  });
  return Object.freeze({ op, toolchain, cache, main, controller, anchor, plan, planPr, source, ws, only, journal, before, beforeSha256,
    predictedHash, delta, expected, deviceProof, predecessorReceipt, args: Object.freeze(['deploy', '--project', P.PROJECT.id, '--only', only, '--non-interactive']) });
}

export async function inspect(input, deps) {
  const c = await prepare(input, deps);
  const pending = [];
  if (c.op.requiresDeviceProof && !c.deviceProof) pending.push('a founder-signed physical iPhone App Check device proof (parqueen-founder-device-proof/v1)');
  if (deps.environment === 'production' && !P.PRODUCTION_EXECUTION_ENABLED) pending.push(...P.PRODUCTION_EXECUTION_BLOCKERS);
  return {
    mode: 'inspect', environment: deps.environment, operation: c.op.id, selector: c.only, args: c.args,
    main: c.main.commit, delta: c.delta, expected: c.expected, predictedHash: c.predictedHash,
    blocking: c.journal.blocking().map(a => `${a.id} ${a.status}`), pending,
    // The unsigned decision body: the founder fills decisionId, times and the HOLD exception and
    // signs it by the FD-G1 procedure. This runner never signs.
    decisionTemplate: decisionTemplate(c.expected, { environment: deps.environment, decisionId: '<uuid v4>', issuedAt: '<ISO time>', expiresAt: '<ISO time, at most 2 h later>',
      holdException: { id: 'HOLD-EX-<ID>', operation: c.op.id, function: c.op.function, statement: '<explicit backend HOLD exception naming the function>', expiresAt: '<ISO time>' } }),
  };
}

// ── Controlled launch: one-time session the predeploy hook must consume ────────────────────────────
export async function runControlled({ binding, args, cwd, env, timeoutMs }, launch) {
  exactKeys(binding, BINDING_KEYS, 'binding-shape');
  const nonce = randomBytes(32).toString('hex');
  const expires = Date.now() + timeoutMs;
  let consumed = false;
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/consume' && req.headers.authorization === `Bearer ${nonce}`
      && req.headers['x-parqueen-binding'] === digestOf(binding) && !consumed && Date.now() < expires) {
      consumed = true; res.writeHead(204).end();
    } else res.writeHead(403).end();
  });
  try {
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
    const childEnvironment = { ...env, [SESSION_ENV]: JSON.stringify({ nonce, port: server.address().port, expires, binding }) };
    let out;
    try { out = await launch([...args], { cwd, env: childEnvironment, timeoutMs }); } catch (e) { out = { code: null, signal: null, timedOut: false, error: String(e?.code || 'launch-error') }; }
    return { code: out.code ?? null, signal: out.signal ?? null, timedOut: out.timedOut === true, error: out.error ?? null, hookConsumed: consumed,
      exited: !out.error && !out.timedOut && out.code !== null && out.code !== undefined };
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise(ok => server.close(ok));
  }
}

// ── Outcome: stable after-read, transition check, artifact linkage ─────────────────────────────────
async function outcome(deps, journal, attemptId, token, intent, launch, { resolvedBy = null } = {}) {
  const op = P.operation(intent.operation);
  let after;
  try { after = await deps.live.stableSnapshot(); } catch (e) {
    journal.append(attemptId, 'after-unavailable', { reason: String(e.code || e.message) }, token);
    return { status: 'unresolved', attemptId, reason: 'after-state unavailable: run reconcile' };
  }
  if (after.sha256 === intent.beforeSha256) {
    if (launch.exited) return finish('not-applied', { cliExit: launch.code, hookConsumed: launch.hookConsumed, afterSha256: after.sha256 });
    journal.append(attemptId, 'after-unchanged', { afterSha256: after.sha256 }, token);
    return { status: 'unresolved', attemptId, reason: 'no change seen, but the CLI did not exit normally: run reconcile' };
  }
  const problems = afterProblems(op, intent.before, after.snapshot, { predictedHash: intent.predictedHash });
  if (!launch.exited || launch.code !== 0) problems.push(`firebase CLI did not exit 0 (${launch.timedOut ? 'timed out' : launch.signal || launch.error || launch.code})`);
  if (!launch.hookConsumed) problems.push('the predeploy session was not consumed');
  let link = null;
  try {
    const ta = onlyFunction(after.snapshot, op.function);
    const l = await deps.live.linkage(ta);
    const cmp = compareUpload(readZip(l.upload), expectedUpload(intent.manifest));
    problems.push(...cmp.problems);
    link = { buildStatus: l.buildStatus, uploadSha256: sha256(l.upload), uploadMatchesManifest: cmp.ok };
  } catch (e) { problems.push(`artifact linkage: ${e.code || e.message}`); }
  if (problems.length) return finish('failed', { problems, afterSha256: after.sha256, linkage: link });
  const ta = onlyFunction(after.snapshot, op.function);
  const receipt = {
    schema: RECEIPT_SCHEMA, environment: deps.environment, operation: op.id, attemptId, decisionId: intent.decisionId,
    decisionSha256: intent.decisionSha256, main: intent.expected.main, plan: intent.expected.plan, manifestSha256: intent.expected.artifact.manifestSha256,
    beforeSha256: intent.beforeSha256, afterSha256: after.sha256, linkage: link, principalSha256: intent.principalSha256,
    after: { target: ta, service: svcOf(after.snapshot, ta) },
  };
  return finish('verified', { receipt });

  function finish(status, body) {
    journal.finish(attemptId, status, body, token, { resolvedBy });
    return { status, attemptId, ...body };
  }
}

// ── Execute ───────────────────────────────────────────────────────────────────────────────────────
export async function execute(input, deps) {
  exactKeys(input, ['operation', 'plan', 'planPr', 'deviceProof', 'decision'], 'input-shape');
  if (deps.environment === 'production' && !P.PRODUCTION_EXECUTION_ENABLED) refuse('production-execution-disabled', P.PRODUCTION_EXECUTION_BLOCKERS.join('; '));
  if (!['production', 'simulation'].includes(deps.environment)) refuse('environment');
  const earlyJournal = openJournal(join(deps.stateDir, `journal-${deps.environment}`), { environment: deps.environment });
  const unresolved = earlyJournal.blocking().filter(a => a.status === 'unresolved');
  if (unresolved.length) refuse('journal-unresolved', `${unresolved.map(a => a.id).join(', ')}: run reconcile first`);
  const op = P.operation(input.operation);
  if (op.requiresDeviceProof && input.deviceProof == null) refuse('device-proof-missing', `Operation ${op.id} needs the physical iPhone App Check proof`);
  const { decision: decisionText, ...prepInput } = input;
  const c = await prepare(prepInput, deps);
  const decision = verifyDecision(decisionText, { anchor: c.anchor, environment: deps.environment, now: c.main.now, expected: c.expected });
  for (const id of decision.resolves) if (c.journal.status(id).status !== 'failed') refuse('decision-resolves', `${id} is not a failed attempt`);

  const intent = {
    decisionSha256: decision.sha256, holdExceptionId: decision.holdException.id, expected: c.expected, predictedHash: c.predictedHash,
    before: c.before, beforeSha256: c.beforeSha256, manifest: c.ws.manifest, principalSha256: deps.principalSha256, args: c.args,
  };
  const { attemptId, token } = c.journal.reserve({ decisionId: decision.decisionId, operation: op.id, resolves: decision.resolves, intent });
  const binding = {
    project: P.PROJECT.id, root: c.ws.root, source: join(c.ws.root, P.FUNCTIONS_SOURCE), manifestPath: c.ws.manifestPath,
    manifestSha256: c.ws.manifestSha256, accounted: [P.DEPENDENCY_ROOT], argsSha256: digestOf(c.args), attemptId,
  };
  try {
    // Immediately before dispatch: same main, authority still valid, production unchanged, workspace intact.
    const again = await trustedMain(deps, c.cache);
    if (again.commit !== c.main.commit || again.tree !== c.main.tree) refuse('main-moved');
    if (again.now >= Date.parse(decision.expiresAt) || again.now >= Date.parse(decision.holdException.expiresAt)) refuse('authority-expired');
    const now = await deps.live.stableSnapshot();
    if (now.sha256 !== c.beforeSha256) refuse('inventory-moved', 'production changed after the decision was bound');
    problemsOr('workspace-integrity', verifyWorkspace(c.ws.root, c.ws.manifest, { accounted: [P.DEPENDENCY_ROOT] }).problems);
  } catch (e) {
    c.journal.finish(attemptId, 'not-applied', { reason: String(e.code || e.message), launched: false }, token);
    throw e;
  }
  c.journal.append(attemptId, 'launch', { argsSha256: binding.argsSha256 }, token);
  const launched = await runControlled({ binding, args: c.args, cwd: c.ws.root,
    env: childEnv(deps.env, c.toolchain.nodeDir), timeoutMs: P.LIMITS.launchTimeoutMs }, deps.launch);
  c.journal.append(attemptId, 'exit', launched, token);
  return outcome(deps, c.journal, attemptId, token, c.journal.records(attemptId)[0], launched);
}

// ── Reconcile and status ──────────────────────────────────────────────────────────────────────────
export async function reconcile(input, deps) {
  exactKeys(input, ['attempt', 'processGone'], 'input-shape');
  const journal = openJournal(join(deps.stateDir, `journal-${deps.environment}`), { environment: deps.environment });
  const st = journal.status(input.attempt);
  if (st.terminal) return { status: st.status, attemptId: st.id, already: true };
  const recs = journal.records(input.attempt);
  const intent = recs[0];
  const launchRec = recs.find(r => r.stage === 'launch'); const exitRec = recs.find(r => r.stage === 'exit');
  if (launchRec && !exitRec && input.processGone !== true) {
    refuse('reconcile-process-unknown', 'confirm no firebase process from this attempt is still running, then pass --process-gone');
  }
  const token = journal.tokenOf(input.attempt);
  journal.append(input.attempt, 'reconcile', { processGone: input.processGone === true }, token);
  const launch = launchRec
    ? { exited: true, code: exitRec ? exitRec.code : null, hookConsumed: exitRec ? exitRec.hookConsumed : false, timedOut: exitRec?.timedOut === true, signal: exitRec?.signal ?? null, error: exitRec?.error ?? null }
    : { exited: true, code: null, hookConsumed: false, notLaunched: true };
  return outcome(deps, journal, input.attempt, token, intent, launch, { resolvedBy: 'reconcile' });
}
export function status(deps) {
  const journal = openJournal(join(deps.stateDir, `journal-${deps.environment}`), { environment: deps.environment });
  return { environment: deps.environment, attempts: journal.attempts().map(a => ({ id: a.id, operation: a.operation, status: a.status })),
    blocking: journal.blocking().map(a => a.id), lock: journal.currentLock()?.attemptId || null };
}

// ── Production composition ────────────────────────────────────────────────────────────────────────
function ghApi(path) {
  let out;
  try { out = execFileSync('gh', ['api', '--include', '--method', 'GET', path], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch { return { status: 0 }; }
  const split = out.search(/\r?\n\r?\n/);
  const head = out.slice(0, split).split(/\r?\n/); const status = Number(/^HTTP\/[\d.]+ (\d+)/.exec(head[0])?.[1] || 0);
  const date = head.find(l => /^date:/i.test(l))?.slice(5).trim() || null;
  let body = null; try { body = JSON.parse(out.slice(split).trim()); } catch { /* status says */ }
  return { status, date, body };
}
// npm reads a user and a global config file. Both are empty, runner-owned files, and they must be
// distinct: npm 11 refuses to load one file twice ("double-loading config").
export function npmEnv(env, tc, dir) {
  const user = join(dir, 'empty-user.npmrc'); const global = join(dir, 'empty-global.npmrc');
  for (const f of [user, global]) if (!existsSync(f) || readFileSync(f).length) writeFileSync(f, '');
  return childEnv(env, tc.nodeDir, { npm_config_userconfig: user, npm_config_globalconfig: global });
}
export const NPM_CI_ARGS = Object.freeze(['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-update-notifier']);

export async function productionDeps(env = process.env) {
  problemsOr('ambient-environment', P.ambientProblems(env).map(k => `${k} is set`));
  const toolchain = verifyToolchain();
  const { get, principalSha256 } = await cliGet(toolchain.cliRoot);
  const stateDir = join(env.LOCALAPPDATA || join(homedir(), '.local', 'state'), 'ParQueen', 'functions-deploy');
  mkdirSync(stateDir, { recursive: true });
  return Object.freeze({
    environment: 'production', env, stateDir, canonicalUrl: P.CANONICAL_GIT_URL, clock: () => Date.now(), github: async p => ghApi(p),
    toolchain: async () => toolchain, principalSha256, live: liveAdapters({ get }),
    controllerBytes: f => readFileSync(join(REPO_ROOT, ...f.split('/'))),
    install: async (dir, tc) => {
      try {
        execFileSync(tc.nodePath, [tc.npmCli, ...NPM_CI_ARGS],
          { cwd: dir, env: npmEnv(env, tc, stateDir), stdio: ['ignore', 'pipe', 'pipe'], timeout: 10 * 60 * 1000, maxBuffer: 1 << 26 });
      } catch { refuse('dependency-install'); }
    },
    discover: async (root, tc) => {
      let out;
      try { out = execFileSync(tc.nodePath, [DISCOVER_SCRIPT, join(root, P.FUNCTIONS_SOURCE)], { cwd: join(root, P.FUNCTIONS_SOURCE), encoding: 'utf8',
        env: childEnv(env, tc.nodeDir, { NODE_ENV: 'production' }), stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 1 << 24 }); }
      catch { refuse('discovery-failed'); }
      try { return JSON.parse(out); } catch { refuse('discovery-output'); }
    },
    userEnv: async (root, tc) => {
      const { loadUserEnvs } = createRequire(join(tc.cliRoot, 'package.json'))('./lib/functions/env.js');
      // `--project <id>` sets no alias in CLI 15.31.0 (command.js), so only .env and .env.<id> load.
      const envs = loadUserEnvs({ functionsSource: join(root, P.FUNCTIONS_SOURCE), projectId: P.PROJECT.id, projectAlias: undefined, projectDir: root });
      return Object.fromEntries(Object.entries(envs).filter(([k]) => !k.startsWith('FIREBASE_SECRET_REF_')));
    },
    launch: (args, { cwd, env: e, timeoutMs }) => new Promise((ok) => {
      const child = spawn(toolchain.nodePath, [toolchain.cliJs, ...args], { cwd, env: e, stdio: 'inherit', shell: false, windowsHide: true });
      let timedOut = false; let done = false;
      const forward = sig => () => { if (!done) child.kill(sig); };
      const handlers = { SIGINT: forward('SIGINT'), SIGTERM: forward('SIGTERM') };
      for (const [s, h] of Object.entries(handlers)) process.on(s, h);
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
      const end = (r) => { if (done) return; done = true; clearTimeout(timer); for (const [s, h] of Object.entries(handlers)) process.off(s, h); ok(r); };
      child.once('error', e2 => end({ code: null, signal: null, timedOut, error: String(e2.code || 'spawn-error') }));
      child.once('close', (code, signal) => end({ code, signal, timedOut }));
    }),
  });
}

// ── Command line ──────────────────────────────────────────────────────────────────────────────────
export const USAGE = 'usage: node scripts/ci/functions-single-deploy.mjs inspect|execute|reconcile|status [flags] (docs/FUNCTIONS_SINGLE_DEPLOY.md)';
export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (!MODES.includes(mode)) return null;
  const flags = { '--operation': 'operation', '--plan': 'plan', '--plan-pr': 'planPr', '--decision': 'decision', '--device-proof': 'deviceProof', '--attempt': 'attempt' };
  const out = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--process-gone') { out.processGone = true; continue; }
    const k = flags[rest[i]];
    if (!k || out[k] !== undefined || rest[i + 1] === undefined) return null;
    out[k] = rest[++i];
  }
  const want = {
    inspect: [['operation', 'plan', 'planPr'], ['deviceProof']], execute: [['operation', 'plan', 'planPr', 'decision'], ['deviceProof']],
    reconcile: [['attempt'], ['processGone']], status: [[], []],
  }[mode];
  if (want[0].some(k => out[k] === undefined) || Object.keys(out).some(k => !want[0].includes(k) && !want[1].includes(k))) return null;
  if (out.planPr !== undefined) { if (!/^[1-9]\d{0,6}$/.test(out.planPr)) return null; out.planPr = Number(out.planPr); }
  return { mode, ...out };
}
export async function main(argv, { deps: injected, readText = f => readFileSync(f, 'utf8'), print = s => process.stdout.write(`${s}\n`) } = {}) {
  const a = parseArgs(argv);
  if (!a) { print(USAGE); return 2; }
  try {
    const deps = injected || await productionDeps(process.env);
    const text = f => (f === undefined ? null : readText(f));
    let result;
    if (a.mode === 'inspect') result = await inspect({ operation: a.operation, plan: a.plan, planPr: a.planPr, deviceProof: text(a.deviceProof) }, deps);
    else if (a.mode === 'execute') result = await execute({ operation: a.operation, plan: a.plan, planPr: a.planPr, deviceProof: text(a.deviceProof), decision: text(a.decision) }, deps);
    else if (a.mode === 'reconcile') result = await reconcile({ attempt: a.attempt, processGone: a.processGone === true }, deps);
    else result = status(deps);
    print(JSON.stringify(result, null, 2));
    return result.status === 'verified' || ['inspect', 'status'].includes(a.mode) || result.status === 'not-applied' ? 0 : 1;
  } catch (e) {
    print(`REFUSED ${e.code || 'error'}: ${e.message}`);
    return 1;
  }
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
