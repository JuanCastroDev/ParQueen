// The founder's signing tool for deployment authority (FD-G1). Run by the founder, at an interactive
// terminal, outside CI and outside any coding agent. The guard never imports it.
//
//   node scripts/ci/functions-deploy-sign.mjs keygen <new private key file>
//   node scripts/ci/functions-deploy-sign.mjs sign <inspect report, dispose report or device proof payload> <output file>
//                                              [--resolves <failed or abandoned attempt id>[,<id>]]
//
// The private key is written encrypted with a passphrase, outside every repository. Only the public
// half is printed, to be committed to functions-deploy-trust-anchor.json in a reviewed pull request.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseStrictJson, loadTrustAnchor } from './provenance-evidence.mjs';
import { signedBytes, verifyDecision, verifyDeviceProof, verifyDisposition, dispositionTemplate, loadDeployAnchor,
  DECISION_SCHEMA, DEVICE_PROOF_SCHEMA, DISPOSITION_SCHEMA } from './functions-deploy-authority.mjs';
import { LIMITS, DEPLOY_ANCHOR_PATH, TRUST_ANCHOR_PATH } from './functions-deploy-policy.mjs';

export class SignError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const fail = (code, detail) => { throw new SignError(code, detail); };
const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const MIN_PASSPHRASE = 12;

// A key or a signed document never lives where it could be committed.
export function outsideRepositories(path) {
  if (!isAbsolute(path)) fail('sign-path', 'give an absolute path');
  for (let dir = dirname(resolve(path)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) fail('sign-path', 'the key file must be outside every repository');
    if (dirname(dir) === dir) return resolve(path);
  }
}

export function createDeployKey(passphrase, { now = new Date() } = {}) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) fail('sign-passphrase', `use at least ${MIN_PASSPHRASE} characters`);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }),
    anchorEntry: { id: `parqueen-deploy-${now.toISOString().slice(0, 10).replace(/-/g, '')}`, publicKey: publicKey.export({ type: 'spki', format: 'pem' }), status: 'active' },
  };
}

// The envelope for `payload`, signed with a key the deploy anchor lists as active.
export function signDocument(payload, { privatePem, passphrase, anchor }) {
  let key; try { key = createPrivateKey({ key: privatePem, passphrase }); } catch { fail('sign-key', 'the key file or passphrase is wrong'); }
  const own = createPublicKey(key).export({ type: 'spki', format: 'der' });
  const entry = anchor.keys.find(k => k.status === 'active' && createPublicKey(k.publicKey).export({ type: 'spki', format: 'der' }).equals(own));
  if (!entry) fail('sign-key', 'this key is not an active key of the deploy trust anchor');
  const schema = payload.schema;
  if (![DECISION_SCHEMA, DEVICE_PROOF_SCHEMA, DISPOSITION_SCHEMA].includes(schema)) fail('sign-payload', 'not a deployment decision, disposition or device proof');
  return JSON.stringify({ schema, keyId: entry.id, payload, signature: sign(null, signedBytes(schema, payload), key).toString('base64') });
}

// The decision for one inspect report: fresh id, the longest allowed window, and the HOLD exception.
// `resolves` comes only from the founder's command line, never from the report's template.
export function decisionFromInspect(report, { now, resolves = [] }) {
  const t = report?.decisionTemplate;
  if (!t || t.schema !== DECISION_SCHEMA || !report.expected) fail('sign-payload', 'not an inspect report');
  for (const id of resolves) if (!namableAttempts(report).includes(id)) fail('sign-resolves', `${id} is not a failed or abandoned attempt in this report`);
  const issuedAt = new Date(now).toISOString(); const expiresAt = new Date(now + LIMITS.decisionLifetimeMs).toISOString();
  return { ...t, decisionId: randomUUID(), issuedAt, notBefore: issuedAt, expiresAt, resolves: [...new Set(resolves)],
    holdException: { id: `HOLD-EX-${t.operation}-${issuedAt.slice(0, 10).replace(/-/g, '')}`, operation: t.operation, function: t.function,
      statement: `Founder lifts backend HOLD for ${t.function} only, for this one operation.`, expiresAt } };
}

const namableAttempts = report => (report.blocking || []).filter(b => / (failed|abandoned)$/.test(b)).map(b => b.split(' ')[0]);

// The disposition for one dispose report: fresh id and the longest allowed window. The statement is
// built here, never taken from the report.
export function dispositionFromReport(report, { now }) {
  if (report?.dispositionTemplate?.schema !== DISPOSITION_SCHEMA || !report.attempt || !report.observed) fail('sign-payload', 'not a dispose report');
  return dispositionTemplate({ attempt: report.attempt, observed: report.observed }, {
    environment: report.dispositionTemplate.environment, dispositionId: randomUUID(),
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + LIMITS.decisionLifetimeMs).toISOString() });
}

export function summary(payload) {
  if (payload.schema === DEVICE_PROOF_SCHEMA) {
    return [`device proof for ${payload.app?.bundleId} build ${payload.app?.build} on ${payload.device?.model}`, `observed ${payload.observedAt}, expires ${payload.expiresAt}`];
  }
  if (payload.schema === DISPOSITION_SCHEMA) {
    const o = payload.observed;
    return [`abandon attempt ${payload.attempt.id} (operation ${payload.attempt.operation}) in ${payload.environment}`,
      `production ${o.afterSha256 === o.beforeSha256 ? 'is unchanged since the attempt' : 'HAS CHANGED since the attempt: check the functions before signing'}`,
      `operations on the target since then: ${o.operationsOnTarget.length ? o.operationsOnTarget.join(', ') : 'none'}`,
      `launch record: ${o.launchRecord ? 'yes' : 'no'}; exit record: ${o.exitRecord ? 'yes' : 'no'}`,
      o.run ? `workflow run ${o.run.runId} attempt ${o.run.runAttempt} has finished (${o.run.conclusion})` : 'NO finished workflow run is named: do not sign', `valid until ${payload.expiresAt}`, payload.statement];
  }
  return [`operation ${payload.operation} in ${payload.environment}`, `functions: ${payload.function}`, `main commit ${payload.main?.commit}`,
    `reviewed source: PR ${payload.sourceEvidence?.pr} at ${payload.sourceEvidence?.head}`,
    `accepted evidence set ${payload.evidence?.sha256} (listed in the report)`, `valid until ${payload.expiresAt}`, payload.holdException?.statement,
    `resolves failed attempts: ${payload.resolves?.length ? payload.resolves.join(', ') : 'none'}`];
}

