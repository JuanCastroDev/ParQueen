// Durable attempt journal for the Functions deploy guard.
//
// Before anything can write to production the runner must, in this order:
//   1. take the project-wide lock (exclusive create; its content is the attempt's fencing token);
//   2. consume the founder decision (exclusive create on its id: one use, ever);
//   3. persist the intent: decision digest, plan, artifact and the full before-state.
// Every later step is appended as a numbered, hash-chained record. An attempt without a terminal
// record, or whose terminal status is not `verified` or `not-applied`, blocks every new attempt and
// every successor operation until `reconcile` (and, for a failed attempt, a founder decision that
// names it) resolves it. Nothing is retried automatically.
//
// The store is the local filesystem: exclusion and single use hold for one controller machine.
// A cross-machine store is founder decision FD-G2 (see docs/FUNCTIONS_SINGLE_DEPLOY.md).
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { digestOf, stableJson } from './functions-deploy-artifact.mjs';

export class JournalError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const fail = (code, detail) => { throw new JournalError(code, detail); };
const ID = /^[0-9A-Za-z][0-9A-Za-z._-]{7,120}$/;
export const TERMINAL_OK = Object.freeze(['verified', 'not-applied']);
export const TERMINAL_ALL = Object.freeze(['verified', 'not-applied', 'failed']);

function writeExclusive(path, text) {
  let fd;
  try { fd = openSync(path, 'wx', 0o600); } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  return true;
}

