// Exact-SHA release verification helper. Runs only from the trusted main checkout
// (.github/workflows/release-exact-sha-verify.yml). It never executes code from the release
// commit: it reads that commit as git data, applies the release scope policy, binds provenance
// to reviewed verifier digests, and turns the verify jobs' recorded outcomes into one
// PASS / FAIL / BLOCKED disposition.
//
//   node scripts/ci/release-exact-sha.mjs authorize   (env RELEASE_SHA, RELEASE_BRANCH, BASELINE_SHA, OUT_DIR)
//   node scripts/ci/release-exact-sha.mjs provenance  (env RELEASE_SHA, BASELINE_SHA, OUT_DIR)
//   node scripts/ci/release-exact-sha.mjs recheck     (env RELEASE_SHA, RELEASE_BRANCH)
//   node scripts/ci/release-exact-sha.mjs codeql-compare (env LANGUAGE, BASELINE_SARIF_DIR, RELEASE_SARIF_DIR,
//                                                      AUTHORIZE_JSON, CHANGED_FILES, OUT_DIR, RELEASE_SHA, BASELINE_SHA)
//   node scripts/ci/release-exact-sha.mjs report      (env EVIDENCE_DIR, OUT_DIR, BRANCH_UNCHANGED, run identity)
//
// A green result applies only to the exact release commit, tree, baseline and workflow revision
// it records. It is not the required PR Gate check and does not authorize a deployment.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BASELINES_FILE = path.join(MODULE_DIR, 'release-production-baselines.json');

// Local tests may point at a fixture record. Inside GitHub Actions only the reviewed file counts.
export function baselinesPath(env = process.env) {
  if (env.GITHUB_ACTIONS === 'true') return BASELINES_FILE;
  return env.PARQUEEN_RELEASE_BASELINES ? path.resolve(env.PARQUEEN_RELEASE_BASELINES) : BASELINES_FILE;
}

export const FULL_SHA = /^[0-9a-f]{40}$/;
export const RELEASE_BRANCH = /^release\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,80})?$/;
export const VERIFIER_FILES = [
  'scripts/ci/provenance-change-guard.mjs',
  'scripts/ci/provenance-evidence.mjs',
  'scripts/ci/provenance-trust-anchor.json',
];

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Paths a narrow client release must never change. A hit is a scope violation, not a warning.
export const FORBIDDEN = [
  { test: p => p.startsWith('functions/'), why: 'Cloud Functions source or dependencies' },
  { test: p => /^(firestore|storage)\.rules$/.test(p), why: 'security rules' },
  { test: p => /^firestore\.(interim\.rules|indexes\.json)$/.test(p), why: 'Firestore rules or indexes' },
  { test: p => /^firebase\.[^/]*\.json$/.test(p) && p !== 'firebase.json', why: 'alternate Firebase deploy config' },
  { test: p => p === '.firebaserc', why: 'Firebase project targets' },
  { test: p => p.startsWith('data/runtime-source/'), why: 'runtime source artifacts' },
  { test: p => p.startsWith('scripts/ci/') || p.startsWith('.github/'), why: 'CI policy, workflows or verifier' },
  { test: p => p.startsWith('scripts/release-preflight/'), why: 'release preflight scripts' },
  { test: p => p.startsWith('test-fixtures/'), why: 'rules/baseline fixtures' },
  { test: p => /(^|\/)(s7|S7)[A-Za-z0-9_-]*\./.test(p) || /\/s7\//i.test(p), why: 'S7 lock work' },
  {
    test: p => p.startsWith('views/street-parking/')
      && /(claim|handoff|interest|lock|arrival|attestation)/i.test(path.posix.basename(p)),
    why: 'claim, handoff or lifecycle client',
  },
  // Street Intelligence client logic and the map's curb UI. Copy (i18n) and staff-only admin pages
  // are reviewed through the changed-file inventory instead.
  { test: p => /^(utils|services|hooks|views\/street-parking)\/[^/]*(curb|streetIntel|qaCurb)/i.test(p), why: 'Street Intelligence' },
  { test: p => /^(package-lock\.json|npm-shrinkwrap\.json)$/.test(p), why: 'root dependency lockfile' },
  { test: p => /^\.(npmrc|yarnrc(\.yml)?|pnpmfile\.cjs)$/.test(p) || p === 'pnpm-lock.yaml', why: 'package manager config (install hooks)' },
  { test: p => p === 'android/app/google-services.json' || p.startsWith('ios/App/App/GoogleService-Info'), why: 'native Firebase credentials' },
  // The verification itself must not be weakened by the commit it verifies.
  { test: p => /^(vite|vitest)[^/]*\.config\.[cm]?[jt]s$/.test(p) || /^playwright\.config\.[cm]?[jt]s$/.test(p), why: 'test or build verification config' },
  { test: p => /^(productionBuildConfig|sentryRelease)\.[cm]?[jt]s$/.test(p), why: 'production build guard' },
  { test: p => /^tsconfig[^/]*\.json$/.test(p), why: 'TypeScript verification config' },
  { test: p => /^\.gitleaks(\.toml|ignore)$/.test(p), why: 'secret-scan config' },
];

// npm runs these (and pre<x>/post<x> around any script it runs) without being asked.
export const LIFECYCLE_SCRIPTS = new Set([
  'preinstall', 'install', 'postinstall', 'prepare', 'preprepare', 'postprepare',
  'prepublish', 'prepublishOnly', 'prepack', 'postpack', 'dependencies',
]);
export const isLifecycleScript = name => LIFECYCLE_SCRIPTS.has(name) || /^(pre|post)/.test(name);

// The only package.json changes a release may carry: exact, reviewed before/after values (sha256
// of the script string). Everything else in package.json must be identical to the baseline.
export const REVIEWED_PACKAGE_SCRIPT_CHANGES = {
  // Sign Scanner retired utils/assistantTools.test.ts; this script now lists utils/savedSpot.test.ts.
  'test:street-intel': {
    before: 'a1cd2a7d77e0f9bed9a42e9983c6930625b5171a51700e9aabacd88c2a132d2a',
    after: 'f9f69ea50adf187e18aa9e8cbeef7557953b83cbfcec435c77950f066d032fc3',
  },
};

// Founder-approved test-file transitions. Each entry lets exactly ONE release (baseline, commit and
// tree) MODIFY exactly ONE test file that FORBIDDEN classifies only as Street Intelligence, from
// exactly one content to exactly one other. Both sides are checked by git blob id and sha256,
// recomputed here from the bytes. It waives only the rule named in `waives`; any other FORBIDDEN rule
// on the same path, an add, delete, rename or type change, another release identity, or a single
// changed byte is still a scope violation. It never affects provenance, CodeQL, secret scanning,
// TypeScript or test execution: the release's tests still run, including these files.
const SAVED_SPOT_RELEASE = {
  baselineSha: 'a7d53cc8ef2738331cb5d9c8394b21b8cb3ecaab',
  releaseSha: '29a77da49757ca501f82a07b9d8943d2b3595511',
  releaseTree: '8e8774e2126e780dea9e007a84f30be8a21fc34e',
};
const SAVED_SPOT_REASON = 'PR #401 account-scoped saved spot: these tests wrote unowned fixtures and read them back without '
  + 'an account, or asserted the owner-less read the fix removes. The change is test-only (fixtures name an owner; reads pass it).';
export const APPROVED_TEST_TRANSITIONS = Object.freeze([
  {
    id: 'TT-20261202-saved-spot-qa-curb-field-util-test',
    path: 'utils/qaCurbFieldTest.test.ts',
    ...SAVED_SPOT_RELEASE,
    before: { blob: '61fad50c16ea62480d843da586e6c9669ce69327', sha256: '598b575acd629cc144ba6aa8810eb287c8df3205bd1779ec6bc5255eb0a4719d' },
    after: { blob: '9326680290269dc5d0fe84f3f1dec9db8ade6295', sha256: '13b44112a7ff2f7c75e63a52c3e63fe8c099472122b2c2b86c32716846555f0f' },
  },
  {
    id: 'TT-20261202-saved-spot-curb-side-cross-section-test',
    path: 'views/street-parking/CurbSideCrossSection.test.tsx',
    ...SAVED_SPOT_RELEASE,
    before: { blob: '145c648e90eb2063a6a7001ce2f485749f5fd6b3', sha256: '0d11a1b3adc4a490b33fde26c8f5f6ba3c1ce00fca45718c36faa65f9a5b0f3d' },
    after: { blob: 'a327fae18fe6f22c58b3aa3ac882d001acdf3be5', sha256: '1a627920d9f8ea192ccebc78df9c70645a4e5aca6fc72b26c0a9a83cd2c90d78' },
  },
  {
    id: 'TT-20261202-saved-spot-qa-curb-field-panel-test',
    path: 'views/street-parking/QaCurbFieldTest.test.tsx',
    ...SAVED_SPOT_RELEASE,
    before: { blob: 'e83ee63edc43dce20cc1f16aaf1c16d1da8006a7', sha256: 'd931b9218f181dfac91f9a51956a6d28164b21fe6f3c02cbc94989a6e6cff48c' },
    after: { blob: '6c64ee25ebeac9ecd20ea9613bec80944e7d5e06', sha256: '674a67aef8b2f59577c30a7165193a79f5bf8189b2b3fb819a78167f7d59e088' },
  },
  {
    id: 'TT-20261202-saved-spot-street-intel-view-contract-test',
    path: 'views/street-parking/StreetParkingView.streetIntel.test.tsx',
    ...SAVED_SPOT_RELEASE,
    before: { blob: 'fbdd603617c6c8c01202fe15f90e105b47348796', sha256: '52c9544c9ec0b89e59c20dd73ba02ebe4a65e996b6ebc1f74e98b905c726c2c6' },
    after: { blob: 'afd79d2ffaf1e3c638d481f962e9cd2efe08463b', sha256: 'c84007a10efbfa695745aa223791198a38da99c78d8f5ab04431fca29e0d30f6' },
  },
].map(t => Object.freeze({
  ...t, waives: 'Street Intelligence', approvedBy: 'founder', approvedAt: '2026-12-02', reason: SAVED_SPOT_REASON,
})));

const WAIVABLE_RULES = new Set(['Street Intelligence']);
const BLOB_ID = /^[0-9a-f]{40}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Git's blob id for these bytes: sha1("blob <size>\0" + bytes). */
export function gitBlobId(bytes) {
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
  return createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body])).digest('hex');
}

