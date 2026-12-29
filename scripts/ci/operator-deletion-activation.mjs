// The founder's tool for the operator-deletion activation (docs/OPERATOR_ACCOUNT_DELETION.md). It uses the
// function's own rules, so what it accepts is what the function accepts. It publishes and deploys nothing.
//
//   node scripts/ci/operator-deletion-activation.mjs source <commit>
//   node scripts/ci/operator-deletion-activation.mjs credential <setup record file> <label> <rp id> <origin>
//   node scripts/ci/operator-deletion-activation.mjs check <payload file> <commit>
//   node scripts/ci/operator-deletion-activation.mjs keygen <new private key file>
//   node scripts/ci/operator-deletion-activation.mjs sign <payload file> <commit> <output file>
//
// keygen and sign: by the founder, at an interactive terminal, outside CI and outside any coding agent.
import { execFileSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { MIN_PASSPHRASE, SignError, outsideRepositories, terminal } from './functions-deploy-sign.mjs';
import { parseStrictJson } from './provenance-evidence.mjs';

const fail = (code, detail) => { throw new SignError(code, detail); };
const fromFunctions = createRequire(new URL('../../functions/package.json', import.meta.url));
const control = fromFunctions('./operatorDeletionControl');
const repo = fileURLToPath(new URL('../..', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'buffer', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });

// The value the deployed function computes from its own files, here from the commit it is deployed from.
export function sourceOf(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit || '')) fail('commit', 'give the full 40-character commit id');
  const names = git('ls-tree', '-r', '-z', '--name-only', `${commit}:functions`).toString('utf8').split('\0').filter(Boolean);
  return control.sourceDigest(names, name => git('cat-file', 'blob', `${commit}:functions/${name}`));
}

// A security key's public half, from the record the admin screen shows. A key that can be copied to an
// online account is refused unless `allowSynced`: that account's own recovery would then protect erasure.
export async function credentialOf(record, { label, rpId, origin, allowSynced = false }) {
  const { verifyRegistrationResponse } = fromFunctions('@simplewebauthn/server');
  let result;
  try {
    result = await verifyRegistrationResponse({ response: record.response, expectedChallenge: record.challenge, expectedOrigin: origin, expectedRPID: rpId, requireUserVerification: true });
  } catch (e) { fail('credential', e.message); }
  if (!result.verified) fail('credential', 'not verified');
  const { credential, credentialDeviceType } = result.registrationInfo;
  if (credentialDeviceType !== 'singleDevice' && !allowSynced) fail('credential-synced', 'this passkey can be synced; use a hardware key or a device-bound one');
  return { id: credential.id, publicKey: Buffer.from(credential.publicKey).toString('base64url'), label };
}

// Everything the function will check, before signing. `source` is sourceOf(commit).
export function payloadProblems(payload, { source, now }) {
  const problem = control.payloadProblem(payload);
  if (problem) return [problem];
  const from = Date.parse(payload.issuedAt); const until = Date.parse(payload.expiresAt); const p = [];
  if (payload.function !== control.FUNCTION_NAME) p.push('wrong function');
  if (payload.sourceSha256 !== source) p.push('sourceSha256 is not this commit’s');
  if (!(until > now) || !(until > from) || until - from > control.MAX_ACTIVATION_MS) p.push(`expiresAt must be in the future and at most ${control.MAX_ACTIVATION_MS / control.DAY_MS} days after issuedAt`);
  return p;
}

