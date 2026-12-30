// Test fixtures for the Functions deploy guard. Imported by tests only; never by the runner.
//
// Everything here is disposable and isolated: standalone Git repositories in the OS temp
// directory (never the application worktree), ephemeral Ed25519 keys (never the founder key), a
// production-shaped fake cloud reached only through the runner's GET adapter, and a fake Firebase
// CLI that packages and hashes the workspace independently of the runner (the artifact oracle).
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as P from './functions-deploy-policy.mjs';
import { git } from './functions-deploy-artifact.mjs';
import { liveAdapters } from './functions-deploy-live.mjs';
import { DEPLOY_IDENTITY, impersonationUrl } from './functions-deploy-credentials.mjs';
import { decisionForPath } from './provenance-change-guard.mjs';
import { signedBytes, DECISION_SCHEMA, DEVICE_PROOF_SCHEMA, decisionTemplate, DEPLOY_ANCHOR_PURPOSE } from './functions-deploy-authority.mjs';
import {
  signFounderPayload, EVIDENCE_SCHEMA, EVIDENCE_CLASS, REPOSITORY, TRUST_ANCHOR_SCHEMA, RUNNER_PATH, SUITE_PATH,
  ARTIFACT_SIZE, ARTIFACT_SHA256, REQUIRED_TESTS, EVIDENCE_REF_PREFIX, EVIDENCE_FILE, loadTrustAnchor,
} from './provenance-evidence.mjs';
import {
  commitDocument, gitReader, nextRenewal, readHistory, renewalFacts, signRenewalPayload, MIRROR_TAG_PREFIX, RENEWAL_FILE, RENEWAL_REF_PREFIX,
} from './provenance-renewal.mjs';
import * as changeGuard from './provenance-change-guard.mjs';

export const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const PID = P.PROJECT.id; export const NUM = P.PROJECT.number;
export const tmp = (prefix = 'pqfd-') => mkdtempSync(join(tmpdir(), prefix));
const sha1 = b => createHash('sha1').update(b).digest('hex');
const hex = n => randomBytes(n).toString('hex');
export const readRepo = p => readFileSync(join(REPO, ...p.split('/')));

// ── The protected runner's Google sign-in ────────────────────────────────────────────────────────────
// The shape google-github-actions/auth v3.1.0 writes.
export const credential = (over = {}) => ({
  type: 'external_account', audience: DEPLOY_IDENTITY.audience, subject_token_type: DEPLOY_IDENTITY.subjectTokenType, token_url: DEPLOY_IDENTITY.tokenUrl,
  credential_source: { url: 'https://pipelines.actions.githubusercontent.com/abc/idtoken?audience=x', headers: { Authorization: 'Bearer test' },
    format: { type: 'json', subject_token_field_name: 'value' } },
  service_account_impersonation_url: impersonationUrl(DEPLOY_IDENTITY.serviceAccount), ...over,
});
// A credential file and a stand-in for the CLI's sign-in modules, for federatedGet.
export function federatedTools() {
  const toolsRoot = tmp('pqfd-tools-'); mkdirSync(join(toolsRoot, 'lib'));
  const file = join(toolsRoot, 'gha-creds.json'); writeFileSync(file, JSON.stringify(credential()));
  writeFileSync(join(toolsRoot, 'package.json'), JSON.stringify({ name: 'firebase-tools', version: P.TOOLCHAIN.firebaseTools.version }));
  writeFileSync(join(toolsRoot, 'lib', 'requireAuth.js'), 'exports.requireAuth = async o => { globalThis.pqAuth = o; };');
  writeFileSync(join(toolsRoot, 'lib', 'apiv2.js'), 'exports.Client = class {};');
  writeFileSync(join(toolsRoot, 'lib', 'auth.js'), 'exports.getGlobalDefaultAccount = () => null;');
  return { toolsRoot, file };
}

