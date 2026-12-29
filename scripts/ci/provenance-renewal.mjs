// Renewals of founder provenance evidence, after a pull request has merged.
//
// A renewal keeps an already-merged, already-evidenced change eligible for deployment. It can never let
// a change merge: the merge guard and the PR gate read only refs/parqueen-provenance/evidence/<head>,
// and a renewal has its own schema, its own ref namespace and its own signed byte prefix.
//
// History of one head, append-only:
//   refs/parqueen-provenance/evidence/<head>          the original evidence (never touched here)
//   refs/parqueen-provenance/renewals/<head>/<n>      renewal n = 1, 2, ...; parent = the link before it
//   refs/tags/provenance/<head>/<n>                   protected mirror of each link; 0 = the original
// The mirrors must equal the refs exactly. A missing, extra or different one refuses.
//
// `verifyHistory` is the only verification entry point. Older documents are checked at their own time,
// and that alone never yields an acceptance: the newest link must be valid now. Nothing here publishes.
// See docs/PROVENANCE_RENEWAL.md.
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ARTIFACT_SHA256, ARTIFACT_SIZE, EVIDENCE_FILE, EVIDENCE_REF_PREFIX, MAX_EVIDENCE_BYTES, MAX_EVIDENCE_LIFETIME_MS, REPOSITORY,
  REQUIRED_TESTS, RUNNER_PATH, SIGNING_KEY_ENV, SUITE_PATH, canonicalize, loadTrustAnchor, parseStrictJson, verifyFounderEvidence,
} from './provenance-evidence.mjs';

export const RENEWAL_SCHEMA = 'parqueen-founder-provenance-renewal/v1';
export const RENEWAL_CLASS = 'FOUNDER-EXECUTED-RENEWAL';
export const RENEWAL_REF_PREFIX = 'refs/parqueen-provenance/renewals/';
export const RENEWAL_FILE = 'renewal.json';
export const MIRROR_TAG_PREFIX = 'refs/tags/provenance/';
export const WITHDRAWALS_PATH = 'scripts/ci/provenance-withdrawals.json';
export const WITHDRAWALS_SCHEMA = 'parqueen-provenance-withdrawals/v1';
export const TRUST_ANCHOR_FILE = 'scripts/ci/provenance-trust-anchor.json';
// Measured from the original private run, which is signed and earlier than the merge. No renewal may be
// executed, or remain valid, past it: after 60 days the change needs a new reviewed pull request.
export const MAX_RENEWAL_AGE_MS = 60 * 24 * 60 * 60 * 1000;
export const DEFAULT_RENEWAL_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 5 * 60 * 1000;
// Deployable areas a later change supersedes (kept equal to the deploy policy by a test).
export const SUPERSEDABLE_PREFIXES = Object.freeze(['functions/', 'scripts/ci/functions-deploy-plans/']);

const PAYLOAD_FIELDS = ['artifact', 'attestationId', 'base', 'criticalPaths', 'executedAt', 'expiresAt', 'founderIdentity', 'head', 'mainAtRenewal',
  'mergeCommit', 'original', 'pr', 'previous', 'reason', 'renewalClass', 'repository', 'runner', 'schema', 'sequence', 'signingKeyId', 'suite', 'tests', 'tree'];
const SHA40 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ID_TEXT = /^[A-Za-z0-9._:-]{8,80}$/;
const SEQUENCE = /^[1-9]\d{0,3}$/;
// One printable line. No "@", so that no e-mail address ends up in a public ref.
const REASON = /^[\x20-\x3f\x41-\x7e]{20,300}$/;

export class RenewalError extends Error {
  constructor(reason, detail = '') { super(`${reason}${detail ? `: ${detail}` : ''}`); this.reason = reason; this.code = reason; }
}
const fail = (reason, detail) => { throw new RenewalError(reason, detail); };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sameKeys = (value, expected) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === expected.length && expected.every(k => Object.hasOwn(value, k));
const time = (value) => {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : null;
};
export const validReason = value => typeof value === 'string' && value === value.trim() && REASON.test(value);
export const signedRenewalBytes = payload => Buffer.from(`${RENEWAL_SCHEMA}\n${canonicalize(payload)}`, 'utf8');

