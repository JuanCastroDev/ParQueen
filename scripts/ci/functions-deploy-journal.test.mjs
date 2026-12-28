// T12/T05: durable journal. Single use, project-wide exclusion with fencing, hash chain, and
// unresolved attempts that block. The race runs in separate OS processes against one directory.
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, unlinkSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openJournal, transitionProblems } from './functions-deploy-journal.mjs';
import { digestOf } from './functions-deploy-artifact.mjs';
import { tmp } from './functions-deploy-fixtures.mjs';

// Children get a minimal environment: nothing inherited from the caller (no signing variable).
const CHILD_ENV = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT || '', TEMP: process.env.TEMP || '', TMP: process.env.TMP || '' };
const J = (dir, environment = 'simulation') => openJournal(dir, { environment });
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'accepted'; };
const intent = { before: {}, beforeSha256: 'x', decisionSha256: 'd' };
// A launched attempt that ends verified the only way the journal accepts: a clean observation
// whose receipt digest the terminal record carries, for this attempt, environment and intent.
function verify(j, attemptId, token, { operation = 'A', environment = 'simulation' } = {}) {
  const receipt = { attemptId, environment, operation, decisionSha256: 'd', beforeSha256: 'x', afterSha256: 'y' };
  j.append(attemptId, 'launch', {}, token); j.append(attemptId, 'exit', { exited: true, code: 0 }, token);
  j.observe(attemptId, { afterSha256: 'y', problems: [], receiptSha256: digestOf(receipt) }, token);
  return j.finish(attemptId, 'verified', { receipt }, token);
}
function failAttempt(j, attemptId, token) {
  j.append(attemptId, 'launch', {}, token); j.append(attemptId, 'exit', { exited: true, code: 1 }, token);
  j.observe(attemptId, { afterSha256: 'z', problems: ['x'], receiptSha256: null }, token);
  return j.finish(attemptId, 'failed', { problems: ['x'] }, token);
}

