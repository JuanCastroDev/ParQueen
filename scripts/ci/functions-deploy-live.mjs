// Read-only production-state adapters for scripts/ci/functions-single-deploy.mjs.
//
// listFunctions, liveEnv and discover are the three dependencies prepare() and runControlled()
// need from the outside world. These adapters only ever issue HTTP GET requests (the client they
// are given has no other method), and they fail closed: a listing that is paginated past the
// end, reports unreachable locations, lacks a field the comparison needs, disagrees with the
// Cloud Run service it names, or describes a service still reconciling is an error, never a
// partial answer. A deploy decision is only ever made from a complete, consistent inventory.
//
// Environment variable VALUES are returned in memory to the hash prediction and never logged;
// rows carry only keys and a digest. liveEnv returns the env the CLI hashes (user env plus the
// CLI's own FIREBASE_CONFIG and GCLOUD_PROJECT); rows describe the user env alone.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { envDigest, CLI_VERSION, CLI_ENV } from './functions-single-deploy.mjs';

// Variables the platform sets on the service. The CLI's firebase-functions-hash never covers them.
export const PLATFORM_ENV = Object.freeze(['EVENTARC_CLOUD_EVENT_SOURCE', 'FUNCTION_REGION', 'FUNCTION_TARGET', 'LOG_EXECUTION_ID',
  'FUNCTION_SIGNATURE_TYPE', 'K_SERVICE', 'K_REVISION', 'PORT']);
// CLI_ENV (FIREBASE_CONFIG, GCLOUD_PROJECT): the CLI adds them, so they ARE part of the hashed
// env, but not of the user env loaded from the dotenv files that envKeys/envDigest describe.
const FUNCTIONS_API = 'https://cloudfunctions.googleapis.com/v2';
const RUN_API = 'https://run.googleapis.com/v2';
const MAX_PAGES = 50;

export class MetadataError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const fail = (code, detail) => { throw new MetadataError(code, detail); };
const last = name => String(name).split('/').pop();

export function parseMemory(value) {
  const m = /^(\d+)(Mi|Gi|M|G)$/.exec(String(value));
  if (!m) fail('metadata-memory', String(value));
  return Number(m[1]) * (m[2].startsWith('G') ? 1024 : 1);
}

// The env the CLI hashed for this revision (user env + CLI env, in the API's order).
export function hashedEnvOf(fn) {
  const env = fn?.serviceConfig?.environmentVariables || {};
  return Object.fromEntries(Object.entries(env).filter(([k]) => !PLATFORM_ENV.includes(k)));
}
export function userEnvOf(fn) {
  return Object.fromEntries(Object.entries(hashedEnvOf(fn)).filter(([k]) => !CLI_ENV.includes(k)));
}