// ── The document ──────────────────────────────────────────────────────────────────────────────────
function payloadProblem(p) {
  if (!sameKeys(p, PAYLOAD_FIELDS)) return 'renewal-malformed';
  if (p.schema !== RENEWAL_SCHEMA || p.renewalClass !== RENEWAL_CLASS) return 'renewal-class';
  if (p.repository !== REPOSITORY) return 'renewal-repository';
  if (typeof p.founderIdentity !== 'string' || typeof p.signingKeyId !== 'string') return 'renewal-malformed';
  if (![p.head, p.base, p.tree, p.mergeCommit, p.mainAtRenewal].every(v => typeof v === 'string' && SHA40.test(v))) return 'renewal-malformed';
  if (!Number.isSafeInteger(p.pr) || p.pr < 1 || !Number.isSafeInteger(p.sequence) || !SEQUENCE.test(String(p.sequence))) return 'renewal-malformed';
  if (typeof p.attestationId !== 'string' || !ID_TEXT.test(p.attestationId)) return 'renewal-malformed';
  if (!Array.isArray(p.criticalPaths) || !p.criticalPaths.length || p.criticalPaths.some(x => typeof x !== 'string' || !x)
    || new Set(p.criticalPaths).size !== p.criticalPaths.length || JSON.stringify([...p.criticalPaths].sort()) !== JSON.stringify(p.criticalPaths)) return 'renewal-malformed';
  if (!sameKeys(p.runner, ['path', 'sha256']) || p.runner.path !== RUNNER_PATH || !SHA256.test(p.runner.sha256)) return 'renewal-malformed';
  if (!sameKeys(p.suite, ['path', 'sha256']) || p.suite.path !== SUITE_PATH || !SHA256.test(p.suite.sha256)) return 'renewal-malformed';
  if (!sameKeys(p.artifact, ['sha256', 'size']) || p.artifact.size !== ARTIFACT_SIZE || p.artifact.sha256 !== ARTIFACT_SHA256) return 'renewal-artifact';
  if (!sameKeys(p.tests, Object.keys(REQUIRED_TESTS)) || Object.entries(REQUIRED_TESTS).some(([k, v]) => p.tests[k] !== v)) return 'renewal-tests';
  if (!validReason(p.reason)) return 'renewal-reason';
  if (!sameKeys(p.original, ['attestationId', 'commit', 'documentSha256', 'executedAt']) || !SHA40.test(p.original.commit)
    || !SHA256.test(p.original.documentSha256) || !ID_TEXT.test(p.original.attestationId) || time(p.original.executedAt) === null) return 'renewal-malformed';
  if (!sameKeys(p.previous, ['commit', 'documentSha256']) || !SHA40.test(p.previous.commit) || !SHA256.test(p.previous.documentSha256)) return 'renewal-malformed';
  if (time(p.executedAt) === null || time(p.expiresAt) === null) return 'renewal-malformed';
  return null;
}

function openRenewal(text, anchor) {
  const raw = String(text ?? '');
  if (!raw || raw.charCodeAt(0) === 0xfeff || Buffer.byteLength(raw, 'utf8') > MAX_EVIDENCE_BYTES) fail('renewal-malformed');
  let doc; try { doc = parseStrictJson(raw); } catch (e) { fail('renewal-malformed', e?.reason || 'json'); }
  if (!sameKeys(doc, ['keyId', 'payload', 'schema', 'signature'])) fail('renewal-malformed');
  if (doc.schema !== RENEWAL_SCHEMA) fail('renewal-schema');
  const problem = payloadProblem(doc.payload); if (problem) fail(problem);
  // The key id is signed too: the wrapper cannot name another key than the payload.
  if (doc.keyId !== doc.payload.signingKeyId) fail('renewal-key-mismatch');
  const key = anchor?.repository === REPOSITORY && Array.isArray(anchor.keys) ? anchor.keys.find(k => k.id === doc.keyId) : null;
  if (!key) fail('renewal-unknown-key');
  if (key.status !== 'active') fail('renewal-revoked-key');
  if (doc.payload.founderIdentity !== anchor.founderIdentity) fail('renewal-founder');
  const sig = typeof doc.signature === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(doc.signature) ? Buffer.from(doc.signature, 'base64') : null;
  if (!sig || sig.length !== 64 || sig.toString('base64') !== doc.signature) fail('renewal-signature-malformed');
  let ok = false; try { ok = verify(null, signedRenewalBytes(doc.payload), createPublicKey(key.publicKey), sig); } catch { ok = false; }
  if (!ok) fail('renewal-bad-signature');
  return doc.payload;
}