describe('T12 durable journal', () => {
  it('writes the intent before anything else and chains every record', () => {
    const j = J(tmp());
    const { attemptId, token } = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    verify(j, attemptId, token);
    const recs = j.records(attemptId);
    expect(recs.map(r => r.stage)).toEqual(['intent', 'launch', 'exit', 'observation', 'terminal']);
    expect(recs[1].prev).toMatch(/^[0-9a-f]{64}$/);
    expect(recs[0].sequence).toBe(1);
    expect(j.currentLock()).toBe(null);
    expect(j.receipt(attemptId).receipt).toMatchObject({ attemptId, afterSha256: 'y' });
    expect(j.ledgerHead().n).toBe(2);
  });
  it('consumes a decision once and excludes a second attempt while one holds the lock', () => {
    const j = J(tmp());
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    // Round 2: the lock is taken first, so a second reservation stops at the lock itself.
    expect(code(() => j.reserve({ decisionId: 'decision-0002', operation: 'A', intent }))).toBe('journal-locked');
    j.finish(a.attemptId, 'not-applied', { launched: false }, a.token);
    expect(code(() => j.reserve({ decisionId: 'decision-0001', operation: 'A', intent }))).toBe('journal-decision-consumed');
    expect(j.currentLock()).toBe(null);
  });
  it('lets exactly one of several processes reserve the same decision', async () => {
    const dir = tmp();
    const mod = pathToFileURL(join(import.meta.dirname, 'functions-deploy-journal.mjs')).href;
    const script = `const { openJournal } = await import(${JSON.stringify(mod)});
      try { openJournal(process.argv[1], { environment: 'simulation' }).reserve({ decisionId: process.argv[2], operation: 'A', intent: {} }); console.log('WON'); }
      catch (e) { console.log('LOST ' + e.code); }`;
    const run = id => new Promise((ok) => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', script, dir, id], { env: CHILD_ENV }); let out = '';
      c.stdout.on('data', d => { out += d; }); c.on('close', () => ok(out.trim()));
    });
    const same = await Promise.all(Array.from({ length: 6 }, () => run('shared-decision-01')));
    expect(same.filter(x => x === 'WON').length).toBe(1);
    expect(same.filter(x => x.startsWith('LOST journal-')).length).toBe(5);
    const dir2 = tmp();
    const distinct = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise((ok) => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', script, dir2, `decision-${i}-abcdef`], { env: CHILD_ENV }); let out = '';
      c.stdout.on('data', d => { out += d; }); c.on('close', () => ok(out.trim()));
    })));
    expect(distinct.filter(x => x === 'WON').length).toBe(1);
  });
  it('fences a stale writer and detects a tampered or missing record', () => {
    const dir = tmp(); const j = J(dir);
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    writeFileSync(join(dir, 'LOCK'), JSON.stringify({ token: 'other', attemptId: 'x' }));
    expect(code(() => j.append(a.attemptId, 'launch', {}, a.token))).toBe('journal-fence');
    expect(code(() => j.append(a.attemptId, 'launch', {}, 'not-the-token'))).toBe('journal-fence');
    const f = join(dir, 'attempts', a.attemptId, '000-intent.json');
    writeFileSync(f, readFileSync(f, 'utf8').replace('"operation":"A"', '"operation":"B"'));
    // An edited intent is detected on every read and cannot be built upon.
    expect(code(() => j.records(a.attemptId))).toBe('journal-chain');
    expect(code(() => j.append(a.attemptId, 'reconcile', {}, a.token))).toBe('journal-chain');
    expect(readdirSync(join(dir, 'attempts', a.attemptId))).toEqual(['000-intent.json']);
    // A later record edited in place breaks the next link; a deleted middle record leaves a gap.
    const j2dir = tmp(); const j2 = J(j2dir);
    const b = j2.reserve({ decisionId: 'decision-0009', operation: 'A', intent });
    j2.append(b.attemptId, 'launch', { pid: 1 }, b.token);
    j2.append(b.attemptId, 'exit', { code: 0 }, b.token);
    const launch = join(j2dir, 'attempts', b.attemptId, '001-launch.json');
    const original = readFileSync(launch, 'utf8');
    writeFileSync(launch, original.replace('"pid":1', '"pid":2'));
    expect(code(() => j2.records(b.attemptId))).toBe('journal-chain');
    unlinkSync(launch);
    expect(code(() => j2.records(b.attemptId))).toBe('journal-gap');
  });
  it('blocks after a failed attempt until a decision names it, and never mixes environments', () => {
    const dir = tmp(); const j = J(dir);
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    failAttempt(j, a.attemptId, a.token);
    expect(code(() => j.reserve({ decisionId: 'decision-0002', operation: 'A', intent }))).toBe('journal-unresolved');
    const b = j.reserve({ decisionId: 'decision-0003', operation: 'A', resolves: [a.attemptId], intent });
    verify(j, b.attemptId, b.token);
    expect(j.blocking()).toEqual([]);
    expect(code(() => J(dir, 'production'))).toBe('journal-environment');
    expect(code(() => J(tmp(), 'staging'))).toBe('journal-environment');
  });
});