export function openJournal(dir, { environment }) {
  if (!['production', 'simulation'].includes(environment)) fail('journal-environment');
  for (const d of ['', 'decisions', 'attempts']) mkdirSync(join(dir, d), { recursive: true });
  const marker = join(dir, 'ENVIRONMENT');
  writeExclusive(marker, environment);
  // A journal never mixes environments: simulation records can never satisfy production.
  if (readFileSync(marker, 'utf8') !== environment) fail('journal-environment', 'journal belongs to another environment');
  const lockPath = join(dir, 'LOCK');
  const attemptDir = id => { if (!ID.test(id)) fail('journal-id', id); return join(dir, 'attempts', id); };

  const records = (id) => {
    const d = attemptDir(id);
    if (!existsSync(d)) fail('journal-unknown-attempt', id);
    const files = readdirSync(d).filter(f => /^\d{3}-[a-z-]+\.json$/.test(f)).sort();
    let prev = null;
    return files.map((f, i) => {
      if (!f.startsWith(String(i).padStart(3, '0'))) fail('journal-gap', `${id} ${f}`);
      let rec; try { rec = JSON.parse(readFileSync(join(d, f), 'utf8')); } catch { fail('journal-corrupt', `${id} ${f}`); }
      if (rec.prev !== prev || rec.attemptId !== id || rec.environment !== environment) fail('journal-chain', `${id} ${f}`);
      // The intent is anchored in the decision file, written exclusively before it: editing the
      // intent and appending to it cannot re-anchor the chain.
      if (i === 0) {
        let anchor; try { anchor = JSON.parse(readFileSync(join(dir, 'decisions', rec.decisionId), 'utf8')); } catch { fail('journal-chain', `${id} has no decision anchor`); }
        if (anchor.attemptId !== id || anchor.intentSha256 !== digestOf(rec)) fail('journal-chain', `${id} intent does not match its decision anchor`);
      }
      prev = digestOf(rec);
      return rec;
    });
  };

  const append = (id, stage, body, token) => {
    if (!/^[a-z-]+$/.test(stage)) fail('journal-stage', stage);
    const existing = records(id);
    if (existing.some(r => r.stage === 'terminal')) fail('journal-closed', id);
    if (token !== existing[0].token) fail('journal-fence', 'token does not own this attempt');
    if (stage !== 'reconcile' && stage !== 'terminal' && currentLock()?.token !== token) fail('journal-fence', 'lock no longer held by this attempt');
    const rec = { environment, attemptId: id, seq: existing.length, stage, at: new Date().toISOString(), prev: digestOf(existing[existing.length - 1]), ...body };
    if (!writeExclusive(join(attemptDir(id), `${String(existing.length).padStart(3, '0')}-${stage}.json`), `${stableJson(rec)}\n`)) fail('journal-race', id);
    return rec;
  };

  const currentLock = () => { try { return JSON.parse(readFileSync(lockPath, 'utf8')); } catch { return null; } };

  const status = (id) => {
    const recs = records(id);
    const terminal = recs.find(r => r.stage === 'terminal');
    return { id, operation: recs[0].operation, decisionId: recs[0].decisionId, intent: recs[0], terminal: terminal || null,
      status: terminal ? terminal.status : 'unresolved', resolvedBy: terminal?.resolvedBy || null };
  };
  // Chronological by the intent's millisecond timestamp (attempts are serialized by the lock); the
  // id breaks exact ties. The id alone has one-second precision before its random suffix.
  const attempts = () => readdirSync(join(dir, 'attempts')).filter(f => ID.test(f)).map(status)
    .sort((x, y) => String(x.intent.at).localeCompare(String(y.intent.at)) || x.id.localeCompare(y.id));
  // Attempts that block: never finished, or finished `failed` and not yet resolved by a later
  // attempt whose founder decision named them.
  const blocking = () => {
    const all = attempts();
    const resolved = new Set(all.filter(a => a.status === 'verified').flatMap(a => a.intent.resolves || []));
    return all.filter(a => a.status === 'unresolved' || (a.status === 'failed' && !resolved.has(a.id)));
  };

  return Object.freeze({
    environment, dir, records, status, attempts, blocking, currentLock,
    // Reserve: lock, then decision, then intent. Any failure leaves no half-taken lock behind.
    reserve({ decisionId, operation, resolves = [], intent }) {
      if (!ID.test(decisionId)) fail('journal-id', decisionId);
      const blockers = blocking().filter(a => !(a.status === 'failed' && resolves.includes(a.id)));
      if (blockers.length) fail('journal-unresolved', blockers.map(a => `${a.id} ${a.status}`).join(', '));
      const attemptId = `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${operation}-${randomBytes(6).toString('hex')}`;
      const token = randomBytes(24).toString('hex');
      if (!writeExclusive(lockPath, stableJson({ token, attemptId, operation }))) fail('journal-locked', currentLock()?.attemptId || 'unknown holder');
      try {
        const rec = { environment, attemptId, seq: 0, stage: 'intent', at: new Date().toISOString(), prev: null, token, decisionId, operation, resolves, ...intent };
        if (!writeExclusive(join(dir, 'decisions', decisionId), stableJson({ attemptId, intentSha256: digestOf(rec) }))) fail('journal-decision-consumed', decisionId);
        mkdirSync(attemptDir(attemptId));
        if (!writeExclusive(join(attemptDir(attemptId), '000-intent.json'), `${stableJson(rec)}\n`)) fail('journal-race', attemptId);
      } catch (e) {
        if (currentLock()?.token === token) unlinkSync(lockPath);
        throw e;
      }
      return { attemptId, token };
    },
    append,
    // Terminal: verified and not-applied release the lock; failed releases it but keeps blocking
    // until a founder decision names the attempt. Unknown outcomes are never terminal.
    finish(id, status, body, token, { resolvedBy = null } = {}) {
      if (!TERMINAL_ALL.includes(status)) fail('journal-status', status);
      const rec = append(id, 'terminal', { status, resolvedBy, ...body }, token);
      const lock = currentLock();
      if (lock?.token === token) unlinkSync(lockPath);
      return rec;
    },
    receipt(id) {
      const s = status(id);
      if (!s.terminal) fail('journal-no-receipt', id);
      return s.terminal;
    },
    // For a token-less reconcile after a crash: the intent holds the token of the dead process.
    tokenOf(id) { return records(id)[0].token; },
  });
}