export function signRenewalPayload(payload, privateKey) {
  const problem = payloadProblem(payload); if (problem) fail(problem);
  const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
  return { schema: RENEWAL_SCHEMA, keyId: payload.signingKeyId, payload, signature: sign(null, signedRenewalBytes(payload), key).toString('base64') };
}

// ── Withdrawals and the history of the trust files ────────────────────────────────────────────────
export function loadWithdrawals(text) {
  let w; try { w = parseStrictJson(String(text)); } catch { fail('withdrawals-malformed'); }
  if (!sameKeys(w, ['entries', 'repository', 'schema']) || w.schema !== WITHDRAWALS_SCHEMA || w.repository !== REPOSITORY || !Array.isArray(w.entries)) fail('withdrawals-malformed');
  const seen = new Set();
  for (const e of w.entries) {
    if (!sameKeys(e, ['kind', 'reason', 'value', 'withdrawnAt']) || !validReason(e.reason) || time(e.withdrawnAt) === null) fail('withdrawals-malformed');
    if (!(e.kind === 'head' ? SHA40.test(e.value) : e.kind === 'attestation' && ID_TEXT.test(e.value))) fail('withdrawals-malformed');
    if (seen.has(`${e.kind}:${e.value}`)) fail('withdrawals-malformed', 'duplicate entry');
    seen.add(`${e.kind}:${e.value}`);
  }
  return Object.freeze({ entries: Object.freeze(w.entries.map(e => Object.freeze({ ...e }))),
    has: (kind, value) => seen.has(`${kind}:${value}`) });
}

const keyBytes = pem => createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64');
// Revocations and withdrawals are one-way. `versions` are the texts main has held, oldest first.
export function trustHistoryProblems({ anchors, withdrawals }) {
  const p = [];
  let before = null;
  for (const text of anchors) {
    let a; try { a = loadTrustAnchor(text); } catch { p.push('an earlier trust anchor is unreadable'); break; }
    let rows; try { rows = a.keys.map(k => ({ ...k, bytes: keyBytes(k.publicKey) })); } catch { p.push('an earlier trust anchor holds an unreadable key'); break; }
    if (new Set(rows.map(k => k.bytes)).size !== rows.length) p.push('one public key is listed under two ids');
    for (const old of before || []) {
      const now = rows.find(k => k.id === old.id);
      if (!now) p.push(`key ${old.id} was removed instead of revoked`);
      else if (now.bytes !== old.bytes) p.push(`key ${old.id} changed its public key`);
      else if (old.status === 'revoked' && now.status !== 'revoked') p.push(`revoked key ${old.id} was made active again`);
    }
    before = rows;
  }
  if (!anchors.length) p.push('the trust anchor has no history on main');
  let earlier = null;
  for (const text of withdrawals) {
    let w; try { w = loadWithdrawals(text); } catch { p.push('an earlier withdrawal list is unreadable'); break; }
    for (const e of earlier?.entries || []) if (!w.has(e.kind, e.value)) p.push(`withdrawal of ${e.kind} ${e.value} was removed`);
    earlier = w;
  }
  if (!withdrawals.length) p.push('the withdrawal list has no history on main');
  return p;
}
// Every version of one file along main's first-parent history, oldest first. A deletion is a version too (null).
export function fileVersions(git, main, file) {
  return git(['log', '--first-parent', '--format=%H', main, '--', file]).split('\n').map(s => s.trim()).filter(Boolean).reverse()
    .map((c) => { try { return git(['cat-file', 'blob', `${c}:${file}`]); } catch { return null; } });
}

// Independent recovery (docs/PROVENANCE_RENEWAL.md): a second active key, kept apart from the first, can
// sign the pull request that revokes a lost or stolen one. With a single active key nothing can.
export function recoveryProblems(anchor) {
  const active = (anchor?.keys || []).filter(k => k.status === 'active');
  return active.length >= 2 && new Set(active.map(k => keyBytes(k.publicKey))).size >= 2 ? []
    : ['the trust anchor has no independent standby key: a lost or stolen key could not be revoked or replaced'];
}