describe('Stage 3 D3 / G12 round 2: transitions, ledger and the limit of local detection', () => {
  it('detects a failed terminal edited to verified (the Stage 3 tamper), and a not-applied after a launch without no-write evidence', () => {
    const dir = tmp(); const j = J(dir);
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    failAttempt(j, a.attemptId, a.token);
    const t = join(dir, 'attempts', a.attemptId, '004-terminal.json');
    writeFileSync(t, readFileSync(t, 'utf8').replace('"status":"failed"', '"status":"verified"'));
    expect(code(() => j.status(a.attemptId))).toBe('journal-transition');
    expect(code(() => j.blocking())).toBe('journal-transition');
    expect(code(() => j.reserve({ decisionId: 'decision-0002', operation: 'A', intent }))).toBe('journal-transition');
    const b = J(tmp()); const r = b.reserve({ decisionId: 'decision-0003', operation: 'A', intent });
    b.append(r.attemptId, 'launch', {}, r.token);
    expect(code(() => b.finish(r.attemptId, 'not-applied', {}, r.token))).toBe('journal-transition');
    expect(code(() => b.finish(r.attemptId, 'verified', { receipt: {} }, r.token))).toBe('journal-transition');
  });
  it('rejects an attempt whose terminal record is rewritten consistently but not in the ledger', () => {
    const dir = tmp(); const j = J(dir);
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    failAttempt(j, a.attemptId, a.token);
    // Rewrite the terminal with a different (still valid-looking) failure body, keeping the chain.
    const t = join(dir, 'attempts', a.attemptId, '004-terminal.json');
    const rec = JSON.parse(readFileSync(t, 'utf8')); rec.problems = ['other'];
    writeFileSync(t, JSON.stringify(rec));
    expect(code(() => j.status(a.attemptId))).toBe('journal-ledger');
  });
  it('detects an edited, missing or reordered ledger entry, a deleted attempt and a gap in the attempt sequence', () => {
    const make = () => { const dir = tmp(); const j = J(dir); const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent }); verify(j, a.attemptId, a.token);
      const b = j.reserve({ decisionId: 'decision-0002', operation: 'B', intent }); return { dir, j, a, b }; };
    let x = make(); const l1 = join(x.dir, 'ledger', '000001.json');
    writeFileSync(l1, readFileSync(l1, 'utf8').replace('"kind":"intent"', '"kind":"terminal"'));
    expect(code(() => x.j.attempts())).toBe('journal-ledger');
    x = make(); unlinkSync(join(x.dir, 'ledger', '000002.json'));
    expect(code(() => x.j.attempts())).toBe('journal-ledger');
    x = make(); renameSync(join(x.dir, 'attempts', x.a.attemptId), join(tmp(), 'gone'));
    expect(code(() => x.j.attempts())).toBe('journal-ledger');
  });
  it('documents the limit: deleting the newest attempt together with its ledger entries is not detectable from local files (FD-G2)', () => {
    const dir = tmp(); const j = J(dir);
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent }); failAttempt(j, a.attemptId, a.token);
    const headBefore = j.ledgerHead();
    renameSync(join(dir, 'attempts', a.attemptId), join(tmp(), 'gone'));
    for (const f of readdirSync(join(dir, 'ledger'))) unlinkSync(join(dir, 'ledger', f));
    unlinkSync(join(dir, 'decisions', 'decision-0001'));
    expect(j.blocking()).toEqual([]);
    // Only a ledger head anchored outside this machine reveals the rollback.
    expect(j.ledgerHead()).not.toEqual(headBefore);
  });
  it('runs the caller check under the lock, releases the lock if it refuses, and numbers attempts monotonically', () => {
    const j = J(tmp());
    let sawLock = null;
    expect(code(() => j.reserve({ decisionId: 'decision-0001', operation: 'A', intent, underLock: () => { sawLock = j.currentLock(); const e = new Error('no'); e.code = 'caller-refused'; throw e; } }))).toBe('caller-refused');
    expect(sawLock).not.toBe(null); expect(j.currentLock()).toBe(null);
    const a = j.reserve({ decisionId: 'decision-0002', operation: 'A', intent }); verify(j, a.attemptId, a.token);
    const b = j.reserve({ decisionId: 'decision-0003', operation: 'B', intent, underLock: ({ attempts }) => { expect(attempts.map(x => x.status)).toEqual(['verified']); } });
    expect(j.status(b.attemptId).sequence).toBe(2);
  });
  it('clears only a lock whose attempt never wrote an intent or is already terminal, and revokes a decision before use', () => {
    const dir = tmp(); const j = J(dir);
    writeFileSync(join(dir, 'LOCK'), JSON.stringify({ token: 't', attemptId: 'crashed-before-intent-01', operation: 'A' }));
    expect(j.breakStaleLock('crashed-before-intent-01')).toBe(true);
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    expect(code(() => j.breakStaleLock(a.attemptId))).toBe('journal-lock-live');
    j.revoke('decision-0009');
    expect(code(() => j.reserve({ decisionId: 'decision-0009', operation: 'A', intent }))).toBe('journal-locked');
    j.finish(a.attemptId, 'not-applied', { launched: false }, a.token);
    expect(code(() => j.reserve({ decisionId: 'decision-0009', operation: 'A', intent }))).toBe('journal-decision-consumed');
    expect(j.currentLock()).toBe(null);
  });
  it('transition grammar: one launch, exit after launch, nothing after the terminal', () => {
    const base = [{ stage: 'intent', seq: 0, operation: 'A' }];
    expect(transitionProblems('x', [...base, { stage: 'exit', seq: 1 }], 'simulation')).toContain('exit without a launch before it');
    expect(transitionProblems('x', [...base, { stage: 'launch', seq: 1 }, { stage: 'launch', seq: 2 }], 'simulation')).toContain('repeated launch, exit or terminal');
    expect(transitionProblems('x', [...base, { stage: 'terminal', seq: 1, status: 'not-applied', launched: false }, { stage: 'reconcile', seq: 2 }], 'simulation')).toContain('records after the terminal');
  });
  it('abandons only through a signed disposition, keeps every record and still blocks until a verified attempt names it', () => {
    const j = J(tmp());
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    expect(code(() => j.finish(a.attemptId, 'abandoned', {}, a.token))).toBe('journal-transition');
    j.append(a.attemptId, 'launch', {}, a.token);
    j.abandon(a.attemptId, { dispositionId: 'disposition-0001', documentSha256: 'e'.repeat(64), document: 'signed text', observed: {} }, a.token);
    expect(j.records(a.attemptId).map(r => r.stage)).toEqual(['intent', 'launch', 'disposition', 'terminal']);
    expect(j.records(a.attemptId)[2].document).toBe('signed text');
    expect(j.status(a.attemptId).status).toBe('abandoned');
    expect(j.currentLock()).toBe(null);
    expect(j.blocking().map(x => x.id)).toEqual([a.attemptId]);
    expect(code(() => j.reserve({ decisionId: 'decision-0002', operation: 'A', intent }))).toBe('journal-unresolved');
    const b = j.reserve({ decisionId: 'decision-0003', operation: 'A', resolves: [a.attemptId], intent });
    verify(j, b.attemptId, b.token);
    expect(j.blocking()).toEqual([]);
  });
  it('S4-01 grammar: not-applied after a launch needs no-write proof that the gate stayed closed, and never follows session-consumed', () => {
    const base = [{ stage: 'intent', seq: 0, operation: 'A' }, { stage: 'launch', seq: 1 }];
    // Stage 5: the exit record must state a closed gate with zero consumption attempts and admissions.
    const closed = { stage: 'no-write', seq: 3, evidence: { sessionConsumed: false, sessionClosed: 'exit-recorded', gateClosed: true, consumeAttempts: 0 } };
    const done = seq => ({ stage: 'terminal', seq, status: 'not-applied' });
    const shut = { stage: 'exit', seq: 2, hookConsumed: false, gateClosed: true, consumeAttempts: 0, admissions: 0 };
    expect(transitionProblems('x', [...base, shut, closed, done(4)], 'simulation')).toEqual([]);
    expect(transitionProblems('x', [...base, { stage: 'session-consumed', seq: 2 }, { stage: 'exit', seq: 3 }, { ...closed, seq: 4 }, done(5)], 'simulation'))
      .toContain('not-applied after the predeploy gate opened');
    expect(transitionProblems('x', [...base, { stage: 'exit', seq: 2, hookConsumed: true }, closed, done(4)], 'simulation'))
      .toContain('not-applied although the exit record says the hook consumed its session');
    expect(transitionProblems('x', [...base, { stage: 'exit', seq: 2 }, { stage: 'no-write', seq: 3, evidence: { reads: 2, settleMs: 120000 } }, done(4)], 'simulation'))
      .toContain('no-write evidence does not prove the gate stayed closed');
    expect(transitionProblems('x', [{ stage: 'intent', seq: 0, operation: 'A' }, { stage: 'session-consumed', seq: 1 }], 'simulation')).toContain('session-consumed outside its launch');
    expect(transitionProblems('x', [...base, { stage: 'exit', seq: 2 }, { stage: 'session-consumed', seq: 3 }], 'simulation')).toContain('session-consumed outside its launch');
    expect(transitionProblems('x', [...base, { stage: 'session-consumed', seq: 2 }, { stage: 'session-consumed', seq: 3 }], 'simulation')).toContain('repeated session-consumed');
  });
  it('Stage 5 grammar: not-applied after a launch needs an exit record proving a closed, unopened gate; an exit that admits needs its session-consumed record', () => {
    const base = [{ stage: 'intent', seq: 0, operation: 'A' }, { stage: 'launch', seq: 1 }];
    const nw = seq => ({ stage: 'no-write', seq, evidence: { sessionConsumed: false, sessionClosed: 'exit-recorded', gateClosed: true, consumeAttempts: 0 } });
    const done = seq => ({ stage: 'terminal', seq, status: 'not-applied' });
    const shut = { stage: 'exit', seq: 2, hookConsumed: false, gateClosed: true, consumeAttempts: 0, admissions: 0 };
    const why = 'not-applied after a launch without an exit record proving the gate closed unopened';
    expect(transitionProblems('x', [...base, shut, nw(3), done(4)], 'simulation')).toEqual([]);
    // No exit record at all (a crash, or a lost record), even with no-write evidence claiming process-gone.
    expect(transitionProblems('x', [...base, { ...nw(2), evidence: { sessionConsumed: false, sessionClosed: 'process-gone' } }, done(3)], 'simulation')).toContain(why);
    // An exit record that does not state a closed gate, or saw a consumption attempt, or admitted.
    for (const ex of [{ hookConsumed: false }, { ...shut, gateClosed: false }, { ...shut, consumeAttempts: 1 }, { ...shut, admissions: 1 }]) {
      expect(transitionProblems('x', [...base, { ...ex, stage: 'exit', seq: 2 }, nw(3), done(4)], 'simulation')).toContain(why);
    }
    // No-write evidence that does not carry the gate proof.
    expect(transitionProblems('x', [...base, shut, { stage: 'no-write', seq: 3, evidence: { sessionConsumed: false, sessionClosed: 'exit-recorded' } }, done(4)], 'simulation'))
      .toContain('no-write evidence does not prove the gate stayed closed');
    // A lost session-consumed record behind an exit that says the gate admitted the CLI is detected.
    const admits = 'the exit record says the gate admitted the CLI but no session-consumed record precedes it';
    expect(transitionProblems('x', [...base, { ...shut, hookConsumed: true, admissions: 1, consumeAttempts: 1 }], 'simulation')).toContain(admits);
    expect(transitionProblems('x', [...base, { stage: 'session-consumed', seq: 2 }, { ...shut, seq: 3, hookConsumed: true, admissions: 1, consumeAttempts: 1 }], 'simulation')).toEqual([]);
  });
  it('Stage 6 grammar (S6-R1): not-applied without a launch record is only the refusal of the runner that owned the attempt, never a reconcile inference', () => {
    const why = 'not-applied without a launch record must be the refusal of the runner that owned the attempt, not a later inference';
    const done = (seq, resolvedBy) => ({ stage: 'terminal', seq, status: 'not-applied', launched: false, resolvedBy });
    const first = { stage: 'intent', seq: 0, operation: 'A' };
    expect(transitionProblems('x', [first, done(1, null)], 'simulation')).toEqual([]);
    expect(transitionProblems('x', [first, done(1, 'reconcile')], 'simulation')).toEqual([why]);
    expect(transitionProblems('x', [first, { stage: 'reconcile', seq: 1 }, done(2, 'reconcile')], 'simulation')).toEqual([why]);
    // The journal refuses to write it, and the attempt keeps blocking.
    const j = J(tmp());
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    expect(code(() => j.finish(a.attemptId, 'not-applied', { reason: 'never launched', launched: false }, a.token, { resolvedBy: 'reconcile' }))).toBe('journal-transition');
    expect(j.blocking().map(b => b.id)).toEqual([a.attemptId]);
    j.finish(a.attemptId, 'not-applied', { reason: 'main-moved', launched: false }, a.token);
    expect(j.blocking()).toEqual([]);
  });
});