// ── Keys and signed documents ─────────────────────────────────────────────────────────────────────
export function makeKey(id = 'sim-founder-01', status = 'active') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  // The same test founder holds a second, separate key for deployments (FD-G1).
  const deploy = generateKeyPairSync('ed25519');
  return { id, status, privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }),
    deploy: { id: `${id}-deploy`, status, privateKey: deploy.privateKey, pem: deploy.publicKey.export({ type: 'spki', format: 'pem' }) } };
}
export function makeDeployAnchor(...keys) {
  return Object.freeze({ repository: REPOSITORY, purpose: DEPLOY_ANCHOR_PURPOSE,
    keys: keys.map(k => ({ id: k.deploy.id, publicKey: k.deploy.pem, status: k.status })) });
}
export function makeAnchor(...keys) {
  return loadTrustAnchor(JSON.stringify({ schema: TRUST_ANCHOR_SCHEMA, repository: REPOSITORY, founderIdentity: 'parqueen-founder',
    keys: keys.map(k => ({ id: k.id, publicKey: k.pem, status: k.status })) }));
}
export function envelope(schema, payload, key) {
  return JSON.stringify({ schema, keyId: key.id, payload, signature: sign(null, signedBytes(schema, payload), key.privateKey).toString('base64') });
}
const iso = ms => new Date(ms).toISOString();
export function uuid() { const h = hex(16).split(''); h[12] = '4'; h[16] = '89ab'[parseInt(h[16], 16) % 4]; const s = h.join(''); return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`; }
export function signDecision(expected, key, { now, environment = 'simulation', lifetimeMs = 60 * 60 * 1000, decisionId = uuid(), resolves = [], hold = {}, override = {} } = {}) {
  const op = P.findOperation(expected.operation);
  const payload = { ...decisionTemplate(expected, {
    environment, decisionId, issuedAt: iso(now), expiresAt: iso(now + lifetimeMs), resolves,
    holdException: { id: `HOLD-EX-${expected.operation}-SIM`, operation: expected.operation, function: op.function,
      statement: `Founder lifts backend HOLD for ${op.function} only, for this one operation.`, expiresAt: iso(now + lifetimeMs), ...hold },
  }), ...override };
  return { text: envelope(DECISION_SCHEMA, payload, key.deploy || key), payload };
}
export function signDeviceProof(key, { now, environment = 'simulation', override = {}, app = {}, device = {}, appCheck = {} } = {}) {
  const payload = {
    schema: DEVICE_PROOF_SCHEMA, purpose: 'ios-app-check-physical-proof', environment, proofId: uuid(),
    issuedAt: iso(now - 60_000), observedAt: iso(now - 120_000), expiresAt: iso(now + 24 * 3600_000), repository: REPOSITORY,
    project: { id: PID, number: NUM }, app: { bundleId: 'app.parqueen', platform: 'ios', distribution: 'testflight', build: '15', ...app },
    device: { class: 'physical', model: 'iPhone15,2', ...device }, appCheck: { provider: 'app-attest', result: 'valid-token-accepted', callable: 'sendMessage', ...appCheck },
    observationSha256: hex(32), ...override,
  };
  return { text: envelope(DEVICE_PROOF_SCHEMA, payload, key.deploy || key), payload };
}

// ── npm tarballs and the npm content cache (written without the guard's reader) ─────────────────
// A gzip'd ustar archive with every file under `package/`, as `npm pack` produces.
export function npmTarball(files, { prefix = 'package' } = {}) {
  const blocks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content); const h = Buffer.alloc(512);
    h.write(`${prefix}/${name}`, 0, 100, 'utf8'); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write('0', 156);
    h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0; for (const x of h) sum += x; h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
// Stores a tarball in a cacache directory the way npm does; returns its lockfile integrity.
export function cachePut(cacheDir, tgz) {
  const digest = createHash('sha512').update(tgz).digest(); const hexd = digest.toString('hex');
  const dir = join(cacheDir, '_cacache', 'content-v2', 'sha512', hexd.slice(0, 2), hexd.slice(2, 4));
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, hexd.slice(4)), tgz);
  return `sha512-${digest.toString('base64')}`;
}

// ── Disposable Git repositories ───────────────────────────────────────────────────────────────────
const ID = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'];
export const g = (dir, args, opts) => git(dir, [...ID, ...args], opts);
export function writeFiles(dir, files) {
  for (const [p, c] of Object.entries(files)) {
    const abs = join(dir, ...p.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, c);
  }
}
export function initRepo(dir) { mkdirSync(dir, { recursive: true }); g(dir, ['init', '-q', '-b', 'main']); return dir; }
export function commit(dir, message) { g(dir, ['add', '-A']); g(dir, ['commit', '-q', '--allow-empty', '-m', message]); return g(dir, ['rev-parse', 'HEAD']).trim(); }

// The functions/ tree of a minimal but policy-shaped artifact: the real A and B source slices from
// this repository's functions/index.js, the required modules and tests, a lockfile and a dotenv.
export function functionsFiles({ indexMutator = s => s } = {}) {
  const src = readRepo('functions/index.js').toString('utf8').replace(/\r\n/g, '\n');
  const slice = (start, end) => { const i = src.indexOf(start); if (i < 0) throw new Error(`fixture slice ${start}`); return src.slice(i, src.indexOf(end, i) + end.length); };
  const index = [
    "'use strict';\nconst { onCall, HttpsError } = require(\"firebase-functions/v2/https\");",
    P.REQUIRED_SOURCE_LINES[0], P.REQUIRED_SOURCE_LINES[1], 'const db = null;',
    slice('\nasync function sendMessageHandler(', '\n}\n'),
    slice('\nexports.sendMessage = onCall(', '\n);\n'),
    slice('\nexports.generateSmartReplies = onCall(', '\n);\n'),
  ].join('\n');
  const files = {
    'functions/index.js': indexMutator(index),
    'functions/productAccess.js': 'module.exports = {};\n',
    'functions/moderation.js': 'module.exports = {};\n',
    'functions/package.json': JSON.stringify({ name: 'functions', engines: { node: '22' }, dependencies: {} }, null, 2),
    'functions/package-lock.json': JSON.stringify({ name: 'functions', lockfileVersion: 3, requires: true, packages: { '': { name: 'functions' } } }, null, 2),
    [`functions/.env.${PID}`]: '# fixture parameters (not real)\nWAITLIST_CONFIRM_BASE_URL=https://example.invalid/confirm\nFEATURE_FLAG=on\n',
    'functions/curbIntelligence/provenanceAndConflict.test.cjs': '// fixture suite\n',
  };
  for (const t of new Set([...P.OPERATIONS.A.requiredTests, ...P.OPERATIONS.B.requiredTests])) files[t] = `// fixture ${t}\n`;
  return files;
}
// Main's controller and workspace files, byte-identical to this checkout (the runner compares them).
export function controllerFiles() {
  const out = {};
  for (const f of [...P.CONTROLLER_FILES, P.TRUST_ANCHOR_PATH, P.DEPLOY_ANCHOR_PATH, 'firebase.json', '.firebaserc', RUNNER_PATH, 'scripts/release-preflight/waitlist-deploy-guard.mjs',
    'scripts/ci/functions-deploy-session-guard.mjs', 'scripts/ci/functions-deploy-artifact.mjs']) out[f] = readRepo(f);
  return out;
}
export function planFile(op, source, rationale = 'Fixture plan for the simulated operation.') {
  return JSON.stringify({ schema: P.PLAN_SCHEMA, operation: op, function: P.findOperation(op).function, project: { id: PID, number: NUM }, region: P.REGION,
    sourceEvidence: source, rationale }, null, 2);
}

