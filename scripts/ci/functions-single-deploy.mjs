// Sanctioned single-function Cloud Functions deployment (local candidate, not approved).
//
// Builds on the Stage A handoff runner (scripts/ci/parqueen-handoff-runner.mjs): the same
// one-time loopback nonce consumed by a predeploy hook, the same pinned Firebase CLI and the
// same exact founder authorization string. What this adds:
//   - a reviewed plan committed on main naming exactly one function and its expected identity;
//   - the hook in the DEFAULT firebase.json, so any functions deploy not launched by a live
//     runner session (or by the Stage A runner, which uses its own config) fails closed;
//   - verification of the on-disk upload, the declared runtime options and the predicted
//     firebase-functions-hash before deploy, and a full before/after inventory afterwards.
//
// What it cannot do (see docs/FUNCTIONS_SINGLE_DEPLOY.md): the predeploy hook never sees the
// CLI selector, an alternate --config skips the hook, and gcloud, the Cloud Functions or Cloud
// Run APIs and the console never run it. Those are deliberate bypasses by a principal who holds
// deploy permissions; only IAM can prevent them. The runner prevents accidental expansion.
//
// Every external effect is injected. Tests use mocks; nothing here runs at import time.
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, lstatSync, realpathSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide as waitlistDecide } from '../release-preflight/waitlist-deploy-guard.mjs';
import { verifyFounderEvidence, loadTrustAnchor, RUNNER_PATH, SUITE_PATH, EVIDENCE_REF_PREFIX, EVIDENCE_FILE } from './provenance-evidence.mjs';
import { decisionForPath, pathsFromNameStatus } from './provenance-change-guard.mjs';

export const PLAN_SCHEMA = 'parqueen-functions-single-deploy-plan/v1';
export const PLAN_DIR = 'scripts/ci/functions-deploy-plans/';
export const SESSION_ENV = 'PARQUEEN_FUNCTIONS_DEPLOY_SESSION';
export const CLI_VERSION = '15.31.0';
export const FUNCTION_ID = /^[A-Za-z][A-Za-z0-9]{0,62}$/;
// Never deploy these back: restricted-account messaging (sendMessage 7bf241d5, no product
// access) and private messages forwarded to Gemini (generateSmartReplies f19ec110).
export const REFUSED_HASHES = Object.freeze([
  '7bf241d51c34e498a7c3f104730cc102bce535e6',
  'f19ec1102f899804093629e875c5b386f46d98ea',
]);
// The Cloud Run revisions those hashes serve today. A recovery must never shift traffic back to
// them; the post-run inventory flags them if the target ends up serving one.
export const REFUSED_REVISIONS = Object.freeze([
  'sendmessage-00010-ney',
  'generatesmartreplies-00015-qeb',
]);
// The CLI adds these to the env it deploys and hashes (firebaseEnvs); they are not user env.
export const CLI_ENV = Object.freeze(['FIREBASE_CONFIG', 'GCLOUD_PROJECT']);
// Plan units are the read-only adapter's (scripts/ci/functions-deploy-live.mjs): memory in MiB,
// cpu as a number, timeout in seconds, secrets as KEY@version, envDigest of the user env.
export const RUNTIME_FIELDS = Object.freeze(['serviceAccount', 'memory', 'cpu', 'timeout', 'minInstances', 'maxInstances', 'concurrency', 'ingress', 'secrets', 'envKeys', 'envDigest']);
// Fields a deploy of the target is expected to change. Everything else must hold.
const TARGET_MAY_CHANGE = new Set(['hash', 'revision', 'updateTime', 'sourceGeneration', 'traffic']);
const COMPARED = ['state', 'hash', 'revision', 'updateTime', 'sourceGeneration', 'runtime', ...RUNTIME_FIELDS, 'trigger', 'region', 'traffic'];
const servedRevisions = r => (Array.isArray(r.traffic) ? r.traffic.map(t => t.revision) : [r.revision]);
const PLAN_KEYS = ['schema', 'project', 'region', 'codebase', 'function', 'functionsTree', 'expectedHash', 'current', 'runtime', 'inventory', 'founderEvidence', 'holdException'];