// ── The history of one head, read from Git ────────────────────────────────────────────────────────
// `git(args)` returns text and throws on failure. Reads refs of that repository; fetches nothing.
export function readHistory(git, head) {
  if (!SHA40.test(head || '')) fail('history-head');
  const renewals = `${RENEWAL_REF_PREFIX}${head}`; const mirrors = `${MIRROR_TAG_PREFIX}${head}`;
  const rows = git(['for-each-ref', '--format=%(objecttype) %(objectname) %(refname)', `${EVIDENCE_REF_PREFIX}${head}`, renewals, mirrors])
    .split('\n').filter(Boolean).map((line) => { const [type, oid, ...name] = line.split(' '); return { type, oid, name: name.join(' ') }; });
  if (rows.some(r => r.type !== 'commit')) fail('history-object-type', 'every link is a commit');
  const original = rows.find(r => r.name === `${EVIDENCE_REF_PREFIX}${head}`);
  if (!original) fail('evidence-missing', head);
  const numbered = (prefix, first, what) => {
    const found = new Map();
    for (const r of rows.filter(x => x.name.startsWith(`${prefix}/`))) {
      const n = r.name.slice(prefix.length + 1);
      if (!(SEQUENCE.test(n) || (first === 0 && n === '0'))) fail('history-ref-name', r.name);
      found.set(Number(n), r.oid);
    }
    const out = [];
    for (let n = first; n < first + found.size; n++) { if (!found.has(n)) fail(`${what}-gap`, `${n} is missing`); out.push(found.get(n)); }
    return out;
  };
  const chain = [original.oid, ...numbered(renewals, 1, 'renewal')];
  const copies = numbered(mirrors, 0, 'mirror');
  const parentsOf = new Map(git(['rev-list', '--parents', '--no-walk=unsorted', ...chain]).split('\n').filter(Boolean).map((l) => { const [c, ...p] = l.trim().split(' '); return [c, p]; }));
  const links = chain.map((commit, sequence) => {
    const file = sequence === 0 ? EVIDENCE_FILE : RENEWAL_FILE;
    const listing = git(['ls-tree', '-r', `${commit}^{tree}`]).split('\n').filter(Boolean);
    const m = listing.length === 1 ? /^100644 blob ([0-9a-f]{40})\t(.+)$/.exec(listing[0]) : null;
    if (!m || m[2] !== file) fail(sequence === 0 ? 'evidence-unexpected-tree' : 'renewal-unexpected-tree', head);
    return { sequence, commit, parents: parentsOf.get(commit) || [], text: git(['cat-file', 'blob', m[1]]) };
  });
  return { head, links, mirrors: copies };
}