// Evidence commit (single evidence.json) for a head, signed with `key`, stored at the evidence ref.
export function addEvidence(canonical, { head, base, tree, critical, runnerSha256, suiteSha256, key, now, override = {} }) {
  const payload = {
    schema: EVIDENCE_SCHEMA, evidenceClass: EVIDENCE_CLASS, repository: REPOSITORY, head, tree, base, criticalPaths: [...critical].sort(),
    runner: { path: RUNNER_PATH, sha256: runnerSha256 }, suite: { path: SUITE_PATH, sha256: suiteSha256 },
    artifact: { size: ARTIFACT_SIZE, sha256: ARTIFACT_SHA256 }, tests: { ...REQUIRED_TESTS }, founderIdentity: 'parqueen-founder',
    executedAt: iso(now - 3600_000), attestationId: `sim-${head.slice(0, 12)}`, expiresAt: iso(now + 7 * 24 * 3600_000), ...override,
  };
  const doc = JSON.stringify(signFounderPayload(payload, key.privateKey, key.id));
  const blob = g(canonical, ['hash-object', '-w', '--stdin'], { input: doc }).trim();
  const tree2 = g(canonical, ['mktree'], { input: `100644 blob ${blob}\t${EVIDENCE_FILE}\n` }).trim();
  const c = g(canonical, ['commit-tree', tree2, '-m', 'evidence']).trim();
  g(canonical, ['update-ref', `${EVIDENCE_REF_PREFIX}${head}`, c]);
  g(canonical, ['update-ref', `${MIRROR_TAG_PREFIX}${head}/0`, c]);
  return c;
}
// Founder evidence for one merged PR of a canonical repository, as the original procedure signs it.
function evidenceFor(canonical, pr, { key, now, override }) {
  const diff = g(canonical, ['diff', '--name-only', `${pr.base}...${pr.head}`]).split('\n').filter(Boolean);
  pr.critical = diff.filter(f => decisionForPath(f) === 'critical');
  const blobSha = p => createHash('sha256').update(g(canonical, ['cat-file', 'blob', `${pr.head}:${p}`], { encoding: 'buffer' })).digest('hex');
  pr.evidence = addEvidence(canonical, { head: pr.head, base: pr.base, tree: g(canonical, ['rev-parse', `${pr.head}^{tree}`]).trim(), critical: pr.critical,
    runnerSha256: blobSha(RUNNER_PATH), suiteSha256: blobSha(SUITE_PATH), key, now, override });
}
// One more reviewed, signed and merged pull request on top of main. `how` also builds the merges GitHub
// allows but the guard must refuse ('squash') and an unreviewed direct commit ('direct').
export function mergePr(repo, n, files, { key, now, how = 'merge', override } = {}) {
  const { work, canonical } = repo;
  const from = g(work, ['rev-parse', 'main']).trim();
  if (how === 'direct') { writeFiles(work, files); commit(work, 'direct'); } else {
    g(work, ['checkout', '-q', '-b', `pr-${n}`]); writeFiles(work, files); const head = commit(work, `pr-${n}`); g(work, ['checkout', '-q', 'main']);
    if (how === 'squash') { g(work, ['merge', '-q', '--squash', `pr-${n}`]); commit(work, `Squash PR ${n}`); } else g(work, ['merge', '-q', '--no-ff', '-m', `Merge PR ${n}`, `pr-${n}`]);
    repo.prs[n] = { head, base: from, merge: g(work, ['rev-parse', 'HEAD']).trim(), files: Object.keys(files) };
  }
  g(canonical, ['fetch', '-q', '--no-tags', work, '+refs/heads/main:refs/heads/main', ...(how === 'direct' ? [] : [`+refs/heads/pr-${n}:refs/pull/${n}/head`])]);
  if (how !== 'direct') evidenceFor(canonical, repo.prs[n], { key, now, override });
  repo.main = g(canonical, ['rev-parse', 'refs/heads/main']).trim();
  return repo.prs[n];
}
// The next renewal of one PR, made with the shipped code and stored where the founder would publish it.
// `mutate` edits the payload before signing; `raw` skips the maker's own checks to build invalid chains.
export function addRenewal(repo, n, { key, now, anchor = makeAnchor(key), reason = 'Fixture renewal for the simulated rollout.', mutate = p => p, mirror = true, lifetimeMs, publish = true } = {}) {
  const pr = repo.prs[n]; const { canonical } = repo;
  const facts = { ...renewalFacts(canonical, { pr: Number(n), head: pr.head, base: pr.base, merge: pr.merge, main: g(canonical, ['rev-parse', 'refs/heads/main']).trim(), guard: changeGuard, now }), trustAnchor: anchor };
  const history = readHistory(gitReader(canonical), pr.head);
  const payload = mutate(nextRenewal(history, facts, { keyId: key.id, reason, executedAt: iso(now), ...(lifetimeMs ? { lifetimeMs } : {}) }));
  const text = `${JSON.stringify(signRenewalPayload(payload, key.privateKey))}\n`;
  const c = commitDocument(canonical, { text, file: RENEWAL_FILE, parent: history.links[history.links.length - 1].commit, at: iso(now) });
  if (publish) {
    g(canonical, ['update-ref', `${RENEWAL_REF_PREFIX}${pr.head}/${payload.sequence}`, c]);
    if (mirror) g(canonical, ['update-ref', `${MIRROR_TAG_PREFIX}${pr.head}/${payload.sequence}`, c]);
  }
  return { commit: c, payload, text, history, facts };
}

// Builds a canonical (bare) repository: base → source PR (functions) → plan PR A → plan PR B, each
// merged with a merge commit, refs/pull/N/head for each PR, founder evidence for each PR head.
export function buildCanonical({ key, now, functions = functionsFiles(), sourcePr = 10, planPrA = 11, planPrB = 12, extra = {}, postMerge = null, fleet = true, releasePlans = [], releasePr = 13 } = {}) {
  const root = tmp('pqfd-repo-');
  const work = initRepo(join(root, 'work'));
  const baseline = fleet === true ? defaultFleetBaseline() : fleet;
  writeFiles(work, { ...controllerFiles(), ...Object.fromEntries(Object.entries(functions).map(([k]) => [k, '// placeholder\n'])),
    ...(baseline ? { [P.FLEET_PATH]: `${JSON.stringify(baseline, null, 2)}\n` } : {}), ...extra });
  const base = commit(work, 'base');
  const prs = {};
  const branchPr = (n, name, files) => {
    const from = g(work, ['rev-parse', 'main']).trim();
    g(work, ['checkout', '-q', '-b', name]); writeFiles(work, files); const head = commit(work, name);
    g(work, ['checkout', '-q', 'main']); g(work, ['merge', '-q', '--no-ff', '-m', `Merge PR ${n}`, name]);
    prs[n] = { head, base: from, merge: g(work, ['rev-parse', 'HEAD']).trim(), files: Object.keys(files) };
  };
  branchPr(sourcePr, 'source', functions);
  const source = { pr: sourcePr, head: prs[sourcePr].head };
  branchPr(planPrA, 'plan-a', { [`${P.PLAN_DIR}operation-a.json`]: planFile('A', source) });
  branchPr(planPrB, 'plan-b', { [`${P.PLAN_DIR}operation-b.json`]: planFile('B', source) });
  if (releasePlans.length) branchPr(releasePr, 'plan-release', Object.fromEntries(releasePlans.map(id => [releasePlanPath(id), planFile(id, source)])));
  // An edit committed straight to main after every review (never reviewed, never signed).
  if (postMerge) { writeFiles(work, postMerge); commit(work, 'unreviewed edit on main'); }
  const canonical = join(root, 'canonical.git');
  git(root, ['clone', '-q', '--bare', work, canonical]);
  for (const [n, pr] of Object.entries(prs)) {
    g(canonical, ['update-ref', `refs/pull/${n}/head`, pr.head]);
    evidenceFor(canonical, pr, { key, now });
  }
  const main = g(canonical, ['rev-parse', 'refs/heads/main']).trim();
  return { root, work, canonical, base, main, mainTree: g(canonical, ['rev-parse', `${main}^{tree}`]).trim(), prs, source,
    planA: `${P.PLAN_DIR}operation-a.json`, planB: `${P.PLAN_DIR}operation-b.json` };
}

