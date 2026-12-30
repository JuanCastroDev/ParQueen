// The founder's signing tool: throwaway keys in temporary directories only.
import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createDeployKey, signDocument, decisionFromInspect, dispositionFromReport, outsideRepositories, summary, terminal } from './functions-deploy-sign.mjs';
import { verifyDecision, verifyDeviceProof, verifyDisposition, decisionTemplate, loadDeployAnchor, DEPLOY_ANCHOR_PURPOSE } from './functions-deploy-authority.mjs';
import { makeKey, makeAnchor, signDeviceProof } from './functions-deploy-fixtures.mjs';

const TOOL = resolve(fileURLToPath(new URL('./functions-deploy-sign.mjs', import.meta.url)));
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'accepted'; };
const passphrase = 'a long throwaway passphrase';
const made = createDeployKey(passphrase, { now: new Date('2026-12-27T00:00:00Z') });
const anchor = { repository: 'JuanCastroDev/ParQueen', purpose: DEPLOY_ANCHOR_PURPOSE, keys: [made.anchorEntry] };
const now = Date.parse('2026-12-27T12:00:00.000Z');
const h = c => c.repeat(64);
const expected = {
  operation: 'A', controller: { sha256: h('1') }, main: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
  plan: { path: 'scripts/ci/functions-deploy-plans/operation-a.json', blob: 'c'.repeat(40), pr: 451 }, sourceEvidence: { pr: 444, head: 'd'.repeat(40) }, evidence: { sha256: 'e'.repeat(64) },
  artifact: { manifestSha256: h('2'), dependenciesSha256: h('5') }, inventory: { beforeSha256: h('3') }, delta: { sha256: h('4') },
  prerequisites: { deviceProofSha256: h('5'), predecessorReceiptSha256: null },
};
const report = { expected, decisionTemplate: decisionTemplate(expected, { environment: 'production', decisionId: '<uuid v4>', issuedAt: '<t>', expiresAt: '<t>', holdException: {} }) };

