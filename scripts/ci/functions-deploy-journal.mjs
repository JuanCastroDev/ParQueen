// Durable attempt journal for the Functions deploy guard.
//
// Before anything can write to production the runner must, in this order:
//   1. take the project-wide lock (exclusive create; its content is the attempt's fencing token);
//   2. under that lock, re-read every blocker and the caller's own prerequisites (`underLock`);
//   3. consume the founder decision (exclusive create on its id: one use, ever, on this machine);
//   4. persist the intent, numbered by a monotonic attempt sequence, and enter it in the ledger.
// Every later step is appended as a numbered, hash-chained record. An attempt without a terminal
// record, or whose terminal status is not `verified` or `not-applied`, blocks every new attempt and
// every successor operation until `reconcile` (and, for a failed attempt, a founder decision that
// names it) resolves it. Nothing is retried automatically.
//
// FD-G2 disposition. An attempt whose outcome can never be established is closed only as `abandoned`,
// only directly after a `disposition` record holding the founder's signed document, and it keeps
// blocking exactly like a failed one until a later decision names it. Its records are kept.
//
// Integrity, and its limit. Records are checked on every read:
//   - each attempt's records form a hash chain whose first record is anchored in the decision file;
//   - stages follow the allowed transitions, and a terminal status must agree with the observation
//     record before it (`verified` only with a clean observation whose receipt digest it carries;
//     `failed` only with a failing one; `not-applied` after a launch only with no-write evidence,
//     only after an exit record stating that the gate closed with zero consumption attempts, and
//     never once the predeploy gate may have opened, i.e. after a `session-consumed` record;
//     `not-applied` without a launch record only as the runner's own refusal before the launch,
//     never as a later reconcile's inference from the missing record);
//   - an exit record that says the gate admitted the CLI needs the `session-consumed` record before
//     it (a lost consumption record with its exit record intact is detected, not silently absent);
//   - an append-only ledger (exclusively created, hash-chained entries) independently records the
//     digest of every intent and every terminal record, and the attempt sequence is contiguous.
// So editing one record, or a record and its chain, is detected. This is LOCAL TAMPER DETECTION,
// not tamper prevention: whoever can write these files can rewrite all of them consistently, delete
// the newest attempt with its ledger entries (rollback), or run a second journal on another machine.
// Rollback resistance and cross-machine exclusion need an external anchor for the ledger head
// (founder decision FD-G2). `ledgerHead()` is printed by `status` so it can be anchored.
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
export const TERMINAL_ALL = Object.freeze(['verified', 'not-applied', 'failed', 'abandoned']);
// Finished, and still blocking until a later verified attempt whose founder decision named it.
export const NEEDS_DECISION = Object.freeze(['failed', 'abandoned']);
export const STAGES = Object.freeze(['intent', 'launch', 'session-consumed', 'exit', 'after-unavailable', 'after-unchanged', 'pending-operation',
  'ambiguous-operation', 'observation', 'no-write', 'reconcile', 'disposition', 'terminal']);
export const LEDGER_SCHEMA = 'parqueen-functions-deploy-ledger/v1';

function writeExclusive(path, text) {
  let fd;
  try { fd = openSync(path, 'wx', 0o600); } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  return true;
}
const readJson = (path, code, detail) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fail(code, detail); } };

