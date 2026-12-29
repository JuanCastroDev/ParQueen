// The founder's controller for renewing evidence of a MERGED pull request. Same phases as
// founder-workflow.mjs: prepare, validate (a fresh private run), sign (separate typed confirmation, then
// the key path), verify, status, retire. `publication` prints the create-only push for the founder to run.
// It publishes nothing, fetches nothing and never sees a key's contents. See docs/PROVENANCE_RENEWAL.md.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import {
  RENEWAL, assertArtifact, cleanEnvironment, clearSigningEnvironment, createWorkflow, hash, inside, physical, recordedProcess, regular, safeReason,
} from './founder-workflow-core.mjs';
import { repositoryLocation } from './founder-repository-location.mjs';
import { executionCommand } from './founder-workflow-adapters.mjs';
import { REPOSITORY, RUNNER_PATH, SIGNING_KEY_ENV, SUITE_PATH, parseStrictJson } from './provenance-evidence.mjs';
import {
  RENEWAL_FILE, RenewalError, commitDocument, gitReader, linkRefs, publicationArgs, readHistory, renewalFacts, testFlags, validReason, verifyHistory, withLink,
} from './provenance-renewal.mjs';

export const POLICY = ['founder-renewal.mjs', 'founder-workflow-core.mjs', 'founder-workflow-adapters.mjs', 'founder-repository-location.mjs', 'provenance-renewal.mjs',
  'provenance-evidence.mjs', 'provenance-change-guard.mjs', 'provenance-trust-anchor.json', 'provenance-withdrawals.json'].map(f => `scripts/ci/${f}`);
const INPUTS = [RUNNER_PATH, SUITE_PATH, 'scripts/ci/private-provenance-report.mjs', 'package.json', 'package-lock.json', 'functions/package.json', 'functions/package-lock.json'];
const SHA40 = /^[0-9a-f]{40}$/;
const need = (value, reason) => { if (!value) throw new Error(reason); };
// Reason codes only: the detail of a refusal may hold a local path.
const asReason = (error) => (error instanceof RenewalError ? new Error(error.reason.toUpperCase().replaceAll('-', '_')) : error);

