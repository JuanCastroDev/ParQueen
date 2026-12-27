// The deploy journal shared between machines (FD-G2): the local journal format, kept on one Git
// branch whose commits only ever add records.
//
// A protected runner is discarded after each run, so the journal must live elsewhere and two runs
// must not both launch. Git gives both with a plain push: a commit is accepted only if its parent is
// still the branch tip, so of two runs that start from the same state exactly one can publish its
// reservation, and only that one may launch.
//
//   - A missing branch is refused, never treated as an empty journal (`init` creates it, once).
//   - History must be one line of commits that only add files. The lock file alone may change.
//   - The reservation and the launch record must be published BEFORE the launch.
//   - `session-consumed` is written inside the predeploy gate, whose caller waits three seconds, so
//     it stays local and travels with the exit record. A run that dies in between leaves a launched
//     attempt with no exit record, which is never resolved by inference.
//
// Limit: Git cannot show that the newest commits were removed by a force push. The branch needs a
// GitHub ruleset that blocks force pushes and deletion; that setting is the founder's.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { openJournal, JournalError } from './functions-deploy-journal.mjs';
import { CANONICAL_GIT_URL, JOURNAL_BRANCH } from './functions-deploy-policy.mjs';

const fail = (code, detail) => { throw new JournalError(code, detail); };
const TRACKING = 'refs/remotes/journal';
const AUTHOR = Object.freeze({
  GIT_AUTHOR_NAME: 'ParQueen deploy guard', GIT_AUTHOR_EMAIL: 'deploy-guard@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'ParQueen deploy guard', GIT_COMMITTER_EMAIL: 'deploy-guard@users.noreply.github.com',
});

function gitRunner(gitDir, workTree, remoteUrl, env) {
  const auth = remoteUrl.startsWith('https://github.com/') ? ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'] : [];
  return (args, { input } = {}) => execFileSync('git', [`--git-dir=${gitDir}`, `--work-tree=${workTree}`,
    '-c', 'core.bare=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.longpaths=true', '-c', 'commit.gpgsign=false',
    '-c', `core.hooksPath=${resolve(gitDir, 'no-hooks')}`, ...auth, ...args],
  { encoding: 'utf8', env: { ...env, ...AUTHOR, GIT_TERMINAL_PROMPT: '0' }, input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 1 << 26 }).trim();
}

// One line of history, and nothing in it ever rewritten or removed except the lock.
function historyProblems(git, tip) {
  const problems = [];
  if (git(['rev-list', '--min-parents=2', tip])) problems.push('the history has a merge commit');
  const changed = git(['log', '--no-renames', '--diff-filter=MDT', '--name-only', '--format=', tip]).split('\n').filter(f => f && f !== 'LOCK');
  if (changed.length) problems.push(`records were rewritten or removed: ${[...new Set(changed)].slice(0, 3).join(', ')}`);
  return problems;
}

