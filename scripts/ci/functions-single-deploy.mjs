// Functions deployment runner: Operations A and B, then release stages R1..Rn. The one entry point.
//
//   node scripts/ci/functions-single-deploy.mjs inspect   --operation A|B|R<n> --plan <path> --plan-pr <n> [--transition-prs <n>[,<n>]] [--device-proof <file>]
//   node scripts/ci/functions-single-deploy.mjs execute   --operation A|B|R<n> --plan <path> --plan-pr <n> --decision <file> [--transition-prs <n>[,<n>]] [--device-proof <file>]
//   node scripts/ci/functions-single-deploy.mjs reconcile --attempt <id> [--process-gone]
//   node scripts/ci/functions-single-deploy.mjs dispose   --attempt <id> [--disposition <file>]
//   node scripts/ci/functions-single-deploy.mjs status
//   node scripts/ci/functions-single-deploy.mjs fleet
//   node scripts/ci/functions-single-deploy.mjs revoke --decision-id <uuid>
//
// Any other invocation exits 2. Production `execute` is disabled by policy
// (PRODUCTION_EXECUTION_ENABLED in functions-deploy-policy.mjs) until founder decisions FD-G1..G5
// exist, and while it is disabled this module contains NO production launcher: production execute
// refuses before reading any file or credential. `inspect`, `status`, `fleet`, `reconcile` and `dispose`
// are read-only towards production (reconcile and dispose only append to the journal); `revoke` burns a
// decision in the journal. Simulation is the only environment that launches anything, and
// its argv carries an option the real CLI rejects.
//
// Order of trust, every run (docs/FUNCTIONS_SINGLE_DEPLOY.md):
//   1. environment: refuse ambient credentials, tokens, proxies, API overrides, Node injection;
//      Node, Firebase CLI and npm verified by content digest;
//   2. main: resolved from the GitHub API, fetched from the canonical URL into a runner-owned object
//      cache (no local refs, no replacement objects), tree id checked, trusted clock from GitHub;
//   3. controller: every guard module and the trust anchor equal main's blobs byte for byte;
//   4. provenance: the plan's PR and the source PR each resolved from the API, merged into main,
//      founder evidence verified with CI's exact semantics (or its newest renewal), against its
//      protected mirrors, covered paths mapped into main, required CI checks successful; every
//      other workspace file that changed since the source is covered by a named transition PR;
//   5. artifact: a disposable workspace of main's exact blobs, a locked dependency install, a
//      sealed path-aware manifest; discovery runs only now, inside it;
//   6. policy: one target (a release stage: its reviewed list), one region, one project, the runtime and
//      source invariants;
//   7. production: a stable inventory whose names equal the reviewed fleet baseline on main, in every
//      region; the operation's exact start state;
//   8. authority (execute only): a founder-signed decision bound to all of the above, the device
//      proof (A) or A's verified receipt (B), consumed once through the journal;
//   9. reservation, under the journal lock: blockers and the predecessor's LATEST attempt re-read;
//  10. dispatch: main, authority, device proof, founder evidence and toolchain rechecked by the
//      trusted clock, production unchanged, workspace and dependencies intact; write-ahead journal
//      records, a fixed argv, an allowlisted environment, the predeploy session; then a stable
//      after-read, the Cloud Functions operations on the target, the transition check and artifact
//      linkage. Nothing is called "not applied" after a launch unless the predeploy gate provably never opened (S4-01).
// Every external effect is injected through `deps`; tests use isolated transports.
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as P from './functions-deploy-policy.mjs';
import {
  cliSourceHash, digestOf, expectedUpload, compareUpload, git as rawGit, materialize, readBlobs, readZip, sealManifest,
  sha256, stableJson, treeDigest, verifyLockedInstall, verifyWorkspace,
} from './functions-deploy-artifact.mjs';
import * as R from './functions-deploy-release.mjs';
import { openJournal, NEEDS_DECISION } from './functions-deploy-journal.mjs';
import { openSharedJournal } from './functions-deploy-journal-remote.mjs';
import { gcsStore, mailbox } from './functions-deploy-journal-gcs.mjs';
import { verifyDecision, verifyDeviceProof, verifyDisposition, decisionTemplate, dispositionTemplate, loadDeployAnchor } from './functions-deploy-authority.mjs';
import { liveAdapters, cliGet, federatedGet, envDigest, foreignSecretKeys, CLI_ENV } from './functions-deploy-live.mjs';
import { loadTrustAnchor, parseStrictJson, RUNNER_PATH, SUITE_PATH, EVIDENCE_REF_PREFIX } from './provenance-evidence.mjs';
import { loadWithdrawals, mergeProblems, readHistory, recoveryProblems, verifyHistory, MIRROR_TAG_PREFIX, RENEWAL_REF_PREFIX, WITHDRAWALS_PATH } from './provenance-renewal.mjs';
import { assertNoRollback, coverWorkspace, evidenceSet, mirrorRuleProblems, readMirrorRules, trustFileProblems, workspaceChanges } from './functions-deploy-evidence.mjs';
import { decisionForPath, pathsFromNameStatus } from './provenance-change-guard.mjs';
import { decide as waitlistDecide } from '../release-preflight/waitlist-deploy-guard.mjs';
import { SESSION_ENV, BINDING_KEYS } from './functions-deploy-session-guard.mjs';

export { SESSION_ENV };
export const MODES = Object.freeze(['inspect', 'execute', 'reconcile', 'dispose', 'status', 'fleet', 'revoke']);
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
  for (const k of foreignSecretKeys(row)) p.push(`${op.function} secret ${k} is in another project`);
  if (r.secretVolumes) p.push(`${op.function} has secret volumes`);
  if (!row.callable) p.push(`${op.function} is not a callable`);
  return p;
}

// ── Fleet baseline and inventory completeness (G10) ───────────────────────────────────────────────
const FN_FULL = /^projects\/([^/]+)\/locations\/([a-z0-9-]+)\/functions\/([A-Za-z][A-Za-z0-9_-]{0,62})$/;
const RUN_FULL = /^projects\/([^/]+)\/locations\/([a-z0-9-]+)\/services\/([a-z0-9-]{1,63})$/;
export function parseFleet(text) {
  let f; try { f = parseStrictJson(String(text)); } catch { refuse('fleet-json'); }
  exactKeys(f, ['schema', 'project', 'regions', 'cloudFunctions', 'cloudRunServices', 'reviewNote'], 'fleet-shape');
  if (f.schema !== P.FLEET_SCHEMA) refuse('fleet-schema');
  exactKeys(f.project, ['id', 'number'], 'fleet-project');
  if (f.project.id !== P.PROJECT.id || f.project.number !== P.PROJECT.number) refuse('fleet-project');
  if (!Array.isArray(f.regions) || stableJson(f.regions) !== stableJson([P.REGION])) refuse('fleet-regions', 'the approved scope is exactly the pinned region');
  for (const [k, re] of [['cloudFunctions', FN_FULL], ['cloudRunServices', RUN_FULL]]) {
    const list = f[k];
    if (!Array.isArray(list) || !list.length || list.some(n => typeof n !== 'string' || !re.test(n)) || [...list].sort().join('\n') !== list.join('\n') || new Set(list).size !== list.length) refuse('fleet-list', k);
    for (const n of list) { const m = re.exec(n); if (m[1] !== P.PROJECT.id || !f.regions.includes(m[2])) refuse('fleet-scope', n); }
  }
  for (const op of Object.values(P.OPERATIONS)) if (!f.cloudFunctions.includes(`projects/${P.PROJECT.id}/locations/${P.REGION}/functions/${op.function}`)) refuse('fleet-list', `no ${op.function}`);
  if (typeof f.reviewNote !== 'string' || f.reviewNote.trim().length < 20) refuse('fleet-note');
  return Object.freeze({ ...f, sha256: digestOf(f) });
}
export function readFleet(cache, main) {
  const bytes = cache.blob(main.commit, P.FLEET_PATH);
  if (!bytes) refuse('fleet-not-on-main', P.FLEET_PATH);
  return parseFleet(bytes.toString('utf8'));
}
// The observed names in baseline form, for a reviewed fleet-change PR (`fleet` mode).
export function fleetFromSnapshot(snap, reviewNote = '<why the fleet changed, and the PR that changed it>') {
  return { schema: P.FLEET_SCHEMA, project: { ...P.PROJECT }, regions: [P.REGION], cloudFunctions: snap.functions.map(f => f.name).sort(),
    cloudRunServices: [...snap.scope.runServicesAllRegions].sort(), reviewNote };
}
// Every reviewed name present, nothing else, in every region.
export function inventoryProblems(fleet, snap) {
  const p = [];
  const cmp = (what, want, got) => {
    for (const n of want) if (!got.includes(n)) p.push(`${what} missing from production: ${n}`);
    for (const n of got) if (!want.includes(n)) p.push(`${what} not in the reviewed fleet: ${n}`);
  };
  cmp('function', fleet.cloudFunctions, snap.functions.map(f => f.name));
  if (!snap.scope || !Array.isArray(snap.scope.runServicesAllRegions)) p.push('no all-region Cloud Run listing');
  else cmp('Cloud Run service', fleet.cloudRunServices, snap.scope.runServicesAllRegions);
  return p;
}