// ── Acceptance ────────────────────────────────────────────────────────────────────────────────────
// `facts` come from the caller's own reads: pr, head, base, tree, merge, main, criticalPaths,
// runnerSha256, suiteSha256 (at the head), trustAnchor, withdrawals, now (trusted), and two functions
// over the repository: isAncestor(a, b) and hashAt(commit, path).
export function verifyHistory(history, facts) {
  const { links, mirrors } = history;
  const now = Number(facts.now);
  if (!Number.isFinite(now)) fail('history-clock');
  if (!facts.withdrawals || typeof facts.withdrawals.has !== 'function') fail('withdrawals-missing');
  if (history.head !== facts.head || !links?.length) fail('history-head');
  // Protected mirrors are part of the evidence, not a convenience (IR-A1).
  if (mirrors.length !== links.length) fail('mirror-missing', `${links.length} links, ${mirrors.length} mirrors`);
  links.forEach((l, i) => { if (mirrors[i] !== l.commit) fail('mirror-mismatch', `link ${i}`); });
  if (facts.withdrawals.has('head', facts.head)) fail('evidence-withdrawn', `head ${facts.head}`);

  const [original, ...renewals] = links;
  let own; try { own = parseStrictJson(original.text); } catch { fail('founder-evidence', 'malformed'); }
  const executed0 = time(own?.payload?.executedAt);
  // With renewals the original only has to have been valid when it was made. Its key must be active today.
  const verdict = verifyFounderEvidence(original.text, { head: facts.head, tree: facts.tree, base: facts.base, criticalPaths: facts.criticalPaths,
    runnerSha256: facts.runnerSha256, suiteSha256: facts.suiteSha256, trustAnchor: facts.trustAnchor, now: new Date(renewals.length && executed0 !== null ? executed0 : now) });
  if (!verdict.ok) fail('founder-evidence', verdict.reason);
  if (executed0 > now + FUTURE_SKEW_MS) fail('founder-evidence', 'malformed');
  if (facts.withdrawals.has('attestation', own.payload.attestationId)) fail('evidence-withdrawn', own.payload.attestationId);

  const root = { commit: original.commit, documentSha256: digest(Buffer.from(original.text, 'utf8')), attestationId: own.payload.attestationId, executedAt: own.payload.executedAt };
  const oldest = executed0 + MAX_RENEWAL_AGE_MS;
  const ids = new Set([root.attestationId]);
  let last = { commit: original.commit, documentSha256: root.documentSha256, executedAt: executed0, expiresAt: time(own.payload.expiresAt), main: facts.merge,
    attestationId: root.attestationId, keyId: own.keyId };
  renewals.forEach((link, i) => {
    const n = i + 1;
    const p = openRenewal(link.text, facts.trustAnchor);
    if (facts.withdrawals.has('attestation', p.attestationId)) fail('evidence-withdrawn', p.attestationId);
    if (p.sequence !== n || link.sequence !== n) fail('renewal-sequence', `link ${n}`);
    if (link.parents.length !== 1 || link.parents[0] !== last.commit) fail('renewal-parent', `link ${n}`);
    if (p.previous.commit !== last.commit || p.previous.documentSha256 !== last.documentSha256) fail('renewal-previous', `link ${n}`);
    if (canonicalize(p.original) !== canonicalize(root)) fail('renewal-original', `link ${n}`);
    for (const [field, want] of [['pr', facts.pr], ['head', facts.head], ['base', facts.base], ['tree', facts.tree], ['mergeCommit', facts.merge]]) {
      if (p[field] !== want) fail('renewal-identity', `link ${n} ${field}`);
    }
    if (JSON.stringify(p.criticalPaths) !== JSON.stringify([...facts.criticalPaths].sort())) fail('renewal-identity', `link ${n} criticalPaths`);
    if (p.runner.sha256 !== facts.runnerSha256 || p.suite.sha256 !== facts.suiteSha256) fail('renewal-identity', `link ${n} runner or suite`);
    if (ids.has(p.attestationId)) fail('renewal-attestation-reused', `link ${n}`); ids.add(p.attestationId);
    // Made against a real, never-rewound main whose own runner and suite were the ones used.
    if (!facts.isAncestor(last.main, p.mainAtRenewal) || !facts.isAncestor(p.mainAtRenewal, facts.main)) fail('renewal-main', `link ${n}`);
    if (facts.hashAt(p.mainAtRenewal, RUNNER_PATH) !== p.runner.sha256 || facts.hashAt(p.mainAtRenewal, SUITE_PATH) !== p.suite.sha256) fail('renewal-runner-superseded', `link ${n}`);
    const executedAt = time(p.executedAt); const expiresAt = time(p.expiresAt);
    if (!(executedAt > last.executedAt) || executedAt > now + FUTURE_SKEW_MS) fail('renewal-chronology', `link ${n}`);
    if (expiresAt <= executedAt || expiresAt - executedAt > MAX_EVIDENCE_LIFETIME_MS) fail('renewal-lifetime', `link ${n}`);
    // Never shorter than the link before it, so removing the newest link can never extend validity.
    if (expiresAt < last.expiresAt) fail('renewal-expiry-decreases', `link ${n}`);
    if (expiresAt > oldest) fail('renewal-too-old', `link ${n} is valid past 60 days from the original run`);
    last = { commit: link.commit, documentSha256: digest(Buffer.from(link.text, 'utf8')), executedAt, expiresAt, main: p.mainAtRenewal, attestationId: p.attestationId, keyId: p.signingKeyId };
  });
  // The one time check that authorizes anything: the newest link, now.
  if (now >= last.expiresAt) fail('evidence-expired', `the newest link expired ${new Date(last.expiresAt).toISOString()}`);
  return Object.freeze({ ok: true, head: facts.head, evidenceClass: renewals.length ? RENEWAL_CLASS : verdict.evidenceClass, sequence: renewals.length,
    originalCommit: root.commit, originalSha256: root.documentSha256, commit: last.commit, documentSha256: last.documentSha256,
    attestationId: last.attestationId, keyId: last.keyId, expiresAt: last.expiresAt });
}

// The merge commit is exactly "head merged onto the signed base". Squash and rebase merges are refused.
export function mergeProblems(git, { base, head, merge }) {
  const p = [];
  let parents = []; let trees = [];
  try { parents = git(['rev-list', '--parents', '-n', '1', merge]).trim().split(' ').slice(1); trees = [merge, head].map(c => git(['rev-parse', '--verify', `${c}^{tree}`]).trim()); }
  catch { return ['the merge commit is unreadable']; }
  if (parents.length !== 2 || parents[0] !== base || parents[1] !== head) p.push('the merge commit does not join the signed base and head');
  if (trees[0] !== trees[1]) p.push('the merge result is not the reviewed tree');
  return p;
}