// The allowed shape of one attempt's records, and the agreement between a terminal record and the
// evidence before it.
export function transitionProblems(id, recs, environment) {
  const p = [];
  if (!recs.length || recs[0].stage !== 'intent' || recs[0].seq !== 0) return ['first record is not the intent'];
  const intent = recs[0];
  const count = s => recs.filter(r => r.stage === s).length;
  const index = s => recs.findIndex(r => r.stage === s);
  for (const [i, r] of recs.entries()) {
    if (!STAGES.includes(r.stage)) p.push(`unknown stage ${r.stage}`);
    if (r.seq !== i) p.push(`record ${i} has seq ${r.seq}`);
    if (i > 0 && r.stage === 'intent') p.push('second intent');
  }
  if (count('launch') > 1 || count('exit') > 1 || count('terminal') > 1) p.push('repeated launch, exit or terminal');
  if (count('exit') && (index('launch') < 0 || index('exit') < index('launch'))) p.push('exit without a launch before it');
  if (count('session-consumed') > 1) p.push('repeated session-consumed');
  if (count('session-consumed') && (index('launch') < 0 || index('session-consumed') < index('launch') || (count('exit') && index('session-consumed') > index('exit')))) {
    p.push('session-consumed outside its launch');
  }
  const exitRec = recs.find(r => r.stage === 'exit');
  if (exitRec && (exitRec.hookConsumed === true || (Number.isSafeInteger(exitRec.admissions) && exitRec.admissions > 0)) && !count('session-consumed')) {
    p.push('the exit record says the gate admitted the CLI but no session-consumed record precedes it');
  }
  const ti = index('terminal');
  if (ti >= 0 && ti !== recs.length - 1) p.push('records after the terminal');
  if (ti < 0) return p;
  const t = recs[ti]; const launched = index('launch') >= 0 && index('launch') < ti;
  const before = recs.slice(0, ti);
  const lastObservation = [...before].reverse().find(r => r.stage === 'observation') || null;
  if (!TERMINAL_ALL.includes(t.status)) p.push(`terminal status ${t.status}`);
  const previous = before[before.length - 1];
  if (t.status === 'abandoned' && (previous?.stage !== 'disposition' || !/^[0-9a-f]{64}$/.test(previous.documentSha256 || '')
    || t.dispositionSha256 !== previous.documentSha256 || t.resolvedBy !== 'disposition')) {
    p.push('abandoned without the signed disposition record before it');
  }
  if (t.status !== 'abandoned' && t.resolvedBy === 'disposition') p.push('a disposition can only abandon');
  if (t.status === 'verified') {
    const r = t.receipt;
    if (!launched) p.push('verified without a launch');
    if (!lastObservation || !Array.isArray(lastObservation.problems) || lastObservation.problems.length) p.push('verified without a clean observation');
    if (!r || typeof r !== 'object') p.push('verified without a receipt');
    else {
      if (lastObservation && lastObservation.receiptSha256 !== digestOf(r)) p.push('receipt is not the observed one');
      if (lastObservation && lastObservation.afterSha256 !== r.afterSha256) p.push('receipt after-state is not the observed one');
      if (r.attemptId !== id || r.environment !== environment || r.operation !== intent.operation) p.push('receipt names another attempt, environment or operation');
      if (r.decisionSha256 !== intent.decisionSha256 || r.beforeSha256 !== intent.beforeSha256) p.push('receipt does not match the intent');
    }
  }
  if (t.status === 'failed' && (!launched || !lastObservation || !Array.isArray(lastObservation.problems) || !lastObservation.problems.length)) {
    p.push('failed without a launch and a failing observation');
  }
  if (t.status === 'not-applied') {
    if (launched && !before.some(r => r.stage === 'no-write')) p.push('not-applied after a launch without no-write evidence');
    if (before.some(r => r.stage === 'session-consumed')) p.push('not-applied after the predeploy gate opened');
    const nw = [...before].reverse().find(r => r.stage === 'no-write');
    if (launched && nw && (nw.evidence?.sessionConsumed !== false || nw.evidence?.sessionClosed !== 'exit-recorded' || nw.evidence?.gateClosed !== true
      || nw.evidence?.consumeAttempts !== 0)) p.push('no-write evidence does not prove the gate stayed closed');
    const ex = before.find(r => r.stage === 'exit');
    if (ex && ex.hookConsumed === true) p.push('not-applied although the exit record says the hook consumed its session');
    // Stage 5 (S4-01): a missing exit record, or one that does not state a closed gate with zero
    // consumption attempts and zero admissions, is no proof that the gate never opened.
    if (launched && (!ex || ex.gateClosed !== true || ex.consumeAttempts !== 0 || ex.admissions !== 0 || ex.hookConsumed !== false)) {
      p.push('not-applied after a launch without an exit record proving the gate closed unopened');
    }
    if (!launched && t.launched !== false) p.push('not-applied without launch must say so');
    // S6-R1 (Stage 6): a launch record can be the one that was lost. Only the process that owned the
    // attempt knows that it refused before the launch; a reconcile can never conclude it.
    if (!launched && t.resolvedBy != null) p.push('not-applied without a launch record must be the refusal of the runner that owned the attempt, not a later inference');
  }
  return p;
}