const sha256 = b => createHash('sha256').update(b).digest('hex');
const sha1 = b => createHash('sha1').update(b).digest('hex');
const lf = s => String(s).replace(/\r\n/g, '\n');
const stable = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
export const sessionDigest = value => sha256(stable(value));
// Same digest the read-only evidence scripts record for live env (keys sorted, values included).
export const envDigest = env => sha256(JSON.stringify(Object.keys(env || {}).sort().map(k => [k, env[k]]))).slice(0, 16);

export class Refusal extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const refuse = (code, detail) => { throw new Refusal(code, detail); };
const exactKeys = (obj, keys, code) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) refuse(code, 'not an object');
  const got = Object.keys(obj).sort(); const want = [...keys].sort();
  if (stable(got) !== stable(want)) refuse(code, `keys ${got.join(',')}`);
};

// ── Plan ──────────────────────────────────────────────────────────────────────
export function validatePlan(plan) {
  exactKeys(plan, PLAN_KEYS, 'plan-shape');
  if (plan.schema !== PLAN_SCHEMA) refuse('plan-schema');
  if (typeof plan.project !== 'string' || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(plan.project)) refuse('plan-project');
  if (plan.region !== 'us-central1') refuse('plan-region');
  if (plan.codebase !== 'default') refuse('plan-codebase');
  validateFunctionId(plan.function);
  if (!/^[0-9a-f]{40}$/.test(plan.functionsTree)) refuse('plan-tree');
  if (!/^[0-9a-f]{40}$/.test(plan.expectedHash)) refuse('plan-hash');
  if (REFUSED_HASHES.includes(plan.expectedHash)) refuse('refused-hash', 'expectedHash is a contained revision');
  exactKeys(plan.current, ['hash', 'revision'], 'plan-current');
  exactKeys(plan.runtime, RUNTIME_FIELDS, 'plan-runtime');
  if (!Array.isArray(plan.runtime.secrets) || !Array.isArray(plan.runtime.envKeys)) refuse('plan-runtime');
  exactKeys(plan.inventory, ['count', 'namesSha256'], 'plan-inventory');
  exactKeys(plan.founderEvidence, ['pr', 'head', 'base', 'tree'], 'plan-evidence');
  if (!Number.isInteger(plan.founderEvidence.pr) || !['head', 'base', 'tree'].every(k => /^[0-9a-f]{40}$/.test(plan.founderEvidence[k]))) refuse('plan-evidence');
  if (typeof plan.holdException !== 'string' || plan.holdException.length < 8) refuse('plan-hold-exception');
  return plan;
}

export function validateFunctionId(id) {
  if (typeof id !== 'string' || !FUNCTION_ID.test(id)) refuse('target-shape', String(id));
  if (['default', 'functions'].includes(id)) refuse('target-broad', id);
  return id;
}

// Firebase CLI 15.31.0 endpointMatchesFilter: an id matches `functions:<x>` when it equals x
// or starts with `x-` (group). The selector is safe only if exactly one endpoint matches.
export function checkSelector(id, discoveredIds) {
  validateFunctionId(id);
  const matches = discoveredIds.filter(d => d === id || d.startsWith(`${id}-`));
  if (matches.length !== 1 || matches[0] !== id) refuse('target-ambiguous', matches.join(',') || 'not exported');
  return `functions:${id}`;
}

// ── Source identity (Firebase CLI 15.31.0 prepareFunctionsUpload / cache/hash.js) ─────────────
const IGNORED = (rel) => rel.split('/').some(s => s === 'node_modules' || s === '.git')
  || /(^|\/)firebase-debug(\..*)?\.log$/.test(rel) || rel === '.runtimeconfig.json';