export function createActivationKey(passphrase, { now = new Date() } = {}) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) fail('sign-passphrase', `use at least ${MIN_PASSPHRASE} characters`);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }),
    entry: { id: `operator-activation-${now.toISOString().slice(0, 10).replace(/-/g, '')}`, publicKey: publicKey.export({ type: 'spki', format: 'pem' }), status: 'active' } };
}
export function signActivation(payload, { privatePem, passphrase, trust }) {
  let key; try { key = createPrivateKey({ key: privatePem, passphrase }); } catch { fail('sign-key', 'the key file or passphrase is wrong'); }
  const der = k => createPublicKey(k).export({ type: 'spki', format: 'der' });
  const entry = trust.keys.find(k => k.status === 'active' && der(k.publicKey).equals(der(key)));
  if (!entry) fail('sign-key', 'this key is not an active key in functions/operatorDeletionTrust.json');
  const text = JSON.stringify({ schema: control.ACTIVATION_SCHEMA, keyId: entry.id, payload, signature: sign(null, control.signedActivationBytes(payload), key).toString('base64') });
  const verdict = control.verifyActivation({ text, trust, now: Math.max(Date.now(), Date.parse(payload.issuedAt)), project: payload.project, founderUid: payload.founderUid, sourceSha256: payload.sourceSha256 });
  if (!verdict.ok) fail('sign-refused', verdict.reason);
  return text;
}

async function main([mode, ...args]) {
  const json = file => parseStrictJson(readFileSync(file, 'utf8'));
  const checked = (file, commit) => {
    const payload = json(file); const problems = payloadProblems(payload, { source: sourceOf(commit), now: Date.now() });
    if (problems.length) fail('payload', problems.join('; '));
    return payload;
  };
  if (mode === 'source' && args.length === 1) { console.log(sourceOf(args[0])); return; }
  if (mode === 'credential' && args.length === 4) { console.log(JSON.stringify(await credentialOf(json(args[0]), { label: args[1], rpId: args[2], origin: args[3] }), null, 2)); return; }
  if (mode === 'check' && args.length === 2) { checked(...args); console.log('ACTIVATION_PAYLOAD_OK (not signed)'); return; }
  if (!((mode === 'keygen' && args.length === 1) || (mode === 'sign' && args.length === 3))) fail('usage', 'source | credential | check | keygen | sign; see the top of this file');
  if (process.env.GITHUB_ACTIONS || process.env.CI || !process.stdin.isTTY || !process.stdout.isTTY) fail('sign-interactive', 'run this yourself at a terminal');
  const t = terminal();
  try {
    if (mode === 'keygen') {
      const file = outsideRepositories(args[0]); const passphrase = await t.ask('New passphrase (hidden): ', true);
      if (passphrase !== await t.ask('Repeat it: ', true)) fail('sign-passphrase', 'the two entries differ');
      const { privatePem, entry } = createActivationKey(passphrase);
      writeFileSync(file, privatePem, { flag: 'wx', mode: 0o600 });
      console.log(`Encrypted private key written. Add this PUBLIC entry to "keys" in functions/operatorDeletionTrust.json, in a reviewed pull request:\n${JSON.stringify(entry, null, 2)}`);
      return;
    }
    const out = outsideRepositories(args[2]); const payload = checked(args[0], args[1]);
    console.log([`activation ${payload.activationId} for project ${payload.project}`, `source ${args[1]}`, `security keys: ${payload.credentials.map(c => c.label).join(', ')}`,
      `procedure ${payload.procedure.sha256}, hold ${payload.procedure.holdDays} days, notice ${payload.procedure.noticeDays} days`, `data epoch ${payload.dataEpoch}`, `valid until ${payload.expiresAt}`].join('\n'));
    if (await t.ask('Type ACTIVATE OPERATOR DELETION to sign: ') !== 'ACTIVATE OPERATOR DELETION') fail('sign-declined');
    const keyFile = await t.ask('Activation key file path: '); const passphrase = await t.ask('Passphrase (hidden): ', true);
    writeFileSync(out, signActivation(payload, { privatePem: readFileSync(outsideRepositories(keyFile.replace(/^"|"$/g, '')), 'utf8'), passphrase,
      trust: JSON.parse(git('cat-file', 'blob', `${args[1]}:functions/operatorDeletionTrust.json`).toString('utf8')) }), { flag: 'wx', mode: 0o600 });
    console.log(`Signed and verified: ${out}`);
  } finally { t.close(); }
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) main(process.argv.slice(2)).catch((e) => { console.error(`REFUSED ${e.code || 'error'}: ${e.message}`); process.exitCode = 1; });