export function openJournal(dir, { environment }) {
  if (!['production', 'simulation'].includes(environment)) fail('journal-environment');
  for (const d of ['', 'decisions', 'attempts', 'ledger']) mkdirSync(join(dir, d), { recursive: true });
  const marker = join(dir, 'ENVIRONMENT');
  writeExclusive(marker, environment);
  // A journal never mixes environments: simulation records can never satisfy production.
  if (readFileSync(marker, 'utf8') !== environment) fail('journal-environment', 'journal belongs to another environment');
  const lockPath = join(dir, 'LOCK');
  const attemptDir = id => { if (!ID.test(id)) fail('journal-id', id); return join(dir, 'attempts', id); };
  const currentLock = () => { try { return JSON.parse(readFileSync(lockPath, 'utf8')); } catch { return null; } };

  // ── Ledger: exclusively created, numbered, hash-chained entries ──────────────────────────────
  const ledger = () => {
    const files = readdirSync(join(dir, 'ledger')).filter(f => /^\d{6}\.json$/.test(f)).sort();
    let prev = null;
    return files.map((f, i) => {
      if (f !== `${String(i + 1).padStart(6, '0')}.json`) fail('journal-ledger', `gap at ${f}`);
      const e = readJson(join(dir, 'ledger', f), 'journal-ledger', f);
      if (e.schema !== LEDGER_SCHEMA || e.n !== i + 1 || e.prev !== prev || e.environment !== environment) fail('journal-ledger', `chain at ${f}`);
      prev = digestOf(e);
      return e;
    });
  };
  const ledgerAppend = (kind, attemptId, record) => {
    const all = ledger();
    const e = { schema: LEDGER_SCHEMA, environment, n: all.length + 1, kind, attemptId, recordSha256: digestOf(record),
      at: new Date().toISOString(), prev: all.length ? digestOf(all[all.length - 1]) : null };
    if (!writeExclusive(join(dir, 'ledger', `${String(e.n).padStart(6, '0')}.json`), `${stableJson(e)}\n`)) fail('journal-race', 'ledger');
    return e;
  };

  // ── Records of one attempt: chain, decision anchor, transitions, ledger agreement ───────────
  const rawRecords = (id) => {
    const d = attemptDir(id);
    if (!existsSync(d)) fail('journal-unknown-attempt', id);
    const files = readdirSync(d).filter(f => /^\d{3}-[a-z-]+\.json$/.test(f)).sort();
    let prev = null;
    return files.map((f, i) => {
      if (!f.startsWith(String(i).padStart(3, '0'))) fail('journal-gap', `${id} ${f}`);
      const rec = readJson(join(d, f), 'journal-corrupt', `${id} ${f}`);
      if (rec.prev !== prev || rec.attemptId !== id || rec.environment !== environment || `${String(i).padStart(3, '0')}-${rec.stage}.json` !== f) fail('journal-chain', `${id} ${f}`);
      // The intent is anchored in the decision file, written exclusively before it.
      if (i === 0) {
        const anchor = readJson(join(dir, 'decisions', String(rec.decisionId)), 'journal-chain', `${id} has no decision anchor`);
        if (anchor.attemptId !== id || anchor.intentSha256 !== digestOf(rec)) fail('journal-chain', `${id} intent does not match its decision anchor`);
      }
      prev = digestOf(rec);
      return rec;
    });
  };
  const records = (id, entries = ledger()) => {
    const recs = rawRecords(id);
    const tp = transitionProblems(id, recs, environment);
    if (tp.length) fail('journal-transition', `${id}: ${tp.join('; ')}`);
    const mine = entries.filter(e => e.attemptId === id);
    const intentEntry = mine.filter(e => e.kind === 'intent'); const terminalEntry = mine.filter(e => e.kind === 'terminal');
    if (intentEntry.length !== 1 || intentEntry[0].recordSha256 !== digestOf(recs[0])) fail('journal-ledger', `${id} intent is not the ledger's`);
    const terminal = recs.find(r => r.stage === 'terminal');
    if (terminal ? terminalEntry.length !== 1 || terminalEntry[0].recordSha256 !== digestOf(terminal) : terminalEntry.length) fail('journal-ledger', `${id} terminal is not the ledger's`);
    return recs;
  };

  const statusOf = (id, entries) => {
    const recs = records(id, entries);
    const terminal = recs.find(r => r.stage === 'terminal');
    return { id, sequence: recs[0].sequence, operation: recs[0].operation, decisionId: recs[0].decisionId, intent: recs[0], terminal: terminal || null,
      status: terminal ? terminal.status : 'unresolved', resolvedBy: terminal?.resolvedBy || null };
  };
  const status = id => statusOf(id, ledger());
  // In attempt-sequence order. Every attempt directory must be in the ledger and the sequence must
  // be 1..n without gaps or repeats; the ledger must name no attempt that is missing.
  const attempts = () => {
    const entries = ledger();
    const ids = readdirSync(join(dir, 'attempts')).filter(f => ID.test(f));
    const all = ids.map(id => statusOf(id, entries)).sort((x, y) => x.sequence - y.sequence);
    for (const e of entries) if (!ids.includes(e.attemptId)) fail('journal-ledger', `ledger names a missing attempt ${e.attemptId}`);
    all.forEach((a, i) => { if (a.sequence !== i + 1) fail('journal-sequence', `${a.id} has sequence ${a.sequence}, expected ${i + 1}`); });
    return all;
  };
  // Attempts that block: never finished, or finished `failed` or `abandoned` and not yet resolved by
  // a later verified attempt whose founder decision named them.
  const blockingOf = (all) => {
    const resolved = new Set(all.filter(a => a.status === 'verified').flatMap(a => a.intent.resolves || []));
    return all.filter(a => a.status === 'unresolved' || (NEEDS_DECISION.includes(a.status) && !resolved.has(a.id)));
  };
  const blocking = () => blockingOf(attempts());

  const append = (id, stage, body, token) => {
    if (!STAGES.includes(stage) || stage === 'intent') fail('journal-stage', stage);
    const existing = records(id);
    if (existing.some(r => r.stage === 'terminal')) fail('journal-closed', id);
    if (token !== existing[0].token) fail('journal-fence', 'token does not own this attempt');
    if (currentLock()?.token !== token) fail('journal-fence', 'lock no longer held by this attempt');
    const rec = { environment, attemptId: id, seq: existing.length, stage, at: new Date().toISOString(), prev: digestOf(existing[existing.length - 1]), ...body };
    const tp = transitionProblems(id, [...existing, rec], environment);
    if (tp.length) fail('journal-transition', `${id}: ${tp.join('; ')}`);
    if (!writeExclusive(join(attemptDir(id), `${String(existing.length).padStart(3, '0')}-${stage}.json`), `${stableJson(rec)}\n`)) fail('journal-race', id);
    return rec;
  };

  // Terminal: verified and not-applied release the lock; failed and abandoned release it but keep
  // blocking until a founder decision names the attempt. Unknown outcomes are never terminal.
  const finish = (id, status, body, token, { resolvedBy = null } = {}) => {
    if (!TERMINAL_ALL.includes(status)) fail('journal-status', status);
    const rec = append(id, 'terminal', { status, resolvedBy, ...body }, token);
    ledgerAppend('terminal', id, rec);
    if (currentLock()?.token === token) unlinkSync(lockPath);
    return rec;
  };

  return Object.freeze({
    environment, dir, records, status, attempts, blocking, currentLock, finish,
    ledgerHead() { const all = ledger(); return all.length ? { n: all.length, sha256: digestOf(all[all.length - 1]) } : { n: 0, sha256: null }; },
    // Reserve: lock; then, under the lock, blockers and the caller's prerequisites; then the
    // decision; then the intent and its ledger entry. Any failure leaves no lock behind.
    reserve({ decisionId, operation, resolves = [], intent, underLock = null }) {
      if (!ID.test(decisionId)) fail('journal-id', decisionId);
      const attemptId = `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${operation}-${randomBytes(6).toString('hex')}`;
      const token = randomBytes(24).toString('hex');
      if (!writeExclusive(lockPath, stableJson({ token, attemptId, operation }))) fail('journal-locked', currentLock()?.attemptId || 'unknown holder');
      try {
        const all = attempts();
        const blockers = blockingOf(all).filter(a => !(NEEDS_DECISION.includes(a.status) && resolves.includes(a.id)));
        if (blockers.length) fail('journal-unresolved', blockers.map(a => `${a.id} ${a.status}`).join(', '));
        if (underLock) underLock(Object.freeze({ attempts: all }));
        const rec = { environment, attemptId, seq: 0, stage: 'intent', at: new Date().toISOString(), prev: null, token, decisionId, operation,
          sequence: all.length + 1, resolves, ...intent };
        if (!writeExclusive(join(dir, 'decisions', decisionId), stableJson({ attemptId, intentSha256: digestOf(rec) }))) fail('journal-decision-consumed', decisionId);
        mkdirSync(attemptDir(attemptId));
        if (!writeExclusive(join(attemptDir(attemptId), '000-intent.json'), `${stableJson(rec)}\n`)) fail('journal-race', attemptId);
        ledgerAppend('intent', attemptId, rec);
      } catch (e) {
        if (currentLock()?.token === token) unlinkSync(lockPath);
        throw e;
      }
      return { attemptId, token };
    },
    append,
    observe: (id, body, token) => append(id, 'observation', body, token),
    // The founder's disposition, already verified by the caller: its id is consumed like a
    // decision's (so `revoke` burns it too), the signed text is retained, and the attempt closes.
    abandon(id, { dispositionId, documentSha256, document, observed }, token) {
      if (!ID.test(dispositionId)) fail('journal-id', dispositionId);
      if (!writeExclusive(join(dir, 'decisions', dispositionId), stableJson({ attemptId: id, documentSha256 }))) fail('journal-decision-consumed', dispositionId);
      append(id, 'disposition', { dispositionId, documentSha256, document, observed }, token);
      return finish(id, 'abandoned', { dispositionSha256: documentSha256 }, token, { resolvedBy: 'disposition' });
    },
    receipt(id) {
      const s = status(id);
      if (!s.terminal) fail('journal-no-receipt', id);
      return s.terminal;
    },
    // For a token-less reconcile after a crash: the intent holds the token of the dead process.
    tokenOf(id) { return records(id)[0].token; },
    // A lock whose attempt never wrote an intent (the process died between steps 1 and 4) has
    // launched nothing and can be cleared, as can the lock of an attempt that is already terminal
    // (the process died after its terminal record). Any other lock is resolved by reconcile.
    breakStaleLock(attemptId) {
      const lock = currentLock();
      if (!lock || lock.attemptId !== attemptId) fail('journal-lock-not-held', attemptId);
      if (existsSync(attemptDir(attemptId)) && !status(attemptId).terminal) fail('journal-lock-live', `${attemptId} has an unfinished intent: reconcile it`);
      unlinkSync(lockPath);
      return true;
    },
    // Burns a decision on this machine before any use (a decision already used is already burnt).
    revoke(decisionId) {
      if (!ID.test(decisionId)) fail('journal-id', decisionId);
      if (!writeExclusive(join(dir, 'decisions', decisionId), stableJson({ revoked: true, at: new Date().toISOString() }))) fail('journal-decision-consumed', decisionId);
      return true;
    },
  });
}