// ── Making a renewal (founder workstation only) ───────────────────────────────────────────────────
export function gitReader(cwd) {
  return (args) => {
    const r = spawnSync('git', ['--no-optional-locks', '--no-replace-objects', ...args], { cwd, encoding: 'buffer', maxBuffer: 1 << 28, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });
    if (r.status !== 0 || r.error || r.signal) fail('git-read', args[0]);
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(r.stdout); } catch { return fail('git-read', 'not UTF-8'); }
  };
}
function hasher(cwd) {
  return (commit, file) => {
    const r = spawnSync('git', ['--no-replace-objects', 'cat-file', 'blob', `${commit}:${file}`], { cwd, encoding: 'buffer', maxBuffer: 1 << 28, windowsHide: true });
    return r.status === 0 ? digest(r.stdout) : null;
  };
}
// Everything a renewal states, read from a checkout whose refs were fetched beforehand. Refuses what
// the runner would refuse later. `guard` is the change classifier loaded from main.
export function renewalFacts(cwd, { pr, head, base, merge, main, guard, now }) {
  if (![head, base, merge, main].every(x => SHA40.test(x || '')) || !Number.isSafeInteger(pr) || pr < 1) fail('renewal-request');
  const git = gitReader(cwd); const hashAt = hasher(cwd);
  const isAncestor = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd, windowsHide: true }).status === 0;
  if (!isAncestor(merge, main)) fail('renewal-not-merged', 'the merge commit is not on main');
  const merged = mergeProblems(git, { base, head, merge }); if (merged.length) fail('renewal-merge-identity', merged.join('; '));
  const changed = guard.pathsFromNameStatus(git(['diff', '--name-status', '--find-renames', `${base}...${head}`]));
  if (changed.error || changed.files.some(f => guard.decisionForPath(f) === 'undetermined')) fail('renewal-classification');
  const criticalPaths = changed.files.filter(f => guard.decisionForPath(f) === 'critical').sort();
  if (!criticalPaths.length) fail('renewal-not-critical');
  const idAt = (commit, file) => { try { return git(['rev-parse', '--verify', '--quiet', `${commit}:${file}`]).trim(); } catch { return null; } };
  const superseded = changed.files.filter(f => SUPERSEDABLE_PREFIXES.some(x => f.startsWith(x)) && idAt(merge, f) !== idAt(main, f));
  if (superseded.length) fail('renewal-superseded', superseded.join(', '));
  if (changed.files.some(f => f.startsWith('functions/')) && idAt(head, 'functions') !== idAt(main, 'functions')) fail('renewal-superseded', 'functions/ on main is no longer this source');
  const runnerSha256 = hashAt(head, RUNNER_PATH); const suiteSha256 = hashAt(head, SUITE_PATH);
  if (!runnerSha256 || !suiteSha256 || runnerSha256 !== hashAt(main, RUNNER_PATH) || suiteSha256 !== hashAt(main, SUITE_PATH)) fail('renewal-runner-superseded', 'the private runner or suite changed on main');
  const read = file => git(['cat-file', 'blob', `${main}:${file}`]);
  const history = trustHistoryProblems({ anchors: fileVersions(git, main, TRUST_ANCHOR_FILE), withdrawals: fileVersions(git, main, WITHDRAWALS_PATH) });
  if (history.length) fail('trust-history', history.join('; '));
  return { pr, head, base, merge, main, tree: git(['rev-parse', '--verify', `${head}^{tree}`]).trim(), criticalPaths, runnerSha256, suiteSha256,
    trustAnchor: loadTrustAnchor(read(TRUST_ANCHOR_FILE)), withdrawals: loadWithdrawals(read(WITHDRAWALS_PATH)), now, isAncestor, hashAt };
}
// Checks the existing history at its own time (it may have expired: that is why it is being renewed) and
// returns the unsigned payload of the next link. The result still has to pass `verifyHistory` with the new link.
export function nextRenewal(history, facts, { keyId, reason, executedAt, lifetimeMs = DEFAULT_RENEWAL_LIFETIME_MS, attestationId = randomUUID() }) {
  const at = time(executedAt); if (at === null) fail('renewal-chronology', 'executedAt');
  if (!validReason(reason)) fail('renewal-reason', 'one line of 20 to 300 plain characters, without "@"');
  const newest = history.links[history.links.length - 1];
  let newestPayload; try { newestPayload = parseStrictJson(newest.text).payload; } catch { fail('founder-evidence', 'malformed'); }
  verifyHistory(history, { ...facts, now: Math.min(facts.now, time(newestPayload.expiresAt) - 1) });
  const first = parseStrictJson(history.links[0].text).payload;
  const limit = time(first.executedAt) + MAX_RENEWAL_AGE_MS;
  if (at >= limit) fail('renewal-too-old', 'more than 60 days since the original run: open a new reviewed pull request');
  const expires = Math.min(at + lifetimeMs, limit);
  return {
    schema: RENEWAL_SCHEMA, renewalClass: RENEWAL_CLASS, repository: REPOSITORY, founderIdentity: facts.trustAnchor.founderIdentity, signingKeyId: keyId,
    pr: facts.pr, head: facts.head, base: facts.base, tree: facts.tree, mergeCommit: facts.merge, mainAtRenewal: facts.main, criticalPaths: [...facts.criticalPaths],
    runner: { path: RUNNER_PATH, sha256: facts.runnerSha256 }, suite: { path: SUITE_PATH, sha256: facts.suiteSha256 },
    artifact: { size: ARTIFACT_SIZE, sha256: ARTIFACT_SHA256 }, tests: { ...REQUIRED_TESTS }, sequence: history.links.length, reason,
    original: { commit: history.links[0].commit, documentSha256: digest(Buffer.from(history.links[0].text, 'utf8')), attestationId: first.attestationId, executedAt: first.executedAt },
    previous: { commit: newest.commit, documentSha256: digest(Buffer.from(newest.text, 'utf8')) },
    executedAt, expiresAt: new Date(expires).toISOString(), attestationId,
  };
}
// The history as it will be once `text` is published: what the signer and the controller verify.
export function withLink(history, text, commit = '0'.repeat(40)) {
  const previous = history.links[history.links.length - 1];
  return { head: history.head, mirrors: [...history.mirrors, commit],
    links: [...history.links, { sequence: history.links.length, commit, parents: [previous.commit], text }] };
}

