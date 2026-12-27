// The shared journal (FD-G2) against a disposable local repository, and the runner using it.
// Every "machine" is a separate directory that starts from the published branch. No network.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import * as R from './functions-single-deploy.mjs';
import { openSharedJournal, initializeSharedJournal } from './functions-deploy-journal-remote.mjs';
import {
  makeKey, buildCanonical, fakeCloud, fakeCli, simDeps, signDecision, signDeviceProof, tmp, g,
} from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 120000 });
const BRANCH = 'refs/heads/deploy-journal';
const key = makeKey();
const t0 = Date.now();
const clock = () => t0;
let repo;
beforeAll(() => { repo = buildCanonical({ key, now: t0 }); }, 120000);

function remote() {
  const url = tmp('pqj-remote-'); g(url, ['init', '-q', '--bare']);
  initializeSharedJournal({ remoteUrl: url, scratchDir: tmp('pqj-init-') });
  return url;
}
const machine = (url) => openSharedJournal(join(tmp('pqj-machine-'), 'journal'), { environment: 'simulation', remoteUrl: url });
const intent = { decisionSha256: 'a'.repeat(64), beforeSha256: 'b'.repeat(64) };
const reserve = (j, decisionId = 'decision-0001') => j.reserve({ decisionId, operation: 'A', intent });
const tipOf = url => g(url, ['rev-parse', BRANCH]);
// Refuses every push whose new commit message starts with `word`.
function refuseStage(url, word) {
  const hook = join(url, 'hooks', 'pre-receive');
  writeFileSync(hook, `#!/bin/sh\nwhile read old new ref; do git log -1 --format=%s "$new" | grep -q "^${word} " && exit 1; done\nexit 0\n`);
  chmodSync(hook, 0o755);
}
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