// ── Transition model (G07, G10) ───────────────────────────────────────────────────────────────────
const svcOf = (snap, f) => snap.services.find(s => s.name === f.runtime.service);
export function deniedOccurrences(snap) {
  const out = new Set();
  const denyRev = r => r && P.DENIED.revisions.includes(String(r).split('/').pop());
  const recorded = f => P.DENIED_LABEL_SIBLINGS.some(s => f.region === P.REGION && s.function === f.id && s.hash === f.hash && s.revision === f.runtime.revision);
  for (const f of snap.functions) {
    if (P.DENIED.hashes.includes(f.hash) && !recorded(f)) out.add(`${f.name}#hash`);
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

const releaseHelpers = () => ({ svcOf, servingProblems, deniedOccurrences });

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
  // Either exactly the policy's bindings, or the removable ones exactly as they were (see secretsRemovable).
  const removable = tb.runtime.secrets.every(s => op.secretsRemovable.includes(s.split('=')[0]));
  if (!removable || ![op.runtime.secrets, tb.runtime.secrets].some(s => stableJson(ta.runtime.secrets) === stableJson(s))) p.push(`${op.function} secrets are not exactly the policy's`);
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
      secrets: { from: t.runtime.secrets.map(s => s.split('=')[0]), to: op.runtime.secrets, ...(t.runtime.secrets.length ? { orKept: 'unchanged and unused: the pinned CLI does not clear a binding the source stops declaring' } : {}) },
    },
    unchanged: `every other field of ${op.function}, the other ${before.functions.length - 1} functions and the other ${before.services.length - 1} Cloud Run services`,
    // The functions of DENIED_LABEL_SIBLINGS keep their label too: neither A nor B touches them.
    deniedLeftAfter: `${op.pendingAfter ? `${op.pendingAfter.function} ${op.pendingAfter.revision} (Operation B), and` : 'none, except'} the labels recorded in DENIED_LABEL_SIBLINGS`,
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
export function verifyToolchain({ execPath = process.execPath, version = process.version, digest = treeDigest, toolsDir = null } = {}) {
  if (version !== P.TOOLCHAIN.node.version || sha256(readFileSync(execPath)) !== P.TOOLCHAIN.node.sha256) refuse('toolchain-node', 'Node executable is not the pinned build');
  const nodeDir = dirname(execPath);
  // toolsDir: the locked install of a clean runner, pinned by its own digest.
  const cliRoot = join(toolsDir === null ? nodeDir : resolve(toolsDir), 'node_modules', 'firebase-tools'); const npmRoot = join(nodeDir, 'node_modules', 'npm');
  const cliPin = toolsDir === null ? P.TOOLCHAIN.firebaseTools.treeSha256 : P.TOOLCHAIN.firebaseTools.lockedTreeSha256;
  if (!existsSync(join(cliRoot, 'package.json')) || digest(cliRoot).sha256 !== cliPin) refuse('toolchain-cli', 'Firebase CLI tree is not the pinned content');
  if (!existsSync(join(npmRoot, 'package.json')) || digest(npmRoot).sha256 !== P.TOOLCHAIN.npm.treeSha256) refuse('toolchain-npm', 'npm tree is not the pinned content');
  return Object.freeze({ nodePath: execPath, nodeDir, cliRoot, npmCli: join(npmRoot, 'bin', 'npm-cli.js') });
}

// ── Trusted main, controller and provenance (G03, G04) ────────────────────────────────────────────
// Git's own last error line, so a refused fetch says why it failed. Local paths are masked; the
// canonical URL carries no credential.
function gitFailure(e) {
  const lines = String(e?.stderr || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const last = lines.filter(x => /^(fatal|error):/.test(x)).pop() || lines.pop() || String(e?.code || e?.status || 'unknown');
  return last.replace(/[A-Za-z]:[\\/][^ '"]*/g, '[path]').slice(0, 200);
}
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
  // Strict UTF-8, so that a digest of the text is a digest of the bytes.
  const text = args => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(run(args, { encoding: 'buffer' }));
  return {
    dir, text,
    // The cache outlives a run. What the remote no longer has must not be answered from it.
    forget: (prefixes) => {
      const refs = run(['for-each-ref', '--format=%(refname)', ...prefixes]).split('\n').filter(Boolean);
      if (refs.length) run(['update-ref', '--stdin'], { input: refs.map(r => `delete ${r}\n`).join('') });
    },
    fetch: (refspecs) => { try { run(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', deps.canonicalUrl, ...refspecs]); } catch (e) { refuse('canonical-fetch', `${refspecs.join(' ')}: ${gitFailure(e)}`); } },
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
// The rules GitHub enforces on main: both required checks from GitHub Actions (strict), no
// force-push, no deletion. Who may bypass them is not visible here (FD-G4).
export async function mainRuleProblems(deps) {
  const r = await github(deps, `/repos/${P.REPOSITORY}/rules/branches/${P.MAIN_BRANCH}`);
  const rules = Array.isArray(r.body) ? r.body : null;
  if (!rules) return ['main rules unreadable'];
  const p = [];
  for (const t of P.MAIN_RULES.ruleTypes) if (!rules.some(x => x?.type === t)) p.push(`main has no ${t} rule`);
  const checks = rules.filter(x => x?.type === 'required_status_checks');
  const ok = checks.some(x => x.parameters?.strict_required_status_checks_policy === true
    && P.MAIN_RULES.requiredChecks.every(c => (x.parameters?.required_status_checks || []).some(y => y.context === c && y.integration_id === P.MAIN_RULES.actionsIntegrationId)));
  if (!ok) p.push(`main does not strictly require ${P.MAIN_RULES.requiredChecks.join(' and ')} from GitHub Actions`);
  return p;
}
export function verifyController(deps, cache, main) {
  const files = [...P.CONTROLLER_FILES, P.TRUST_ANCHOR_PATH, P.DEPLOY_ANCHOR_PATH].sort();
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
// The key that may authorize a deployment (FD-G1). Never the provenance key.
function deployAnchorFor(deps, cache, main, provenance) {
  if (deps.environment === 'simulation') {
    if (!deps.simulationDeployAnchor) refuse('simulation-anchor');
    return deps.simulationDeployAnchor;
  }
  if (deps.simulationDeployAnchor) refuse('anchor-override', 'production uses the anchor on verified main only');
  return loadDeployAnchor(cache.blob(main.commit, P.DEPLOY_ANCHOR_PATH).toString('utf8'), { provenance });
}
// The evidence history of one head (the original, its renewals and their mirrors) accepted for now.
function acceptedEvidence(cache, facts) {
  let history;
  try {
    history = readHistory(cache.text, facts.head);
    return verifyHistory(history, { ...facts, isAncestor: cache.isAncestor, hashAt: (commit, path) => { const x = cache.blob(commit, path); return x && sha256(x); } });
  } catch (e) { return refuse(e.reason || 'evidence-malformed', `PR ${facts.pr}: ${e.reason ? e.message : facts.head}`); }
}
const withdrawalsOn = (cache, main) => {
  try { return loadWithdrawals(cache.blob(main.commit, WITHDRAWALS_PATH).toString('utf8')); } catch (e) { return refuse(e.reason || 'withdrawals-missing'); }
};
// Every evidence-bearing pull request of one run: the plan's, the source, and the named transitions.
// Used by prepare and again, with fresh reads, by dispatch.
async function verifiedEvidence(deps, cache, { planPr, planPath, source, transitionPrs, anchor, main }) {
  if (new Set(transitionPrs).size !== transitionPrs.length || transitionPrs.includes(planPr) || transitionPrs.includes(source.pr)) refuse('transition-duplicate', 'a pull request is named twice');
  // Which paths later pull requests changed, by their merge identity alone; everything else about
  // them is verified below, before any of it is relied on.
  const covered = new Set();
  const transitions = [];
  for (const pr of transitionPrs) {
    const b = (await github(deps, `/repos/${P.REPOSITORY}/pulls/${pr}`)).body;
    if (!H40.test(b.base?.sha || '') || !H40.test(b.merge_commit_sha || '') || !cache.rev(b.base.sha) || !cache.isAncestor(b.merge_commit_sha, main.commit)) refuse('pr-not-merged-to-main', String(pr));
    for (const f of workspaceChanges(cache.text, { base: b.base.sha, merge: b.merge_commit_sha })) covered.add(f);
  }
  const plan = await verifiedPr(deps, cache, { pr: planPr, anchor, main, pinned: [planPath], covered });
  for (const f of plan.changed) covered.add(f);
  const src = await verifiedPr(deps, cache, { pr: source.pr, expectHead: source.head, anchor, main, covered });
  for (const pr of transitionPrs) transitions.push(await verifiedPr(deps, cache, { pr, anchor, main, covered }));
  return { plan, source: src, transitions };
}
// GitHub must still protect the mirrors (IR-A1).
const mirrorProblems = async deps => mirrorRuleProblems(await readMirrorRules(async path => (await github(deps, path)).body));
// Behaviour evidence for one exact head: for each required workflow (by file path and event, not
// display name), the newest run on that head SHA completed successfully, and in its latest attempt
// the named job succeeded and every named step ran and succeeded (a skipped step is no evidence).
// Returns the exact evidence used (run id, run attempt, job id per requirement) so a later check can
// require that it is still the current evidence (Stage 5, S4-03): a run that cannot be ordered (no
// integer id, no attempt number, two runs with one id) makes the result ambiguous and refuses.
export async function requireWorkflows(deps, sha, requirements) {
  if (!H40.test(sha || '')) refuse('workflow-sha');
  const r = await github(deps, `/repos/${P.REPOSITORY}/actions/runs?head_sha=${sha}&per_page=100`);
  const runs = r.body.workflow_runs;
  if (!Array.isArray(runs) || !Number.isSafeInteger(r.body.total_count) || r.body.total_count > runs.length) refuse('workflow-unreadable', sha.slice(0, 12));
  const evidence = [];
  for (const q of requirements) {
    const all = runs.filter(x => x?.path === q.path && x?.event === q.event && x?.head_sha === sha);
    if (all.some(x => !Number.isSafeInteger(x.id) || !Number.isSafeInteger(x.run_attempt) || x.run_attempt < 1)
      || new Set(all.map(x => x.id)).size !== all.length) refuse('workflow-ambiguous', `${q.path} ${q.event} on ${sha.slice(0, 12)}`);
    const run = [...all].sort((a, b) => b.id - a.id)[0];
    if (!run || run.status !== 'completed' || run.conclusion !== 'success') refuse('workflow-not-successful', `${q.path} ${q.event} on ${sha.slice(0, 12)}`);
    const j = await github(deps, `/repos/${P.REPOSITORY}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
    const jobs = j.body.jobs;
    if (!Array.isArray(jobs) || !Number.isSafeInteger(j.body.total_count) || j.body.total_count > jobs.length) refuse('workflow-unreadable', `jobs of ${run.id}`);
    const job = jobs.filter(x => x?.name === q.job && x?.head_sha === sha);
    if (job.length !== 1 || job[0].status !== 'completed' || job[0].conclusion !== 'success') refuse('workflow-job', `${q.job} in ${q.path} on ${sha.slice(0, 12)}`);
    // The job must belong to exactly this run and this attempt of it (a re-run is a new attempt).
    if (job[0].run_id !== run.id || job[0].run_attempt !== run.run_attempt || !Number.isSafeInteger(job[0].id)) refuse('workflow-ambiguous', `${q.job} is not from run ${run.id} attempt ${run.run_attempt}`);
    for (const step of q.steps) {
      const st = (job[0].steps || []).filter(x => x?.name === step);
      if (st.length !== 1 || st[0].status !== 'completed' || st[0].conclusion !== 'success') refuse('workflow-step', `${step} did not run and succeed on ${sha.slice(0, 12)}`);
    }
    evidence.push({ path: q.path, event: q.event, job: q.job, sha, runId: run.id, runAttempt: run.run_attempt, jobId: job[0].id });
  }
  return Object.freeze(evidence);
}
// A merged PR, its founder evidence verified with CI's semantics, and its covered paths mapped
// byte-for-byte into main. `drift` lists deployable paths main changed again since the merge: that
// refuses, unless the caller goes on to prove that named transition PRs cover them (`covered`).
export async function verifiedPr(deps, cache, { pr, expectHead, anchor, main, pinned = [], covered = null }) {
  if (!Number.isSafeInteger(pr) || pr < 1) refuse('pr-number');
  const r = await github(deps, `/repos/${P.REPOSITORY}/pulls/${pr}`); const b = r.body;
  if (b.number !== pr || b.merged !== true || b.base?.ref !== P.MAIN_BRANCH || b.base?.repo?.full_name !== P.REPOSITORY) refuse('pr-not-merged-to-main', String(pr));
  const head = b.head?.sha; const base = b.base?.sha; const merge = b.merge_commit_sha;
  if (![head, base, merge].every(x => H40.test(x || ''))) refuse('pr-unresolved', String(pr));
  if (expectHead && head !== expectHead) refuse('pr-head-mismatch', String(pr));
  cache.forget([EVIDENCE_REF_PREFIX, RENEWAL_REF_PREFIX, MIRROR_TAG_PREFIX].map(prefix => `${prefix}${head}`));
  cache.fetch([`+refs/pull/${pr}/head:refs/canonical/pull/${pr}`, `+${EVIDENCE_REF_PREFIX}${head}:${EVIDENCE_REF_PREFIX}${head}`,
    ...[RENEWAL_REF_PREFIX, MIRROR_TAG_PREFIX].map(x => `+${x}${head}/*:${x}${head}/*`)]);
  if (cache.rev(`refs/canonical/pull/${pr}`) !== head) refuse('pr-head-moved', String(pr));
  if (!cache.rev(base) || !cache.isAncestor(merge, main.commit)) refuse('pr-not-in-main', String(pr));
  const changed = pathsFromNameStatus(cache.nameStatus(base, head));
  if (changed.error) refuse('provenance-diff', changed.error);
  const undetermined = changed.files.filter(f => decisionForPath(f) === 'undetermined');
  if (undetermined.length) refuse('provenance-undetermined-path', String(pr));
  const critical = changed.files.filter(f => decisionForPath(f) === 'critical').sort();
  const blobSha = path => { const x = cache.blob(head, path); if (!x) refuse('provenance-blob', path); return sha256(x); };
  if (!cache.rev(merge)) refuse('pr-merge-unknown', String(pr));
  const tree = cache.tree(head);
  const evidence = acceptedEvidence(cache, { pr, head, tree, base, merge, main: main.commit, criticalPaths: critical, runnerSha256: blobSha(RUNNER_PATH),
    suiteSha256: blobSha(SUITE_PATH), trustAnchor: anchor, now: main.now, withdrawals: withdrawalsOn(cache, main) });
  // Covered paths map into the merge result exactly. Deployable paths (the workspace) and the
  // given `pinned` paths must also be unchanged on main since that merge; later reviewed edits to
  // other paths are not this PR's concern.
  const deployable = f => P.WORKSPACE_PATHS.some(w => f === w || f.startsWith(`${w}/`)) || pinned.includes(f);
  const drift = [];
  for (const f of changed.files) {
    if (cache.blobId(head, f) !== cache.blobId(merge, f)) refuse('pr-mapping', `PR ${pr} ${f}: the merge result is not the reviewed head`);
    if (deployable(f) && cache.blobId(merge, f) !== cache.blobId(main.commit, f)) {
      if (!covered?.has(f) || pinned.includes(f)) refuse('pr-mapping', `PR ${pr} ${f} changed on main after its merge`);
      drift.push(f);
    }
  }
  // The merge is exactly the signed base and head joined: a squash, a rebase or an edited merge refuses.
  problemsOr('pr-merge-identity', mergeProblems(cache.text, { base, head, merge }).map(x => `PR ${pr}: ${x}`));
  return Object.freeze({ pr, head, base, merge, tree, changed: changed.files, critical, drift, evidence, attestationId: evidence.attestationId, evidenceExpiresAt: evidence.expiresAt });
}
export function readPlan(cache, main, planPath) {
  if (typeof planPath !== 'string' || !planPath.startsWith(P.PLAN_DIR) || !/^[A-Za-z0-9._/-]+\.json$/.test(planPath) || planPath.includes('..')) refuse('plan-path');
  const bytes = cache.blob(main.commit, planPath);
  if (!bytes) refuse('plan-not-on-main');
  let plan; try { plan = parseStrictJson(bytes.toString('utf8')); } catch { refuse('plan-json'); }
  exactKeys(plan, ['schema', 'operation', 'function', 'project', 'region', 'sourceEvidence', 'rationale'], 'plan-shape');
  if (plan.schema !== P.PLAN_SCHEMA) refuse('plan-schema');
  const op = P.findOperation(plan.operation);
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
// The one file of the guard's own in the workspace (policy: SDK_SHIM). It is sealed with the
// dependencies, so the predeploy hook verifies it too.
function writeSdkShim(root) {
  const { path, text } = P.SDK_SHIM;
  const file = join(root, ...path.split('/')); mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { flag: 'wx', mode: 0o755 });
  return { path, size: Buffer.byteLength(text), sha256: sha256(Buffer.from(text)), dependency: true };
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
  // Every installed byte against the lockfile's own tarballs, before any dependency code runs.
  const locked = verifyLockedInstall(join(root, P.FUNCTIONS_SOURCE), bytesOf('functions/package-lock.json'), { cacheDir: deps.npmCacheDir });
  problemsOr('dependencies-not-locked', locked.problems);
  const dependencies = { schema: 'parqueen-functions-deploy-dependencies/v1', entries: [...locked.entries.map(e => ({ ...e, path: `${P.FUNCTIONS_SOURCE}/${e.path}`, dependency: true })), writeSdkShim(root)] };
  const dependenciesPath = join(parent, 'dependencies.json');
  writeFileSync(dependenciesPath, stableJson(dependencies), { flag: 'wx' });
  const ws = verifyWorkspace(root, manifest, { dependencies });
  problemsOr('workspace-integrity', ws.problems);
  return Object.freeze({ root, manifest, bytes, manifestPath, manifestSha256: digestOf(manifest), dependencies, dependenciesPath,
    dependenciesSha256: digestOf(dependencies), bytesOf });
}

// The CLI's firebase-functions-hash for the after state (cache/hash.js): source hash, the env in
// the CLI's order (dotenv user env, then FIREBASE_CONFIG and GCLOUD_PROJECT), secrets {name: version}.
export function predictLabel({ sourceHash, userEnv, liveHashedEnv, secretVersions = {} }) {
  const env = { ...userEnv, FIREBASE_CONFIG: liveHashedEnv.FIREBASE_CONFIG, GCLOUD_PROJECT: P.PROJECT.id };
  return sha1([sourceHash, sha1(JSON.stringify(env)), sha1(JSON.stringify(secretVersions))].filter(Boolean).join(''));
}

// A switched-off feature stays off: refused while its setting is supplied to the deploy (even empty),
// or set as a variable or a secret on the live function that reads it, in any region.
async function refuseDisabledSettings(deps, before, userEnv) {
  for (const { key, function: id, feature } of P.DISABLED_SETTINGS) {
    if (Object.hasOwn(userEnv, key)) refuse('disabled-setting', `${key} is in the environment to be deployed: ${feature} stays off`);
    for (const row of before.functions.filter(f => f.id === id)) {
      const live = await deps.live.hashedEnv(row.name);
      if (Object.hasOwn(live, key) || row.runtime.secrets.some(x => x.startsWith(`${key}=`))) {
        refuse('disabled-setting', `${key} is set on the live ${id}: ${feature} stays off`);
      }
    }
  }
}

// ── What would change ─────────────────────────────────────────────────────────────────────────────
// The env the CLI would deploy must already be the env each existing target runs with.
async function liveEnvOf(deps, row, userEnv) {
  const live = await deps.live.hashedEnv(row.name);
  const liveUser = Object.fromEntries(Object.entries(live).filter(([k]) => !CLI_ENV.includes(k)));
  if (envDigest(liveUser) !== envDigest(userEnv) || envDigest(liveUser) !== row.runtime.envSha256) refuse('env-would-change', 'deployed env differs from the dotenv the CLI would deploy');
  if (live.GCLOUD_PROJECT !== P.PROJECT.id || typeof live.FIREBASE_CONFIG !== 'string') refuse('env-cli-vars');
  return live;
}

// Operations A and B: one existing function, from its recorded denied start.
async function assessOperation(op, deps, { before, predecessorReceipt, fleet, ws, toolchain }) {
  // The exact start state of A and B first (its refusals name the operation's own problem), then
  // completeness: every reviewed function and service present in every region, nothing else.
  problemsOr('start-state', beforeProblems(op, before, { predecessorReceipt }));
  problemsOr('inventory-incomplete', inventoryProblems(fleet, before));
  const target = onlyFunction(before, op.function);
  const userEnv = await deps.userEnv(ws.root, toolchain);
  const liveHashedEnv = await liveEnvOf(deps, target, userEnv);
  const predictedHash = predictLabel({ sourceHash: cliSourceHash(ws.manifest, ws.bytes), userEnv, liveHashedEnv });
  if (P.DENIED.hashes.includes(predictedHash) || predictedHash === target.hash) refuse('predicted-hash', 'the artifact would not replace the denied revision');
  return { predictedHash, delta: plannedDelta(op, before, predictedHash), force: false, fleet, targets: { targetName: target.name } };
}

// Release stages: a reviewed list of functions, each updated in place or newly created.
async function assessStage(op, deps, { journal, before, predecessorReceipt, fleet, ws, toolchain, discovered }) {
  // A function this same stage already tried to create (a failed or partial attempt) may exist. The
  // failed attempt still blocks until the new decision names it.
  const failedBefore = journal.attempts().filter(a => a.operation === op.id && NEEDS_DECISION.includes(a.status));
  const retrying = failedBefore.length > 0;
  const priorAttempted = failedBefore.flatMap(a => a.intent.created || []);
  const state = R.targetState(op, before, { priorAttempted });
  problemsOr('start-state', R.beforeProblems(op, before, { predecessorReceipt, state, h: releaseHelpers() }));
  // What an earlier failed attempt did create belongs to the fleet, and to this attempt's receipt.
  const retried = state.present.filter(n => priorAttempted.includes(n));
  const known = R.withFunctions(fleet, retried);
  problemsOr('inventory-incomplete', inventoryProblems(known, before));
  const jobs = await deps.live.schedules();
  problemsOr('schedule-state', R.scheduleProblems(op, jobs, state.present));
  const force = R.needsForce(op, state.present);
  if (force) problemsOr('artifact-cleanup-policy', R.artifactPolicyProblems(await deps.live.artifactRepository()));

  const userEnv = await deps.userEnv(ws.root, toolchain);
  // FIREBASE_CONFIG is one value per project; Operation B's function is always present by now.
  const anchorEnv = await liveEnvOf(deps, onlyFunction(before, P.OPERATIONS.B.function), userEnv);
  const sourceHash = cliSourceHash(ws.manifest, ws.bytes);
  const predictedHashes = {};
  for (const want of op.functions) {
    const row = state.present.includes(want.name) ? onlyFunction(before, want.name) : null;
    const env = row ? await liveEnvOf(deps, row, userEnv) : anchorEnv;
    // The CLI hashes secrets in declaration order, with the live version (a rotated secret makes the
    // after-check fail: the hash is then not the predicted one).
    const declared = discovered.find(d => d.id === want.name).options.secretEnvironmentVariables;
    const secretVersions = Object.fromEntries((Array.isArray(declared) ? declared : []).map(({ key }) => {
      const m = /^[^=]+=[^/]+\/(.+)@([^@]+)$/.exec(row?.runtime.secrets.find(s => s.startsWith(`${key}=`)) || '');
      if (!m) refuse('start-state', `${want.name} has no live version of secret ${key}`);
      return [m[1], m[2]];
    }));
    predictedHashes[want.name] = predictLabel({ sourceHash, userEnv, liveHashedEnv: env, secretVersions });
    // A named target is always redeployed by the CLI. An unchanged label means this exact artifact is
    // already live, which is expected only when a failed attempt of this stage is being retried.
    if (row && predictedHashes[want.name] === row.hash && !retrying) refuse('predicted-hash', `${want.name} already runs this artifact`);
  }
  return {
    predictedHash: null, delta: R.plannedDelta(op, before, predictedHashes, { force }), force, fleet: known,
    targets: { targetNames: op.functions.map(f => `projects/${P.PROJECT.id}/locations/${P.REGION}/functions/${f.name}`),
      predictedHashes, created: [...state.create, ...retried], jobs, envSha256: envDigest(userEnv) },
  };
}

// The journal for this run: the local one, or the one the protected runner shares (FD-G2).
const journalFor = deps => (deps.openJournal || openJournal)(join(deps.stateDir, `journal-${deps.environment}`), { environment: deps.environment });

// The current workflow evidence of every head. A transition ran the same suites as a plan PR.
async function requiredWorkflowEvidence(deps, { source, plan, transitions }) {
  const out = { source: await requireWorkflows(deps, source.head, P.REQUIRED_WORKFLOWS.source), plan: await requireWorkflows(deps, plan.head, P.REQUIRED_WORKFLOWS.plan) };
  for (const t of transitions) out[`transition-${t.pr}`] = await requireWorkflows(deps, t.head, P.REQUIRED_WORKFLOWS.plan);
  return Object.freeze(out);
}

// ── Prepare: everything both modes share, read-only ───────────────────────────────────────────────
export async function prepare(given, deps) {
  const input = { transitionPrs: [], ...given };
  exactKeys(input, ['operation', 'plan', 'planPr', 'transitionPrs', 'deviceProof'], 'input-shape');
  if (!Array.isArray(input.transitionPrs) || input.transitionPrs.length > P.LIMITS.maxTransitions) refuse('transition-list');
  const op = P.operation(input.operation);
  problemsOr('ambient-environment', P.ambientProblems(deps.env, { hosted: deps.hosted === true, credentialsFile: deps.credentialsFile }).map(k => `${k} is set`));
  const toolchain = await deps.toolchain();
  mkdirSync(join(deps.stateDir, 'workspaces'), { recursive: true });
  const cache = cacheGit(deps);
  const main = await trustedMain(deps, cache);
  const controller = verifyController(deps, cache, main);
  problemsOr('main-rules', await mainRuleProblems(deps));
  problemsOr('mirror-rules', await mirrorProblems(deps));
  problemsOr('trust-history', trustFileProblems(cache.text, main.commit));
  const anchor = anchorFor(deps, cache, main);
  const deployAnchor = deployAnchorFor(deps, cache, main, anchor);
  const fleet = readFleet(cache, main);
  const plan = readPlan(cache, main, input.plan);
  if (plan.plan.operation !== op.id) refuse('plan-operation', 'plan is for another operation');
  const verified = await verifiedEvidence(deps, cache, { planPr: input.planPr, planPath: plan.path, source: plan.plan.sourceEvidence, transitionPrs: input.transitionPrs, anchor, main });
  const { plan: planPr, source, transitions } = verified;
  if (!planPr.changed.includes(plan.path)) refuse('plan-pr', 'the plan PR did not add or change this plan');
  if (cache.tree(source.head, P.FUNCTIONS_SOURCE) !== cache.tree(main.commit, P.FUNCTIONS_SOURCE)) refuse('source-tree', 'functions on main differ from the reviewed source');
  problemsOr('workspace-config', workspaceConfigProblems(path => cache.blob(main.commit, path)));
  coverWorkspace(cache.text, { source, main: main.commit, plan: planPr, transitions });
  const evidence = evidenceSet(verified);
  const workflowEvidence = await requiredWorkflowEvidence(deps, verified);

  const ws = await buildWorkspace(deps, cache, main, toolchain);
  const discovered = await deps.discover(ws.root, toolchain);
  if (!Array.isArray(discovered) || !discovered.length) refuse('discovery-output');
  let only;
  if (op.release) {
    problemsOr('target-ambiguous', R.selectorProblems(op, discovered));
    only = R.selectorOf(op);
    problemsOr('declared-runtime', R.declaredProblems(op, discovered));
  } else {
    only = selectorFor(op, discovered);
    problemsOr('declared-runtime', declaredProblems(op, discovered.find(d => d.id === op.function)));
    problemsOr('source-invariant', sourceInvariantProblems(op, ws.bytesOf('functions/index.js').toString('utf8')));
  }
  problemsOr('required-tests', requiredTestProblems(op, ws.manifest));
  const guarded = waitlistDecide({ project: P.PROJECT.id, only, source: ws.root });
  if (!guarded.ok) refuse('waitlist-guard', guarded.message);

  const journal = journalFor(deps);
  assertNoRollback(evidence.rows, journal.attempts());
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
  await refuseDisabledSettings(deps, before, await deps.userEnv(ws.root, toolchain));
  const assess = op.release ? assessStage : assessOperation;
  const change = await assess(op, deps, { journal, before, predecessorReceipt, fleet: R.effectiveFleet(fleet, journal.attempts()), ws, toolchain, discovered });

  let deviceProof = null;
  if (op.requiresDeviceProof && input.deviceProof != null) deviceProof = verifyDeviceProof(input.deviceProof, { anchor: deployAnchor, environment: deps.environment, now: main.now });
  if (!op.requiresDeviceProof && input.deviceProof != null) refuse('device-proof-unexpected', `Operation ${op.id} takes no device proof`);
  const { delta, predictedHash } = change;
  const expected = Object.freeze({
    operation: op.id,
    controller: { sha256: controller.sha256 },
    main: { commit: main.commit, tree: main.tree },
    plan: { path: plan.path, blob: plan.blob, pr: planPr.pr },
    sourceEvidence: { pr: source.pr, head: source.head },
    evidence: { sha256: evidence.sha256 },
    artifact: { manifestSha256: ws.manifestSha256, dependenciesSha256: ws.dependenciesSha256 },
    inventory: { beforeSha256 },
    delta: { sha256: digestOf(delta) },
    prerequisites: {
      deviceProofSha256: deviceProof ? deviceProof.sha256 : null,
      predecessorReceiptSha256: predecessorReceipt ? digestOf(predecessorReceipt) : null,
    },
  });
  const args = ['deploy', '--project', P.PROJECT.id, '--only', only, '--non-interactive'];
  // Only for a stage that creates a retried event function: see needsForce in the release module.
  if (change.force) args.push('--force');
  if (deps.environment === 'simulation') args.push(P.SIMULATION_ONLY_ARG);
  return Object.freeze({ op, toolchain, cache, main, controller, anchor, deployAnchor, fleet: change.fleet, plan, planPr, source, transitions, evidence, ws, only, journal, before, beforeSha256,
    predictedHash, change, delta, expected, deviceProof, deviceProofText: input.deviceProof, predecessorReceipt, workflowEvidence, args: Object.freeze(args) });
}

export async function inspect(input, deps) {
  const c = await prepare(input, deps);
  const pending = [...recoveryProblemsFor(deps, c.anchor)];
  if (c.op.requiresDeviceProof && !c.deviceProof) pending.push('a founder-signed physical iPhone App Check device proof (parqueen-founder-device-proof/v1)');
  if (deps.environment === 'production' && !P.PRODUCTION_EXECUTION_ENABLED) pending.push(...P.PRODUCTION_EXECUTION_BLOCKERS);
  return {
    mode: 'inspect', environment: deps.environment, operation: c.op.id, selector: c.only, args: c.args,
    main: c.main.commit, evidence: c.evidence.rows, delta: c.delta, expected: c.expected, predictedHash: c.predictedHash,
    blocking: c.journal.blocking().map(a => `${a.id} ${a.status}`), pending,
    // The unsigned decision body: the founder fills decisionId, times and the HOLD exception and
    // signs it with the deploy key (functions-deploy-sign.mjs). This runner never signs.
    decisionTemplate: decisionTemplate(c.expected, { environment: deps.environment, decisionId: '<uuid v4>', issuedAt: '<ISO time>', expiresAt: '<ISO time, at most 2 h later>',
      holdException: { id: 'HOLD-EX-<ID>', operation: c.op.id, function: c.op.function, statement: '<explicit backend HOLD exception naming the function>', expiresAt: '<ISO time>' } }),
  };
}

// ── Dispatch timeline (Stage 5, S4-02) ─────────────────────────────────────────────────────────────
// Elapsed time from the start of the dispatch phase, measured BEFORE the first trusted-time request
// so that everything after GitHub sampled its Date (the request itself, the canonical fetch, every
// later check, journal writes) is charged. Both clocks are sampled every time: a reading that is not
// finite, that goes backwards from any earlier reading, or where the monotonic and wall clocks
// disagree by more than LIMITS.clockAgreementMs is untrustworthy, and every caller refuses on it.
// The charge is the larger of the two elapsed values. A protected time source for production is
// FD-G3: here both clocks are the runner host's.
function dispatchTimeline(monotonic, clock) {
  if (typeof monotonic !== 'function' || typeof clock !== 'function') refuse('clock-uncertain', 'no clocks for dispatch');
  const t0 = monotonic(); const w0 = clock();
  if (!Number.isFinite(t0) || !Number.isFinite(w0)) refuse('clock-uncertain', 'no usable clock at the start of dispatch');
  let lastM = t0; let lastW = w0;
  return Object.freeze({
    sample() {
      const m = monotonic(); const w = clock();
      if (!Number.isFinite(m) || !Number.isFinite(w)) return { error: 'a clock reading is not a finite number' };
      if (m < lastM || w < lastW) return { error: 'a clock went backwards' };
      lastM = m; lastW = w;
      const dm = m - t0; const dw = w - w0;
      if (Math.abs(dm - dw) > P.LIMITS.clockAgreementMs) return { error: 'the monotonic and wall clocks disagree' };
      return { spent: Math.max(dm, dw) };
    },
  });
}

// ── Controlled launch: one-time session the predeploy hook must consume ────────────────────────────
// Not exported. The launch capability comes only from simulation deps; the disabled build has no
// production launcher to pass here.
//
// The predeploy hook is the write boundary: the pinned CLI runs it before any step that can write
// (only permission reads precede it), and it lets the deploy continue only on a 204 from this
// server. The gate is the final boundary this runner enforces (S4-02):
//   1. the dispatch timeline is sampled; an untrustworthy reading or a spent budget refuses (403);
//   2. the consumption attempt is counted, then recorded in the journal (onConsume); a failed
//      append refuses;
//   3. the timeline is sampled AGAIN, charging the append; if the budget is now spent the gate
//      refuses, and the written record keeps the attempt fenced as "the gate may have opened";
//   4. only then 204.
// The budget is strict: a reading equal to it is spent. The server closes before this function
// returns, so the result (gateClosed, consumeAttempts, admissions) is the durable statement of what
// the gate did, and the exit record carries it (S4-01).
async function runControlled({ binding, args, cwd, env, timeoutMs, timeline, budget, onConsume }, launch) {
  exactKeys(binding, BINDING_KEYS, 'binding-shape');
  if (!timeline || typeof timeline.sample !== 'function' || typeof onConsume !== 'function' || !Number.isFinite(budget)) refuse('dispatch-boundary');
  const nonce = randomBytes(32).toString('hex');
  const expires = Date.now() + timeoutMs;
  let consumed = false; let refusedLate = false; let busy = false; let consumeAttempts = 0; let admissions = 0;
  const inBudget = () => { const r = timeline.sample(); return !r.error && r.spent < budget; };
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/consume' && req.headers.authorization === `Bearer ${nonce}`
      && req.headers['x-parqueen-binding'] === digestOf(binding) && !consumed && !busy && Date.now() < expires) {
      busy = true;
      if (!inBudget()) { refusedLate = true; res.writeHead(403).end(); return; }
      consumeAttempts++;
      try { onConsume(); } catch { res.writeHead(403).end(); return; }
      if (!inBudget()) { refusedLate = true; res.writeHead(403).end(); return; }
      consumed = true; admissions++; res.writeHead(204).end();
    } else res.writeHead(403).end();
  });
  let result;
  try {
    let listening = true;
    try { await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); }); } catch { listening = false; }
    if (!listening) result = { code: null, signal: null, timedOut: false, error: 'gate-listen', exited: false };
    else {
      const childEnvironment = { ...env, [SESSION_ENV]: JSON.stringify({ nonce, port: server.address().port, expires, binding }) };
      let out;
      try { out = await launch([...args], { cwd, env: childEnvironment, timeoutMs }); } catch (e) { out = { code: null, signal: null, timedOut: false, error: String(e?.code || 'launch-error') }; }
      result = { code: out?.code ?? null, signal: out?.signal ?? null, timedOut: out?.timedOut === true, error: out?.error ?? null,
        exited: !out?.error && !out?.timedOut && out?.code !== null && out?.code !== undefined };
    }
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise(ok => server.close(ok));
  }
  // Reached only once the server is closed: nothing can open the gate after this point.
  return { ...result, gateClosed: true, consumeAttempts, admissions, hookConsumed: consumed, consumeRefusedLate: refusedLate };
}

// Child environment for anything that runs dependency or CLI code: the allowlist, with every
// per-user location (where CLI logins and application-default credentials live) pointed at an
// empty runner-owned directory. Code that runs here finds no stored credential at the usual paths.
export function isolatedEnv(env, nodeDir, home, extra = {}) {
  mkdirSync(home, { recursive: true });
  const base = childEnv(env, nodeDir);
  for (const k of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'HOMEPATH']) base[k] = home;
  if (process.platform === 'win32') base.HOMEDRIVE = home.slice(0, 2);
  return { ...base, ...extra };
}

// Which build made the image that serves. The serving revision's digest is always recorded; when the
// build record lists its images, the serving one must be among them.
function buildToImage(snapshot, target, link) {
  const revision = target.runtime.revision;
  const serving = svcOf(snapshot, target)?.revisions.find(r => r.name.endsWith(`/revisions/${revision}`));
  const reported = link.buildImages || [];
  const problems = [];
  if (!serving) problems.push(`no serving revision ${revision} to tie the build to`);
  else if (reported.length && !reported.includes(serving.imageDigest)) problems.push(`the serving image of ${revision} is not one the build produced`);
  return { problems, record: { buildId: link.buildId ?? null, sourceGeneration: link.sourceGeneration ?? null, revision,
    imageDigest: serving?.imageDigest ?? null, buildImage: reported.length ? (serving && reported.includes(serving.imageDigest) ? 'matches' : 'mismatch') : 'not-reported' } };
}

// ── Outcome: after-read, operations, transition check, artifact linkage ────────────────────────────
// `launch` says what is KNOWN about the launch: launched (a launch record exists), sessionConsumed
// (the journal holds a `session-consumed` record: the predeploy gate may have opened), exitRecord (the
// exit record, written only after the gate's server closed; it states gateClosed, consumeAttempts and
// admissions), exited, code, hookConsumed. Nothing is assumed from silence or from a missing record.
//
// S4-01 (Stage 5). Invariant R1: a launched attempt stays unresolved unless trustworthy affirmative
// evidence establishes its terminal outcome. Missing, truncated, unavailable, contradictory or
// delayed evidence never establishes that nothing was deployed. It ends only with:
//   - a correlated outcome: production changed (verified or failed by the checks below), or a
//     finished operation on the target with production unchanged (failed); or
//   - positive no-submission proof: an exit record that states the gate CLOSED having seen ZERO
//     consumption attempts and admitted nothing, no `session-consumed` record, production unchanged
//     and no operation that could be ours.
// A launch with no exit record (a crash, a lost or quarantined record, an interrupted write) never
// qualifies, with or without --process-gone: the process being gone says nothing about whether the
// gate admitted the CLI before it died. Such an attempt stays unresolved and blocking; disposing of
// an attempt that never surfaces needs the founder procedure of FD-G2. The no-submission proof itself
// rests on the pinned CLI running the sealed predeploy hook before any write: that is the FD-G3
// boundary for the reviewed launcher, not something a local journal can establish.
//
// S6-R1 (Stage 6). An attempt with NO launch record is not known never to have launched: its launch
// and session-consumed records may be the ones that were lost. Only `reconcile` can arrive here that
// way, and it reaches no terminal status from it, whatever production shows: the attempt stays
// unresolved and blocking (FD-G2 disposition). The affirmative proof that nothing launched is the
// terminal record `execute` itself writes when it refuses before the launch, while it still owns the
// attempt; the journal rejects a no-launch `not-applied` from anyone else.
// What the Cloud Functions operations say about one attempt. An operation whose target or time is
// unknown could be this attempt's: it is ambiguous, never ignored.
function operationsFor(intent, listed) {
  const since = Date.parse(intent.at) - P.LIMITS.clockSkewMs;
  const targetNames = intent.targetNames || [intent.targetName];
  const created = o => Date.parse(o.createTime);
  const timeKnown = o => Number.isFinite(created(o));
  const targetUnknown = o => o.target === null || o.target === undefined;
  const mayBeOurs = o => targetUnknown(o) || targetNames.includes(o.target);
  const ambiguous = listed.filter(o => mayBeOurs(o) && (!timeKnown(o) || (targetUnknown(o) && created(o) >= since)));
  const ops = listed.filter(o => targetNames.includes(o.target) && timeKnown(o) && created(o) >= since);
  return { ops, ambiguous, pending: ops.filter(o => !o.done) };
}
// Positive proof that nothing was submitted: an exit record stating the gate closed unopened.
const gateStayedClosed = (launch) => {
  const ex = launch.exitRecord;
  return !launch.sessionConsumed && !launch.hookConsumed && ex?.gateClosed === true && ex.hookConsumed === false && ex.admissions === 0 && ex.consumeAttempts === 0;
};
async function outcome(deps, journal, attemptId, token, intent, launch, { resolvedBy = null } = {}) {
  const op = P.operation(intent.operation);
  const unresolved = (stage, body, reason) => { journal.append(attemptId, stage, body, token); return { status: 'unresolved', attemptId, reason }; };
  let after, listed; let jobsAfter = null;
  try {
    after = await deps.live.stableSnapshot(); listed = await deps.live.operations(P.REGION);
    if (op.release) jobsAfter = await deps.live.schedules();
  } catch (e) {
    return unresolved('after-unavailable', { reason: String(e.code || e.message) }, 'after-state or operations unavailable: run reconcile');
  }
  const { ops, ambiguous, pending } = operationsFor(intent, listed);
  if (pending.length) return unresolved('pending-operation', { operations: pending.map(o => o.name) }, 'a Cloud Functions operation on the target is still running: run reconcile later');
  if (ambiguous.length) return unresolved('ambiguous-operation', { operations: ambiguous.map(o => o.name) }, 'an operation without a target or time could be this attempt: run reconcile when the provider names it');
  const r = { after, ops };

  if (!launch.launched) {
    const seen = [];
    if (r.after.sha256 !== intent.beforeSha256) seen.push('production changed since the intent, but no launch record ties the change to this attempt');
    if (r.ops.length) seen.push(`${r.ops.length} Cloud Functions operation(s) ran on ${op.function}, but no launch record ties them to this attempt`);
    const why = 'no launch record, and a missing record is no proof that nothing launched: the attempt stays unresolved; disposing of it needs FD-G2';
    if (!seen.length) return unresolved('after-unchanged', { afterSha256: r.after.sha256, launchRecord: false }, why);
    return unresolved('observation', { afterSha256: r.after.sha256, problems: seen, receiptSha256: null, launchRecord: false }, `${why} (${seen.join('; ')})`);
  }
  if (r.after.sha256 === intent.beforeSha256) {
    if (r.ops.length) {
      // A write was attempted on the target and production shows no change: never "not applied".
      journal.observe(attemptId, { afterSha256: r.after.sha256, problems: [`${r.ops.length} Cloud Functions operation(s) ran on ${op.function} but production is unchanged`],
        receiptSha256: null, operations: r.ops.map(o => ({ name: o.name, done: o.done, errorCode: o.errorCode })) }, token);
      journal.finish(attemptId, 'failed', { problems: ['a cloud operation ran without a verifiable result'], afterSha256: r.after.sha256 }, token, { resolvedBy });
      return { status: 'failed', attemptId, problems: ['a cloud operation ran without a verifiable result'] };
    }
    const ex = launch.exitRecord;
    if (launch.sessionConsumed || launch.hookConsumed || (ex && (ex.hookConsumed !== false || ex.admissions !== 0 || ex.consumeAttempts !== 0))) {
      return unresolved('after-unchanged', { afterSha256: r.after.sha256, sessionConsumed: true },
        'the predeploy gate may have opened and no result is visible: a submission may still surface; run reconcile, never relaunch');
    }
    if (!ex || ex.gateClosed !== true) {
      return unresolved('after-unchanged', { afterSha256: r.after.sha256, sessionConsumed: null, gateClosure: 'unproven' },
        'no exit record proves that the gate closed without admitting the CLI (a crash, or a lost record, is no proof): the attempt stays unresolved; disposing of it needs FD-G2');
    }
    journal.append(attemptId, 'no-write', { evidence: { sessionConsumed: false, sessionClosed: 'exit-recorded', gateClosed: true, consumeAttempts: 0, admissions: 0,
      consumeRefusedLate: ex.consumeRefusedLate === true, afterSha256: r.after.sha256, operationsOnTarget: 0, ambiguousOperations: 0 } }, token);
    journal.finish(attemptId, 'not-applied', { cliExit: launch.code ?? null, hookConsumed: false, afterSha256: r.after.sha256 }, token, { resolvedBy });
    return { status: 'not-applied', attemptId, launched: true };
  }

  const problems = op.release
    ? [...R.afterProblems(op, intent.before, after.snapshot, { predictedHashes: intent.predictedHashes, envSha256: intent.envSha256,
      jobsBefore: intent.jobs, jobsAfter, h: releaseHelpers() }), ...inventoryProblems(R.withFunctions(intent.fleet, intent.created), after.snapshot)]
    : [...afterProblems(op, intent.before, after.snapshot, { predictedHash: intent.predictedHash }), ...inventoryProblems(intent.fleet, after.snapshot)];
  if (!launch.exited || launch.code !== 0) problems.push(`firebase CLI did not exit 0 (${launch.timedOut ? 'timed out' : launch.signal || launch.error || launch.code})`);
  if (!launch.hookConsumed || !launch.sessionConsumed) problems.push('the predeploy session was not consumed');
  for (const o of r.ops) if (o.errorCode !== null) problems.push(`operation ${o.name.split('/').pop()} ended with error ${o.errorCode}`);
  let link = null;
  try {
    const links = [];
    for (const id of op.release ? op.functions.map(f => f.name) : [op.function]) {
      const target = onlyFunction(after.snapshot, id);
      const l = await deps.live.linkage(target);
      const cmp = compareUpload(readZip(l.upload), expectedUpload(intent.manifest));
      problems.push(...cmp.problems);
      const made = buildToImage(after.snapshot, target, l);
      problems.push(...made.problems);
      links.push({ ...(op.release ? { function: id } : {}), buildStatus: l.buildStatus, uploadSha256: sha256(l.upload), uploadMatchesManifest: cmp.ok, ...made.record });
    }
    link = op.release ? links : links[0];
  } catch (e) { problems.push(`artifact linkage: ${e.code || e.message}`); }
  if (problems.length) {
    journal.observe(attemptId, { afterSha256: after.sha256, problems, receiptSha256: null }, token);
    journal.finish(attemptId, 'failed', { problems, afterSha256: after.sha256, linkage: link }, token, { resolvedBy });
    return { status: 'failed', attemptId, problems, afterSha256: after.sha256, linkage: link };
  }
  const rowsOf = (id) => { const target = onlyFunction(after.snapshot, id); return { target, service: svcOf(after.snapshot, target) }; };
  const receipt = {
    schema: RECEIPT_SCHEMA, environment: deps.environment, operation: op.id, attemptId, decisionId: intent.decisionId,
    decisionSha256: intent.decisionSha256, main: intent.expected.main, plan: intent.expected.plan, manifestSha256: intent.expected.artifact.manifestSha256,
    dependenciesSha256: intent.expected.artifact.dependenciesSha256, evidenceSha256: intent.expected.evidence.sha256, fleetSha256: intent.fleet.sha256,
    beforeSha256: intent.beforeSha256, afterSha256: after.sha256, linkage: link, principalSha256: intent.principalSha256,
    ...(op.release
      ? { created: intent.created, after: { targets: op.functions.map(f => rowsOf(f.name)) } }
      : { after: rowsOf(op.function) }),
  };
  journal.observe(attemptId, { afterSha256: after.sha256, problems: [], receiptSha256: digestOf(receipt) }, token);
  journal.finish(attemptId, 'verified', { receipt }, token, { resolvedBy });
  return { status: 'verified', attemptId, receipt };
}

// The LATEST attempt of the predecessor operation must be verified and must be the receipt the
// decision bound. Called under the journal lock.
function predecessorUnderLock(op, attempts, expectedDigest) {
  const mine = attempts.filter(x => x.operation === op.predecessor);
  const latest = mine[mine.length - 1];
  if (!latest) refuse('predecessor-missing', `no Operation ${op.predecessor} attempt`);
  if (latest.status !== 'verified') refuse('predecessor-missing', `the latest Operation ${op.predecessor} attempt ${latest.id} is ${latest.status}`);
  if (digestOf(latest.terminal.receipt) !== expectedDigest) refuse('predecessor-changed', `the latest Operation ${op.predecessor} receipt is not the one the decision bound`);
}

// Production needs a standby provenance key before it relies on this evidence (IR-A4).
const recoveryProblemsFor = (deps, anchor) => (deps.environment === 'production' || deps.requireRecovery === true ? recoveryProblems(anchor) : []);

// ── Execute ───────────────────────────────────────────────────────────────────────────────────────
export async function execute(input, deps) {
  exactKeys({ transitionPrs: [], ...input }, ['operation', 'plan', 'planPr', 'transitionPrs', 'deviceProof', 'decision'], 'input-shape');
  // Production stops here while disabled, before any file, credential, network or journal access.
  if (deps?.environment === 'production' && !P.PRODUCTION_EXECUTION_ENABLED) refuse('production-execution-disabled', P.PRODUCTION_EXECUTION_BLOCKERS.join('; '));
  if (!['simulation', 'production'].includes(deps?.environment)) refuse('environment', 'unknown environment');
  // Production launches only with the journal every run shares, never a machine-local one.
  if (deps.environment === 'production' && typeof deps.openJournal !== 'function') refuse('journal-local-only', 'production execute runs only on the protected runner');
  if (typeof deps.launch !== 'function' || typeof deps.monotonic !== 'function') refuse('simulation-transport');
  // Named in the intent, so that a later disposition can ask GitHub whether that run is over.
  if (deps.environment === 'production' && !namesRun(deps.runner)) refuse('runner-unidentified', 'the workflow run id and attempt are unknown');
  const earlyJournal = journalFor(deps);
  const unresolved = earlyJournal.blocking().filter(a => a.status === 'unresolved');
  if (unresolved.length) refuse('journal-unresolved', `${unresolved.map(a => a.id).join(', ')}: run reconcile first`);
  const op = P.operation(input.operation);
  if (op.requiresDeviceProof && input.deviceProof == null) refuse('device-proof-missing', `Operation ${op.id} needs the physical iPhone App Check proof`);
  const { decision: decisionText, ...prepInput } = input;
  const c = await prepare(prepInput, deps);
  problemsOr('recovery-not-ready', recoveryProblemsFor(deps, c.anchor));
  const decision = verifyDecision(decisionText, { anchor: c.deployAnchor, environment: deps.environment, now: c.main.now, expected: c.expected });
  for (const id of decision.resolves) if (!NEEDS_DECISION.includes(c.journal.status(id).status)) refuse('decision-resolves', `${id} is not a failed or abandoned attempt`);

  const intent = {
    decisionSha256: decision.sha256, holdExceptionId: decision.holdException.id, expected: c.expected, predictedHash: c.predictedHash,
    evidence: c.evidence.rows, before: c.before, beforeSha256: c.beforeSha256, manifest: c.ws.manifest, fleet: c.fleet, ...c.change.targets,
    principalSha256: deps.principalSha256, args: c.args, runner: deps.runner ?? null,
  };
  const { attemptId, token } = c.journal.reserve({ decisionId: decision.decisionId, operation: op.id, resolves: decision.resolves, intent,
    underLock: ({ attempts }) => { assertNoRollback(c.evidence.rows, attempts); if (op.predecessor) predecessorUnderLock(op, attempts, c.expected.prerequisites.predecessorReceiptSha256); } });
  const binding = {
    environment: deps.environment, project: P.PROJECT.id, root: c.ws.root, source: join(c.ws.root, P.FUNCTIONS_SOURCE), manifestPath: c.ws.manifestPath,
    manifestSha256: c.ws.manifestSha256, dependenciesPath: c.ws.dependenciesPath, dependenciesSha256: c.ws.dependenciesSha256, argsSha256: digestOf(c.args), attemptId,
  };
  let timeline; let budget;
  try {
    // The final bounded dispatch phase, inside the reservation (Stage 5: S4-02 and S4-03).
    // Invariant T1: no dispatch and no gate admission after any mandatory deadline (decision, HOLD
    // exception, device proof, both founder evidences) less the dispatch margin. Elapsed time is
    // charged from BEFORE the trusted-time request, through every slow step, to the gate itself.
    // Invariant W1: the workflow evidence that authorized the attempt must still be the current
    // evidence, re-read as the LAST remote check before launch, and identical (run, attempt, job) to
    // what preparation verified; a newer run of any outcome supersedes it.
    timeline = dispatchTimeline(deps.monotonic, deps.clock);
    const start = await trustedMain(deps, c.cache);
    if (start.commit !== c.main.commit || start.tree !== c.main.tree) refuse('main-moved');
    if (!(start.now >= c.main.now)) refuse('clock-uncertain', 'trusted time went backwards since preparation');
    problemsOr('main-rules', await mainRuleProblems(deps));
    if (start.now >= Date.parse(decision.expiresAt) || start.now >= Date.parse(decision.holdException.expiresAt)) refuse('authority-expired');
    let proof = null;
    if (op.requiresDeviceProof) {
      proof = verifyDeviceProof(c.deviceProofText, { anchor: c.deployAnchor, environment: deps.environment, now: start.now });
      if (proof.sha256 !== c.expected.prerequisites.deviceProofSha256) refuse('device-proof-changed');
    }
    problemsOr('mirror-rules', await mirrorProblems(deps));
    // Invariant E1 (IR-A2): the evidence read again now is exactly the set the decision signed. A newer
    // renewal is no exception: it needs a new inspection and a new decision.
    const again = await verifiedEvidence(deps, c.cache, { planPr: c.planPr.pr, planPath: c.plan.path, source: { pr: c.source.pr, head: c.source.head },
      transitionPrs: c.transitions.map(x => x.pr), anchor: c.anchor, main: start });
    if (evidenceSet(again).sha256 !== c.expected.evidence.sha256) refuse('evidence-changed', 'the accepted evidence is no longer the evidence the decision bound');
    await deps.toolchain({ recheck: true });
    const now = await deps.live.stableSnapshot();
    if (now.sha256 !== c.beforeSha256) refuse('inventory-moved', 'production changed after the decision was bound');
    if (op.release) {
      if (digestOf(await deps.live.schedules()) !== digestOf(c.change.targets.jobs)) refuse('inventory-moved', 'scheduler jobs changed after the decision was bound');
      if (c.change.force) problemsOr('artifact-cleanup-policy', R.artifactPolicyProblems(await deps.live.artifactRepository()));
    }
    problemsOr('workspace-integrity', verifyWorkspace(c.ws.root, c.ws.manifest, { dependencies: c.ws.dependencies }).problems);
    // A second trusted read after the slow work: main unchanged, and GitHub's clock consistent with
    // the local elapsed time (never behind the first read, never ahead of what the clocks measured).
    const last = await trustedMain(deps, c.cache);
    if (last.commit !== c.main.commit || last.tree !== c.main.tree) refuse('main-moved');
    if (!(last.now >= start.now)) refuse('clock-uncertain', 'trusted time went backwards during dispatch');
    const mid = timeline.sample();
    if (mid.error) refuse('clock-uncertain', mid.error);
    if (last.now > start.now + P.LIMITS.trustedDateResolutionMs + mid.spent + P.LIMITS.clockAgreementMs) refuse('clock-uncertain', 'GitHub time ran ahead of the local clocks');
    // S4-03: the latest required workflow results, as the last remote check before launch.
    const current = await requiredWorkflowEvidence(deps, { source: c.source, plan: c.planPr, transitions: c.transitions });
    if (digestOf(current) !== digestOf(c.workflowEvidence)) refuse('workflow-superseded', 'the required workflow evidence changed after preparation');
    const deadlines = [
      ['decision', Date.parse(decision.expiresAt)], ['hold-exception', Date.parse(decision.holdException.expiresAt)],
      ['plan-evidence', again.plan.evidenceExpiresAt], ['source-evidence', again.source.evidenceExpiresAt],
      ...again.transitions.map(x => [`transition-${x.pr}-evidence`, x.evidenceExpiresAt]),
    ];
    if (proof) deadlines.push(['device-proof', Math.min(Date.parse(proof.expiresAt), Date.parse(proof.observedAt) + P.LIMITS.deviceProofMaxAgeMs)]);
    for (const [name, at] of deadlines) if (!Number.isFinite(at)) refuse('clock-uncertain', `${name} has no readable deadline`);
    const [firstName, firstAt] = [...deadlines].sort((a, b) => a[1] - b[1])[0];
    // Charged from the latest instant GitHub's first Date could stand for.
    budget = firstAt - P.LIMITS.dispatchMarginMs - (start.now + P.LIMITS.trustedDateResolutionMs);
    const handoff = timeline.sample();
    if (handoff.error) refuse('clock-uncertain', handoff.error);
    if (handoff.spent >= budget) refuse('deadline-at-dispatch', `${firstName} does not stay valid through the launch`);
  } catch (e) {
    c.journal.finish(attemptId, 'not-applied', { reason: String(e.code || e.message), launched: false }, token);
    throw e;
  }
  c.journal.append(attemptId, 'launch', { argsSha256: binding.argsSha256 }, token);
  const launched = await runControlled({ binding, args: c.args, cwd: c.ws.root,
    env: isolatedEnv(deps.env, c.toolchain.nodeDir, join(deps.stateDir, 'isolated-home')), timeoutMs: P.LIMITS.launchTimeoutMs,
    timeline, budget, onConsume: () => c.journal.append(attemptId, 'session-consumed', { argsSha256: binding.argsSha256 }, token) }, deps.launch);
  const exitRecord = c.journal.append(attemptId, 'exit', launched, token);
  const recs = c.journal.records(attemptId);
  return outcome(deps, c.journal, attemptId, token, recs[0], { ...launched, launched: true, exitRecord,
    sessionConsumed: recs.some(r => r.stage === 'session-consumed') });
}

// ── Reconcile, status, revoke ────────────────────────────────────────────────────────────────────
export async function reconcile(input, deps) {
  exactKeys(input, ['attempt', 'processGone'], 'input-shape');
  const journal = journalFor(deps);
  const lock = journal.currentLock();
  // A lock whose attempt never wrote its intent launched nothing: clear it, nothing else.
  if (lock && lock.attemptId === input.attempt && !journal.attempts().some(a => a.id === input.attempt)) {
    journal.breakStaleLock(input.attempt);
    return { status: 'lock-cleared', attemptId: input.attempt };
  }
  const st = journal.status(input.attempt);
  if (st.terminal) {
    if (lock && lock.attemptId === input.attempt) journal.breakStaleLock(input.attempt);
    return { status: st.status, attemptId: st.id, already: true };
  }
  const recs = journal.records(input.attempt);
  const intent = recs[0];
  const launchRec = recs.find(r => r.stage === 'launch'); const exitRec = recs.find(r => r.stage === 'exit');
  if (launchRec && !exitRec && input.processGone !== true) {
    refuse('reconcile-process-unknown', 'confirm that the runner and every firebase process of this attempt are gone, then pass --process-gone');
  }
  const token = journal.tokenOf(input.attempt);
  journal.append(input.attempt, 'reconcile', { processGone: input.processGone === true }, token);
  // Reconcile never synthesizes an exit and never treats time or silence as proof: it re-runs the
  // same outcome rules on what the journal and production show now.
  // A missing exit record is never replaced by --process-gone: only the exit record states what the
  // gate did (S4-01, Stage 5).
  return outcome(deps, journal, input.attempt, token, intent, launchFrom(recs, input.processGone === true), { resolvedBy: 'reconcile' });
}
// What the journal says about an attempt's launch.
function launchFrom(recs, processGone) {
  const launchRec = recs.find(r => r.stage === 'launch'); const exitRec = recs.find(r => r.stage === 'exit');
  return {
    launched: Boolean(launchRec), exited: Boolean(exitRec?.exited), processGone, exitRecord: exitRec || null,
    code: exitRec ? exitRec.code : null, hookConsumed: exitRec ? exitRec.hookConsumed === true : false,
    sessionConsumed: recs.some(r => r.stage === 'session-consumed'),
    timedOut: exitRec?.timedOut === true, signal: exitRec?.signal ?? null, error: exitRec?.error ?? (exitRec ? null : 'no exit record'),
  };
}

const positive = n => Number.isSafeInteger(n) && n > 0;
const namesRun = runner => positive(runner?.runId) && positive(runner?.runAttempt);
// Waiting says nothing about whether the process that launched an attempt is gone. A completed
// workflow run does: a GitHub-hosted runner is discarded when its job ends.
async function endedRun(deps, runner) {
  if (!namesRun(runner)) refuse('disposition-runner-unproven', 'the intent does not name the workflow run that executed the attempt');
  const { runId, runAttempt } = runner;
  const { body: run } = await github(deps, `/repos/${P.REPOSITORY}/actions/runs/${runId}/attempts/${runAttempt}`);
  if (run.id !== runId || run.run_attempt !== runAttempt || run.path !== P.DEPLOY_WORKFLOW) refuse('disposition-runner-unproven', `GitHub did not return attempt ${runAttempt} of deploy run ${runId}`);
  if (run.status !== 'completed') refuse('disposition-runner-active', `run ${runId} attempt ${runAttempt} is ${run.status}`);
  return { runId, runAttempt, conclusion: run.conclusion ?? null };
}

// ── Disposition (FD-G2) ──────────────────────────────────────────────────────────────────────────
// Closes an attempt that reconcile can never decide, as `abandoned`. It launches nothing and changes
// nothing in production. It refuses while reconcile could still decide, while any operation that
// could be the attempt's is running or unattributable, while the workflow run that launched it is
// not reported finished, and before the quiet window has passed. The window is only a minimum:
// time alone never makes an attempt disposable.
// Without a signed disposition it only reports what the founder would sign.
export async function dispose(input, deps) {
  exactKeys(input, ['attempt', 'disposition'], 'input-shape');
  const journal = journalFor(deps);
  const st = journal.status(input.attempt);
  if (st.terminal) refuse('disposition-closed', `${st.id} is already ${st.status}`);
  const recs = journal.records(input.attempt);
  const intent = recs[0];
  mkdirSync(deps.stateDir, { recursive: true });
  const cache = cacheGit(deps);
  const main = await trustedMain(deps, cache);
  verifyController(deps, cache, main);
  problemsOr('main-rules', await mainRuleProblems(deps));
  const deployAnchor = deployAnchorFor(deps, cache, main, anchorFor(deps, cache, main));

  const activity = recs.filter(r => ['intent', 'launch', 'session-consumed', 'exit'].includes(r.stage)).map(r => Date.parse(r.at));
  const quietUntil = Math.max(...activity) + P.LIMITS.dispositionQuietMs;
  if (!(main.now >= quietUntil)) refuse('disposition-too-soon', `not before ${new Date(quietUntil).toISOString()}`);
  const run = await endedRun(deps, intent.runner);

  let after, listed;
  try { after = await deps.live.stableSnapshot(); listed = await deps.live.operations(P.REGION); }
  catch (e) { refuse('disposition-unobservable', String(e.code || e.message)); }
  const { ops, ambiguous, pending } = operationsFor(intent, listed);
  if (pending.length) refuse('disposition-operation-running', pending.map(o => o.name).join(', '));
  if (ambiguous.length) refuse('disposition-operation-ambiguous', ambiguous.map(o => o.name).join(', '));
  const launch = launchFrom(recs, true);
  // With a launch record, a visible result or a proof of no submission lets reconcile decide.
  if (launch.launched && (after.sha256 !== intent.beforeSha256 || ops.length || gateStayedClosed(launch))) {
    refuse('disposition-not-needed', `run reconcile --attempt ${st.id}`);
  }

  const expected = {
    attempt: { id: st.id, operation: st.operation, intentSha256: digestOf(intent), recordsSha256: digestOf(recs[recs.length - 1]) },
    observed: { beforeSha256: intent.beforeSha256, afterSha256: after.sha256, operationsOnTarget: ops.map(o => o.name).sort(),
      launchRecord: launch.launched, exitRecord: Boolean(launch.exitRecord), run },
  };
  if (input.disposition === null) {
    return { mode: 'dispose', status: 'disposable', attemptId: st.id, environment: deps.environment, ...expected,
      dispositionTemplate: dispositionTemplate(expected, { environment: deps.environment, dispositionId: '<uuid v4>', issuedAt: '<ISO time>', expiresAt: '<ISO time, at most 2 h later>' }) };
  }
  const signed = verifyDisposition(input.disposition, { anchor: deployAnchor, environment: deps.environment, now: main.now, expected });
  journal.abandon(st.id, { dispositionId: signed.dispositionId, documentSha256: signed.sha256, document: String(input.disposition), observed: expected.observed }, journal.tokenOf(st.id));
  return { status: 'abandoned', attemptId: st.id };
}
export function status(deps) {
  const journal = journalFor(deps);
  return { environment: deps.environment, attempts: journal.attempts().map(a => ({ id: a.id, sequence: a.sequence, operation: a.operation, status: a.status })),
    blocking: journal.blocking().map(a => a.id), lock: journal.currentLock()?.attemptId || null, ledgerHead: journal.ledgerHead() };
}
export function revoke(input, deps) {
  exactKeys(input, ['decisionId'], 'input-shape');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(input.decisionId))) refuse('revoke-id');
  const journal = journalFor(deps);
  journal.revoke(input.decisionId);
  return { status: 'revoked', decisionId: input.decisionId, scope: typeof deps.openJournal === 'function' ? 'the shared journal' : 'this machine only (FD-G2)' };
}
// The observed fleet in baseline form, for a reviewed fleet-change PR. Read-only.
export async function fleet(deps) {
  const { snapshot } = await deps.live.stableSnapshot();
  return { mode: 'fleet', baseline: fleetFromSnapshot(snapshot) };
}

// ── Production composition. Reads only: the launcher is a separate module that refuses while ──────
// production execution is disabled. With a federated credential this is the protected runner: the
// locked toolchain, the shared journal, and no stored login.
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
// distinct: npm 11 refuses to load one file twice ("double-loading config"). The cache is the
// runner's own: the dependency check reads every tarball from it by the lockfile's digest.
export function npmEnv(env, tc, dir) {
  const user = join(dir, 'empty-user.npmrc'); const global = join(dir, 'empty-global.npmrc');
  for (const f of [user, global]) writeFileSync(f, ''); // always (re)written empty: no check-then-write
  return isolatedEnv(env, tc.nodeDir, join(dir, 'isolated-home'), { npm_config_userconfig: user, npm_config_globalconfig: global, npm_config_cache: join(dir, 'npm-cache') });
}
// --no-bin-links: no .bin shims, so every installed file belongs to a locked tarball.
export const NPM_CI_ARGS = Object.freeze(['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-update-notifier', '--no-bin-links']);

async function productionReadDeps(env = process.env, { credentialsFile = null, toolsDir = null } = {}) {
  const hosted = credentialsFile !== null;
  if (hosted) problemsOr('protected-environment', P.protectedEnvironmentProblems(env));
  problemsOr('ambient-environment', P.ambientProblems(env, { hosted }).map(k => `${k} is set`));
  let toolchain = verifyToolchain({ toolsDir });
  const { get, principalSha256 } = hosted ? await federatedGet(toolchain.cliRoot, credentialsFile) : await cliGet(toolchain.cliRoot);
  const stateDir = join(env.LOCALAPPDATA || join(homedir(), '.local', 'state'), 'ParQueen', 'functions-deploy');
  mkdirSync(stateDir, { recursive: true });
  let shared = null;
  const store = hosted ? gcsStore({ credentialsFile, env }) : null;
  return Object.freeze({
    hosted, credentialsFile, // prepare() allows the variable federatedGet set above, at exactly this path
    runner: hosted ? Object.freeze({ runId: Number(env.GITHUB_RUN_ID), runAttempt: Number(env.GITHUB_RUN_ATTEMPT) }) : null,
    ...(hosted ? { openJournal: (dir, { environment }) => (shared ||= openSharedJournal(dir, { environment, store })), mailbox: mailbox(store) } : {}),
    environment: 'production', env, stateDir, canonicalUrl: P.CANONICAL_GIT_URL, clock: () => Date.now(), github: async p => ghApi(p),
    toolchain: async ({ recheck = false } = {}) => { if (recheck) toolchain = verifyToolchain({ toolsDir }); return toolchain; },
    principalSha256, live: liveAdapters({ get }), npmCacheDir: join(stateDir, 'npm-cache'), monotonic: () => performance.now(),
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
        env: isolatedEnv(env, tc.nodeDir, join(stateDir, 'isolated-home'), { NODE_ENV: 'production' }), stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 1 << 24 }); }
      catch { refuse('discovery-failed'); }
      try { return JSON.parse(out); } catch { refuse('discovery-output'); }
    },
    userEnv: async (root, tc) => {
      const { loadUserEnvs } = createRequire(join(tc.cliRoot, 'package.json'))('./lib/functions/env.js');
      // `--project <id>` sets no alias in CLI 15.31.0 (command.js), so only .env and .env.<id> load.
      const envs = loadUserEnvs({ functionsSource: join(root, P.FUNCTIONS_SOURCE), projectId: P.PROJECT.id, projectAlias: undefined, projectDir: root });
      return Object.fromEntries(Object.entries(envs).filter(([k]) => !k.startsWith('FIREBASE_SECRET_REF_')));
    },
  });
}

// ── Command line ──────────────────────────────────────────────────────────────────────────────────
export const USAGE = 'usage: node scripts/ci/functions-single-deploy.mjs inspect|execute|reconcile|dispose|status|fleet|revoke [flags] (docs/FUNCTIONS_SINGLE_DEPLOY.md)';
export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (!MODES.includes(mode)) return null;
  const flags = { '--operation': 'operation', '--plan': 'plan', '--plan-pr': 'planPr', '--transition-prs': 'transitionPrs', '--decision': 'decision', '--device-proof': 'deviceProof', '--attempt': 'attempt',
    '--disposition': 'disposition', '--decision-id': 'decisionId', '--credentials-file': 'credentialsFile', '--toolchain-dir': 'toolsDir' };
  const out = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--process-gone') { if (out.processGone) return null; out.processGone = true; continue; }
    const k = flags[rest[i]];
    if (!k || out[k] !== undefined || rest[i + 1] === undefined) return null;
    out[k] = rest[++i];
  }
  const want = {
    inspect: [['operation', 'plan', 'planPr'], ['deviceProof', 'transitionPrs']], execute: [['operation', 'plan', 'planPr', 'decision'], ['deviceProof', 'transitionPrs']],
    reconcile: [['attempt'], ['processGone']], dispose: [['attempt'], ['disposition']], status: [[], []], fleet: [[], []], revoke: [['decisionId'], []],
  }[mode];
  // The protected runner names both its credential and its toolchain, or neither.
  const protectedRun = ['credentialsFile', 'toolsDir'];
  if ((out.credentialsFile === undefined) !== (out.toolsDir === undefined)) return null;
  if (want[0].some(k => out[k] === undefined) || Object.keys(out).some(k => !want[0].includes(k) && !want[1].includes(k) && !protectedRun.includes(k))) return null;
  if (out.planPr !== undefined) { if (!/^[1-9]\d{0,6}$/.test(out.planPr)) return null; out.planPr = Number(out.planPr); }
  if (out.transitionPrs !== undefined) { if (!/^[1-9]\d{0,6}(,[1-9]\d{0,6})*$/.test(out.transitionPrs)) return null; out.transitionPrs = out.transitionPrs.split(',').map(Number); }
  return { mode, ...out };
}
export async function main(argv, { deps: injected, readText = f => readFileSync(f, 'utf8'), print = s => process.stdout.write(`${s}\n`) } = {}) {
  const a = parseArgs(argv);
  if (!a) { print(USAGE); return 2; }
  // Production execute is refused before credentials, toolchain, journal or any input file is read.
  if (!injected && a.mode === 'execute' && !P.PRODUCTION_EXECUTION_ENABLED) {
    print(`REFUSED production-execution-disabled: ${P.PRODUCTION_EXECUTION_BLOCKERS.join('; ')}`);
    return 1;
  }
  // The protected runner's log is public. There, the full result and any refusal detail go to the
  // private store and the log carries only the outcome and the report's name.
  let deps = null;
  const keep = (text) => { try { return deps.mailbox.put(a.mode, text); } catch { return 'not-stored'; } };
  try {
    const where = { credentialsFile: a.credentialsFile ?? null, toolsDir: a.toolsDir ?? null };
    deps = injected || await productionReadDeps(process.env, where);
    if (!injected && a.mode === 'execute') {
      // Reached only when production execution is enabled (refused above otherwise).
      const { productionLauncher } = await import('./functions-deploy-launcher.mjs');
      deps = { ...deps, launch: productionLauncher({ toolchain: await deps.toolchain(), credentialsFile: where.credentialsFile,
        record: deps.mailbox ? output => deps.mailbox.put('cli', output) : null }) };
    }
    const text = (f) => {
      if (f === undefined) return null;
      if (!f.startsWith('inbox:')) return readText(f);
      if (!deps.mailbox) refuse('inbox-unavailable', 'only the protected runner has an inbox');
      return deps.mailbox.get(f.slice('inbox:'.length));
    };
    let result;
    if (a.mode === 'inspect') result = await inspect({ operation: a.operation, plan: a.plan, planPr: a.planPr, ...(a.transitionPrs ? { transitionPrs: a.transitionPrs } : {}), deviceProof: text(a.deviceProof) }, deps);
    else if (a.mode === 'execute') result = await execute({ operation: a.operation, plan: a.plan, planPr: a.planPr, ...(a.transitionPrs ? { transitionPrs: a.transitionPrs } : {}), deviceProof: text(a.deviceProof), decision: text(a.decision) }, deps);
    else if (a.mode === 'reconcile') result = await reconcile({ attempt: a.attempt, processGone: a.processGone === true }, deps);
    else if (a.mode === 'dispose') result = await dispose({ attempt: a.attempt, disposition: text(a.disposition) }, deps);
    else if (a.mode === 'revoke') result = revoke({ decisionId: a.decisionId }, deps);
    else if (a.mode === 'fleet') result = await fleet(deps);
    else result = status(deps);
    print(JSON.stringify(deps.mailbox ? { mode: a.mode, status: result.status ?? 'ok', ...(result.attemptId ? { attemptId: result.attemptId } : {}),
      report: keep(JSON.stringify(result, null, 2)) } : result, null, 2));
    return P.exitCode(a.mode, result.status);
  } catch (e) {
    const detail = `REFUSED ${e.code || 'error'}: ${e.message}`;
    if (deps?.mailbox) print(`REFUSED ${e.code || 'error'} (report: ${keep(JSON.stringify({ refused: detail }))})`);
    else print(a.credentialsFile ? `REFUSED ${e.code || 'error'}` : detail);
    return 1;
  }
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