function anchors() {
  const read = p => readFileSync(join(REPO_ROOT, ...p.split('/')), 'utf8');
  return loadDeployAnchor(read(DEPLOY_ANCHOR_PATH), { provenance: loadTrustAnchor(read(TRUST_ANCHOR_PATH)) });
}

// readline redraws the line it asks on, so it must know a visible question: one printed separately is erased.
// A hidden question is printed here, because nothing that readline draws may reach the screen while a
// passphrase is typed.
export function terminal({ input = process.stdin, screen = process.stdout } = {}) {
  let muted = false;
  const output = new Writable({ write(chunk, _enc, done) { if (!muted) screen.write(chunk); done(); } });
  const rl = createInterface({ input, output, terminal: true });
  const ask = (text, hidden = false) => new Promise((done) => {
    if (hidden) screen.write(text);
    muted = hidden;
    rl.question(hidden ? '' : text, (answer) => { muted = false; if (hidden) screen.write('\n'); done(answer); });
  });
  return { ask, close: () => rl.close() };
}

async function main([mode, first, second, ...rest]) {
  const resolves = rest.length === 2 && rest[0] === '--resolves' ? rest[1].split(',').filter(Boolean) : [];
  if (rest.length && (mode !== 'sign' || !resolves.length)) fail('usage', 'the only option is sign ... --resolves <id>[,<id>]');
  if (process.env.GITHUB_ACTIONS || process.env.CI || !process.stdin.isTTY || !process.stdout.isTTY) fail('sign-interactive', 'run this yourself at a terminal');
  const t = terminal();
  try {
    if (mode === 'keygen' && first && !second) {
      const file = outsideRepositories(first);
      const passphrase = await t.ask('New passphrase (hidden): ', true);
      if (passphrase !== await t.ask('Repeat it: ', true)) fail('sign-passphrase', 'the two entries differ');
      const { privatePem, anchorEntry } = createDeployKey(passphrase);
      // 'wx' creates or refuses in one step: an existing key is never overwritten.
      try { writeFileSync(file, privatePem, { flag: 'wx', mode: 0o600 }); } catch (e) {
        if (e.code === 'EEXIST') fail('sign-path', 'the file already exists; keys are never overwritten');
        throw e;
      }
      console.log(`Encrypted private key written. Add this PUBLIC entry to the "keys" list of ${DEPLOY_ANCHOR_PATH}:\n${JSON.stringify(anchorEntry, null, 2)}`);
      return;
    }
    if (mode === 'sign' && first && second) {
      const out = outsideRepositories(second);
      const anchor = anchors();
      if (!anchor.keys.some(k => k.status === 'active')) fail('sign-key', 'the deploy trust anchor has no active key yet');
      const input = parseStrictJson(readFileSync(first, 'utf8'));
      const disposing = Boolean(input.dispositionTemplate);
      if (disposing && resolves.length) fail('usage', '--resolves belongs to a deployment decision');
      const payload = input.schema === DEVICE_PROOF_SCHEMA ? input
        : disposing ? dispositionFromReport(input, { now: Date.now() }) : decisionFromInspect(input, { now: Date.now(), resolves });
      console.log(summary(payload).join('\n'));
      if (payload.schema === DECISION_SCHEMA) {
        for (const id of namableAttempts(input).filter(i => !resolves.includes(i))) console.log(`NOTE: attempt ${id} blocks until a decision names it: add --resolves ${id}`);
      }
      const phrase = payload.schema === DEVICE_PROOF_SCHEMA ? 'SIGN PROOF' : disposing ? 'ABANDON ATTEMPT' : `LIFT HOLD ${payload.operation}`;
      if (await t.ask(`Type ${phrase} to sign: `) !== phrase) fail('sign-declined');
      const keyFile = await t.ask('Deploy key file path: ');
      const passphrase = await t.ask('Passphrase (hidden): ', true);
      const text = signDocument(payload, { privatePem: readFileSync(outsideRepositories(keyFile.replace(/^"|"$/g, '')), 'utf8'), passphrase, anchor });
      // The guard's own verifier must accept it before it is written.
      if (payload.schema === DEVICE_PROOF_SCHEMA) verifyDeviceProof(text, { anchor, environment: payload.environment, now: Date.now() });
      else if (disposing) verifyDisposition(text, { anchor, environment: payload.environment, now: Date.now(), expected: { attempt: input.attempt, observed: input.observed } });
      else verifyDecision(text, { anchor, environment: payload.environment, now: Date.now(), expected: input.expected });
      writeFileSync(out, text, { flag: 'wx' });
      console.log(`Signed and verified: ${out}`);
      return;
    }
    fail('usage', 'keygen <new private key file> | sign <inspect report, dispose report or proof payload> <output file> [--resolves <id>[,<id>]]');
  } finally { t.close(); }
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) main(process.argv.slice(2)).catch((e) => { console.error(`REFUSED ${e.code || 'error'}: ${e.message}`); process.exitCode = 1; });