export function walkUpload(dir) {
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name); const rel = relative(dir, abs).split(sep).join('/');
      if (IGNORED(rel)) continue;
      if (e.isSymbolicLink() || lstatSync(abs).isSymbolicLink()) refuse('source-redirect', rel);
      if (e.isDirectory()) walk(abs); else if (e.isFile()) files.push(rel); else refuse('source-entry', rel);
    }
  };
  walk(dir);
  return files.sort();
}
export function sourceHashOfDir(dir) {
  const hashes = walkUpload(dir).map(rel => sha1(readFileSync(join(dir, rel))));
  return sha1(hashes.sort().join(''));
}
export function envHash(env) { return sha1(JSON.stringify(env || {})); }
export function predictHash({ sourceHash, env, secretVersions = {} }) {
  return sha1([sourceHash, envHash(env), sha1(JSON.stringify(secretVersions))].filter(Boolean).join(''));
}

// ── Inventory ─────────────────────────────────────────────────────────────────
export const namesDigest = rows => sha256(rows.map(r => r.fn).sort().join('\n'));
export function compareInventories(before, after, plan) {
  const problems = [];
  const b = new Map(before.map(r => [r.fn, r])); const a = new Map(after.map(r => [r.fn, r]));
  for (const k of b.keys()) if (!a.has(k)) problems.push(`missing after: ${k}`);
  for (const k of a.keys()) if (!b.has(k)) problems.push(`new function: ${k}`);
  for (const [fn, rb] of b) {
    const ra = a.get(fn); if (!ra) continue;
    for (const f of COMPARED) {
      const same = stable(rb[f]) === stable(ra[f]);
      if (fn !== plan.function && !same) problems.push(`${fn}.${f} changed`);
      if (fn === plan.function && !TARGET_MAY_CHANGE.has(f) && !RUNTIME_FIELDS.includes(f) && !same) problems.push(`${fn}.${f} changed`);
    }
    for (const rev of new Set([ra.revision, ...servedRevisions(ra)])) if (REFUSED_REVISIONS.includes(rev)) problems.push(`${fn} serves refused revision ${rev}`);
  }
  const t = a.get(plan.function);
  if (t) {
    if (t.hash !== plan.expectedHash) problems.push(`${plan.function}.hash ${t.hash} != planned`);
    if (t.state !== 'ACTIVE') problems.push(`${plan.function}.state ${t.state}`);
    if (b.get(plan.function) && t.revision === b.get(plan.function).revision) problems.push(`${plan.function}.revision unchanged`);
    // The new revision must serve everything: no split, and no traffic left on an older revision.
    if (stable(t.traffic) !== stable([{ revision: t.revision, percent: 100 }])) problems.push(`${plan.function}.traffic is not 100% on the new revision`);
    for (const f of RUNTIME_FIELDS) if (stable(t[f]) !== stable(plan.runtime[f])) problems.push(`${plan.function}.${f} != planned`);
  }
  return { ok: problems.length === 0, problems };
}