/** Structural errors in an approved-transition list. Any error fails authorization closed. */
export function testTransitionErrors(transitions = APPROVED_TEST_TRANSITIONS) {
  const errors = [];
  if (!Array.isArray(transitions)) return ['approved test transitions must be a list'];
  const paths = new Set();
  transitions.forEach((t, i) => {
    const at = `test transition ${t?.id || i}`;
    const p = t?.path;
    if (typeof p !== 'string' || p !== normalize(p) || p.split('/').includes('..') || !/\.test\.[cm]?[jt]sx?$/.test(p)) {
      errors.push(`${at}: path must be a normalized test file`);
    } else {
      if (paths.has(p)) errors.push(`${at}: duplicate path ${p}`);
      paths.add(p);
      const rules = FORBIDDEN.filter(r => r.test(p)).map(r => r.why);
      if (rules.length !== 1 || rules[0] !== t.waives) errors.push(`${at}: ${p} must be forbidden only as ${t.waives}`);
    }
    if (!WAIVABLE_RULES.has(t?.waives)) errors.push(`${at}: rule ${t?.waives} cannot be waived`);
    for (const k of ['baselineSha', 'releaseSha', 'releaseTree']) if (!FULL_SHA.test(t?.[k] || '')) errors.push(`${at}: ${k} must be a full SHA`);
    for (const side of ['before', 'after']) {
      if (!BLOB_ID.test(t?.[side]?.blob || '')) errors.push(`${at}: ${side}.blob must be a git blob id`);
      if (!SHA256_HEX.test(t?.[side]?.sha256 || '')) errors.push(`${at}: ${side}.sha256 must be a sha256 digest`);
    }
    if (t?.before?.blob && t.before.blob === t?.after?.blob) errors.push(`${at}: before and after are identical`);
  });
  return errors;
}

/**
 * The approved transition that covers this changed-file entry for this exact release, or null.
 * ctx: { identity: { baselineSha, releaseSha, releaseTree }, readBlobBytes(side, file) -> Buffer | null }.
 */
export function approvedTestTransition(entry, ctx = {}, transitions = APPROVED_TEST_TRANSITIONS) {
  if (!entry || entry.status !== 'M' || entry.from) return null;
  const id = ctx.identity || {};
  if (!['baselineSha', 'releaseSha', 'releaseTree'].every(k => FULL_SHA.test(id[k] || ''))) return null;
  if (typeof ctx.readBlobBytes !== 'function' || testTransitionErrors(transitions).length) return null;
  const matches = transitions.filter(t => t.path === entry.path);
  if (matches.length !== 1) return null;
  const t = matches[0];
  if (t.baselineSha !== id.baselineSha || t.releaseSha !== id.releaseSha || t.releaseTree !== id.releaseTree) return null;
  for (const [side, want] of [['baseline', t.before], ['release', t.after]]) {
    const bytes = ctx.readBlobBytes(side, t.path);
    if (bytes == null || gitBlobId(bytes) !== want.blob || sha256(bytes) !== want.sha256) return null;
  }
  return t;
}

export function normalize(file) {
  return String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

export function parseNameStatus(text) {
  const entries = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const status = parts[0] || '';
    if (/^[RC]/.test(status)) {
      if (!parts[1] || !parts[2]) return { error: `unparseable rename: ${line}` };
      entries.push({ status, path: normalize(parts[2]), from: normalize(parts[1]) });
    } else if (parts[1]) {
      entries.push({ status, path: normalize(parts[1]) });
    } else {
      return { error: `unparseable change: ${line}` };
    }
  }
  return { entries };
}

const stableJson = value => JSON.stringify(value, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]]))
  : v));

export function packageJsonViolation(before, after, reviewed = REVIEWED_PACKAGE_SCRIPT_CHANGES) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (key === 'scripts') continue;
    if (stableJson(before[key] ?? null) !== stableJson(after[key] ?? null)) return `package.json changes ${key}`;
  }
  const a = before.scripts || {};
  const b = after.scripts || {};
  for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[name] === b[name]) continue;
    if (isLifecycleScript(name)) return `package.json changes lifecycle script ${name}`;
    const approved = reviewed[name];
    const hash = v => (typeof v === 'string' ? sha256(v) : null);
    if (!approved || approved.before !== hash(a[name]) || approved.after !== hash(b[name])) {
      return `package.json changes unreviewed script ${name}`;
    }
  }
  return null;
}

export function semanticViolation(file, beforeText, afterText) {
  let before; let after;
  try {
    before = beforeText == null ? null : JSON.parse(beforeText);
    after = afterText == null ? null : JSON.parse(afterText);
  } catch {
    return `${file} is not valid JSON`;
  }
  if (!before || !after) return `${file} was added or removed`;
  if (file === 'firebase.json') {
    const strip = cfg => {
      const copy = structuredClone(cfg);
      const sites = Array.isArray(copy.hosting) ? copy.hosting : [copy.hosting];
      for (const site of sites) if (site) delete site.headers;
      return copy;
    };
    return stableJson(strip(before)) === stableJson(strip(after)) ? null : 'firebase.json changes more than hosting.headers';
  }
  if (file === 'package.json') return packageJsonViolation(before, after);
  return null;
}

export const SEMANTIC = new Set(['firebase.json', 'package.json']);

export function scopeViolations(entries, readBlob, ctx = {}, transitions = APPROVED_TEST_TRANSITIONS) {
  const violations = [];
  for (const entry of entries) {
    // An approved test transition (exact identity, path, M status and contents) waives only its rule.
    const approved = approvedTestTransition(entry, ctx, transitions);
    for (const p of [entry.path, entry.from].filter(Boolean)) {
      const rule = FORBIDDEN.find(r => r.test(p) && !(approved && p === approved.path && r.why === approved.waives));
      if (rule) violations.push({ path: p, why: rule.why });
      if (SEMANTIC.has(p) && p !== entry.path) violations.push({ path: p, why: `${p} was renamed` });
    }
    if (SEMANTIC.has(entry.path)) {
      const problem = semanticViolation(entry.path, readBlob('baseline', entry.path), readBlob('release', entry.path));
      if (problem) violations.push({ path: entry.path, why: problem });
    }
  }
  return violations;
}