export const releasePlanPath = id => `${P.PLAN_DIR}release-${id.toLowerCase()}.json`;

// GitHub API stand-in over the canonical repository. Date comes from the shared fake clock.
// The workflow run a simulated execute is launched from.
export const SIM_RUNNER = Object.freeze({ runId: 9001, runAttempt: 1 });

export function fakeGithub(repo, clock, { workflows = {}, jobs = {}, pulls = {}, mainOverride = null, failing = new Set(), rules = null, tagRules = null, deployRun = null } = {}) {
  const calls = [];
  // GitHub returns the same runs (same ids and attempts) for a head until a new run starts: the
  // default passing runs are created once per head, not on every query.
  const stable = new Map();
  const fn = async (path) => {
    calls.push(path);
    const date = new Date(clock()).toUTCString();
    if (failing.has(path)) return { status: 503, date, body: null };
    if (path === `/repos/${REPOSITORY}/branches/main`) {
      const sha = mainOverride?.sha || g(repo.canonical, ['rev-parse', 'refs/heads/main']).trim();
      const tree = mainOverride?.tree || g(repo.canonical, ['rev-parse', `${sha}^{tree}`]).trim();
      return { status: 200, date, body: { name: 'main', commit: { sha, commit: { tree: { sha: tree } } } } };
    }
    let m = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(path);
    if (m) {
      const pr = repo.prs[m[1]];
      if (!pr) return { status: 404, date, body: { message: 'Not Found' } };
      return { status: 200, date, body: { number: Number(m[1]), merged: true, base: { ref: 'main', sha: pr.base, repo: { full_name: REPOSITORY } },
        head: { sha: pr.head }, merge_commit_sha: pr.merge, ...(pulls[m[1]] || {}) } };
    }
    if (path === `/repos/${REPOSITORY}/rules/branches/main`) return { status: 200, date, body: rules ? rules() : mainRules() };
    const sets = tagRules ? tagRules() : [mirrorRuleset()];
    if (path === `/repos/${REPOSITORY}/rulesets?includes_parents=true&per_page=100`) return { status: 200, date, body: sets.map(({ id, target, enforcement }) => ({ id, target, enforcement })) };
    m = /^\/repos\/[^/]+\/[^/]+\/rulesets\/(\d+)\?includes_parents=true$/.exec(path);
    if (m) return { status: 200, date, body: sets.find(r => r.id === Number(m[1])) };
    m = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\?head_sha=([0-9a-f]{40})&per_page=100$/.exec(path);
    if (m) {
      const runs = workflows[m[1]] ? workflows[m[1]](m[1]) : (stable.get(m[1]) || stable.set(m[1], passingRuns(m[1])).get(m[1]));
      return { status: 200, date, body: { total_count: runs.length, workflow_runs: runs } };
    }
    m = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(path);
    if (m) {
      const run = { id: Number(m[1]), run_attempt: Number(m[2]), path: '.github/workflows/backend-deploy.yml', status: 'completed', conclusion: 'failure' };
      return { status: 200, date, body: deployRun ? deployRun(run) : run };
    }
    m = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/.exec(path);
    if (m) {
      const run = RUNS.get(Number(m[1]));
      if (!run) return { status: 404, date, body: { message: 'Not Found' } };
      const list = jobs[m[1]] ? jobs[m[1]](run) : passingJobs(run);
      return { status: 200, date, body: { total_count: list.length, jobs: list } };
    }
    return { status: 404, date, body: { message: 'Not Found' } };
  };
  fn.calls = calls;
  return fn;
}

// Passing workflow evidence: one completed, successful run of each required workflow for the head,
// with the required job and every required step completed and successful.
const RUNS = new Map(); let runSeq = 9000;
export function workflowRun(sha, path, event, over = {}) {
  const run = { id: ++runSeq, name: path.split('/').pop(), path, event, head_sha: sha, status: 'completed', conclusion: 'success', run_attempt: 1, ...over };
  RUNS.set(run.id, run);
  return run;
}
const REQ = () => [...P.REQUIRED_WORKFLOWS.source, ...P.REQUIRED_WORKFLOWS.plan];
export function passingRuns(sha) {
  const seen = new Set(); const out = [];
  for (const q of REQ()) { const k = `${q.path}|${q.event}`; if (!seen.has(k)) { seen.add(k); out.push(workflowRun(sha, q.path, q.event)); } }
  return out;
}
export function passingJobs(run, { stepConclusion = () => 'success' } = {}) {
  const reqs = REQ().filter(q => q.path === run.path && q.event === run.event);
  const byJob = new Map();
  for (const q of reqs) byJob.set(q.job, [...new Set([...(byJob.get(q.job) || []), ...q.steps])]);
  return [...byJob].map(([name, steps], k) => ({ id: run.id * 100 + k, run_id: run.id, run_attempt: run.run_attempt, name, head_sha: run.head_sha, status: 'completed', conclusion: 'success',
    steps: steps.map((st, i) => ({ number: i + 1, name: st, status: 'completed', conclusion: stepConclusion(st) })) }));
}
// The tag ruleset that protects the evidence mirrors, as the rulesets API returns it to a reader.
export function mirrorRuleset(over = {}) {
  return { id: 501, target: 'tag', enforcement: 'active', conditions: { ref_name: { include: [P.MIRROR_RULES.patterns[0]], exclude: [] } },
    rules: P.MIRROR_RULES.ruleTypes.map(type => ({ type })), ...over };
}
export function mainRules() {
  return [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true,
    required_status_checks: P.MAIN_RULES.requiredChecks.map(context => ({ context, integration_id: P.MAIN_RULES.actionsIntegrationId })) } }];
}