// Writes the commit object for one document into a repository, reproducibly, and returns its id. No ref
// is created and nothing is sent.
export function commitDocument(cwd, { text, file, parent = null, at }) {
  const run = (args, input) => {
    const r = spawnSync('git', args, { cwd, input, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_AUTHOR_NAME: 'ParQueen provenance', GIT_AUTHOR_EMAIL: 'provenance@parqueen.invalid',
      GIT_COMMITTER_NAME: 'ParQueen provenance', GIT_COMMITTER_EMAIL: 'provenance@parqueen.invalid', GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } });
    if (r.status !== 0) fail('git-write', args[0]);
    return r.stdout.trim();
  };
  const blob = run(['hash-object', '-w', '--stdin'], text);
  const tree = run(['mktree'], `100644 blob ${blob}\t${file}\n`);
  return run(['-c', 'commit.gpgsign=false', 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `ParQueen provenance ${file}`]);
}
// The create-only push: an empty expected value refuses when the ref already exists, and --atomic
// publishes the link and its mirror together or not at all. Repeating it is safe:
// a ref that already holds this exact commit is left alone, and any other value refuses the whole push.
export const linkRefs = (head, sequence) => [sequence === 0 ? `${EVIDENCE_REF_PREFIX}${head}` : `${RENEWAL_REF_PREFIX}${head}/${sequence}`, `${MIRROR_TAG_PREFIX}${head}/${sequence}`];
export function publicationArgs(remote, { head, sequence, commit }) {
  const refs = linkRefs(head, sequence).slice(sequence === 0 ? 1 : 0);
  return ['push', '--atomic', ...refs.map(r => `--force-with-lease=${r}:`), remote, ...refs.map(r => `${commit}:${r}`)];
}

// ── The signer, run by the founder's controller (founder-renewal.mjs) ─────────────────────────────
// The observed counts as the signer's flags, one name per result.
export const testFlags = Object.freeze(Object.fromEntries(Object.entries(REQUIRED_TESTS).map(([k, v]) => [k === 'exitCode' ? 'exit-code' : k, String(v)])));
export const RENEWAL_MARKER = 'FOUNDER_RENEWAL_SIGNED';
const MODULES = ['scripts/ci/provenance-renewal.mjs', 'scripts/ci/provenance-evidence.mjs', 'scripts/ci/provenance-change-guard.mjs'];
const insideRepository = (file, cwd) => {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true });
  if (top.status !== 0) return true;
  const rel = path.relative(path.resolve(top.stdout.trim()), path.resolve(cwd, file));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