// What Cloud Run actually serves, from the service's observed traffic status.
export function servedTraffic(service) {
  const statuses = service.trafficStatuses;
  if (!Array.isArray(statuses) || statuses.length === 0) fail('metadata-traffic', last(service.name));
  const rows = statuses.map(t => {
    const revision = t.revision || (t.type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST' ? service.latestReadyRevision : null);
    if (!revision || !Number.isInteger(t.percent ?? 0)) fail('metadata-traffic', last(service.name));
    return { revision: last(revision), percent: t.percent ?? 0 };
  }).filter(t => t.percent > 0).sort((a, b) => a.revision.localeCompare(b.revision));
  if (rows.reduce((n, t) => n + t.percent, 0) !== 100) fail('metadata-traffic', last(service.name));
  return rows;
}

// One inventory row, in the units the plan uses (memory MiB, cpu number, timeout seconds).
export function functionRow(fn, service) {
  const m = /^projects\/[^/]+\/locations\/([^/]+)\/functions\/([^/]+)$/.exec(fn?.name || '');
  if (!m) fail('metadata-name', fn?.name);
  const [, region, id] = m;
  if (fn.environment !== 'GEN_2') fail('metadata-generation', `${id} ${fn.environment}`);
  const sc = fn.serviceConfig || {}; const bc = fn.buildConfig || {};
  if (!fn.state || !fn.updateTime || !sc.service || !sc.revision || !sc.availableMemory) fail('metadata-incomplete', id);
  if (!service || service.name !== sc.service) fail('metadata-inconsistent', `${id} service`);
  // A service whose spec is not yet the observed state is mid-change: its traffic and revision
  // are not settled facts.
  if (String(service.generation) !== String(service.observedGeneration) || service.reconciling) fail('metadata-stale', id);
  const cpu = sc.availableCpu === undefined ? null : Number(sc.availableCpu);
  if (cpu !== null && !Number.isFinite(cpu)) fail('metadata-cpu', id);
  const env = userEnvOf(fn);
  const labels = fn.labels || {};
  return {
    fn: id, region, state: fn.state, hash: labels['firebase-functions-hash'] ?? null,
    revision: last(sc.revision), updateTime: fn.updateTime,
    sourceGeneration: bc.source?.storageSource?.generation ?? null, runtime: bc.runtime ?? null,
    serviceAccount: sc.serviceAccountEmail ?? null, memory: parseMemory(sc.availableMemory), cpu,
    timeout: sc.timeoutSeconds ?? null, minInstances: sc.minInstanceCount ?? 0, maxInstances: sc.maxInstanceCount ?? null,
    concurrency: sc.maxInstanceRequestConcurrency ?? null, ingress: sc.ingressSettings ?? null,
    secrets: (sc.secretEnvironmentVariables || []).map(s => `${s.key}@${s.version}`).sort(),
    envKeys: Object.keys(env).sort(), envDigest: envDigest(env),
    trigger: fn.eventTrigger ? `event:${fn.eventTrigger.eventType}` : (labels['deployment-callable'] ? 'callable' : 'https'),
    traffic: servedTraffic(service),
  };
}

// get(url) -> parsed JSON body. It is the only capability these adapters receive.
export function liveAdapters({ get, project, region = 'us-central1' }) {
  if (typeof get !== 'function' || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(project || '')) fail('metadata-config');
  const listFunctions = async () => {
    const fns = []; let pageToken = '';
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) fail('metadata-pagination');
      const q = new URLSearchParams({ pageSize: '100', ...(pageToken ? { pageToken } : {}) });
      const body = await get(`${FUNCTIONS_API}/projects/${project}/locations/-/functions?${q}`);
      if (!body || typeof body !== 'object') fail('metadata-response');
      if (Array.isArray(body.unreachable) && body.unreachable.length) fail('metadata-unreachable', body.unreachable.join(','));
      fns.push(...(body.functions || []));
      if (!body.nextPageToken) break;
      pageToken = body.nextPageToken;
    }
    const rows = [];
    for (const fn of fns) rows.push(functionRow(fn, await get(`${RUN_API}/${fn?.serviceConfig?.service}`)));
    const ids = rows.map(r => r.fn);
    if (new Set(ids).size !== ids.length) fail('metadata-duplicate');
    return rows.sort((a, b) => a.fn.localeCompare(b.fn));
  };
  const liveEnv = async (id) => {
    if (!/^[A-Za-z][A-Za-z0-9-]{0,62}$/.test(String(id))) fail('metadata-config');
    const fn = await get(`${FUNCTIONS_API}/projects/${project}/locations/${region}/functions/${id}`);
    if (!fn || last(fn.name) !== id || fn.environment !== 'GEN_2') fail('metadata-inconsistent', id);
    return hashedEnvOf(fn);
  };
  return Object.freeze({ listFunctions, liveEnv });
}

// GET-only client using the pinned Firebase CLI's stored login (the founder's own account).
export async function cliGet(toolsRoot, project) {
  const pkg = JSON.parse(readFileSync(join(toolsRoot, 'package.json'), 'utf8'));
  if (pkg.version !== CLI_VERSION) fail('cli-version');
  const req = createRequire(join(toolsRoot, 'package.json'));
  const { requireAuth } = req('./lib/requireAuth.js'); const { Client } = req('./lib/apiv2.js'); const { getGlobalDefaultAccount } = req('./lib/auth.js');
  const account = getGlobalDefaultAccount();
  if (!account) fail('metadata-auth');
  await requireAuth({ project, user: account.user, tokens: account.tokens });
  const clients = new Map();
  return restrictedGet(async (origin, pathname, queryParams) => {
    if (!clients.has(origin)) clients.set(origin, new Client({ urlPrefix: origin, auth: true }));
    return (await clients.get(origin).get(pathname, { queryParams })).body;
  });
}

// Only GETs to the two metadata APIs leave this module; any other URL is refused before a request.
export const ALLOWED_HOSTS = Object.freeze(['cloudfunctions.googleapis.com', 'run.googleapis.com']);
export function restrictedGet(fetchBody) {
  return async (url) => {
    let u; try { u = new URL(url); } catch { fail('metadata-host', 'invalid url'); }
    if (u.protocol !== 'https:' || !ALLOWED_HOSTS.includes(u.host) || u.username || u.password || u.port) fail('metadata-host', u.host);
    return fetchBody(u.origin, u.pathname, Object.fromEntries(u.searchParams));
  };
}

// Declared endpoints of the source that would upload, read by loading functions/index.js in a
// separate process with a demo project (no credentials, no network calls at load time), the way
// the CLI's discovery reads each export's __endpoint. Grouped exports get CLI ids (a-b).
export const DISCOVER_SCRIPT = fileURLToPath(new URL('./functions-deploy-discover.cjs', import.meta.url));
export function discoverAdapter({ exec = execFileSync } = {}) {
  return async (root) => {
    const env = { PATH: process.env.PATH || '', SYSTEMROOT: process.env.SYSTEMROOT || '', NODE_ENV: 'production' };
    let out;
    try { out = exec(process.execPath, [DISCOVER_SCRIPT, join(root, 'functions')], { encoding: 'utf8', env, maxBuffer: 1 << 24, timeout: 120000 }); }
    catch { fail('discovery-failed'); }
    let rows; try { rows = JSON.parse(out); } catch { fail('discovery-output'); }
    if (!Array.isArray(rows) || rows.length === 0) fail('discovery-output');
    return rows;
  };
}
