// The deploy journal shared between machines (FD-G2): the local journal format, kept as a chain of
// commit objects in a private store that the deploy identity can create and read, never overwrite or
// delete.
//
// A protected runner is discarded after each run, so the journal must live elsewhere and two runs
// must not both launch. Each publish creates one object, `commits/<n>.json`, only if it does not yet
// exist. Of two runs that start from the same state exactly one can create the next number, and only
// that one may launch.
//
//   - A journal without its first commit is refused, never treated as empty (`genesis`, once).
//   - Commits are numbered without gaps and each carries the digest of the one before it.
//   - A commit may add records. Only the lock file may change or go away.
//   - The reservation and the launch record must be published BEFORE the launch.
//   - `session-consumed` is written inside the predeploy gate, whose caller waits three seconds, so
//     it stays local and travels with the exit record. A run that dies in between leaves a launched
//     attempt with no exit record, which is never resolved by inference.
//
// The store's contract: list(prefix) -> names, read(name) -> text, create(name, text) -> false if the
// name exists. It throws when it cannot answer.
//
// Limit: a chain cannot show that its newest commits were deleted. The bucket's retention policy is
// what prevents that; setting it is the founder's.
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openJournal, JournalError } from './functions-deploy-journal.mjs';
import { sha256, stableJson } from './functions-deploy-artifact.mjs';
import { JOURNAL_STORE } from './functions-deploy-policy.mjs';

const fail = (code, detail) => { throw new JournalError(code, detail); };
export const COMMIT_SCHEMA = 'parqueen-deploy-journal-commit/v1';
const RECORD_PATH = /^(ENVIRONMENT|LOCK|(decisions|attempts|ledger)(\/[0-9A-Za-z][0-9A-Za-z._-]*)+)$/;
const DIRECTORIES = ['decisions', 'attempts', 'ledger'];
export const commitName = n => `${JOURNAL_STORE.journal}${String(n).padStart(8, '0')}.json`;

const commitText = c => `${stableJson(c)}\n`;
export function genesisRecord(environment) {
  return commitText({ schema: COMMIT_SCHEMA, environment, n: 0, prev: null, message: 'start the deploy journal', files: { ENVIRONMENT: environment }, removed: [] });
}

// The state the chain describes, or a refusal.
export function replay(store, environment) {
  let names;
  try { names = store.list(JOURNAL_STORE.journal).sort(); } catch { fail('journal-remote-unreadable', 'the shared journal cannot be listed'); }
  if (names[0] !== commitName(0)) fail('journal-remote-missing', 'the first commit is absent: the journal was never initialized, or it was deleted');
  const files = new Map(); let prev = null;
  names.forEach((name, n) => {
    if (name !== commitName(n)) fail('journal-remote-rewritten', `commit ${n} is missing or misnamed`);
    let text; try { text = store.read(name); } catch { fail('journal-remote-unreadable', name); }
    let c; try { c = JSON.parse(text); } catch { fail('journal-remote-rewritten', `${name} is not JSON`); }
    if (c?.schema !== COMMIT_SCHEMA || c.environment !== environment || c.n !== n || c.prev !== prev || !c.files || !Array.isArray(c.removed)) {
      fail('journal-remote-rewritten', `${name} does not follow its predecessor`);
    }
    for (const [path, body] of Object.entries(c.files)) {
      if (!RECORD_PATH.test(path) || path.includes('..') || typeof body !== 'string') fail('journal-remote-rewritten', `${name} has an unacceptable path`);
      if (path !== 'LOCK' && files.has(path) && files.get(path) !== body) fail('journal-remote-rewritten', `${name} rewrites ${path}`);
      files.set(path, body);
    }
    for (const path of c.removed) {
      if (path !== 'LOCK') fail('journal-remote-rewritten', `${name} removes ${path}`);
      files.delete(path);
    }
    prev = sha256(Buffer.from(text, 'utf8'));
  });
  return { files, n: names.length - 1, prev };
}

function walk(root, at = '') {
  return readdirSync(join(root, at)).flatMap((entry) => {
    const path = at ? `${at}/${entry}` : entry;
    return statSync(join(root, path)).isDirectory() ? walk(root, path) : [path];
  });
}

export function openSharedJournal(dir, { environment, store }) {
  const workTree = resolve(dir);
  let state;
  const restore = () => {
    state = replay(store, environment);
    rmSync(workTree, { recursive: true, force: true });
    for (const d of DIRECTORIES) mkdirSync(join(workTree, d), { recursive: true });
    for (const [path, body] of state.files) {
      mkdirSync(dirname(join(workTree, path)), { recursive: true });
      writeFileSync(join(workTree, path), body);
    }
  };
  restore();
  const local = openJournal(workTree, { environment });

  // Everything that changed locally since the state this process last saw, as the next commit.
  const publish = (message) => {
    const present = walk(workTree);
    const files = {};
    for (const path of present) {
      const body = readFileSync(join(workTree, path), 'utf8');
      if (state.files.get(path) !== body) files[path] = body;
    }
    const removed = [...state.files.keys()].filter(path => !present.includes(path));
    if (!Object.keys(files).length && !removed.length) return;
    const n = state.n + 1;
    const text = commitText({ schema: COMMIT_SCHEMA, environment, n, prev: state.prev, message, files, removed });
    let created = false;
    try { created = store.create(commitName(n), text); } catch { /* the store's copy decides */ }
    if (!created) {
      // A create can reach the store and still report failure: what is stored under the name decides.
      let stored = null; try { stored = store.read(commitName(n)); } catch { /* absent or unreadable */ }
      if (stored !== text) fail('journal-push', `the shared journal did not accept "${message}"`);
    }
    for (const [path, body] of Object.entries(files)) state.files.set(path, body);
    for (const path of removed) state.files.delete(path);
    state = { files: state.files, n, prev: sha256(Buffer.from(text, 'utf8')) };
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
    // One commit, and nothing outside the journal happened: if the store does not accept it, this
    // machine returns to the published state, where the attempt is still unresolved.
    abandon(id, body, token) {
      const record = local.abandon(id, body, token);
      try { publish(`abandoned ${id}`); } catch { restore(); fail('journal-publish', `the shared journal did not accept the abandonment: ${id} is still unresolved`); }
      return record;
    },
    finish(id, status, body, token, options) {
      const record = local.finish(id, status, body, token, options);
      try { publish(`${status} ${id}`); } catch { fail('journal-publish', refused(`${id} ended ${status}`)); }
      return record;
    },
    revoke(decisionId) {
      local.revoke(decisionId);
      try { publish(`revoke ${decisionId}`); } catch { fail('journal-publish', refused(`${decisionId} was revoked`)); }
      return true;
    },
    breakStaleLock(attemptId) { local.breakStaleLock(attemptId); publish(`clear lock ${attemptId}`); return true; },
  });
}

// Creates the first commit. Never overwrites.
export function initializeSharedJournal({ store, environment }) {
  if (!store.create(commitName(0), genesisRecord(environment))) fail('journal-remote-exists', 'the journal already exists');
  return commitName(0);
}
