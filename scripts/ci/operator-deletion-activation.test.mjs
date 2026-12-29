// The founder's activation tool: throwaway keys and a synthetic security key.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createActivationKey, credentialOf, describePayload, payloadProblems, signActivation, sourceOf } from './operator-deletion-activation.mjs';

const fromFunctions = createRequire(new URL('../../functions/package.json', import.meta.url));
const control = fromFunctions('./operatorDeletionControl');
const { makeAuthenticator, activationText, makeActivationKey, trustOf, ORIGIN, RP_ID } = fromFunctions('./test-fixtures/syntheticOperator');
const repo = fileURLToPath(new URL('../..', import.meta.url));
const code = async (fn) => { try { await fn(); } catch (e) { return e.code || e.message; } return 'accepted'; };
const passphrase = 'a long throwaway passphrase'; const now = Date.now();
const payloadFor = (credentials, change = () => {}) => JSON.parse(activationText({ key: makeActivationKey(), founderUid: 'founder-1', authenticators: credentials.map(credential => ({ credential })), project: 'demo-synthetic', now, change })).payload;

describe('operator deletion activation tool', () => {
  it('computes from a commit what the deployed files give', () => {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain', '--', 'functions'], { cwd: repo, encoding: 'utf8' }).trim();
    const source = sourceOf(head); expect(source).toMatch(/^[0-9a-f]{64}$/);
    if (!dirty) expect(source).toBe(control.deployedSource());
    expect(() => sourceOf('HEAD')).toThrow(/40-character/);
  });
  it('takes a security key’s record, and refuses a synced one, another site and no person check', async () => {
    const key = makeAuthenticator('Desk key'); const challenge = randomBytes(32).toString('base64url'); const where = { label: 'Desk key', rpId: RP_ID, origin: ORIGIN };
    expect(await credentialOf({ challenge, response: key.register(challenge) }, where)).toEqual(key.credential);
    expect(await code(() => credentialOf({ challenge, response: key.register(challenge, { synced: true }) }, where))).toBe('credential-synced');
    for (const response of [key.register('other'), key.register(challenge, { origin: 'https://parqueen.example' }), key.register(challenge, { rpId: 'parqueen.example' }), key.register(challenge, { userVerified: false })]) {
      expect(await code(() => credentialOf({ challenge, response }, where))).toBe('credential');
    }
  });
  it('signs only a payload the function accepts, with a key the reviewed file lists', () => {
    const made = createActivationKey(passphrase); expect(made.privatePem).toContain('BEGIN ENCRYPTED PRIVATE KEY');
    const payload = payloadFor([makeAuthenticator('one').credential, makeAuthenticator('two').credential]); const trust = { schema: control.TRUST_SCHEMA, keys: [made.entry] };
    expect(payloadProblems(payload, { source: payload.sourceSha256, now })).toEqual([]);
    const text = signActivation(payload, { privatePem: made.privatePem, passphrase, trust });
    expect(control.verifyActivation({ text, trust, now: Date.now(), project: 'demo-synthetic', founderUid: 'founder-1', sourceSha256: payload.sourceSha256 }).ok).toBe(true);
    expect(() => signActivation(payload, { privatePem: made.privatePem, passphrase, trust: trustOf(makeActivationKey()) })).toThrow(/not an active key/);
    expect(() => signActivation({ ...payload, credentials: payload.credentials.slice(0, 1) }, { privatePem: made.privatePem, passphrase, trust })).toThrow(/activation-credentials/);
    expect(() => signActivation(payload, { privatePem: made.privatePem, passphrase: 'wrong', trust })).toThrow(/passphrase is wrong/);
    expect(payloadProblems(payload, { source: 'a'.repeat(64), now })).toEqual([expect.stringMatching(/sourceSha256/)]);
    expect(payloadProblems({ ...payload, expiresAt: new Date(now - 1).toISOString() }, { source: payload.sourceSha256, now })).toHaveLength(1);
  });
  it('shows everything the signature covers, so that a key with a familiar label is noticed', () => {
    const payload = payloadFor([makeAuthenticator('Backup').credential, makeAuthenticator('Desk').credential]); const commit = 'c'.repeat(40);
    const leaves = (v) => (v !== null && typeof v === 'object' ? Object.values(v).flatMap(leaves) : [v]);
    const lines = describePayload(payload, commit); expect(lines).toContain(commit);
    for (const value of leaves(payload).filter((v) => typeof v !== 'boolean')) expect(lines).toContain(String(value));
    expect(lines).toMatch(/synced keys\s+refused/); expect(describePayload({ ...payload, allowSyncedCredentials: true }, commit)).toMatch(/synced keys\s+ALLOWED/);
    const other = { ...payload, credentials: [{ ...makeAuthenticator('Backup').credential }, payload.credentials[1]] }; expect(describePayload(other, commit)).not.toBe(lines);
    expect(payloadProblems({ ...payload, credentials: [{ ...payload.credentials[0], label: 'Backup\nends  2099' }, payload.credentials[1]] }, { source: payload.sourceSha256, now })).toEqual(['activation-credentials']);
    expect(payloadProblems({ ...payload, issuedAt: `${new Date(payload.issuedAt).toUTCString()} (\nends  2099)` }, { source: payload.sourceSha256, now })).toEqual(['activation-lifetime']);
  });
  it('makes keys and signs only at a terminal', () => {
    for (const args of [['keygen', '/tmp/x'], ['sign', 'a', 'b', 'c']]) {
      const r = spawnSync(process.execPath, [fileURLToPath(new URL('./operator-deletion-activation.mjs', import.meta.url)), ...args], { encoding: 'utf8' });
      expect(r.status).toBe(1); expect(r.stderr).toMatch(/sign-interactive/);
    }
  }, 60_000); // every run is a process of its own
});