// ── Prepare: every check that must pass before the CLI may run ────────────────
// deps: { git(args)->string, listFunctions()->rows, liveEnv(fn)->object, discover(root)->[{id, runtime}],
//         verifyEvidence(founderEvidence)->{ok,reason}, now() }
export async function prepare(input, deps) {
  exactKeys(input, ['root', 'plan'], 'input-shape');
  const root = resolve(input.root);
  if (realpathSync(root) !== root) refuse('root-redirect');
  if (typeof input.plan !== 'string' || !input.plan.startsWith(PLAN_DIR) || !/^[A-Za-z0-9._/-]+\.json$/.test(input.plan) || input.plan.includes('..')) refuse('plan-path');
  const git = (...args) => deps.git(root, args).trim();

  const head = git('rev-parse', 'HEAD');
  if (git('rev-parse', 'refs/heads/main') !== head) refuse('not-main');
  if (git('rev-parse', 'refs/remotes/origin/main') !== head) refuse('not-origin-main');
  const dirty = git('status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--', '.', ':(exclude)node_modules', ':(exclude)functions/node_modules');
  if (dirty) refuse('dirty-checkout', dirty.split('\n')[0]);

  const planBytes = readFileSync(join(root, input.plan));
  const committed = deps.git(root, ['show', `HEAD:${input.plan}`]);
  if (lf(committed) !== lf(planBytes.toString('utf8'))) refuse('plan-not-committed');
  let plan; try { plan = JSON.parse(planBytes.toString('utf8')); } catch { refuse('plan-json'); }
  validatePlan(plan);

  const rc = JSON.parse(readFileSync(join(root, '.firebaserc'), 'utf8'));
  if (!Object.values(rc.projects || {}).includes(plan.project)) refuse('project-not-configured');
  if (git('rev-parse', 'HEAD:functions') !== plan.functionsTree) refuse('functions-tree-mismatch');
  const config = readFileSync(join(root, 'firebase.json'));
  if (lf(deps.git(root, ['show', 'HEAD:firebase.json'])) !== lf(config.toString('utf8'))) refuse('config-not-committed');
  // CLI 15.31.0 parseFunctionSelector: a selector naming a codebase deploys that whole codebase.
  // Require the single default codebase, which validateFunctionId already refuses by name.
  const fnConfig = JSON.parse(config.toString('utf8')).functions;
  const codebases = (Array.isArray(fnConfig) ? fnConfig : [fnConfig]).filter(Boolean).map(c => c.codebase || 'default');
  if (codebases.length !== 1 || codebases[0] !== plan.codebase) refuse('config-codebases', codebases.join(','));

  // The founder evidence must cover exactly the functions source being deployed. A squash or
  // merge commit on main has another commit id, so bind the functions tree, not ancestry.
  let evidenceTree = '';
  try { evidenceTree = git('rev-parse', `${plan.founderEvidence.head}:functions`); } catch { refuse('evidence-head-missing'); }
  if (evidenceTree !== plan.functionsTree) refuse('evidence-functions-tree');

  const discovered = await deps.discover(root);
  const only = checkSelector(plan.function, discovered.map(d => d.id));
  // Options the source declares for the target must already equal the plan (null = not set).
  const declared = discovered.find(d => d.id === plan.function).runtime || {};
  for (const [k, v] of Object.entries(declared)) {
    if (v === null || v === undefined) continue;
    const want = k === 'secretKeys' ? plan.runtime.secrets.map(x => x.split('@')[0]).sort() : plan.runtime[k];
    if (stable(k === 'secretKeys' ? [...v].sort() : v) !== stable(want)) refuse('declared-runtime-mismatch', k);
  }

  const before = await deps.listFunctions();
  if (before.length !== plan.inventory.count || namesDigest(before) !== plan.inventory.namesSha256) refuse('inventory-mismatch');
  const live = before.find(r => r.fn === plan.function);
  if (!live) refuse('target-not-live');
  if (live.region !== plan.region) refuse('region-mismatch');
  if (live.state !== 'ACTIVE') refuse('target-not-active', live.state);
  if (live.hash !== plan.current.hash || live.revision !== plan.current.revision) refuse('live-state-mismatch');
  if (stable(live.traffic) !== stable([{ revision: live.revision, percent: 100 }])) refuse('target-traffic', 'live traffic is split or not on the recorded revision');
  for (const f of ['envKeys', 'envDigest']) if (stable(live[f]) !== stable(plan.runtime[f])) refuse('env-mismatch', f);
  // The CLI hashes and deploys the env it loads from the dotenv files in the upload, not the live
  // env. Both must equal the plan, or the deploy would change env and the prediction would lie.
  const userEnv = await deps.userEnv(root, plan);
  if (stable(Object.keys(userEnv || {}).sort()) !== stable(plan.runtime.envKeys) || envDigest(userEnv) !== plan.runtime.envDigest) refuse('user-env-mismatch');

  const sourceHash = sourceHashOfDir(join(root, 'functions'));
  const secretVersions = Object.fromEntries(plan.runtime.secrets.map(s => s.split('@')).map(([k, v]) => [k, v || '']));
  // liveEnv is the env the CLI hashed for the live revision: user env plus the CLI's own vars.
  // Its user part must be the env the listing described, or the two reads disagree.
  const hashedEnv = await deps.liveEnv(plan.function);
  const liveUser = Object.fromEntries(Object.entries(hashedEnv || {}).filter(([k]) => !CLI_ENV.includes(k)));
  if (envDigest(liveUser) !== live.envDigest) refuse('live-env-inconsistent');
  const predicted = predictHash({ sourceHash, env: hashedEnv, secretVersions });
  if (predicted !== plan.expectedHash) refuse('predicted-hash-mismatch', predicted);

  const guarded = waitlistDecide({ project: plan.project, only, source: root });
  if (!guarded.ok) refuse('waitlist-guard', guarded.message);

  const evidence = await deps.verifyEvidence(plan.founderEvidence);
  if (!evidence || evidence.ok !== true) refuse('founder-evidence', evidence?.reason || 'missing');

  const planSha256 = sha256(planBytes);
  // The approval names the plan bytes and the exact live inventory it was prepared against, so
  // an edited plan or any production change after the dry run invalidates the typed approval.
  const inventorySha256 = sha256(stable(before));
  return Object.freeze({
    root, head, plan, planSha256, inventorySha256, only, sourceHash, configSha256: sha256(config), before,
    args: Object.freeze(['deploy', '--project', plan.project, '--only', only, '--non-interactive']),
    approval: `FOUNDER GO ${plan.project} ${only} ${head} plan:${planSha256.slice(0, 16)} live:${inventorySha256.slice(0, 16)}`,
  });
}