// The lines a terminal shows after these bytes; it knows only what readline draws with.
function shown(raw) {
  const rows = ['']; let row = 0, col = 0;
  for (const [part, count, command] of raw.matchAll(/\x1b\[(\d*)([A-Za-z])|[\s\S]/g)) {
    if (command === 'G') col = Number(count || 1) - 1;
    else if (command === 'J' && Number(count || 0) === 0) { rows.length = row + 1; rows[row] = rows[row].slice(0, col); }
    else if (command || part === '\x1b') throw new Error(`unknown terminal command ${JSON.stringify(part)}`);
    else if (part === '\r') col = 0;
    else if (part === '\n') { row += 1; rows[row] ??= ''; }
    else { rows[row] = rows[row].padEnd(col).slice(0, col) + part + rows[row].slice(col + 1); col += 1; }
  }
  return rows;
}

describe('deploy signing tool', () => {
  it('makes an encrypted private key and a public anchor entry the guard accepts', () => {
    expect(made.privatePem).toContain('BEGIN ENCRYPTED PRIVATE KEY');
    expect(made.anchorEntry.id).toBe('parqueen-deploy-20261227');
    expect(JSON.stringify(made.anchorEntry)).not.toContain('PRIVATE');
    const text = JSON.stringify({ schema: 'parqueen-deploy-trust-anchor/v1', repository: anchor.repository, purpose: anchor.purpose, keys: [made.anchorEntry] });
    expect(loadDeployAnchor(text, { provenance: makeAnchor(makeKey()) }).keys).toHaveLength(1);
    expect(code(() => createDeployKey('short'))).toBe('sign-passphrase');
  });
  it('turns an inspect report into a decision the verifier accepts, and only for two hours', () => {
    const payload = decisionFromInspect(report, { now });
    const text = signDocument(payload, { privatePem: made.privatePem, passphrase, anchor });
    const ok = verifyDecision(text, { anchor, environment: 'production', now, expected });
    expect(ok.holdException.statement).toBe('Founder lifts backend HOLD for sendMessage only, for this one operation.');
    expect(code(() => verifyDecision(text, { anchor, environment: 'production', now: now + 2 * 3600_000, expected }))).toBe('authority-expired');
    expect(code(() => decisionFromInspect({ expected }, { now }))).toBe('sign-payload');
  });
  it('names a failed attempt only from the command line, and shows it before signing', () => {
    const failed = '20261227T120000-A-0123456789ab';
    const blocked = { ...report, blocking: [`${failed} failed`, '20261227T130000-A-ba9876543210 unresolved'] };
    const payload = decisionFromInspect(blocked, { now, resolves: [failed] });
    expect(payload.resolves).toEqual([failed]);
    expect(summary(payload)).toContain(`resolves failed attempts: ${failed}`);
    const text = signDocument(payload, { privatePem: made.privatePem, passphrase, anchor });
    expect(verifyDecision(text, { anchor, environment: 'production', now, expected }).resolves).toEqual([failed]);
    // The report cannot put an attempt into the decision by itself.
    const smuggled = { ...blocked, decisionTemplate: { ...report.decisionTemplate, resolves: [failed] } };
    expect(decisionFromInspect(smuggled, { now }).resolves).toEqual([]);
    expect(summary(decisionFromInspect(smuggled, { now }))).toContain('resolves failed attempts: none');
    for (const id of ['20261227T130000-A-ba9876543210', 'another-attempt']) {
      expect(code(() => decisionFromInspect(blocked, { now, resolves: [id] }))).toBe('sign-resolves');
    }
  });
  it('lets a decision name an abandoned attempt', () => {
    const id = '20261227T120000-A-0123456789ab';
    expect(decisionFromInspect({ ...report, blocking: [`${id} abandoned`] }, { now, resolves: [id] }).resolves).toEqual([id]);
  });
  it('builds a disposition from a dispose report, with its own statement and a warning when production changed', () => {
    const attempt = { id: '20261227T120000-A-0123456789ab', operation: 'A', intentSha256: h('6'), recordsSha256: h('7') };
    const observed = { beforeSha256: h('8'), afterSha256: h('9'), operationsOnTarget: [], launchRecord: false, exitRecord: false,
      run: { runId: 9001, runAttempt: 1, conclusion: 'failure' } };
    const disposable = { attempt, observed, dispositionTemplate: { schema: 'parqueen-founder-attempt-disposition/v1', environment: 'production', statement: 'from the report' } };
    const payload = dispositionFromReport(disposable, { now });
    expect(payload.statement.startsWith(`ABANDON attempt ${attempt.id} `)).toBe(true);
    expect(summary(payload).join('\n')).toContain('production HAS CHANGED since the attempt');
    expect(summary(payload).join('\n')).toContain('workflow run 9001 attempt 1 has finished (failure)');
    const text = signDocument(payload, { privatePem: made.privatePem, passphrase, anchor });
    expect(verifyDisposition(text, { anchor, environment: 'production', now, expected: { attempt, observed } }).attempt).toEqual(attempt);
    expect(code(() => dispositionFromReport(report, { now }))).toBe('sign-payload');
  });
  it('signs a device proof payload', () => {
    const { payload } = signDeviceProof(makeKey(), { now, environment: 'production' });
    const text = signDocument(payload, { privatePem: made.privatePem, passphrase, anchor });
    expect(verifyDeviceProof(text, { anchor, environment: 'production', now }).app.bundleId).toBe('app.parqueen');
  });
  it('refuses a wrong passphrase, a key the anchor does not list, and other documents', () => {
    const payload = decisionFromInspect(report, { now });
    expect(code(() => signDocument(payload, { privatePem: made.privatePem, passphrase: 'another passphrase!', anchor }))).toBe('sign-key');
    expect(code(() => signDocument(payload, { privatePem: createDeployKey(passphrase).privatePem, passphrase, anchor }))).toBe('sign-key');
    expect(code(() => signDocument({ ...payload, schema: 'parqueen-provenance-evidence/v1' }, { privatePem: made.privatePem, passphrase, anchor }))).toBe('sign-payload');
  });
  it('keeps every question on the last line while the founder answers, and shows no hidden answer', async () => {
    vi.stubEnv('TERM', 'xterm');
    const input = new PassThrough(), screen = new PassThrough(); let raw = '';
    screen.on('data', (chunk) => { raw += chunk; });
    const t = terminal({ input, screen });
    const type = async (keys) => { input.write(keys); await new Promise(done => setTimeout(done, 20)); return shown(raw).at(-1); };
    try {
      screen.write('operation A in production\r\n');
      const phrase = t.ask('Type LIFT HOLD A to sign: ');
      expect(await type('')).toBe('Type LIFT HOLD A to sign: ');
      expect(await type('LIFT HOLD B')).toBe('Type LIFT HOLD A to sign: LIFT HOLD B');
      expect(await type('\x7fA')).toBe('Type LIFT HOLD A to sign: LIFT HOLD A');
      await type('\r');
      expect(await phrase).toBe('LIFT HOLD A');
      const file = t.ask('Deploy key file path: ');
      expect(await type('')).toBe('Deploy key file path: ');
      await type('C:\\deploy.pem\r');
      expect(await file).toBe('C:\\deploy.pem');
      const secret = t.ask('Passphrase (hidden): ', true);
      expect(await type('')).toBe('Passphrase (hidden): ');
      expect(await type('not on the screenX\x7f')).toBe('Passphrase (hidden): ');
      await type('\r');
      expect(await secret).toBe('not on the screen');
      expect(shown(raw)).toEqual(['operation A in production', 'Type LIFT HOLD A to sign: LIFT HOLD A', 'Deploy key file path: C:\\deploy.pem', 'Passphrase (hidden): ', '']);
      expect(raw).not.toContain('not on');
    } finally { t.close(); vi.unstubAllEnvs(); }
  });
  it('keeps keys out of repositories and refuses to run unattended', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pqsign-'));
    expect(outsideRepositories(join(dir, 'deploy.key'))).toBe(join(dir, 'deploy.key'));
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
    expect(code(() => outsideRepositories(join(dir, 'repo', 'sub', 'deploy.key')))).toBe('sign-path');
    expect(code(() => outsideRepositories('deploy.key'))).toBe('sign-path');
    const run = spawnSync(process.execPath, [TOOL, 'keygen', join(dir, 'k.pem')], { encoding: 'utf8', input: '' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('REFUSED sign-interactive');
    expect(() => readFileSync(join(dir, 'k.pem'))).toThrow();
  });
});
