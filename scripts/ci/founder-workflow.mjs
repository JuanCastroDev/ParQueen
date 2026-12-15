// Entry-only CLI: importing this file is not a supported API. No symlink-sensitive
// import.meta/argv guard; each existing signer invocation uses physical paths.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import {
  createWorkflow, assertArtifact, assertRemote, cleanEnvironment, clearSigningEnvironment, hash, physical, inside, recordedProcess, safeReason,
} from './founder-workflow-core.mjs';
import {
  loadTrustAnchor, REPOSITORY, REQUIRED_TESTS,
  RUNNER_PATH, SIGNING_KEY_ENV, SUITE_PATH,
} from './provenance-evidence.mjs';

const ROOT = physical(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const POLICY = [
  'scripts/ci/founder-workflow.mjs', 'scripts/ci/founder-workflow-core.mjs',
  'scripts/ci/provenance-evidence.mjs', 'scripts/ci/provenance-change-guard.mjs',
  'scripts/ci/provenance-trust-anchor.json',
];
const INPUTS = [RUNNER_PATH, SUITE_PATH, 'scripts/ci/private-provenance-report.mjs',
  'package.json', 'package-lock.json', 'functions/package.json', 'functions/package-lock.json'];
function requireValue(value, reason) { if (!value) throw new Error(reason); }
function execute(binary, args, cwd, encoding = 'utf8') {
  const result = spawnSync(binary, args, {
    cwd, encoding, env: { ...cleanEnvironment(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' },
    maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  requireValue(result.status === 0 && !result.error && !result.signal, 'IDENTITY_LOOKUP_FAILED');
  return encoding === 'utf8' ? result.stdout.trim() : result.stdout;
}
const git = (cwd, ...args) => execute('git', ['--no-optional-locks', ...args], cwd);
const blob = (cwd, sha, file) => execute('git', ['cat-file', 'blob', `${sha}:${file}`], cwd, 'buffer');
function gh(endpoint) { return JSON.parse(execute('gh', ['api', endpoint], ROOT)); }
function trusted(base) {
  requireValue(git(ROOT, 'rev-parse', 'HEAD') === base && git(ROOT, 'status', '--porcelain', '--untracked-files=all') === '',
    'RUN_FROM_CLEAN_TRUSTED_MAIN');
  for (const ref of ['refs/heads/main', 'refs/remotes/origin/main']) {
    requireValue(git(ROOT, 'rev-parse', '--verify', ref) === base, 'TRUSTED_MAIN_REFS_DIFFER');
  }
  for (const file of POLICY) requireValue(readFileSync(path.join(ROOT, file)).equals(blob(ROOT, base, file)), 'UNTRUSTED_CONTROLLER');
}
async function snapshot(request) {
  requireValue(Number.isSafeInteger(request.pr) && request.pr > 0
    && /^[0-9a-f]{40}$/.test(request.head) && /^[0-9a-f]{40}$/.test(request.base)
    && /^[0-9a-f]{40}$/.test(request.tree), 'INVALID_REQUEST');
  const main = gh(`repos/${REPOSITORY}/git/ref/heads/main`).object.sha;
  requireValue(main === request.base, 'AUTHORITATIVE_MAIN_CHANGED');
  trusted(main);
  const pr = gh(`repos/${REPOSITORY}/pulls/${request.pr}`);
  assertRemote(request, main, pr, gh(`repos/${REPOSITORY}/git/commits/${request.head}`).tree.sha);
  const candidate = physical(request.candidate);
  requireValue(git(candidate, 'rev-parse', '--show-toplevel').replaceAll('\\', '/') === candidate.replaceAll('\\', '/'), 'CANDIDATE_ROOT_REQUIRED');
  requireValue(git(candidate, 'rev-parse', 'HEAD') === request.head && git(candidate, 'rev-parse', 'HEAD^{tree}') === request.tree
    && git(candidate, 'status', '--porcelain', '--untracked-files=all') === '', 'CANDIDATE_NOT_EXACT_AND_CLEAN');
  requireValue(git(ROOT, 'rev-parse', `${request.head}^{tree}`) === request.tree, 'CANDIDATE_OBJECTS_MISSING_IN_TRUSTED_CHECKOUT');
  const guard = await import(pathToFileURL(physical(path.join(ROOT, 'scripts/ci/provenance-change-guard.mjs'))).href);
  const parsed = guard.pathsFromNameStatus(git(ROOT, 'diff', '--name-status', '--find-renames', `${request.base}...${request.head}`));
  requireValue(!parsed.error, 'DIFF_CLASSIFICATION_FAILED');
  const criticalPaths = parsed.files.filter((file) => {
    const decision = guard.decisionForPath(file);
    requireValue(decision !== 'undetermined', 'DIFF_CLASSIFICATION_FAILED');
    return decision === 'critical';
  }).sort();
  requireValue(criticalPaths.length > 0, 'NO_CRITICAL_PATHS_FOUNDER_EVIDENCE_NOT_REQUIRED');
  const anchor = loadTrustAnchor(readFileSync(path.join(ROOT, 'scripts/ci/provenance-trust-anchor.json'), 'utf8'));
  requireValue(anchor.keys.some((key) => key.id === request.keyId && key.status === 'active'), 'ACTIVE_KEY_ID_REQUIRED');
  const hashes = {};
  for (const file of [...POLICY, ...INPUTS]) {
    hashes[`trusted:${file}`] = hash(blob(ROOT, main, file));
    hashes[`candidate:${file}`] = hash(blob(candidate, request.head, file));
    requireValue(hashes[`candidate:${file}`] === hash(readFileSync(path.join(candidate, file))), 'INPUT_CONTENT_CHANGED');
  }
  for (const file of ['node_modules/vitest/package.json', 'node_modules/vitest/vitest.mjs']) {
    hashes[`installed:${file}`] = hash(readFileSync(path.join(candidate, file)));
  }
  hashes.node = hash(readFileSync(process.execPath));
  const changed = git(ROOT, 'diff', '--raw', '--no-abbrev', '--find-renames', `${request.base}...${request.head}`);
  const artifact = physical(request.successor);
  assertArtifact(readFileSync(artifact));
  return { head: request.head, base: request.base, tree: request.tree, candidate, trusted: ROOT,
    artifact, keyId: request.keyId, criticalPaths, changed, hashes, nodeVersion: process.version };
}
function inRepository(file) {
  return spawnSync('git', ['rev-parse', '--git-dir'], { cwd: file, env: cleanEnvironment(), windowsHide: true }).status === 0;
}
function run(kind, inputs, dir, options = {}) {
  const env = cleanEnvironment();
  let cwd, args;
  if (kind === 'validate') {
    cwd = inputs.candidate;
    env.PARQUEEN_PROVENANCE_SUCCESSOR = inputs.artifact;
    args = [physical(path.join(cwd, RUNNER_PATH)), '--report-dir', path.join(dir, 'report')];
  } else {
    cwd = inputs.trusted;
    const key = physical(options.key);
    for (const root of [inputs.trusted, inputs.candidate, path.dirname(dir)]) {
      requireValue(!inside(root, key), 'KEY_MUST_STAY_OUTSIDE_CHECKOUTS_AND_SESSION');
    }
    env[SIGNING_KEY_ENV] = key;
    args = [physical(path.join(cwd, 'scripts/ci/provenance-evidence.mjs')), 'sign',
      '--head', inputs.head, '--base', inputs.base, '--out', path.join(dir, 'signed.json'), '--key-id', inputs.keyId,
      '--executed-at', options.receipt.completedAt,
      ...Object.entries(REQUIRED_TESTS).flatMap(([key, value]) => [key === 'exitCode' ? '--exit-code' : `--${key}`, String(value)]),
    ];
  }
  try {
    return recordedProcess(process.execPath, args, cwd, dir, env);
  } finally { delete env[SIGNING_KEY_ENV]; clearSigningEnvironment(); }
}
async function verify(inputs, bytes, receipt) {
  clearSigningEnvironment();
  const evidence = await import(pathToFileURL(physical(path.join(ROOT, 'scripts/ci/provenance-evidence.mjs'))).href);
  const anchor = evidence.loadTrustAnchor(readFileSync(path.join(ROOT, 'scripts/ci/provenance-trust-anchor.json'), 'utf8'));
  const verdict = evidence.verifyFounderEvidence(bytes.toString('utf8'), {
    head: inputs.head, base: inputs.base, tree: inputs.tree, criticalPaths: inputs.criticalPaths,
    runnerSha256: inputs.hashes[`candidate:${RUNNER_PATH}`], suiteSha256: inputs.hashes[`candidate:${SUITE_PATH}`],
    trustAnchor: anchor, now: Date.now(),
  });
  requireValue(verdict.ok, 'PUBLIC_VERIFICATION_REJECTED');
  const signed = JSON.parse(bytes.toString('utf8'));
  requireValue(signed.keyId === inputs.keyId && signed.payload.executedAt === receipt.completedAt, 'RECEIPT_BINDING_FAILED');
  return verdict;
}
function parse(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    requireValue(/^--[a-z-]+$/.test(rest[i]) && rest[i + 1] && !rest[i + 1].startsWith('--') && !Object.hasOwn(flags, rest[i]), 'INVALID_ARGUMENTS');
    flags[rest[i]] = rest[i + 1];
  }
  const accepted = command === 'prepare'
    ? ['--pr', '--head', '--base', '--tree', '--candidate', '--successor', '--key-id', '--output-root']
    : command === 'sign' ? ['--session', '--validation'] : command === 'verify' ? ['--session', '--signing'] : ['--session'];
  requireValue(['prepare', 'validate', 'sign', 'verify', 'status', 'retire'].includes(command)
    && Object.keys(flags).length === accepted.length && accepted.every((key) => Object.hasOwn(flags, key)), 'INVALID_ARGUMENTS');
  return { command, flags };
}

clearSigningEnvironment();
if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log('Founder workflow: prepare | validate | sign | verify | status | retire. See docs/FOUNDER_EXECUTION.md. No publication or CI operations.');
} else {
  let terminal;
  try {
    requireValue(process.env.GITHUB_ACTIONS !== 'true', 'LOCAL_FOUNDER_EXECUTION_ONLY');
    const { command, flags } = parse(process.argv.slice(2));
    const workflow = createWorkflow({ snapshot, inRepository, run, verify, prompt: async (text) => {
      requireValue(process.stdin.isTTY && process.stdout.isTTY, 'INTERACTIVE_FOUNDER_REQUIRED');
      terminal ??= createInterface({ input: process.stdin, output: process.stdout });
      return terminal.question(text);
    } });
    let result;
    if (command === 'prepare') {
      result = await workflow.prepare({ pr: Number(flags['--pr']), head: flags['--head'], base: flags['--base'],
        tree: flags['--tree'], candidate: flags['--candidate'], successor: flags['--successor'], keyId: flags['--key-id'] }, flags['--output-root']);
    } else {
      result = await workflow[command](physical(flags['--session']), flags['--validation'] || flags['--signing']);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    // Do not echo arbitrary child errors, environment, key locators or private data.
    console.error(`FOUNDER_WORKFLOW_BLOCKED: ${safeReason(error)}. Inspect local attempt records and the founder runbook. No completion is implied.`);
    process.exitCode = 1;
  } finally { terminal?.close(); clearSigningEnvironment(); }
}