// `root` is the trusted checkout this controller runs from; `github` reads one API path; `assertSuccessor`
// checks the genuine private artifact. All three are fixed by the command line below.
export function renewalPorts({ root, github, assertSuccessor = assertArtifact, now = () => Date.now() }) {
  const git = gitReader(root);
  const blob = (cwd, sha, file) => {
    const r = spawnSync('git', ['cat-file', 'blob', `${sha}:${file}`], { cwd, encoding: 'buffer', maxBuffer: 1 << 28, windowsHide: true, env: cleanEnvironment() });
    need(r.status === 0, 'IDENTITY_LOOKUP_FAILED');
    return r.stdout;
  };
  async function facts(inputs) {
    const guard = await import(pathToFileURL(physical(path.join(root, 'scripts/ci/provenance-change-guard.mjs'))).href);
    return renewalFacts(root, { ...inputs, guard, now: now() });
  }
  // This checkout is exactly GitHub's main, and so is every module that decides.
  function trustedMain(main) {
    need(github(`repos/${REPOSITORY}/git/ref/heads/main`).object.sha === main, 'AUTHORITATIVE_MAIN_CHANGED');
    need(git(['rev-parse', 'HEAD']).trim() === main && git(['status', '--porcelain', '--untracked-files=all']) === '', 'RUN_FROM_CLEAN_TRUSTED_MAIN');
    for (const ref of ['refs/heads/main', 'refs/remotes/origin/main']) need(git(['rev-parse', '--verify', ref]).trim() === main, 'TRUSTED_MAIN_REFS_DIFFER');
    for (const file of POLICY) need(readFileSync(path.join(root, file)).equals(blob(root, main, file)), 'UNTRUSTED_CONTROLLER');
  }
  // What GitHub holds for this head now, as [ref, commit].
  const published = head => [`parqueen-provenance/evidence/${head}`, `parqueen-provenance/renewals/${head}/`, `tags/provenance/${head}/`]
    .flatMap(x => github(`repos/${REPOSITORY}/git/matching-refs/${x}`)).map(r => [r.ref, r.object.sha]);
  // The links before this session's own. Once it is published and fetched, the checkout holds that one too.
  const before = (inputs) => { const h = readHistory(git, inputs.head); return { ...h, links: h.links.slice(0, inputs.sequence), mirrors: h.mirrors.slice(0, inputs.sequence) }; };
  return {
    repositoryLocation,
    async snapshot(request) {
      try {
        need(Number.isSafeInteger(request.pr) && request.pr > 0 && [request.head, request.main].every(x => SHA40.test(x || '')) && validReason(request.reason), 'INVALID_REQUEST');
        trustedMain(request.main);
        const pr = github(`repos/${REPOSITORY}/pulls/${request.pr}`);
        need(pr?.merged === true && pr.state === 'closed' && pr.base?.ref === 'main' && pr.base.repo?.full_name === REPOSITORY && pr.head?.sha === request.head
          && SHA40.test(pr.base.sha || '') && SHA40.test(pr.merge_commit_sha || ''), 'MERGED_PULL_REQUEST_REQUIRED');
        // GitHub's published history of this head must be the one fetched into this checkout.
        const remote = published(request.head).map(([ref, sha]) => `${sha} ${ref}`).sort();
        const local = git(['for-each-ref', '--format=%(objectname) %(refname)', `refs/parqueen-provenance/evidence/${request.head}`, `refs/parqueen-provenance/renewals/${request.head}`,
          `refs/tags/provenance/${request.head}`]).split('\n').filter(Boolean).sort();
        need(JSON.stringify(remote) === JSON.stringify(local), 'FETCH_THE_PUBLISHED_HISTORY_FIRST');

        const identity = { pr: request.pr, head: request.head, base: pr.base.sha, merge: pr.merge_commit_sha, main: request.main };
        const f = await facts(identity);
        const history = readHistory(git, request.head);
        const newest = parseStrictJson(history.links[history.links.length - 1].text).payload;
        verifyHistory(history, { ...f, now: Math.min(f.now, Date.parse(newest.expiresAt) - 1) });
        need(f.trustAnchor.keys.some(k => k.id === request.keyId && k.status === 'active'), 'ACTIVE_KEY_ID_REQUIRED');

        const candidate = physical(request.candidate); const there = gitReader(candidate);
        need(there(['rev-parse', '--show-toplevel']).trim().replaceAll('\\', '/') === candidate.replaceAll('\\', '/'), 'CANDIDATE_ROOT_REQUIRED');
        need(there(['rev-parse', 'HEAD']).trim() === request.head && there(['status', '--porcelain', '--untracked-files=all']) === '', 'CANDIDATE_NOT_EXACT_AND_CLEAN');
        const hashes = {};
        for (const file of POLICY) hashes[`trusted:${file}`] = hash(blob(root, request.main, file));
        for (const file of INPUTS) {
          hashes[`candidate:${file}`] = hash(blob(candidate, request.head, file));
          need(hashes[`candidate:${file}`] === hash(readFileSync(path.join(candidate, file))), 'INPUT_CONTENT_CHANGED');
        }
        for (const file of ['node_modules/vitest/package.json', 'node_modules/vitest/vitest.mjs']) hashes[`installed:${file}`] = hash(readFileSync(path.join(candidate, file)));
        hashes.node = hash(readFileSync(process.execPath));
        const artifact = physical(request.successor); assertSuccessor(readFileSync(artifact));
        return { ...identity, tree: f.tree, sequence: history.links.length, previous: history.links[history.links.length - 1].commit, reason: request.reason, keyId: request.keyId,
          candidate, trusted: root, artifact, criticalPaths: f.criticalPaths, hashes, nodeVersion: process.version };
      } catch (error) { throw asReason(error); }
    },
    run(kind, inputs, dir, options = {}) {
      if (kind === 'validate') { const c = executionCommand('validate', inputs, dir); return recordedProcess(process.execPath, c.args, c.cwd, dir, c.env); }
      need(kind === 'sign', 'UNKNOWN_EXECUTION_PHASE');
      const key = physical(options.key);
      for (const place of [inputs.trusted, inputs.candidate, path.dirname(dir)]) need(!inside(place, key), 'KEY_MUST_STAY_OUTSIDE_CHECKOUTS_AND_SESSION');
      const env = cleanEnvironment(); env[SIGNING_KEY_ENV] = key;
      const flags = { pr: inputs.pr, head: inputs.head, base: inputs.base, merge: inputs.merge, main: inputs.main, out: path.join(dir, 'signed.json'), 'key-id': inputs.keyId,
        reason: inputs.reason, 'executed-at': options.receipt.completedAt, ...testFlags };
      try {
        return recordedProcess(process.execPath, [physical(path.join(root, 'scripts/ci/provenance-renewal.mjs')), 'sign',
          ...Object.entries(flags).flatMap(([k, v]) => [`--${k}`, String(v)])], root, dir, env);
      } finally { delete env[SIGNING_KEY_ENV]; clearSigningEnvironment(); }
    },
    async verify(inputs, bytes, receipt) {
      clearSigningEnvironment();
      try {
        const text = bytes.toString('utf8'); const payload = parseStrictJson(text).payload;
        const history = before(inputs);
        need(payload.sequence === inputs.sequence && payload.signingKeyId === inputs.keyId && payload.reason === inputs.reason && payload.executedAt === receipt.completedAt, 'RECEIPT_BINDING_FAILED');
        return verifyHistory(withLink(history, text), await facts(inputs));
      } catch (error) { throw asReason(error); }
    },
    // Signing and publishing can be days apart. The signed document is judged again by main and the clock of
    // now, and compared with what GitHub holds now. Only refs that do not exist can be created.
    async publishable(inputs, bytes) {
      try {
        const main = github(`repos/${REPOSITORY}/git/ref/heads/main`).object.sha; trustedMain(main);
        const history = before(inputs);
        need(history.links.length === inputs.sequence && history.links[inputs.sequence - 1].commit === inputs.previous, 'PUBLISHED_HISTORY_DIFFERS');
        verifyHistory(withLink(history, bytes.toString('utf8')), await facts({ ...inputs, main }));
        const result = publication(root, inputs, bytes); const { commit } = result;
        const refs = new Map(published(inputs.head));
        need(history.links.every((l, n) => linkRefs(inputs.head, n).every(r => refs.get(r) === l.commit)), 'PUBLISHED_HISTORY_DIFFERS');
        const own = linkRefs(inputs.head, inputs.sequence); const existing = own.filter(r => refs.has(r));
        need(existing.every(r => refs.get(r) === commit), 'PUBLISHED_HISTORY_DIFFERS');
        if (existing.length === own.length) return { status: 'ALREADY_PUBLISHED', commit };
        need(refs.size === 2 * inputs.sequence + existing.length, 'PUBLISHED_HISTORY_DIFFERS'); // something stands after it
        return { status: existing.length ? 'HALF_PUBLISHED' : 'READY_TO_PUBLISH', ...result };
      } catch (error) { throw asReason(error); }
    },
  };
}

