// T12/T05: durable journal. Single use, project-wide exclusion with fencing, hash chain, and
// unresolved attempts that block. The race runs in separate OS processes against one directory.
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openJournal } from './functions-deploy-journal.mjs';
import { tmp } from './functions-deploy-fixtures.mjs';

// Children get a minimal environment: nothing inherited from the caller (no signing variable).
const CHILD_ENV = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT || '', TEMP: process.env.TEMP || '', TMP: process.env.TMP || '' };
const J = (dir, environment = 'simulation') => openJournal(dir, { environment });
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'accepted'; };
const intent = { before: {}, beforeSha256: 'x' };

describe('T12 durable journal', () => {
  it('writes the intent before anything else and chains every record', () => {
    const j = J(tmp());
    const { attemptId, token } = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    j.append(attemptId, 'launch', {}, token);
    j.finish(attemptId, 'verified', { receipt: { ok: 1 } }, token);
    const recs = j.records(attemptId);
    expect(recs.map(r => r.stage)).toEqual(['intent', 'launch', 'terminal']);
    expect(recs[1].prev).toMatch(/^[0-9a-f]{64}$/);
    expect(j.currentLock()).toBe(null);
    expect(j.receipt(attemptId).receipt).toEqual({ ok: 1 });
  });
  it('consumes a decision once and excludes a second attempt while one holds the lock', () => {
    const j = J(tmp());
    const a = j.reserve({ decisionId: 'decision-0001', operation: 'A', intent });
    expect(code(() => j.reserve({ decisionId: 'decision-0002', operation: 'A', intent }))).toBe('journal-unresolved');
    j.finish(a.attemptId, 'not-applied', {}, a.token);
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
    j.finish(a.attemptId, 'failed', { problems: ['x'] }, a.token);
    expect(code(() => j.reserve({ decisionId: 'decision-0002', operation: 'A', intent }))).toBe('journal-unresolved');
    const b = j.reserve({ decisionId: 'decision-0003', operation: 'A', resolves: [a.attemptId], intent });
    j.finish(b.attemptId, 'verified', {}, b.token);
    expect(j.blocking()).toEqual([]);
    expect(code(() => J(dir, 'production'))).toBe('journal-environment');
    expect(code(() => J(tmp(), 'staging'))).toBe('journal-environment');
  });
});