export function validateInputs({ releaseSha, releaseBranch, baselineSha }, baselines) {
  const errors = [];
  if (!FULL_SHA.test(releaseSha || '')) errors.push('release_sha must be a full lowercase 40-character SHA');
  if (!FULL_SHA.test(baselineSha || '')) errors.push('baseline_sha must be a full lowercase 40-character SHA');
  if (!RELEASE_BRANCH.test(releaseBranch || '') || /\.\.|\.lock$|\/$/.test(releaseBranch || '')) {
    errors.push('release_branch must be a release/... branch name');
  }
  if (releaseSha && releaseSha === baselineSha) errors.push('release and baseline are the same commit');
  const approved = (baselines?.baselines || []).find(b => b.sha === baselineSha);
  if (FULL_SHA.test(baselineSha || '') && !approved) errors.push('baseline_sha is not an approved production baseline');
  return { errors, approved: approved || null };
}

function git(args, opts = {}) {
  const res = spawnSync('git', args, {
    cwd: opts.cwd,
    encoding: opts.buffer ? undefined : 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  return { status: res.status, stdout: res.stdout, stderr: String(res.stderr || '') };
}

function fail(reason, out, file = 'authorize.json') {
  console.error('RELEASE_EXACT_SHA: FAIL_CLOSED');
  console.error(reason);
  if (out) writeFileSync(path.join(out, file), JSON.stringify({ ok: false, reason }, null, 1));
  process.exit(1);
}

function remoteBranchSha(branch) {
  const res = git(['ls-remote', '--exit-code', 'origin', `refs/heads/${branch}`]);
  if (res.status !== 0) return { error: `release branch ${branch} is not on origin` };
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  if (lines.length !== 1) return { error: 'release branch did not resolve to exactly one ref' };
  const [sha, ref] = lines[0].split('\t');
  if (ref !== `refs/heads/${branch}`) return { error: 'release branch resolved to a different ref' };
  return { sha };
}

function loadRecord(env, baselineSha) {
  const baselines = JSON.parse(readFileSync(baselinesPath(env), 'utf8'));
  return { baselines, record: (baselines.baselines || []).find(b => b.sha === baselineSha) || null };
}

export function authorize(env = process.env) {
  const out = env.OUT_DIR || '.';
  mkdirSync(out, { recursive: true });
  const releaseSha = String(env.RELEASE_SHA || '');
  const releaseBranch = String(env.RELEASE_BRANCH || '');
  const baselineSha = String(env.BASELINE_SHA || '');
  const { baselines } = loadRecord(env, baselineSha);
  const { errors, approved } = validateInputs({ releaseSha, releaseBranch, baselineSha }, baselines);
  if (errors.length) fail(errors.join('; '), out);

  const remote = remoteBranchSha(releaseBranch);
  if (remote.error) fail(remote.error, out);
  if (remote.sha !== releaseSha) fail(`release branch points to ${remote.sha}, not the authorized ${releaseSha}`, out);

  const local = 'refs/release-exact-sha/candidate';
  const fetched = git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', `+refs/heads/${releaseBranch}:${local}`]);
  if (fetched.status !== 0) fail('release branch could not be fetched from this repository', out);
  if (git(['rev-parse', '--verify', local]).stdout.trim() !== releaseSha) fail('fetched release ref moved during authorization', out);
  if (git(['cat-file', '-t', releaseSha]).stdout.trim() !== 'commit') fail('release SHA is not a commit', out);
  if (git(['cat-file', '-t', baselineSha]).stdout.trim() !== 'commit') fail('baseline SHA is not a commit in this repository', out);
  if (git(['merge-base', '--is-ancestor', baselineSha, releaseSha]).status !== 0) fail('baseline is not an ancestor of the release', out);
  const releaseTree = git(['rev-parse', `${releaseSha}^{tree}`]).stdout.trim();
  const baselineTree = git(['rev-parse', `${baselineSha}^{tree}`]).stdout.trim();
  if (!FULL_SHA.test(releaseTree) || !FULL_SHA.test(baselineTree)) fail('tree identity could not be read', out);

  const diff = git(['diff', '--name-status', '--find-renames', '--no-color', baselineSha, releaseSha]);
  if (diff.status !== 0) fail('changed-file set could not be read', out);
  const parsed = parseNameStatus(diff.stdout);
  if (parsed.error) fail(parsed.error, out);
  if (parsed.entries.length === 0) fail('release changes no files', out);

  const readBlob = (side, file) => {
    const res = git(['cat-file', 'blob', `${side === 'baseline' ? baselineSha : releaseSha}:${file}`]);
    return res.status === 0 ? res.stdout : null;
  };
  const readBlobBytes = (side, file) => {
    const res = git(['cat-file', 'blob', `${side === 'baseline' ? baselineSha : releaseSha}:${file}`], { buffer: true });
    return res.status === 0 ? res.stdout : null;
  };
  const transitionErrors = testTransitionErrors();
  if (transitionErrors.length) fail(`approved test transitions are malformed: ${transitionErrors.join('; ')}`, out);
  const scopeCtx = { identity: { baselineSha, releaseSha, releaseTree }, readBlobBytes };
  const violations = scopeViolations(parsed.entries, readBlob, scopeCtx);
  const approvedTestTransitions = parsed.entries
    .map(e => approvedTestTransition(e, scopeCtx))
    .filter(Boolean)
    .map(t => ({ id: t.id, path: t.path, before: t.before, after: t.after }));

  const record = {
    ok: violations.length === 0,
    releaseSha,
    releaseBranch,
    releaseTree,
    baselineSha,
    baselineTree,
    baselineRecord: approved,
    changedFiles: parsed.entries.length,
    changedFilesSha256: sha256(diff.stdout.replace(/\r\n/g, '\n')),
    approvedTestTransitions,
    violations,
  };
  writeFileSync(path.join(out, 'changed-files.tsv'), diff.stdout);
  writeFileSync(path.join(out, 'changed-files.txt'), parsed.entries.map(e => e.path).join('\n') + '\n');
  writeFileSync(path.join(out, 'authorize.json'), JSON.stringify(record, null, 1));
  if (env.GITHUB_OUTPUT) {
    writeFileSync(env.GITHUB_OUTPUT, `release_tree=${releaseTree}\nbaseline_tree=${baselineTree}\n`, { flag: 'a' });
  }
  if (violations.length) {
    console.error('RELEASE_EXACT_SHA: SCOPE_VIOLATION');
    for (const v of violations) console.error(`SCOPE ${v.path}: ${v.why}`);
    process.exit(1);
  }
  console.log(`RELEASE_EXACT_SHA: AUTHORIZED ${releaseSha} tree ${releaseTree} baseline ${baselineSha} files ${parsed.entries.length}`);
}

// Provenance against a historical baseline, in two independent parts:
// 1. The baseline's own verifier, recognized only by the reviewed blob ids and sha256 digests in
//    release-production-baselines.json, classifies base...release and must report PASS.
// 2. The CURRENT trusted policy (main's verifier, itself pinned by reviewed digests) classifies the
//    same diff independently; every path must be clear.
// Any other verifier version, a changed current policy, or a critical path fails closed. The
// founder-evidence route is not available here: exact-SHA releases may not touch critical paths.
export function checkVerifierRecord(record, readHistorical, readCurrent) {
  const errors = [];
  const historical = record?.verifier?.historical || {};
  const current = record?.verifier?.currentPolicy || {};
  for (const file of VERIFIER_FILES) {
    const h = historical[file];
    const c = current[file];
    if (!h?.blob || !h?.sha256 || !c?.sha256) { errors.push(`no reviewed digest for ${file}`); continue; }
    const hist = readHistorical(file);
    if (!hist || hist.blob !== h.blob || sha256(hist.bytes) !== h.sha256) errors.push(`baseline ${file} is not the reviewed historical verifier`);
    const cur = readCurrent(file);
    if (!cur || sha256(cur) !== c.sha256) errors.push(`current ${file} is not the reviewed trusted policy`);
  }
  return errors;
}

export async function provenance(env = process.env) {
  const out = env.OUT_DIR || '.';
  mkdirSync(out, { recursive: true });
  const releaseSha = String(env.RELEASE_SHA || '');
  const baselineSha = String(env.BASELINE_SHA || '');
  if (!FULL_SHA.test(releaseSha) || !FULL_SHA.test(baselineSha)) fail('full release and baseline SHAs are required', out, 'provenance.json');
  const { record } = loadRecord(env, baselineSha);
  if (!record) fail('baseline_sha is not an approved production baseline', out, 'provenance.json');

  const readHistorical = file => {
    const blob = git(['rev-parse', `${baselineSha}:${file}`]).stdout.trim();
    const bytes = git(['cat-file', 'blob', `${baselineSha}:${file}`], { buffer: true });
    return bytes.status === 0 && FULL_SHA.test(blob) ? { blob, bytes: bytes.stdout } : null;
  };
  const policyDir = env.GITHUB_ACTIONS === 'true' ? MODULE_DIR : (env.PARQUEEN_RELEASE_POLICY_DIR || MODULE_DIR);
  const readCurrent = file => {
    const p = path.join(policyDir, path.basename(file));
    return existsSync(p) ? readFileSync(p) : null;
  };
  const errors = checkVerifierRecord(record, readHistorical, readCurrent);
  if (errors.length) fail(errors.join('; '), out, 'provenance.json');

  // 1. Historical verifier, run from exactly the reviewed bytes.
  const work = mkdtempSync(path.join(tmpdir(), 'pq-hist-verifier-'));
  let historical;
  try {
    for (const file of VERIFIER_FILES) {
      mkdirSync(path.join(work, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(work, file), readHistorical(file).bytes);
    }
    const run = spawnSync(process.execPath, [path.join(work, 'scripts/ci/provenance-change-guard.mjs')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'release_exact_sha',
        PR_BASE_SHA: baselineSha,
        PR_HEAD_SHA: releaseSha,
        PARQUEEN_PROVENANCE_SIGNING_KEY: '',
      },
    });
    historical = { status: run.status, output: `${run.stdout}${run.stderr}` };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  writeFileSync(path.join(out, 'provenance-historical.txt'), historical.output);
  const historicalPass = historical.status === 0 && historical.output.split(/\r?\n/).includes('PROVENANCE_GUARD: PASS');

  // 2. Independent classification under the current trusted policy.
  const guard = await import(pathToFileURL(path.join(policyDir, 'provenance-change-guard.mjs')).href);
  const diff = git(['diff', '--name-status', '--find-renames', `${baselineSha}...${releaseSha}`]);
  const parsed = diff.status === 0 ? guard.pathsFromNameStatus(diff.stdout) : { error: 'git diff could not be read' };
  const classified = parsed.error ? [] : parsed.files.map(f => ({ file: f, decision: guard.decisionForPath(f) }));
  const notClear = classified.filter(c => c.decision !== 'clear');
  const currentPass = !parsed.error && classified.length > 0 && notClear.length === 0;

  const result = {
    ok: historicalPass && currentPass,
    historicalVerifier: { pass: historicalPass, status: historical.status },
    currentPolicy: { pass: currentPass, files: classified.length, notClear, error: parsed.error || null },
    digests: record.verifier,
  };
  writeFileSync(path.join(out, 'provenance.json'), JSON.stringify(result, null, 1));
  if (!result.ok) {
    console.error('RELEASE_EXACT_SHA: PROVENANCE_FAIL_CLOSED');
    if (!historicalPass) console.error('historical verifier did not report PROVENANCE_GUARD: PASS');
    for (const c of notClear) console.error(`CURRENT_POLICY ${c.decision} ${c.file}`);
    if (parsed.error) console.error(parsed.error);
    process.exit(1);
  }
  console.log(`RELEASE_EXACT_SHA: PROVENANCE_PASS historical=PASS current=${classified.length} clear`);
}

export function recheck(env = process.env) {
  const remote = remoteBranchSha(String(env.RELEASE_BRANCH || ''));
  if (remote.error) fail(remote.error);
  if (remote.sha !== env.RELEASE_SHA) fail(`release branch moved to ${remote.sha} during verification`);
  console.log('RELEASE_EXACT_SHA: BRANCH_UNCHANGED');
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(name => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// ---------------------------------------------------------------------------------------------
// CodeQL: baseline-aware comparison.
//
// The release and the approved production baseline are analyzed in the same workflow run with the
// same pinned CodeQL action, query suite, build mode and category, without upload. The action's
// post-processed SARIF (`post-processed-sarif-path`, the same fingerprinted SARIF it would upload)
// of both sides is compared here. Nothing is suppressed: every result on either side is
// classified and reported.
//
//   new        release result with no baseline counterpart                         -> FAIL
//   worsened   same security finding, but more severe, or new message lines or
//              new data-flow sources                                                -> FAIL
//   changed    security finding whose fingerprint changed (matched only by context) -> FAIL
//   ambiguous  cannot be paired 1:1, or its source context cannot be read           -> FAIL
//   unchanged  same rule, path and fingerprint (non-security: or a unique same
//              rule/path/message pair after a line edit)                            -> ok
//   resolved   baseline result absent from the release                              -> ok (reported)
//
// An unchanged security finding of high or critical severity (security-severity >= 7.0) that sits
// in, or flows through, a file the release changes is not silently inherited: it needs an approved,
// unexpired risk acceptance bound to this exact finding and release identity
// (release-codeql-risk-acceptances.json, provenance-critical, so adding one needs founder-signed
// evidence). Without one the comparison is BLOCKED (exit 2), never PASS.
// Missing, invalid or inconsistent SARIF on either side fails closed.
// ---------------------------------------------------------------------------------------------

export const RISK_ACCEPTANCES_FILE = path.join(MODULE_DIR, 'release-codeql-risk-acceptances.json');
export const HIGH_SECURITY_SEVERITY = 7.0;
export const MAX_ACCEPTANCE_DAYS = 30;
const LEVEL_RANK = { none: 0, note: 1, warning: 2, error: 3 };

// Local tests may point at a fixture record. Inside GitHub Actions only the reviewed file counts.
export function riskAcceptancesPath(env = process.env) {
  if (env.GITHUB_ACTIONS === 'true') return RISK_ACCEPTANCES_FILE;
  return env.PARQUEEN_RELEASE_RISK_ACCEPTANCES ? path.resolve(env.PARQUEEN_RELEASE_RISK_ACCEPTANCES) : RISK_ACCEPTANCES_FILE;
}

const physical = loc => {
  const p = loc?.physicalLocation;
  const uri = p?.artifactLocation?.uri;
  const line = p?.region?.startLine;
  if (typeof uri !== 'string' || !uri || /^[a-z][a-z0-9+.-]*:|^\//i.test(uri) || uri.split('/').includes('..')) return null;
  if (!Number.isInteger(line) || line < 1) return null;
  return { file: normalize(uri), line };
};

// One SARIF result as a comparable finding, or an error. Rule metadata comes from the run itself.
export function sarifFinding(result, rules, label) {
  const rule = result?.ruleId || result?.rule?.id;
  if (typeof rule !== 'string' || !rule) return { error: `${label}: result without a rule id` };
  const meta = rules.get(rule);
  if (!meta) return { error: `${label}: no rule metadata for ${rule}` };
  const at = physical(result.locations?.[0]);
  if (!at) return { error: `${label}: ${rule} has no usable repository-relative primary location` };
  const fp = result.partialFingerprints?.primaryLocationLineHash;
  if (typeof fp !== 'string' || !/^[0-9a-f]{8,}:[0-9]+$/.test(fp)) return { error: `${label}: ${rule} at ${at.file}:${at.line} has no primaryLocationLineHash fingerprint` };
  const tags = Array.isArray(meta.properties?.tags) ? meta.properties.tags : [];
  const rawSeverity = meta.properties?.['security-severity'];
  const severity = rawSeverity == null ? null : Number(rawSeverity);
  if (rawSeverity != null && !Number.isFinite(severity)) return { error: `${label}: ${rule} has an invalid security-severity` };
  const level = result.level || meta.defaultConfiguration?.level || 'warning';
  if (!(level in LEVEL_RANK)) return { error: `${label}: ${rule} has an invalid level ${level}` };
  const flows = [];
  const flowFiles = new Set([at.file]);
  for (const flow of result.codeFlows || []) {
    for (const thread of flow?.threadFlows || []) {
      const steps = (thread?.locations || []).map(s => physical(s?.location));
      if (!steps.length || steps.some(s => !s)) return { error: `${label}: ${rule} at ${at.file}:${at.line} has an unreadable data-flow path` };
      for (const s of steps) flowFiles.add(s.file);
      flows.push(steps[0]);
    }
  }
  const text = String(result.message?.text ?? '');
  return {
    finding: {
      rule, file: at.file, line: at.line, fp, level,
      security: tags.includes('security') || rawSeverity != null,
      severity,
      message: text,
      messageLines: [...new Set(text.split(/\r?\n/).map(l => l.trim()).filter(Boolean))].sort(),
      sources: flows,
      flowFiles: [...flowFiles].sort(),
    },
  };
}

// One subject's SARIF documents for one language. Every inconsistency is an error (fail closed).
export function readSarifSubject(docs, label) {
  const errors = [];
  const findings = [];
  const ruleIds = new Set();
  const versions = new Set();
  const categories = new Set();
  if (!Array.isArray(docs) || docs.length === 0) return { errors: [`${label}: no SARIF output`], findings, ruleIds: [] };
  if (docs.length !== 1) errors.push(`${label}: expected exactly one SARIF file, found ${docs.length}`);
  let runs = 0;
  for (const doc of docs) {
    if (doc?.error) { errors.push(`${label}: ${doc.error}`); continue; }
    if (doc?.version !== '2.1.0' || !Array.isArray(doc.runs)) { errors.push(`${label}: not a SARIF 2.1.0 document`); continue; }
    for (const run of doc.runs) {
      runs += 1;
      const driver = run?.tool?.driver;
      if (driver?.name !== 'CodeQL') errors.push(`${label}: analysis tool is ${JSON.stringify(driver?.name)}, not CodeQL`);
      if (!driver?.semanticVersion) errors.push(`${label}: CodeQL version is missing`);
      versions.add(driver?.semanticVersion);
      categories.add(run?.automationDetails?.id ?? null);
      if ((run?.invocations || []).some(i => i?.executionSuccessful === false)) errors.push(`${label}: CodeQL reported an unsuccessful execution`);
      const rules = new Map();
      for (const component of [driver, ...(run?.tool?.extensions || [])]) {
        for (const r of component?.rules || []) if (r?.id) { rules.set(r.id, r); ruleIds.add(r.id); }
      }
      if (!Array.isArray(run?.results)) { errors.push(`${label}: run has no results array`); continue; }
      for (const result of run.results) {
        const r = sarifFinding(result, rules, label);
        if (r.error) errors.push(r.error); else findings.push(r.finding);
      }
    }
  }
  if (runs === 0) errors.push(`${label}: SARIF contains no runs`);
  if (versions.size > 1) errors.push(`${label}: mixed CodeQL versions`);
  if (categories.size > 1) errors.push(`${label}: mixed analysis categories`);
  if (ruleIds.size === 0) errors.push(`${label}: no CodeQL rules were recorded, so no queries are known to have run`);
  return { errors, findings, ruleIds: [...ruleIds].sort(), version: [...versions][0] ?? null, category: [...categories][0] ?? null };
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const ACCEPTANCE_FIELDS = ['id', 'language', 'ruleId', 'path', 'primaryLocationLineHash', 'releaseSha', 'releaseTree', 'baselineSha',
  'securitySeverity', 'approvedBy', 'approvedAt', 'expiresAt', 'reason', 'review', 'remediation'];

// Structural validation of the acceptance record. A malformed entry fails closed; it never matches.
export function acceptanceErrors(record) {
  const errors = [];
  const list = record?.acceptances;
  if (!Array.isArray(list)) return ['risk acceptance record has no acceptances array'];
  const ids = new Set();
  for (const [i, a] of list.entries()) {
    const at = `acceptance ${a?.id ?? i}`;
    for (const k of ACCEPTANCE_FIELDS) if (a?.[k] == null || a[k] === '') errors.push(`${at}: ${k} is required`);
    if (a?.id != null) { if (ids.has(a.id)) errors.push(`${at}: duplicate id`); ids.add(a.id); }
    for (const k of ['releaseSha', 'releaseTree', 'baselineSha']) if (a?.[k] != null && !FULL_SHA.test(a[k])) errors.push(`${at}: ${k} must be a full SHA`);
    if (a?.primaryLocationLineHash != null && !/^[0-9a-f]{8,}:[0-9]+$/.test(a.primaryLocationLineHash)) errors.push(`${at}: invalid fingerprint`);
    if (a?.securitySeverity != null && !Number.isFinite(Number(a.securitySeverity))) errors.push(`${at}: invalid securitySeverity`);
    const approved = ISO.test(a?.approvedAt || '') ? Date.parse(a.approvedAt) : NaN;
    const expires = ISO.test(a?.expiresAt || '') ? Date.parse(a.expiresAt) : NaN;
    if (!Number.isFinite(approved) || !Number.isFinite(expires)) errors.push(`${at}: approvedAt and expiresAt must be UTC ISO timestamps`);
    else if (expires <= approved) errors.push(`${at}: expires before it is approved`);
    else if (expires - approved > MAX_ACCEPTANCE_DAYS * 86400000) errors.push(`${at}: lifetime exceeds ${MAX_ACCEPTANCE_DAYS} days`);
  }
  return errors;
}

// The acceptance that covers this exact finding for this exact release, if any, and why others do not.
export function matchAcceptance(finding, acceptances, identity, now) {
  const notes = [];
  for (const a of acceptances || []) {
    if (a.ruleId !== finding.rule || a.path !== finding.file || a.primaryLocationLineHash !== finding.fp) continue;
    if (a.language !== identity.language) { notes.push(`${a.id}: other language`); continue; }
    if (a.releaseSha !== identity.releaseSha || a.releaseTree !== identity.releaseTree || a.baselineSha !== identity.baselineSha) {
      notes.push(`${a.id}: bound to another release or baseline`); continue;
    }
    if (Number(a.securitySeverity) !== finding.severity) { notes.push(`${a.id}: severity differs from the finding`); continue; }
    if (now < Date.parse(a.approvedAt)) { notes.push(`${a.id}: not yet valid`); continue; }
    if (now >= Date.parse(a.expiresAt)) { notes.push(`${a.id}: expired ${a.expiresAt}`); continue; }
    return { acceptance: a, notes };
  }
  return { acceptance: null, notes };
}

const brief = f => ({ rule: f.rule, file: f.file, line: f.line, fingerprint: f.fp, level: f.level, security: f.security, severity: f.severity, message: f.message.split(/\r?\n/)[0] });

export function compareCodeql({ baseline, release, changed = [], acceptances = { acceptances: [] }, identity = {}, now = Date.now(), readLine } = {}) {
  const errors = [...(baseline?.errors || []), ...(release?.errors || [])];
  errors.push(...acceptanceErrors(acceptances));
  for (const k of ['releaseSha', 'releaseTree', 'baselineSha']) if (!FULL_SHA.test(identity[k] || '')) errors.push(`comparison identity ${k} is missing`);
  if (!identity.language) errors.push('comparison identity language is missing');
  if (baseline && release && !baseline.errors?.length && !release.errors?.length) {
    if (baseline.version !== release.version) errors.push(`CodeQL versions differ (baseline ${baseline.version}, release ${release.version})`);
    if (baseline.category !== release.category) errors.push('analysis categories differ');
    if (stableJson(baseline.ruleIds) !== stableJson(release.ruleIds)) errors.push('baseline and release were not analyzed with the same query set');
  }
  const empty = { new: [], worsened: [], changed: [], ambiguous: [], unchanged: [], resolved: [], accepted: [], needsAcceptance: [] };
  if (errors.length) return { result: 'FAIL', errors, ...empty, counts: {} };

  const changedSet = new Set(changed.map(normalize));
  const out = structuredClone(empty);
  const key = f => `${f.rule}\u0000${f.file}\u0000${f.fp}`;
  const group = (list, k) => list.reduce((m, f) => m.set(k(f), [...(m.get(k(f)) || []), f]), new Map());
  const bByKey = group(baseline.findings, key);
  const rByKey = group(release.findings, key);
  const pairs = [];
  const restB = [];
  const restR = [];
  for (const [k, rs] of rByKey) {
    const bs = bByKey.get(k) || [];
    if (rs.length === 1 && bs.length === 1) pairs.push({ b: bs[0], r: rs[0], by: 'fingerprint' });
    else if (bs.length === 0) restR.push(...rs);
    else {
      // CodeQL gives several results on one line the same fingerprint (e.g. two unused variables).
      // Pair those by identical message, in line order; identical copies pair by count. A copy only
      // the release has is new and one only the baseline has is resolved. If both sides keep
      // leftovers, which one changed cannot be told apart: ambiguous.
      const byMsg = list => group([...list].sort((x, y) => x.line - y.line), f => f.messageLines.join('\n'));
      const bm = byMsg(bs);
      const leftR = [];
      const leftB = [];
      for (const [m, rl] of byMsg(rs)) {
        const bl = bm.get(m) || [];
        const n = Math.min(rl.length, bl.length);
        for (let i = 0; i < n; i += 1) pairs.push({ b: bl[i], r: rl[i], by: 'fingerprint', peers: bs });
        leftR.push(...rl.slice(n));
        leftB.push(...bl.slice(n));
      }
      for (const [m, bl] of bm) if (!rs.some(r => r.messageLines.join('\n') === m)) leftB.push(...bl);
      if (leftR.length && leftB.length) {
        for (const r of leftR) out.ambiguous.push({ ...brief(r), why: `fingerprint shared by ${rs.length} release and ${bs.length} baseline results whose messages differ` });
      } else {
        for (const r of leftR) out.new.push({ ...brief(r), why: 'additional result with an existing fingerprint' });
        for (const b of leftB) out.resolved.push(brief(b));
      }
    }
  }
  for (const [k, bs] of bByKey) if (!rByKey.has(k)) restB.push(...bs);

  // Second pass, for findings whose line text changed: same rule, path and message, 1:1 only.
  const ctx = f => `${f.rule}\u0000${f.file}\u0000${f.messageLines.join('\n')}`;
  const bByCtx = group(restB, ctx);
  const rByCtx = group(restR, ctx);
  const usedB = new Set();
  for (const [k, rs] of rByCtx) {
    const bs = bByCtx.get(k) || [];
    if (bs.length === 0) { for (const r of rs) out.new.push({ ...brief(r), why: 'no baseline counterpart' }); continue; }
    for (const b of bs) usedB.add(b);
    if (rs.length !== 1 || bs.length !== 1) {
      for (const r of rs) out.ambiguous.push({ ...brief(r), why: `${rs.length} release and ${bs.length} baseline candidates share rule, path and message` });
      continue;
    }
    const [r] = rs; const [b] = bs;
    if (r.security || b.security) out.changed.push({ ...brief(r), baselineLine: b.line, baselineFingerprint: b.fp, why: 'security finding changed fingerprint; it cannot be shown to be the same finding' });
    else pairs.push({ b, r, by: 'context' });
  }
  for (const b of restB) if (!usedB.has(b)) out.resolved.push(brief(b));

  // Worsening, for security findings paired by fingerprint.
  const sourceContexts = (side, f) => f.sources.map(s => {
    const text = typeof readLine === 'function' ? readLine(side, s.file, s.line) : null;
    return text == null ? null : `${s.file}\u0000${String(text).trim()}`;
  });
  for (const { b, r, by, peers } of pairs) {
    const entry = { ...brief(r), baselineLine: b.line, matchedBy: by };
    if (r.security || b.security) {
      const why = [];
      if (LEVEL_RANK[r.level] > LEVEL_RANK[b.level]) why.push(`level ${b.level} -> ${r.level}`);
      if ((r.severity ?? 0) > (b.severity ?? 0)) why.push(`security-severity ${b.severity} -> ${r.severity}`);
      const newLines = r.messageLines.filter(l => !b.messageLines.includes(l));
      if (newLines.length) why.push(`new message line(s): ${newLines.join(' | ')}`);
      const rs = sourceContexts('release', r);
      // Results sharing one fingerprint are compared against the sources of all of them.
      const bs = (peers || [b]).flatMap(p => sourceContexts('baseline', p));
      if (rs.includes(null) || bs.includes(null)) {
        out.ambiguous.push({ ...entry, why: 'data-flow source context could not be read' });
        continue;
      }
      const fresh = [...new Set(rs)].filter(s => !bs.includes(s));
      if (fresh.length) why.push(`new data-flow source(s): ${fresh.map(s => s.replace('\u0000', ': ')).join(' | ')}`);
      if (why.length) { out.worsened.push({ ...entry, why: why.join('; ') }); continue; }
    }
    out.unchanged.push(entry);
    const high = r.security && (r.severity == null || r.severity >= HIGH_SECURITY_SEVERITY);
    if (high && r.flowFiles.some(f => changedSet.has(f))) {
      const { acceptance, notes } = matchAcceptance(r, acceptances.acceptances, identity, now);
      if (acceptance) out.accepted.push({ ...entry, acceptance: acceptance.id, expiresAt: acceptance.expiresAt, approvedBy: acceptance.approvedBy });
      else out.needsAcceptance.push({ ...entry, flowFiles: r.flowFiles.filter(f => changedSet.has(f)), notes });
    }
  }

  const counts = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.length]));
  counts.baselineTotal = baseline.findings.length;
  counts.releaseTotal = release.findings.length;
  const failing = out.new.length + out.worsened.length + out.changed.length + out.ambiguous.length;
  const result = failing ? 'FAIL' : out.needsAcceptance.length ? 'BLOCKED' : 'PASS';
  return { result, errors: [], ...out, counts };
}

function readSarifDir(dir) {
  if (!dir || !existsSync(dir)) return [];
  return walk(dir).filter(f => f.endsWith('.sarif') && !f.endsWith('.quality.sarif')).map(f => {
    try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return { error: `${path.basename(f)} is not valid JSON` }; }
  });
}

// node scripts/ci/release-exact-sha.mjs codeql-compare
//   env LANGUAGE, BASELINE_SARIF_DIR, RELEASE_SARIF_DIR, AUTHORIZE_JSON, CHANGED_FILES, OUT_DIR, RELEASE_SHA, BASELINE_SHA
// Exit 0 PASS, 2 BLOCKED (approved risk acceptance required), 1 FAIL.
export function codeqlCompare(env = process.env) {
  const out = env.OUT_DIR || '.';
  mkdirSync(out, { recursive: true });
  const finish = (report) => {
    writeFileSync(path.join(out, 'comparison.json'), JSON.stringify(report, null, 1));
    const c = report.counts || {};
    console.log(`CODEQL_COMPARE ${env.LANGUAGE}: ${report.result} new=${c.new ?? '-'} worsened=${c.worsened ?? '-'} changed=${c.changed ?? '-'} ambiguous=${c.ambiguous ?? '-'} unchanged=${c.unchanged ?? '-'} resolved=${c.resolved ?? '-'} accepted=${c.accepted ?? '-'} needs-acceptance=${c.needsAcceptance ?? '-'} (baseline ${c.baselineTotal ?? '-'}, release ${c.releaseTotal ?? '-'})`);
    for (const e of report.errors || []) console.log(`CODEQL_ERROR ${e}`);
    for (const k of ['new', 'worsened', 'changed', 'ambiguous', 'needsAcceptance', 'accepted']) {
      for (const f of report[k] || []) console.log(`CODEQL ${k.toUpperCase()} ${f.rule} ${f.file}:${f.line}${f.why ? ` (${f.why})` : ''}${f.acceptance ? ` [${f.acceptance} until ${f.expiresAt}]` : ''}`);
    }
    process.exit(report.result === 'PASS' ? 0 : report.result === 'BLOCKED' ? 2 : 1);
  };
  const auth = readJson(env.AUTHORIZE_JSON || '');
  const identity = {
    language: String(env.LANGUAGE || ''),
    releaseSha: auth?.ok ? auth.releaseSha : null,
    releaseTree: auth?.ok ? auth.releaseTree : null,
    baselineSha: auth?.ok ? auth.baselineSha : null,
  };
  const preErrors = [];
  if (!auth?.ok) preErrors.push('authorization evidence is missing or not ok');
  if (auth?.ok && (auth.releaseSha !== env.RELEASE_SHA || auth.baselineSha !== env.BASELINE_SHA)) preErrors.push('authorization identity does not match the dispatched identity');
  for (const [side, dir, sha] of [['baseline', env.BASELINE_SARIF_DIR, identity.baselineSha], ['release', env.RELEASE_SARIF_DIR, identity.releaseSha]]) {
    const subject = readText(path.join(dir || '', 'subject.txt'))?.trim();
    if (!sha || subject !== sha) preErrors.push(`${side} SARIF is not bound to ${sha ?? 'the authorized commit'} (subject.txt ${subject ?? 'missing'})`);
  }
  let acceptances = null;
  try { acceptances = JSON.parse(readFileSync(riskAcceptancesPath(env), 'utf8')); } catch { preErrors.push('risk acceptance record is missing or invalid JSON'); }
  const changed = (readText(env.CHANGED_FILES || '') ?? '').split(/\r?\n/).filter(Boolean);
  if (!changed.length) preErrors.push('changed-file list is missing');
  if (preErrors.length) return finish({ result: 'FAIL', errors: preErrors, counts: {} });

  const cache = new Map();
  const readLine = (side, file, line) => {
    const sha = side === 'release' ? identity.releaseSha : identity.baselineSha;
    const k = `${sha}:${file}`;
    if (!cache.has(k)) {
      const r = git(['cat-file', 'blob', k]);
      cache.set(k, r.status === 0 ? r.stdout.split(/\r?\n/) : null);
    }
    const lines = cache.get(k);
    return lines && line >= 1 && line <= lines.length ? lines[line - 1] : null;
  };
  const report = compareCodeql({
    baseline: readSarifSubject(readSarifDir(env.BASELINE_SARIF_DIR), 'baseline'),
    release: readSarifSubject(readSarifDir(env.RELEASE_SARIF_DIR), 'release'),
    changed, acceptances, identity, readLine, now: Date.now(),
  });
  finish({ language: identity.language, identity, comparedAt: new Date().toISOString(), ...report });
}

// The exact set of verify-job outcomes the workflow records, in order.
export const EXPECTED_CHECKS = [
  'npm-ci', 'functions-npm-ci', 'playwright-install', 'unit-tests', 'typecheck', 'production-build',
  'posthog-release', 'e2e', 'functions-npm10-ci', 'sharp-smoke', 'firebase-cli', 'functions-index-load',
  'functions-integration', 'functions-isolated', 'firestore-rules', 'analytics-consent-emulator', 'storage-rules',
];
export const CODEQL_LANGUAGES = ['javascript-typescript', 'actions'];

export function failedTests(vitestJson) {
  const failed = [];
  for (const file of vitestJson?.testResults || []) {
    const rel = normalize(file.name).replace(/^.*?\/(?=(functions|utils|views|components|scripts|i18n|services|e2e)\/)/, '');
    if (file.status === 'failed' && !(file.assertionResults || []).some(a => a.status === 'failed')) failed.push(`${rel} [suite]`);
    for (const a of file.assertionResults || []) {
      if (a.status === 'failed') failed.push(`${rel} > ${(a.ancestorTitles || []).concat(a.title).join(' > ')}`);
    }
  }
  return failed.sort();
}

// Strict: every line is `<expected check>\t<0|1>`, no duplicates, nothing missing, nothing extra.
export function parseOutcomes(text) {
  const outcomes = {};
  const errors = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line) continue;
    const m = /^([a-z0-9-]+)\t([01])$/.exec(line);
    if (!m) { errors.push(`malformed outcome line: ${JSON.stringify(line.slice(0, 80))}`); continue; }
    if (!EXPECTED_CHECKS.includes(m[1])) { errors.push(`unexpected check ${m[1]}`); continue; }
    if (m[1] in outcomes) { errors.push(`duplicate check ${m[1]}`); continue; }
    outcomes[m[1]] = Number(m[2]);
  }
  for (const name of EXPECTED_CHECKS) if (!(name in outcomes)) errors.push(`missing check ${name}`);
  return { outcomes, errors };
}

const readText = file => (existsSync(file) ? readFileSync(file, 'utf8') : null);

// `sha256sum` output for every file in dist/ ("<64 hex><two spaces or space+*>./<path>").
const MANIFEST_LINE = /^[0-9a-f]{64} [ *]\.\/\S(?:.*\S)?$/;

export function manifestErrors(text) {
  if (text == null) return ['dist-manifest.sha256 is missing after a successful production build'];
  const lines = text.split(/\r?\n/).filter(l => l.length > 0);
  if (lines.length === 0) return ['dist-manifest.sha256 is empty after a successful production build'];
  const errors = [];
  const bad = lines.filter(l => !MANIFEST_LINE.test(l));
  if (bad.length) errors.push(`dist-manifest.sha256 has ${bad.length} malformed line(s)`);
  const paths = lines.filter(l => MANIFEST_LINE.test(l)).map(l => l.slice(66).replace(/^\*/, '').trim());
  if (new Set(paths).size !== paths.length) errors.push('dist-manifest.sha256 lists a path twice');
  if (!paths.includes('./index.html')) errors.push('dist-manifest.sha256 has no ./index.html entry');
  return errors;
}

// Test-report and build-artifact consistency for one subject. Applied to BOTH release and baseline.
// A recorded success needs real evidence; a recorded failure must not be contradicted by a clean report.
export function subjectIntegrityErrors(subject) {
  const errors = [];
  const tests = subject?.outcomes?.['unit-tests'];
  const v = subject?.vitest;
  if (tests === 0) {
    if (!v) errors.push('unit-tests passed without a valid vitest.json');
    else {
      if (!(Number.isInteger(v.numTotalTests) && v.numTotalTests > 0)) errors.push('vitest.json reports no tests');
      if (v.numFailedTests !== 0) errors.push('vitest.json reports failed tests while unit-tests passed');
      if (v.success === false) errors.push('vitest.json reports success=false while unit-tests passed');
      if ((subject.failedTests || []).length) errors.push('vitest.json lists failed tests while unit-tests passed');
    }
  } else if (tests === 1 && v && v.numFailedTests === 0 && !(subject.failedTests || []).length && v.success !== false) {
    errors.push('unit-tests failed but vitest.json reports a clean run');
  }
  if (subject?.outcomes?.['production-build'] === 0) errors.push(...manifestErrors(subject.manifest));
  return errors;
}

// Reads one verify job's evidence. Any missing or malformed part is an error, never a default.
export function subjectEvidence(dir) {
  const errors = [];
  if (!existsSync(dir)) return { errors: ['evidence directory is missing'] };
  const head = readText(path.join(dir, 'head.txt'))?.trim();
  const tree = readText(path.join(dir, 'tree.txt'))?.trim();
  if (!FULL_SHA.test(head || '')) errors.push('head.txt is missing or malformed');
  if (!FULL_SHA.test(tree || '')) errors.push('tree.txt is missing or malformed');
  const outcomesText = readText(path.join(dir, 'outcomes.tsv'));
  if (outcomesText == null) errors.push('outcomes.tsv is missing');
  const parsed = parseOutcomes(outcomesText ?? '');
  if (outcomesText != null) errors.push(...parsed.errors);
  let vitest = null;
  const vitestText = readText(path.join(dir, 'vitest.json'));
  if (vitestText != null) {
    try { vitest = JSON.parse(vitestText); } catch { errors.push('vitest.json is malformed'); }
  }
  const subject = {
    head, tree, errors,
    outcomes: parsed.outcomes,
    vitest,
    failedTests: vitest ? failedTests(vitest) : null,
    manifest: readText(path.join(dir, 'dist-manifest.sha256')),
  };
  errors.push(...subjectIntegrityErrors(subject));
  return subject;
}

function exitCode(file) {
  const text = readText(file);
  if (text == null) return { error: 'missing' };
  const m = /^\s*(\d+)\s*$/.exec(text);
  return m ? { code: Number(m[1]) } : { error: 'malformed' };
}

// PASS needs complete, consistent evidence for BOTH subjects and every mandatory check green.
// Anything missing, malformed or unknown is FAIL. A failure shared with the baseline under the
// same CI is BLOCKED (founder disposition required), never PASS.
export function disposition({ auth, provenance: prov, branchUnchanged, release, baseline, gitleaks, codeql }) {
  const fails = [];
  const blocked = [];
  if (!auth?.ok) fails.push('authorization or scope check failed or is missing');
  if (!prov?.ok) fails.push('provenance check failed or is missing');
  if (branchUnchanged !== true) fails.push('release branch head re-check did not succeed');
  for (const [label, subject, sha, tree] of [
    ['release', release, auth?.releaseSha, auth?.releaseTree],
    ['baseline', baseline, auth?.baselineSha, auth?.baselineTree],
  ]) {
    if (!subject) { fails.push(`${label} evidence is missing`); continue; }
    // Re-validated here so evidence assembled any other way gets the same checks.
    for (const e of new Set([...(subject.errors || []), ...subjectIntegrityErrors(subject)])) fails.push(`${label}: ${e}`);
    if (!FULL_SHA.test(sha || '') || subject.head !== sha) fails.push(`${label} commit identity does not match`);
    if (!FULL_SHA.test(tree || '') || subject.tree !== tree) fails.push(`${label} tree identity does not match`);
  }
  if (gitleaks?.code !== 0) fails.push(`secret scan ${gitleaks?.error ?? `exit ${gitleaks?.code}`}`);
  // CodeQL baseline comparison: 0 PASS, 2 BLOCKED (an unchanged high-severity security finding in
  // changed code has no approved, unexpired risk acceptance), anything else FAIL.
  for (const lang of CODEQL_LANGUAGES) {
    const r = codeql?.[lang];
    if (r?.code === 2) blocked.push(`CodeQL ${lang}: unchanged high-severity security finding(s) in changed code need an approved risk acceptance`);
    else if (r?.code !== 0) fails.push(`CodeQL ${lang} ${r?.error ?? `exit ${r?.code}`}`);
  }
  if (fails.length) return { result: 'FAIL', reasons: [...fails, ...blocked.map(b => `blocked: ${b}`)] };

  for (const check of EXPECTED_CHECKS) {
    if (release.outcomes[check] === 0) continue;
    if (check === 'unit-tests') {
      if (!release.failedTests?.length || !baseline.failedTests) {
        fails.push('unit-tests failed without comparable per-test results');
        continue;
      }
      const shared = new Set(baseline.failedTests);
      const fresh = release.failedTests.filter(t => !shared.has(t));
      if (fresh.length) fails.push(`unit-tests new failures: ${fresh.join('; ')}`);
      else blocked.push(`unit-tests: ${release.failedTests.length} failure(s) also fail on the baseline`);
    } else if (baseline.outcomes[check] === 1) {
      blocked.push(`${check}: also fails on the baseline`);
    } else {
      fails.push(`${check} failed on the release only`);
    }
  }
  if (fails.length) return { result: 'FAIL', reasons: [...fails, ...blocked.map(b => `shared: ${b}`)] };
  if (blocked.length) return { result: 'BLOCKED', reasons: blocked };
  return { result: 'PASS', reasons: [] };
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

export function collectEvidence(ev, env = process.env) {
  return {
    auth: readJson(path.join(ev, 'authorize', 'authorize.json')),
    provenance: readJson(path.join(ev, 'authorize', 'provenance.json')),
    release: existsSync(path.join(ev, 'verify-release')) ? subjectEvidence(path.join(ev, 'verify-release')) : null,
    baseline: existsSync(path.join(ev, 'verify-baseline')) ? subjectEvidence(path.join(ev, 'verify-baseline')) : null,
    gitleaks: exitCode(path.join(ev, 'gitleaks', 'exit.txt')),
    codeql: Object.fromEntries(CODEQL_LANGUAGES.map(l => [l, exitCode(path.join(ev, `codeql-${l}`, 'exit.txt'))])),
    codeqlComparison: Object.fromEntries(CODEQL_LANGUAGES.map(l => [l, readJson(path.join(ev, `codeql-${l}`, 'comparison.json'))])),
    branchUnchanged: env.BRANCH_UNCHANGED === 'true',
  };
}

export function report(env = process.env) {
  const ev = env.EVIDENCE_DIR;
  const out = env.OUT_DIR || '.';
  mkdirSync(out, { recursive: true });
  const collected = collectEvidence(ev, env);
  const decision = disposition(collected);
  const { auth, release, baseline, gitleaks, codeql } = collected;
  // A digest is recorded only over a present, well-formed manifest; never over missing evidence.
  const manifestSha = release?.manifest != null && manifestErrors(release.manifest).length === 0 ? sha256(release.manifest) : null;
  const evidence = {
    kind: 'ParQueen isolated exact-SHA release verification (NOT the required PR Gate check)',
    disposition: decision.result,
    reasons: decision.reasons,
    workflow: { ref: env.WORKFLOW_REF, sha: env.WORKFLOW_SHA, runId: env.RUN_ID, runAttempt: env.RUN_ATTEMPT, runUrl: env.RUN_URL, actor: env.ACTOR },
    release: { sha: auth?.releaseSha, branch: auth?.releaseBranch, tree: auth?.releaseTree },
    baseline: { sha: auth?.baselineSha, tree: auth?.baselineTree, record: auth?.baselineRecord },
    changedFiles: { count: auth?.changedFiles, sha256: auth?.changedFilesSha256, violations: auth?.violations },
    provenance: collected.provenance,
    checks: { release: release?.outcomes, baseline: baseline?.outcomes, gitleaks, codeql },
    codeqlComparison: collected.codeqlComparison,
    failedTests: { release: release?.failedTests, baseline: baseline?.failedTests },
    ciBuildManifestSha256: manifestSha,
    note: 'Valid only for the exact release SHA, tree, baseline and workflow revision above. The CI build uses CI configuration; a deployable artifact must be rebuilt from this tree with the approved production configuration and bound separately.',
  };
  writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 1));
  const lines = [
    `# Exact-SHA release verification: ${decision.result}`,
    '',
    'Isolated verification of one immutable commit. **Not** the required `gate` / `private provenance required` checks, and not a deployment authorization.',
    '',
    '| Item | Value |', '| --- | --- |',
    `| Release | \`${auth?.releaseSha}\` on \`${auth?.releaseBranch}\` |`,
    `| Release tree | \`${auth?.releaseTree}\` |`,
    `| Baseline | \`${auth?.baselineSha}\` (tree \`${auth?.baselineTree}\`) |`,
    `| Workflow | \`${env.WORKFLOW_REF}\` @ \`${env.WORKFLOW_SHA}\` run ${env.RUN_ID}.${env.RUN_ATTEMPT} |`,
    `| Changed files | ${auth?.changedFiles} (name-status sha256 \`${auth?.changedFilesSha256}\`) |`,
    `| Provenance | historical ${collected.provenance?.historicalVerifier?.pass ? 'PASS' : 'FAIL'}, current policy ${collected.provenance?.currentPolicy?.pass ? 'PASS' : 'FAIL'} |`,
    `| CI build manifest sha256 | \`${manifestSha}\` |`,
    '',
    '| Check | Release | Baseline |', '| --- | --- | --- |',
    ...EXPECTED_CHECKS.map(k => `| ${k} | ${release?.outcomes?.[k] ?? 'missing'} | ${baseline?.outcomes?.[k] ?? 'missing'} |`),
    `| secret scan (gitleaks, baseline..release) | ${gitleaks.code ?? gitleaks.error} | n/a |`,
    ...CODEQL_LANGUAGES.map(l => `| CodeQL ${l} (release vs baseline) | ${codeql[l].code ?? codeql[l].error} | compared |`),
    '',
    '| CodeQL comparison | result | new | worsened | changed | ambiguous | unchanged | resolved | accepted | needs acceptance | baseline / release results |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...CODEQL_LANGUAGES.map(l => {
      const c = collected.codeqlComparison?.[l];
      const n = c?.counts || {};
      return `| ${l} | ${c?.result ?? 'missing'} | ${n.new ?? '-'} | ${n.worsened ?? '-'} | ${n.changed ?? '-'} | ${n.ambiguous ?? '-'} | ${n.unchanged ?? '-'} | ${n.resolved ?? '-'} | ${n.accepted ?? '-'} | ${n.needsAcceptance ?? '-'} | ${n.baselineTotal ?? '-'} / ${n.releaseTotal ?? '-'} |`;
    }),
    ...CODEQL_LANGUAGES.flatMap(l => {
      const c = collected.codeqlComparison?.[l];
      return ['new', 'worsened', 'changed', 'ambiguous', 'needsAcceptance', 'accepted'].flatMap(k => (c?.[k] || [])
        .map(f => `- CodeQL ${l} ${k}: \`${f.rule}\` ${f.file}:${f.line}${f.why ? ` (${f.why})` : ''}${f.acceptance ? ` (accepted by ${f.acceptance} until ${f.expiresAt})` : ''}`))
        .concat((c?.errors || []).map(e => `- CodeQL ${l} error: ${e}`));
    }),
    '',
    ...(decision.reasons.length ? ['Reasons:', ...decision.reasons.map(r => `- ${r}`)] : ['No failures.']),
  ];
  writeFileSync(path.join(out, 'evidence.md'), lines.join('\n') + '\n');
  if (env.GITHUB_STEP_SUMMARY) writeFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n', { flag: 'a' });
  console.log(`RELEASE_EXACT_SHA: ${decision.result}`);
  process.exit(decision.result === 'PASS' ? 0 : 1);
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const command = process.argv[2];
  const commands = { authorize, provenance, recheck, 'codeql-compare': codeqlCompare, report };
  if (!commands[command]) fail(`unknown command ${command}`);
  await commands[command]();
}