// ── Production-shaped fake cloud ──────────────────────────────────────────────────────────────────
const LATEST = 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST';
export const BASE_ENV = { WAITLIST_CONFIRM_BASE_URL: 'https://example.invalid/confirm', FEATURE_FLAG: 'on' };
export const FIREBASE_CONFIG = JSON.stringify({ projectId: PID, storageBucket: `${PID}.appspot.com`, locationId: 'us-central' });
const sa = n => `${n}@${PID}.iam.gserviceaccount.com`;
export function defaultFleet() {
  return [
    { id: 'sendMessage', hash: P.OPERATIONS.A.start.hash, rev: P.OPERATIONS.A.start.revision, sa: sa('parqueen-user'), max: 20, secrets: [] },
    { id: 'generateSmartReplies', hash: P.OPERATIONS.B.start.hash, rev: P.OPERATIONS.B.start.revision, sa: sa('parqueen-ai'), max: 20,
      secrets: [{ key: 'GEMINI_API_KEY', secret: 'GEMINI_API_KEY', version: '3' }] },
    { id: 'joinWaitlist', hash: hex(20), rev: 'joinwaitlist-00007-abc', sa: sa('parqueen-public'), max: 20, memory: '512Mi', secrets: [{ key: 'WAITLIST_ID_PEPPER', secret: 'WAITLIST_ID_PEPPER', version: '1' }] },
    { id: 'awardCrowns', hash: hex(20), rev: 'awardcrowns-00004-def', sa: sa('parqueen-trust'), max: null, event: true },
    { id: 'claimSpot', hash: hex(20), rev: 'claimspot-00001-quv', sa: sa('parqueen-user'), max: 20 },
  ];
}
const fnFull = (id, region = P.REGION) => `projects/${PID}/locations/${region}/functions/${id}`;
const svcFull = (id, region = P.REGION) => `projects/${PID}/locations/${region}/services/${id.toLowerCase()}`;
// ── Release stages ────────────────────────────────────────────────────────────────────────────────
export const scheduleJobName = id => `projects/${PID}/locations/${P.REGION}/jobs/firebase-schedule-${id}-${P.REGION}`;
// A fake-cloud function for one reviewed spec.
export function releaseCloudSpec(spec, over = {}) {
  const event = spec.event && { eventType: spec.event.eventType, serviceAccountEmail: spec.serviceAccount,
    retryPolicy: spec.event.retry ? 'RETRY_POLICY_RETRY' : 'RETRY_POLICY_DO_NOT_RETRY',
    eventFilters: spec.event.filters.map(f => ({ attribute: f.attribute, value: f.attribute === 'bucket' ? `${PID}.appspot.com` : f.value, ...(f.operator ? { operator: f.operator } : {}) })) };
  return {
    id: spec.name, hash: hex(20), rev: `${spec.name.toLowerCase()}-00001-abc`, sa: spec.serviceAccount, max: spec.maxInstances,
    memory: `${spec.memoryMb ?? 256}Mi`, timeout: spec.timeoutSeconds ?? 60,
    secrets: spec.secrets.map(key => ({ key, secret: key, version: '2' })),
    event: spec.trigger === 'event', schedule: spec.schedule || null, private: spec.trigger !== 'callable', ...(event ? { eventTrigger: event } : {}), ...over,
  };
}
// The recorded start state before stage R1: A and B at their denied starts and every function the manifest
// says exists, with the label siblings of the policy and the replaced accounts of the manifest.
export function releaseFleet() {
  const updates = Object.values(P.RELEASE_STAGES).flatMap(s => s.functions).filter(f => f.mode === 'update');
  const recorded = id => { const s = P.DENIED_LABEL_SIBLINGS.find(x => x.function === id); return s ? { hash: s.hash, rev: s.revision } : {}; };
  return [...defaultFleet().filter(f => ['sendMessage', 'generateSmartReplies'].includes(f.id)),
    ...updates.map(f => releaseCloudSpec(f, { ...recorded(f.name), ...(f.replacesServiceAccount ? { sa: f.replacesServiceAccount } : {}) })),
    { id: 'generateListingDescription', ...recorded('generateListingDescription'), sa: sa('parqueen-ai'), max: 20, secrets: [] }];
}
// What discovery reports for the release functions.
export function releaseDiscovery() {
  return Object.values(P.RELEASE_STAGES).flatMap(s => s.functions).map(spec => ({
    id: spec.name, platform: 'gcfv2', region: { absent: true }, trigger: spec.trigger, unknownKeys: [],
    options: { serviceAccountEmail: spec.serviceAccount, labels: {},
      ...(spec.maxInstances === null ? {} : { maxInstances: spec.maxInstances }), ...(spec.memoryMb === null ? {} : { availableMemoryMb: spec.memoryMb }),
      ...(spec.timeoutSeconds === null ? {} : { timeoutSeconds: spec.timeoutSeconds }),
      ...(spec.secrets.length ? { secretEnvironmentVariables: spec.secrets.map(key => ({ key })) } : {}) },
    ...(spec.event ? { event: { eventType: spec.event.eventType, retry: spec.event.retry,
      eventFilters: Object.fromEntries(spec.event.filters.filter(f => !f.operator).map(f => [f.attribute, f.attribute === 'bucket' ? 'demo-bucket' : f.value])),
      eventFilterPathPatterns: Object.fromEntries(spec.event.filters.filter(f => f.operator).map(f => [f.attribute, f.value])) } } : {}),
    ...(spec.schedule ? { schedule: { schedule: spec.schedule.schedule, ...(spec.schedule.timeZone === null ? {} : { timeZone: spec.schedule.timeZone }) } } : {}),
  }));
}

