// The private store behind the shared journal (FD-G2): one Cloud Storage bucket, reached with the
// short-lived federated identity (FD-G4). The bucket also holds the founder's signed documents
// (inbox/) and the full run reports (reports/), so neither reaches the public workflow log.
//
// The deploy identity may create and read objects there, and nothing else. Every create carries
// ifGenerationMatch=0: the service accepts it only if no object has that name.
//
// The journal's interface is synchronous, so each request runs in a short child process.
//
//   node scripts/ci/functions-deploy-journal-gcs.mjs genesis <new file>
// writes the journal's first commit for the founder to upload once (docs/FUNCTIONS_SINGLE_DEPLOY.md).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseFederationCredential } from './functions-deploy-credentials.mjs';
import { genesisRecord, commitName } from './functions-deploy-journal-remote.mjs';
import { JOURNAL_STORE } from './functions-deploy-policy.mjs';

export class StoreError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const fail = (code, detail) => { throw new StoreError(code, detail); };
const SELF = fileURLToPath(import.meta.url);
const NAME = /^(journal|inbox|reports)\/[0-9A-Za-z][0-9A-Za-z._-]{0,150}$/;
const API = 'https://storage.googleapis.com';

async function json(fetch, url, options, code) {
  const res = await fetch(url, { ...options, redirect: 'error' });
  if (!res.ok) fail(code, String(res.status));
  return res.json();
}

// An access token for the deploy account: the workflow's OIDC token, exchanged, then impersonated.
export async function accessToken(credentialText, fetch) {
  parseFederationCredential(credentialText); // pinned audience, token URL, account and token source
  const c = JSON.parse(credentialText);
  const source = c.credential_source;
  const subject = await json(fetch, source.url, { headers: source.headers || {} }, 'store-oidc');
  const exchanged = await json(fetch, c.token_url, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', audience: c.audience,
      scope: 'https://www.googleapis.com/auth/cloud-platform', requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      subject_token: subject[source.format?.subject_token_field_name || 'value'], subject_token_type: c.subject_token_type }).toString(),
  }, 'store-exchange');
  const impersonated = await json(fetch, c.service_account_impersonation_url, {
    method: 'POST', headers: { authorization: `Bearer ${exchanged.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ scope: ['https://www.googleapis.com/auth/devstorage.read_write'] }),
  }, 'store-impersonate');
  return impersonated.accessToken;
}

export async function storageRequest({ op, name, text }, { credentialText, fetch = globalThis.fetch, bucket = JOURNAL_STORE.bucket }) {
  if (op !== 'list' && !NAME.test(String(name))) fail('store-name', String(name));
  const token = await accessToken(credentialText, fetch);
  const headers = { authorization: `Bearer ${token}` };
  const objects = `${API}/storage/v1/b/${bucket}/o`;
  if (op === 'list') {
    const names = []; let pageToken = '';
    do {
      const page = await json(fetch, `${objects}?${new URLSearchParams({ prefix: name, fields: 'items/name,nextPageToken', ...(pageToken && { pageToken }) })}`, { headers }, 'store-list');
      names.push(...(page.items || []).map(i => i.name)); pageToken = page.nextPageToken || '';
    } while (pageToken);
    return names;
  }
  if (op === 'read') {
    const res = await fetch(`${objects}/${encodeURIComponent(name)}?alt=media`, { headers, redirect: 'error' });
    if (!res.ok) fail('store-read', String(res.status));
    return res.text();
  }
  if (op === 'create') {
    const res = await fetch(`${API}/upload/storage/v1/b/${bucket}/o?${new URLSearchParams({ uploadType: 'media', name, ifGenerationMatch: '0' })}`,
      { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: text, redirect: 'error' });
    if (res.status === 412) return false;
    if (!res.ok) fail('store-create', String(res.status));
    return true;
  }
  return fail('store-op', String(op));
}

function inChild(request, env) {
  const out = spawnSync(process.execPath, [SELF, 'io'], { input: JSON.stringify(request), encoding: 'utf8', env, timeout: 60000, maxBuffer: 1 << 26, windowsHide: true });
  let answer; try { answer = JSON.parse(out.stdout); } catch { fail('store-unreachable', 'no answer'); }
  if (!answer.ok) fail(answer.code || 'store-unreachable');
  return answer.value;
}

// list, read and create, synchronously. `send` is replaced in tests.
export function gcsStore({ credentialsFile, env = process.env, send = request => inChild(request, env) }) {
  const call = (op, name, text) => send({ op, name, text, credentialsFile });
  return Object.freeze({
    list: prefix => call('list', prefix),
    read: name => call('read', name),
    create: (name, text) => call('create', name, text),
  });
}

// What the protected runner reads and writes beside the journal. Its log is public, so signed
// documents arrive by name from inbox/ and full results leave through reports/.
export function mailbox(store, { now = () => new Date() } = {}) {
  return Object.freeze({
    put(kind, text) {
      const name = `${JOURNAL_STORE.reports}${now().toISOString().replace(/[-:.]/g, '')}-${kind}-${randomBytes(4).toString('hex')}.json`;
      if (!store.create(name, text)) fail('store-exists', name);
      return name;
    },
    get(name) {
      if (!NAME.test(`${JOURNAL_STORE.inbox}${name}`)) fail('store-name', 'not an inbox object name');
      return store.read(`${JOURNAL_STORE.inbox}${name}`);
    },
  });
}

async function main([mode, file]) {
  if (mode === 'io') {
    try {
      const request = JSON.parse(readFileSync(0, 'utf8'));
      const value = await storageRequest(request, { credentialText: readFileSync(request.credentialsFile, 'utf8') });
      process.stdout.write(JSON.stringify({ ok: true, value }));
    } catch (e) {
      // The code only: a message could carry a URL or a token.
      process.stdout.write(JSON.stringify({ ok: false, code: /^(store|credential)-/.test(e.code) ? e.code : 'store-unreachable' }));
    }
    return;
  }
  if (mode === 'genesis' && file) {
    writeFileSync(file, genesisRecord('production'), { flag: 'wx' });
    console.log(`Upload it once, without overwriting:\ngcloud storage cp ${file} gs://${JOURNAL_STORE.bucket}/${commitName(0)} --if-generation-match=0`);
    return;
  }
  console.error('usage: node scripts/ci/functions-deploy-journal-gcs.mjs genesis <new file>');
  process.exitCode = 2;
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(SELF);
if (invokedDirectly) main(process.argv.slice(2));