export function openSharedJournal(dir, { environment, remoteUrl, branch = JOURNAL_BRANCH, env = process.env }) {
  const gitDir = `${resolve(dir)}.git`;
  const workTree = resolve(dir);
  mkdirSync(workTree, { recursive: true });
  const git = gitRunner(gitDir, workTree, remoteUrl, env);
  if (!existsSync(gitDir)) git(['init', '--quiet']);

  const remoteTip = () => {
    let out;
    try { out = git(['ls-remote', remoteUrl, branch]); } catch { fail('journal-remote-unreadable', 'the shared journal cannot be read'); }
    return out ? out.split(/\s+/)[0] : null;
  };
  const fetchTip = () => {
    if (!remoteTip()) fail('journal-remote-missing', `${branch} does not exist: it was never initialized, or it was deleted`);
    try { git(['fetch', '--quiet', '--no-tags', remoteUrl, `+${branch}:${TRACKING}`]); } catch { fail('journal-remote-unreadable', 'fetch failed'); }
    return git(['rev-parse', TRACKING]);
  };
  let tip;
  const restore = () => {
    tip = fetchTip();
    const problems = historyProblems(git, tip);
    if (problems.length) fail('journal-remote-rewritten', problems.join('; '));
    rmSync(workTree, { recursive: true, force: true }); mkdirSync(workTree, { recursive: true });
    git(['read-tree', '--reset', tip]); git(['checkout-index', '--all', '--force']);
  };
  restore();
  const local = openJournal(workTree, { environment });

  // Commit everything local on top of the tip this process last saw, and push without force.
  const publish = (message) => {
    git(['add', '--all', '--force', '.']);
    const tree = git(['write-tree']);
    if (tree === git(['rev-parse', `${tip}^{tree}`])) return;
    const commit = git(['commit-tree', tree, '-p', tip], { input: `${message}\n` });
    try {
      git(['push', '--quiet', remoteUrl, `${commit}:${branch}`]);
    } catch {
      // A push can reach the server and still report failure: the server's tip decides.
      if (remoteTip() !== commit) fail('journal-push', `the shared journal did not accept "${message}"`);
    }
    tip = commit;
  };
  const tryPublish = (message) => { try { publish(message); return true; } catch { return false; } };
  const refused = (what) => `${what} on this machine, but the shared journal did not accept the record: there it still reads unfinished`;

  return Object.freeze({
    environment, dir: workTree,
    records: local.records, status: local.status, attempts: local.attempts, blocking: local.blocking, currentLock: local.currentLock,
    ledgerHead: local.ledgerHead, receipt: local.receipt, tokenOf: local.tokenOf,
    reserve(input) {
      const reserved = local.reserve(input);
      try { publish(`reserve ${reserved.attemptId}`); } catch (e) { restore(); throw e; }
      return reserved;
    },
    append(id, stage, body, token) {
      const record = local.append(id, stage, body, token);
      if (stage === 'session-consumed') return record;
      if (stage !== 'launch') { tryPublish(`${stage} ${id}`); return record; }
      try {
        publish(`launch ${id}`);
      } catch (e) {
        // Nothing was launched and this process knows it: it owns the attempt and has not started the
        // CLI. Return to the published state and close the attempt there, if the journal accepts it.
        restore();
        if (local.currentLock()?.token === token) {
          local.finish(id, 'not-applied', { reason: 'journal-push', launched: false }, token);
          tryPublish(`not-applied ${id}`);
        }
        throw e;
      }
      return record;
    },
    observe(id, body, token) { const record = local.observe(id, body, token); tryPublish(`observation ${id}`); return record; },
    finish(id, status, body, token, options) {
      const record = local.finish(id, status, body, token, options);
      try { publish(`${status} ${id}`); } catch (e) { fail('journal-publish', refused(`${id} ended ${status}`)); }
      return record;
    },
    revoke(decisionId) {
      local.revoke(decisionId);
      try { publish(`revoke ${decisionId}`); } catch (e) { fail('journal-publish', refused(`${decisionId} was revoked`)); }
      return true;
    },
    breakStaleLock(attemptId) { local.breakStaleLock(attemptId); publish(`clear lock ${attemptId}`); return true; },
  });
}

// Creates the branch with an empty journal. Never overwrites: the push expects the branch to be absent.
export function initializeSharedJournal({ remoteUrl, branch = JOURNAL_BRANCH, scratchDir, env = process.env }) {
  const workTree = resolve(scratchDir, 'work'); const gitDir = resolve(scratchDir, 'journal.git');
  mkdirSync(workTree, { recursive: true });
  const git = gitRunner(gitDir, workTree, remoteUrl, env);
  git(['init', '--quiet']);
  // Checked first: two identical first commits (same second) would push as "up to date".
  if (git(['ls-remote', remoteUrl, branch])) fail('journal-remote-exists', `${branch} already exists`);
  const commit = git(['commit-tree', git(['mktree'], { input: '' })], { input: 'start the deploy journal\n' });
  try { git(['push', '--quiet', `--force-with-lease=${branch}:`, remoteUrl, `${commit}:${branch}`]); } catch { fail('journal-remote-exists', `${branch} already exists, or the push was refused`); }
  return commit;
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const [mode, scratchDir] = process.argv.slice(2);
  if (mode !== 'init' || !scratchDir) {
    console.error('usage: node scripts/ci/functions-deploy-journal-remote.mjs init <empty scratch directory>');
    process.exitCode = 2;
  } else {
    console.log(`${JOURNAL_BRANCH} created at ${initializeSharedJournal({ remoteUrl: CANONICAL_GIT_URL, scratchDir })}`);
  }
}