export async function signCommand(argv, { cwd = process.cwd(), env = process.env, now = () => Date.now(), log = console.log } = {}) {
  // Taken out of the environment before anything else can run or fail.
  const keyPath = env[SIGNING_KEY_ENV] || ''; delete env[SIGNING_KEY_ENV];
  if (env.GITHUB_ACTIONS === 'true' || env.CI) fail('sign-local-only');
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = /^--[a-z-]+$/.test(argv[i] || '') ? argv[i].slice(2) : ''; const value = argv[i + 1];
    if (!name || value === undefined || Object.hasOwn(flags, name)) fail('sign-arguments');
    flags[name] = value;
  }
  const names = ['pr', 'head', 'base', 'merge', 'main', 'out', 'key-id', 'reason', 'executed-at', ...Object.keys(testFlags)];
  if (Object.keys(flags).length !== names.length || names.some(k => !Object.hasOwn(flags, k))) fail('sign-arguments');
  for (const [k, v] of Object.entries(testFlags)) if (flags[k] !== v) fail('sign-tests', `the observed ${k} result must be ${v}`);
  if (insideRepository(flags.out, cwd)) fail('sign-path', 'the output must stay outside the repository');
  const git = gitReader(cwd);
  for (const ref of ['HEAD', 'refs/heads/main', 'refs/remotes/origin/main']) {
    if (git(['rev-parse', '--verify', ref]).trim() !== flags.main) fail('sign-main', `${ref} is not the given main`);
  }
  const raw = file => { const r = spawnSync('git', ['cat-file', 'blob', `${flags.main}:${file}`], { cwd, encoding: 'buffer', windowsHide: true }); return r.status === 0 ? r.stdout : null; };
  const here = path.dirname(fileURLToPath(import.meta.url));
  const trusted = new Map(MODULES.map(f => [f, raw(f)]));
  for (const [f, blob] of trusted) if (!blob || !readFileSync(path.join(here, path.basename(f))).equals(blob)) fail('sign-untrusted', `${f} is not main's`);
  if (!keyPath) fail('sign-key', 'a signing key path is required; this command does not generate a key');
  if (!path.isAbsolute(keyPath) || insideRepository(keyPath, cwd)) fail('sign-key', 'the signing key must stay outside the repository');
  const snapshot = mkdtempSync(path.join(tmpdir(), 'parqueen-trusted-renewal-'));
  try {
    for (const [f, blob] of trusted) writeFileSync(path.join(snapshot, path.basename(f)), blob);
    const guard = await import(pathToFileURL(path.join(snapshot, 'provenance-change-guard.mjs')).href);
    const facts = renewalFacts(cwd, { pr: Number(flags.pr), head: flags.head, base: flags.base, merge: flags.merge, main: flags.main, guard, now: now() });
    const history = readHistory(git, flags.head);
    const payload = nextRenewal(history, facts, { keyId: flags['key-id'], reason: flags.reason, executedAt: flags['executed-at'] });
    if (!facts.trustAnchor.keys.some(k => k.id === payload.signingKeyId && k.status === 'active')) fail('sign-key', 'an active trusted key id is required');
    let pem; try { pem = readFileSync(keyPath, 'utf8'); } catch { fail('sign-key', 'the signing key could not be read'); }
    if (!pem.includes('PRIVATE KEY')) fail('sign-key', 'the signing key could not be read');
    let signed; try { signed = signRenewalPayload(payload, pem); } catch (e) { fail(e instanceof RenewalError ? e.reason : 'sign-key', 'signing failed'); }
    const text = `${JSON.stringify(signed, null, 2)}\n`;
    // A signature the runner would refuse (a wrong key included) is never written.
    verifyHistory(withLink(history, text), facts);
    writeFileSync(flags.out, text, { flag: 'wx', mode: 0o600 });
    log(RENEWAL_MARKER);
    log(`renewal ${payload.sequence} of PR ${payload.pr}, valid until ${payload.expiresAt}. This command did not run the private suite and published nothing.`);
    return payload;
  } finally { rmSync(snapshot, { recursive: true, force: true }); }
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const [command, ...rest] = process.argv.slice(2);
  (command === 'sign' ? signCommand(rest) : Promise.reject(new RenewalError('usage', 'founder-renewal.mjs runs this signer; see docs/PROVENANCE_RENEWAL.md')))
    .catch((e) => { console.error(`REFUSED ${e instanceof RenewalError ? e.message : 'renewal signing failed'}`); process.exitCode = 1; });
}