export function defaultFleetBaseline(fleet = defaultFleet(), { standalone = true } = {}) {
  return { schema: P.FLEET_SCHEMA, project: { id: PID, number: NUM }, regions: [P.REGION], cloudFunctions: fleet.map(f => fnFull(f.id, f.region)).sort(),
    cloudRunServices: [...new Set([...fleet.map(f => f.service || svcFull(f.id, f.region)), ...(standalone ? [svcFull('ssr-standalone')] : [])])].sort(),
    reviewNote: 'Fixture fleet baseline for the simulated project.' };
}
// The baseline a snapshot would produce (what `fleet` mode prints for a reviewed update).
export function fleetBaselineFor(snapshot) {
  return { schema: P.FLEET_SCHEMA, project: { id: PID, number: NUM }, regions: [P.REGION], cloudFunctions: snapshot.functions.map(f => f.name).sort(),
    cloudRunServices: [...snapshot.scope.runServicesAllRegions].sort(), reviewNote: 'Fixture fleet baseline taken from a snapshot.' };
}
export function fakeCloud(fleet = defaultFleet(), { pageSize = 2, standalone = true, otherRegionServices = [] } = {}) {
  const fns = new Map(); const svcs = new Map(); const revs = new Map(); const iams = new Map(); const builds = new Map(); const objects = new Map();
  const state = { mutations: 0, gets: 0, faults: {} };
  const ops = new Map(); let opSeq = 0;
  const jobs = new Map();
  const artifactRepo = { name: `projects/${PID}/locations/${P.REGION}/repositories/gcf-artifacts`, cleanupPolicies: { 'firebase-functions-cleanup': { id: 'firebase-functions-cleanup' } } };
  const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  // A Cloud Functions operation on a function, as the v2 operations list returns it.
  const startOperation = (id, { verb = 'update' } = {}) => {
    const name = `projects/${PID}/locations/${P.REGION}/operations/operation-${Date.now()}-${++opSeq}`;
    ops.set(id, { name, done: false, metadata: { '@type': 'type.googleapis.com/google.cloud.functions.v2.OperationMetadata', createTime: new Date().toISOString(),
      target: fnFull(id), verb, requestResource: { environmentVariables: { NOT_KEPT: 'x' } } } });
    return name;
  };
  const endOperation = (id, error = null) => {
    const o = ops.get(id); o.done = true; o.metadata.endTime = new Date().toISOString();
    if (error) o.error = { code: error, message: 'fixture failure' }; else o.response = { '@type': 'type.googleapis.com/google.cloud.functions.v2.Function' };
    ops.set(`${id}#${o.name}`, o); ops.delete(id);
  };
  const svcName = id => `projects/${PID}/locations/${P.REGION}/services/${id.toLowerCase()}`;
  const putRevision = (svc, short) => {
    const image = `us-central1-docker.pkg.dev/${PID}/gcf-artifacts/${svc.split('/').pop()}@sha256:${hex(32)}`;
    revs.set(`${svc}/revisions/${short}`, { name: `${svc}/revisions/${short}`, containers: [{ image }], containerStatuses: [{ name: 'worker', imageDigest: image }],
      conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }, { type: 'Active', state: 'CONDITION_SUCCEEDED' }] });
  };
  const putBuild = (region) => { const id = uuid(); builds.set(id, { id, status: 'SUCCESS', createTime: new Date().toISOString() }); return `projects/${NUM}/locations/${region}/builds/${id}`; };
  const addFunction = (f) => {
    const region = f.region || P.REGION; const svc = f.service || svcName(f.id);
    const generation = String(1_700_000_000_000_000 + Math.floor(Math.random() * 1e6));
    const object = `${f.id.toLowerCase()}/function-source.zip`;
    fns.set(`projects/${PID}/locations/${region}/functions/${f.id}`, {
      name: `projects/${PID}/locations/${region}/functions/${f.id}`, environment: 'GEN_2', state: 'ACTIVE', updateTime: '2026-12-01T00:00:00.000Z',
      labels: { 'deployment-tool': 'cli-firebase', 'firebase-functions-hash': f.hash, ...(f.event || f.schedule ? {} : { 'deployment-callable': 'true' }) },
      ...(f.eventTrigger ? { eventTrigger: clone(f.eventTrigger) } : {}),
      buildConfig: { runtime: 'nodejs22', entryPoint: f.id, build: putBuild(region),
        source: { storageSource: { bucket: `gcf-v2-sources-${NUM}-${region}`, object, generation } },
        sourceProvenance: { resolvedStorageSource: { bucket: `gcf-v2-sources-${NUM}-${region}`, object, generation } } },
      serviceConfig: { service: svc, revision: f.rev, uri: `https://${f.id.toLowerCase()}-x.a.run.app`, serviceAccountEmail: f.sa,
        availableMemory: f.memory || '256Mi', availableCpu: '1', timeoutSeconds: f.timeout || 60, ...(f.max === null ? {} : { maxInstanceCount: f.max }),
        maxInstanceRequestConcurrency: 80, ingressSettings: 'ALLOW_ALL', allTrafficOnLatestRevision: true,
        environmentVariables: { ...BASE_ENV, FIREBASE_CONFIG, GCLOUD_PROJECT: PID, LOG_EXECUTION_ID: 'true' },
        ...(f.secrets?.length ? { secretEnvironmentVariables: f.secrets.map(s => ({ projectId: PID, ...s })) } : {}) },
    });
    if (!svcs.has(svc)) {
      svcs.set(svc, { name: svc, generation: '4', observedGeneration: '4', uri: `https://${f.id.toLowerCase()}-x.a.run.app`, ingress: 'INGRESS_TRAFFIC_ALL',
        traffic: [{ type: LATEST, percent: 100 }], trafficStatuses: [{ type: LATEST, revision: f.rev, percent: 100 }],
        latestReadyRevision: `${svc}/revisions/${f.rev}`, terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED' } });
      // The CLI gives a callable everyone and a schedule its own account, and writes no policy for an event.
      iams.set(svc, { ...(f.private && f.event ? {} : { bindings: [{ role: 'roles/run.invoker', members: [f.private ? `serviceAccount:${f.sa}` : 'allUsers'] }] }), etag: 'BwX' });
      putRevision(svc, f.rev);
    }
    if (f.schedule && region === P.REGION) {
      const name = scheduleJobName(f.id);
      jobs.set(name, { name, schedule: f.schedule.schedule, timeZone: f.schedule.timeZone || 'UTC', state: 'ENABLED', httpTarget: { uri: `https://${f.id.toLowerCase()}-x.a.run.app` } });
    }
  };
  for (const f of fleet) addFunction(f);
  if (standalone) {
    const svc = svcName('ssr-standalone');
    svcs.set(svc, { name: svc, generation: '9', observedGeneration: '9', uri: 'https://ssr-x.a.run.app', ingress: 'INGRESS_TRAFFIC_ALL',
      traffic: [{ type: LATEST, percent: 100 }, { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'ssr-standalone-00002-old', percent: 0, tag: 'canary' }],
      trafficStatuses: [{ type: LATEST, revision: 'ssr-standalone-00003-new', percent: 100 }, { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'ssr-standalone-00002-old', percent: 0, tag: 'canary', uri: 'https://canary---ssr-x.a.run.app' }],
      latestReadyRevision: `${svc}/revisions/ssr-standalone-00003-new`, terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED' } });
    iams.set(svc, { bindings: [{ role: 'roles/run.invoker', members: ['serviceAccount:ssr@example.invalid'] }] });
    putRevision(svc, 'ssr-standalone-00003-new'); putRevision(svc, 'ssr-standalone-00002-old');
  }
  const get = async (url, { bytes } = {}) => {
    state.gets++;
    if (state.faults.get) { const f = state.faults.get(url); if (f) return f; }
    const u = new URL(url); const p = decodeURIComponent(u.pathname);
    if (u.host === 'cloudresourcemanager.googleapis.com') return { projectId: PID, projectNumber: NUM, lifecycleState: 'ACTIVE' };
    if (u.host === 'cloudscheduler.googleapis.com') return { jobs: clone([...jobs.values()]) };
    if (u.host === 'artifactregistry.googleapis.com') return clone(artifactRepo);
    if (u.host === 'cloudfunctions.googleapis.com') {
      if (p.endsWith(`/locations/${P.REGION}/operations`)) return { operations: clone([...ops.values()]) };
      if (p.endsWith('/locations/-/functions')) {
        const all = [...fns.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
        const start = Number(u.searchParams.get('pageToken') || 0);
        return { functions: clone(all.slice(start, start + pageSize)), ...(start + pageSize < all.length ? { nextPageToken: String(start + pageSize) } : {}) };
      }
      return clone(fns.get(p.replace(/^\/v2\//, '')));
    }
    if (u.host === 'run.googleapis.com' && p === `/apis/serving.knative.dev/v1/namespaces/${PID}/services`) {
      if (state.faults.globalRun) return state.faults.globalRun([...svcs.keys()]);
      const all = [...[...svcs.keys()].map(n => ({ n, region: n.split('/')[3] })), ...otherRegionServices.map(x => ({ n: svcFull(x.id, x.region), region: x.region }))];
      return { apiVersion: 'serving.knative.dev/v1', kind: 'ServiceList', metadata: {},
        items: all.map(({ n, region }) => ({ apiVersion: 'serving.knative.dev/v1', kind: 'Service', metadata: { name: n.split('/').pop(), namespace: NUM, labels: { 'cloud.googleapis.com/location': region } } })) };
    }
    if (u.host === 'run.googleapis.com') {
      const rest = p.replace(/^\/v2\//, '');
      if (rest.endsWith('/services')) return { services: clone([...svcs.values()].filter(x => x.name.startsWith(`${rest}/`))) };
      if (rest.endsWith(':getIamPolicy')) return clone(iams.get(rest.slice(0, -':getIamPolicy'.length)));
      if (rest.includes('/revisions/')) return clone(revs.get(rest));
      return clone(svcs.get(rest));
    }
    if (u.host === 'cloudbuild.googleapis.com') return clone(builds.get(p.split('/').pop()));
    if (u.host === 'storage.googleapis.com' && bytes) return objects.get(`${p.split('/b/')[1].split('/o/')[0]}/${p.split('/o/')[1]}`) || null;
    throw new Error(`fake cloud: no route ${u.host}${p}`);
  };
  // What a successful CLI deploy of one function does: new build, upload, revision; traffic moves.
  const deploy = (id, { hash, upload, secrets = [] }) => {
    state.mutations++;
    if (!ops.has(id)) startOperation(id);
    endOperation(id);
    const fn = [...fns.values()].find(f => f.name.endsWith(`/functions/${id}`));
    const svc = svcs.get(fn.serviceConfig.service);
    const n = Number(/-(\d{5})-/.exec(fn.serviceConfig.revision)[1]) + 1;
    const short = `${fn.serviceConfig.service.split('/').pop()}-${String(n).padStart(5, '0')}-${hex(2).slice(0, 3)}`;
    putRevision(svc.name, short);
    const generation = String(Number(fn.buildConfig.source.storageSource.generation) + 7);
    fn.buildConfig.build = putBuild(P.REGION);
    fn.buildConfig.source.storageSource.generation = generation; fn.buildConfig.sourceProvenance.resolvedStorageSource.generation = generation;
    objects.set(`${fn.buildConfig.source.storageSource.bucket}/${fn.buildConfig.source.storageSource.object}`, upload);
    fn.labels['firebase-functions-hash'] = hash; fn.serviceConfig.revision = short; fn.updateTime = new Date().toISOString();
    if (secrets.length) fn.serviceConfig.secretEnvironmentVariables = secrets; else delete fn.serviceConfig.secretEnvironmentVariables;
    svc.trafficStatuses = [{ type: LATEST, revision: short, percent: 100 }];
    svc.latestReadyRevision = `${svc.name}/revisions/${short}`;
    svc.generation = String(Number(svc.generation) + 1); svc.observedGeneration = svc.generation;
  };
  // A delayed write: the operation started earlier completes now and its change lands.
  const completeOperation = (id, { hash = 'c'.repeat(40), upload = Buffer.alloc(0) } = {}) => deploy(id, { hash, upload });
  const failOperation = (id, code = 9) => endOperation(id, code);
  return { get, deploy, addFunction, state, fns, svcs, revs, iams, builds, objects, ops, jobs, artifactRepo, startOperation, completeOperation, failOperation };
}

// ── Independent artifact oracle and fake Firebase CLI ─────────────────────────────────────────────
const IGNORED = rel => rel.split('/').some(s => ['node_modules', '.git', '.runtimeconfig.json', 'firebase-debug.log'].includes(s) || /^firebase-debug\..*\.log$/.test(s));
export function walkUpload(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name); const rel = relative(dir, abs).split(sep).join('/');
      if (IGNORED(rel)) continue;
      if (e.isDirectory()) walk(abs); else if (e.isFile()) out.push([rel, readFileSync(abs)]);
    }
  };
  walk(dir);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
}
// A stored (uncompressed) ZIP with Unix regular-file modes, written without the runner's code.
export function storedZip(entries) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const locals = []; const centrals = []; let offset = 0;
  for (const [name, data, mode = 0o100644] of entries) {
    const n = Buffer.from(name); const c = crc(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(c, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(0x031e, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(c, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE((mode << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data); centrals.push(ch, n); offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
// The Firebase CLI's deployment label, which is SHA-1 by the CLI's own definition. `pinned` maps each
// bound secret's name to its version number: no secret value ever reaches this.
export function oracleLabel(functionsDir, env, pinned = {}) {
  const sourceHash = sha1(walkUpload(functionsDir).map(([, b]) => sha1(b)).sort().join(''));
  return sha1(sourceHash + sha1(JSON.stringify(env)) + sha1(JSON.stringify(pinned)));
}
export function parseDotenv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) { const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line); if (m) out[m[1]] = m[2]; }
  return out;
}
// The fake CLI runs the workspace's own predeploy session hook, exactly as the real CLI would,
// and only then "deploys" what is on disk. `behaviour` injects faults after the hook.
export function fakeCli(cloud, behaviour = {}) {
  const calls = [];
  const launch = async (args, { cwd, env }) => {
    calls.push({ args: [...args], envKeys: Object.keys(env).sort() });
    if (behaviour.before) await behaviour.before({ cwd, env, args });
    const hook = await import(`${pathToFileURL(join(cwd, 'scripts/ci/functions-deploy-session-guard.mjs')).href}`);
    if (!behaviour.skipHook) try { await hook.check({ ...env, PROJECT_DIR: cwd, RESOURCE_DIR: join(cwd, 'functions'), GCLOUD_PROJECT: args[args.indexOf('--project') + 1] }); }
    catch { return { code: 1, signal: null }; }
    if (behaviour.afterHook) await behaviour.afterHook({ cwd });
    const ids = args[args.indexOf('--only') + 1].split(',').map(x => x.replace(/^functions:/, ''));
    const fdir = join(cwd, 'functions');
    const env2 = { ...parseDotenv(readFileSync(join(fdir, `.env.${PID}`), 'utf8')), FIREBASE_CONFIG, GCLOUD_PROJECT: PID };
    const upload = behaviour.upload ? behaviour.upload(walkUpload(fdir)) : storedZip(walkUpload(fdir));
    if (!behaviour.skipDeploy) for (const id of behaviour.only ? behaviour.only(ids) : ids) {
      let fn = cloud.fns.get(fnFull(id));
      if (!fn) {
        // What the real CLI does for a function that does not exist yet, from the source declaration.
        cloud.addFunction(releaseCloudSpec(P.releaseSpec(id), { hash: 'a'.repeat(40), rev: `${id.toLowerCase()}-00000-new` }));
        fn = cloud.fns.get(fnFull(id));
      }
      // The real CLI sends the declared account with every update.
      if (!behaviour.keepAccount && P.releaseSpec(id)) fn.serviceConfig.serviceAccountEmail = P.releaseSpec(id).serviceAccount;
      const secrets = fn.serviceConfig.secretEnvironmentVariables || [];
      const versions = Object.fromEntries(secrets.filter(x => id !== 'generateSmartReplies').map(x => [x.secret, x.version]));
      // The real CLI leaves a binding the source no longer declares out of its update mask, so it stays.
      cloud.deploy(id, { hash: behaviour.hash || oracleLabel(fdir, env2, versions), upload, secrets: id === 'generateSmartReplies' && behaviour.secretsAfter ? behaviour.secretsAfter(secrets) : secrets });
    }
    if (behaviour.result) return behaviour.result;
    return { code: 0, signal: null };
  };
  launch.calls = calls;
  return launch;
}

// ── Runner composition over the isolated transports ───────────────────────────────────────────────
export function simDeps({ repo, cloud, key, clock, github, launch, stateDir = tmp('pqfd-state-'), overrides = {} }) {
  return {
    environment: 'simulation', env: {}, stateDir, canonicalUrl: repo.canonical, clock,
    github: github || fakeGithub(repo, clock), toolchain: async () => ({ nodePath: process.execPath, nodeDir: dirname(process.execPath) }),
    principalSha256: 'f'.repeat(64), runner: SIM_RUNNER, simulationAnchor: makeAnchor(key), simulationDeployAnchor: makeDeployAnchor(key),
    live: { ...liveFor(cloud) }, controllerBytes: f => readRepo(f),
    install: async (functionsDir) => {
      mkdirSync(join(functionsDir, 'node_modules'), { recursive: true });
      writeFileSync(join(functionsDir, 'node_modules', '.package-lock.json'), JSON.stringify({ name: 'functions', lockfileVersion: 3, requires: true, packages: {} }));
    },
    discover: async () => [
      { id: 'generateSmartReplies', platform: 'gcfv2', region: { absent: true }, trigger: 'callable', unknownKeys: [],
        options: { serviceAccountEmail: P.OPERATIONS.B.declared.serviceAccount, maxInstances: 20, availableMemoryMb: { nonLiteral: 'ResetValue' }, labels: {} } },
      { id: 'sendMessage', platform: 'gcfv2', region: ['us-central1'], trigger: 'callable', unknownKeys: [],
        options: { serviceAccountEmail: P.OPERATIONS.A.declared.serviceAccount, maxInstances: 20, timeoutSeconds: { nonLiteral: 'ResetValue' }, labels: {} } },
    ],
    userEnv: async root => parseDotenv(readFileSync(join(root, 'functions', `.env.${PID}`), 'utf8')),
    launch: launch || fakeCli(cloud), npmCacheDir: null,
    // The simulated monotonic clock advances with the shared fake wall clock, as a real one does with
    // real time; tests that move time move both (a test that needs them to disagree overrides it).
    monotonic: () => clock(),
    ...overrides,
  };
}
function liveFor(cloud) {
  const a = liveAdapters({ get: cloud.get });
  return { ...a, stableSnapshot: () => a.stableSnapshot({ intervalMs: 0, sleep: async () => {} }) };
}
