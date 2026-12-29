// Changes to the provenance trust anchor that keep recovery possible (docs/PROVENANCE_RENEWAL.md).
//
//   node scripts/ci/provenance-key-recovery.mjs enroll <key id> <public key file>
//   node scripts/ci/provenance-key-recovery.mjs revoke <key id>
//   node scripts/ci/provenance-key-recovery.mjs check  <earlier anchor file> <signing key id>
//
// Prints the new anchor, or the result of the check. Writes, signs and publishes nothing, and reads
// public keys only. The change still goes through a reviewed pull request signed by an active key: the
// unchanged merge guard verifies that signature against the anchor on main.
import { createPublicKey } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTrustAnchor } from './provenance-evidence.mjs';
import { recoveryProblems, trustHistoryProblems } from './provenance-renewal.mjs';

const fail = (reason) => { throw new Error(reason); };
const der = pem => createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64');
const render = a => `${JSON.stringify({ schema: a.schema, repository: a.repository, founderIdentity: a.founderIdentity, keys: a.keys.map(({ id, publicKey, status }) => ({ id, publicKey, status })) }, null, 2)}\n`;

export function enrollKey(anchorText, { id, publicKey, otherAnchorTexts = [] }) {
  const a = loadTrustAnchor(anchorText);
  if (!/^[a-z0-9][a-z0-9-]{3,63}$/.test(id || '')) fail('KEY_ID');
  if (String(publicKey).includes('PRIVATE KEY')) fail('PRIVATE_KEY_GIVEN');
  let key; try { key = createPublicKey(publicKey); } catch { fail('PUBLIC_KEY'); }
  if (key.asymmetricKeyType !== 'ed25519') fail('KEY_TYPE');
  const pem = key.export({ type: 'spki', format: 'pem' });
  const others = otherAnchorTexts.flatMap(t => JSON.parse(t).keys);
  if ([...a.keys, ...others].some(k => k.id === id || der(k.publicKey) === der(pem))) fail('KEY_ALREADY_USED');
  return render({ ...a, keys: [...a.keys, { id, publicKey: pem, status: 'active' }] });
}
export function revokeKey(anchorText, { id }) {
  const a = loadTrustAnchor(anchorText);
  const key = a.keys.find(k => k.id === id);
  if (!key || key.status !== 'active') fail('NOT_AN_ACTIVE_KEY');
  // Nothing could sign after that. Enrol a standby first, or use the bootstrap procedure.
  if (!a.keys.some(k => k.id !== id && k.status === 'active')) fail('LAST_ACTIVE_KEY');
  return render({ ...a, keys: a.keys.map(k => (k.id === id ? { ...k, status: 'revoked' } : k)) });
}
// Reviewer's check of an anchor pull request: one-way changes only, still recoverable, and signed by a
// key that was active before it and is not one it revokes.
export function anchorChangeProblems(beforeText, afterText, signingKeyId) {
  const before = loadTrustAnchor(beforeText); const after = loadTrustAnchor(afterText);
  const p = trustHistoryProblems({ anchors: [beforeText, afterText], withdrawals: [''] }).filter(x => !x.includes('withdrawal'));
  if (before.founderIdentity !== after.founderIdentity) p.push('the founder identity changed');
  const signer = before.keys.find(k => k.id === signingKeyId);
  if (!signer || signer.status !== 'active') p.push(`${signingKeyId} was not active before this change`);
  else if (after.keys.find(k => k.id === signingKeyId)?.status !== 'active') p.push(`${signingKeyId} signs its own revocation: use the standby key`);
  if (!after.keys.some(k => k.status === 'active')) p.push('no active key would remain');
  else p.push(...recoveryProblems(after).map(x => `follow-up needed: ${x}`));
  return p;
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const here = dirname(fileURLToPath(import.meta.url)); const [command, first, second] = process.argv.slice(2);
  const anchor = readFileSync(join(here, 'provenance-trust-anchor.json'), 'utf8');
  try {
    if (command === 'enroll' && second) process.stdout.write(enrollKey(anchor, { id: first, publicKey: readFileSync(second, 'utf8'), otherAnchorTexts: [readFileSync(join(here, 'functions-deploy-trust-anchor.json'), 'utf8')] }));
    else if (command === 'revoke' && first && !second) process.stdout.write(revokeKey(anchor, { id: first }));
    else if (command === 'check' && second) { const p = anchorChangeProblems(readFileSync(first, 'utf8'), anchor, second); console.log(p.length ? p.join('\n') : 'ANCHOR_CHANGE_OK'); process.exitCode = p.length ? 1 : 0; }
    else fail('USAGE: enroll <key id> <public key file> | revoke <key id> | check <earlier anchor file> <signing key id>');
  } catch (e) { console.error(`REFUSED ${e.message}`); process.exitCode = 1; }
}