// ── Controlled run: one-time session the predeploy hook must consume ──────────
export function bindingFor(receipt) {
  return Object.freeze({
    project: receipt.plan.project, only: receipt.only, head: receipt.head, root: receipt.root,
    source: join(receipt.root, 'functions'), sourceHash: receipt.sourceHash,
    configSha256: receipt.configSha256, planSha256: receipt.planSha256,
  });
}

export async function runControlled(receipt, launch, deps, { lifetimeMs = 15 * 60 * 1000 } = {}) {
  const binding = bindingFor(receipt);
  const nonce = randomBytes(32).toString('hex');
  const expires = Date.now() + lifetimeMs;
  let consumed = false;
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/consume' && req.headers.authorization === `Bearer ${nonce}`
      && req.headers['x-parqueen-binding'] === sessionDigest(binding) && !consumed && Date.now() < expires) {
      consumed = true; res.writeHead(204).end();
    } else res.writeHead(403).end();
  });
  try {
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
    const env = { ...process.env, [SESSION_ENV]: JSON.stringify({ nonce, port: server.address().port, expires, binding }) };
    delete env.PARQUEEN_STAGE_A_SESSION;
    // A failed, interrupted or partial deploy still gets a receipt with the after-inventory, so
    // whatever did change is visible and never reported as verified.
    let code = null; let launchError = null;
    try { code = await launch([...receipt.args], { cwd: receipt.root, env }); } catch (e) { launchError = e; }
    let after = null; let comparison = { ok: false, problems: [] };
    try { after = await deps.listFunctions(); comparison = compareInventories(receipt.before, after, receipt.plan); }
    catch { comparison.problems.push('after-inventory unavailable: verify the live inventory manually before anything else'); }
    const result = {
      schema: 'parqueen-functions-single-deploy-receipt/v1', at: new Date(deps.now ? deps.now() : Date.now()).toISOString(),
      project: receipt.plan.project, only: receipt.only, head: receipt.head, planSha256: receipt.planSha256,
      cliExit: code, hookConsumed: consumed, beforeDigest: sha256(stable(receipt.before)), afterDigest: after ? sha256(stable(after)) : null,
      verified: launchError === null && code === 0 && consumed && after !== null && comparison.ok, problems: comparison.problems,
    };
    if (!consumed) result.problems.unshift('predeploy authorization was not consumed');
    if (launchError) result.problems.unshift('firebase command interrupted');
    else if (code !== 0) result.problems.unshift('firebase command failed');
    return result;
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise(ok => server.close(ok));
  }
}