describe('shared journal', () => {
  it('is never created implicitly, and a deleted branch is refused', () => {
    const url = tmp('pqj-remote-'); g(url, ['init', '-q', '--bare']);
    expect(code(() => machine(url))).toBe('journal-remote-missing');
    initializeSharedJournal({ remoteUrl: url, scratchDir: tmp() });
    expect(machine(url).attempts()).toEqual([]);
    expect(code(() => initializeSharedJournal({ remoteUrl: url, scratchDir: tmp() }))).toBe('journal-remote-exists');
    g(url, ['update-ref', '-d', BRANCH]);
    expect(code(() => machine(url))).toBe('journal-remote-missing');
  });
  it('lets exactly one of two runs that start from the same state reserve', () => {
    const url = remote(); const first = machine(url); const second = machine(url);
    const won = reserve(first, 'decision-0001');
    expect(code(() => reserve(second, 'decision-0002'))).toBe('journal-push');
    // The loser holds nothing: it now reads the winner's attempt and cannot reserve past it.
    expect(second.attempts().map(a => a.id)).toEqual([won.attemptId]);
    expect(second.currentLock().attemptId).toBe(won.attemptId);
    expect(code(() => reserve(second, 'decision-0002'))).toBe('journal-locked');
  });
  it('carries attempts, consumed decisions and the lock to the next machine', () => {
    const url = remote(); const j = machine(url);
    const { attemptId, token } = reserve(j);
    j.finish(attemptId, 'not-applied', { reason: 'test', launched: false }, token);
    const next = machine(url);
    expect(next.status(attemptId).status).toBe('not-applied');
    expect(next.currentLock()).toBeNull();
    expect(code(() => reserve(next, 'decision-0001'))).toBe('journal-decision-consumed');
    next.revoke('decision-0009');
    expect(code(() => reserve(machine(url), 'decision-0009'))).toBe('journal-decision-consumed');
  });
  it('leaves a run that died mid-launch unresolved on every other machine', () => {
    const url = remote(); const j = machine(url);
    const { attemptId, token } = reserve(j);
    j.append(attemptId, 'launch', { argsSha256: 'c'.repeat(64) }, token);
    const before = tipOf(url);
    j.append(attemptId, 'session-consumed', { argsSha256: 'c'.repeat(64) }, token);
    expect(tipOf(url)).toBe(before); // stays local: the predeploy hook does not wait for a push
    const next = machine(url);
    expect(next.status(attemptId).status).toBe('unresolved');
    expect(next.records(attemptId).map(r => r.stage)).toEqual(['intent', 'launch']);
    expect(code(() => reserve(next, 'decision-0002'))).toBe('journal-locked');
    j.append(attemptId, 'exit', { code: 0, hookConsumed: true, admissions: 1, consumeAttempts: 1, gateClosed: true, exited: true }, token);
    expect(machine(url).records(attemptId).map(r => r.stage)).toEqual(['intent', 'launch', 'session-consumed', 'exit']);
  });
  it('closes the attempt as not applied when the launch record cannot be published', () => {
    const url = remote(); const j = machine(url);
    const { attemptId, token } = reserve(j);
    refuseStage(url, 'launch');
    expect(code(() => j.append(attemptId, 'launch', { argsSha256: 'c'.repeat(64) }, token))).toBe('journal-push');
    const next = machine(url);
    expect(next.status(attemptId).status).toBe('not-applied');
    expect(next.records(attemptId).map(r => r.stage)).toEqual(['intent', 'terminal']);
  });
  it('says so when a finished attempt cannot be published, and others still see it unfinished', () => {
    const url = remote(); const j = machine(url);
    const { attemptId, token } = reserve(j);
    refuseStage(url, 'not-applied');
    expect(code(() => j.finish(attemptId, 'not-applied', { reason: 'test', launched: false }, token))).toBe('journal-publish');
    expect(machine(url).status(attemptId).status).toBe('unresolved');
  });
  it('refuses a history that rewrote or removed a record', () => {
    const url = remote(); const j = machine(url);
    const { attemptId } = reserve(j);
    const work = tmp('pqj-edit-'); g(work, ['clone', '-q', '--branch', 'deploy-journal', url, 'c']);
    const clone = join(work, 'c');
    const file = join(clone, 'attempts', attemptId, '000-intent.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('"A"', '"B"'));
    g(clone, ['commit', '-q', '-am', 'rewrite']); g(clone, ['push', '-q', 'origin', 'deploy-journal']);
    expect(code(() => machine(url))).toBe('journal-remote-rewritten');
    g(clone, ['reset', '-q', '--hard', 'HEAD~1']); rmSync(file); g(clone, ['commit', '-q', '-am', 'remove']);
    g(clone, ['push', '-q', '--force', 'origin', 'deploy-journal']);
    expect(code(() => machine(url))).toBe('journal-remote-rewritten');
  });
});

describe('the runner on the shared journal', () => {
  const proof = () => signDeviceProof(key, { now: t0 }).text;
  const input = () => ({ operation: 'A', plan: repo.planA, planPr: 11, deviceProof: proof() });
  function run(url, { launch, cloud = fakeCloud(), environment } = {}) {
    let shared = null;
    const stateDir = tmp('pqj-state-');
    const cli = launch || fakeCli(cloud);
    const deps = simDeps({ repo, cloud, key, clock, launch: cli, stateDir,
      overrides: { openJournal: (dir, o) => (shared ||= openSharedJournal(dir, { ...o, remoteUrl: url })), ...(environment ? { environment } : {}) } });
    return { cloud, deps, cli };
  }
  async function execute(s) {
    const { expected } = await R.inspect(input(), s.deps);
    return R.execute({ ...input(), decision: signDecision(expected, key, { now: t0 }).text }, s.deps);
  }
  it('publishes the whole attempt, with the build tied to the serving image', async () => {
    const url = remote(); const s = run(url);
    const out = await execute(s);
    expect(out.status).toBe('verified');
    expect(out.receipt.linkage).toMatchObject({ buildImage: 'not-reported', uploadMatchesManifest: true });
    expect(out.receipt.linkage.buildId).toBeTruthy();
    expect(out.receipt.linkage.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const other = machine(url);
    expect(other.records(out.attemptId).map(r => r.stage)).toEqual(['intent', 'launch', 'session-consumed', 'exit', 'observation', 'terminal']);
  });
  it('fails an attempt whose serving image is not one its build produced', async () => {
    const cloud = fakeCloud(); const get = cloud.get;
    cloud.get = async (url, ...rest) => {
      const body = await get(url, ...rest);
      return String(url).startsWith('https://cloudbuild.googleapis.com/') ? { ...body, results: { images: [{ digest: `sha256:${'0'.repeat(64)}` }] } } : body;
    };
    const out = await execute(run(remote(), { cloud }));
    expect(out.status).toBe('failed');
    expect(out.problems.join(' ')).toMatch(/is not one the build produced/);
    expect(out.linkage.buildImage).toBe('mismatch');
  });
  it('does not launch when the launch record cannot be published', async () => {
    const url = remote(); const s = run(url);
    const { expected } = await R.inspect(input(), s.deps);
    refuseStage(url, 'launch');
    await expect(R.execute({ ...input(), decision: signDecision(expected, key, { now: t0 }).text }, s.deps)).rejects.toThrow('journal-push');
    expect(s.cli.calls).toEqual([]);
    expect(s.cloud.state.mutations).toBe(0);
    expect(machine(url).attempts().map(a => a.status)).toEqual(['not-applied']);
  });
  it('refuses a production execute on a machine-local journal even if execution were enabled', () => {
    const src = readFileSync(join(R.REPO_ROOT, 'scripts/ci/functions-single-deploy.mjs'), 'utf8');
    expect(src).toContain("deps.environment === 'production' && typeof deps.openJournal !== 'function'");
    expect(existsSync(join(R.REPO_ROOT, '.github/workflows/backend-deploy.yml'))).toBe(true);
  });
});