// Writes the commit object into the trusted checkout and returns the exact push the founder reviews.
export function publication(root, inputs, bytes) {
  const text = bytes.toString('utf8'); const payload = parseStrictJson(text).payload;
  const commit = commitDocument(root, { text, file: RENEWAL_FILE, parent: inputs.previous, at: payload.executedAt });
  return { commit, args: publicationArgs('origin', { head: inputs.head, sequence: inputs.sequence, commit }) };
}

// A verified, unretired session's document, and the one push that publishes what is still missing.
export async function preparePublication({ ports, workflow, session }) {
  const state = await workflow.status(session);
  need(state.attempts?.some(a => a.state === 'VERIFIED'), 'NO_VERIFIED_RENEWAL');
  const { inputs } = parseStrictJson(regular(path.join(session, 'manifest.json')).toString('utf8'));
  return ports.publishable(inputs, regular(path.join(session, RENEWAL.artifact(inputs))));
}

function githubReader(root) {
  return (endpoint) => {
    const r = spawnSync('gh', ['api', endpoint], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 24, windowsHide: true, env: { ...cleanEnvironment(), GH_PROMPT_DISABLED: '1' } });
    need(r.status === 0 && !r.error && !r.signal, 'IDENTITY_LOOKUP_FAILED');
    return JSON.parse(r.stdout);
  };
}
const ACCEPTED = { prepare: ['pr', 'head', 'main', 'candidate', 'successor', 'key-id', 'reason', 'output-root'], validate: ['session'], sign: ['session', 'validation'],
  verify: ['session', 'signing'], status: ['session'], retire: ['session'], publication: ['session'] };
export function parse(argv) {
  const [command, ...rest] = argv; const flags = {};
  need(Object.hasOwn(ACCEPTED, command ?? '') && rest.length % 2 === 0, 'INVALID_ARGUMENTS');
  for (let i = 0; i < rest.length; i += 2) {
    const name = /^--[a-z-]+$/.test(rest[i]) ? rest[i].slice(2) : '';
    need(ACCEPTED[command].includes(name) && !Object.hasOwn(flags, name) && rest[i + 1] && !rest[i + 1].startsWith('--'), 'INVALID_ARGUMENTS');
    flags[name] = rest[i + 1];
  }
  need(Object.keys(flags).length === ACCEPTED[command].length, 'INVALID_ARGUMENTS');
  return { command, flags };
}

async function main(argv) {
  const root = physical(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
  let terminal;
  try {
    need(process.env.GITHUB_ACTIONS !== 'true' && !process.env.CI, 'LOCAL_FOUNDER_EXECUTION_ONLY');
    const { command, flags } = parse(argv);
    const ports = renewalPorts({ root, github: githubReader(root) });
    const workflow = createWorkflow({ ...ports, prompt: async (text) => {
      need(process.stdin.isTTY && process.stdout.isTTY, 'INTERACTIVE_FOUNDER_REQUIRED');
      terminal ??= createInterface({ input: process.stdin, output: process.stdout });
      return terminal.question(text);
    } }, RENEWAL);
    let result;
    if (command === 'prepare') {
      result = await workflow.prepare({ pr: Number(flags.pr), head: flags.head, main: flags.main, candidate: flags.candidate, successor: flags.successor, keyId: flags['key-id'],
        reason: flags.reason }, flags['output-root']);
    } else if (command === 'publication') {
      const { args, ...state } = await preparePublication({ ports, workflow, session: physical(flags.session) });
      result = { ...state, ...(args ? { reviewThenRun: `git ${args.join(' ')}` } : {}) };
    } else result = await workflow[command](physical(flags.session), flags.validation || flags.signing);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`FOUNDER_RENEWAL_BLOCKED: ${safeReason(error)}. Inspect the local attempt records and docs/PROVENANCE_RENEWAL.md. No completion is implied.`);
    process.exitCode = 1;
  } finally { terminal?.close(); clearSigningEnvironment(); }
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) { clearSigningEnvironment(); await main(process.argv.slice(2)); }