// ── Founder entry point (no shell, no extra flags, pinned CLI) ────────────────
export async function execute(input, approval, deps) {
  const receipt = await prepare(input, deps);
  if (approval !== receipt.approval) refuse('approval-mismatch', 'type exactly the printed FOUNDER GO line');
  const toolsRoot = join(process.env.LOCALAPPDATA || '', 'Author Software/nvm/installs/v22.23.3/node_modules/firebase-tools');
  const pkg = join(toolsRoot, 'package.json');
  if (!existsSync(pkg) || JSON.parse(readFileSync(pkg, 'utf8')).version !== CLI_VERSION) refuse('cli-version');
  const cli = join(toolsRoot, 'lib/bin/firebase.js');
  return runControlled(receipt, (args, options) => new Promise((ok, fail) => {
    const child = spawn(process.execPath, [cli, ...args], { ...options, stdio: 'inherit', shell: false });
    child.once('error', fail); child.once('close', ok);
  }), deps);
}

// Default evidence adapter: the same public verification the PR gate performs
// (scripts/ci/provenance-change-guard.mjs evaluateFounderEvidence), against the trust anchor
// on the deploying main commit. The founder fetches the evidence ref beforehand.
export function evidenceAdapter(root, git = gitAdapter, now = new Date()) {
  return async ({ head, base, tree }) => {
    try {
      const text = git(root, ['show', `${EVIDENCE_REF_PREFIX}${head}:${EVIDENCE_FILE}`]);
      const changed = pathsFromNameStatus(git(root, ['diff', '--name-status', '--no-renames', base, head]));
      if (changed.error) return { ok: false, reason: changed.error };
      const blobSha = path => sha256(Buffer.from(git(root, ['cat-file', 'blob', `${head}:${path}`]), 'utf8'));
      const anchor = loadTrustAnchor(git(root, ['show', 'HEAD:scripts/ci/provenance-trust-anchor.json']));
      return verifyFounderEvidence(text, {
        head, base, tree, criticalPaths: changed.files.filter(f => decisionForPath(f) === 'critical').sort(),
        runnerSha256: blobSha(RUNNER_PATH), suiteSha256: blobSha(SUITE_PATH), trustAnchor: anchor, now,
      });
    } catch { return { ok: false, reason: 'missing' }; }
  };
}

// Default user-env adapter: the pinned CLI's own dotenv loader (lib/functions/env.js), with the
// project alias from .firebaserc, minus secret references (partitionUserEnvs in prepare.js).
export function cliUserEnvAdapter(toolsRoot) {
  const pkg = JSON.parse(readFileSync(join(toolsRoot, 'package.json'), 'utf8'));
  if (pkg.version !== CLI_VERSION) refuse('cli-version');
  const { loadUserEnvs } = createRequire(join(toolsRoot, 'package.json'))('./lib/functions/env.js');
  return async (root, plan) => {
    const rc = JSON.parse(readFileSync(join(root, '.firebaserc'), 'utf8'));
    const projectAlias = Object.entries(rc.projects || {}).find(([, v]) => v === plan.project)?.[0];
    const env = loadUserEnvs({ functionsSource: join(root, 'functions'), projectId: plan.project, projectAlias, projectDir: root });
    return Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('FIREBASE_SECRET_REF_')));
  };
}

// Default git adapter (argument arrays only, never a shell).
export const gitAdapter = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
export const HOOK_PATH = fileURLToPath(new URL('./functions-deploy-session-guard.mjs', import.meta.url));
