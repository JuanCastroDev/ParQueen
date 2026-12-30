// Read-only production inventory for the Functions deploy guard.
//
// The adapters receive one capability, `get(url, { bytes })`, and it only ever issues HTTP GETs to
// the fixed Google API hosts below. They fail closed: a listing that is paginated past the limit,
// reports unreachable locations, lacks a required field, names a resource outside the pinned
// project and region, disagrees with the resource it points at, or is not settled is an error,
// never a partial answer.
//
// A snapshot is the complete, fully qualified state the guard compares:
//   - the project (id and number);
//   - every Cloud Function in every location (Gen 2 only), with its build and source identity and
//     its runtime configuration in raw API units;
//   - every Cloud Run service in the region (functions and standalone), with every traffic entry
//     including tagged 0% routes, readiness, generation, the invoker IAM policy (as a digest), and
//     every revision any route serves (image pinned by digest, ready);
//   - the names of every Cloud Run service in EVERY region (one call to Cloud Run's global v1
//     listing), cross-checked against the regional listing.
// Completeness is not decided here: the runner compares the names with the reviewed fleet baseline
// on main. A consistently truncated answer therefore refuses there, not here.
// Environment variable values never leave this module: rows carry keys and a digest only.
// `stableSnapshot` reads until two consecutive snapshots are byte-identical.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT, REGION, LIMITS, TOOLCHAIN } from './functions-deploy-policy.mjs';
import { digestOf } from './functions-deploy-artifact.mjs';
import { parseFederationCredential } from './functions-deploy-credentials.mjs';

const FUNCTIONS_API = 'https://cloudfunctions.googleapis.com/v2';
const RUN_API = 'https://run.googleapis.com/v2';
const CRM_API = 'https://cloudresourcemanager.googleapis.com/v1';
const BUILD_API = 'https://cloudbuild.googleapis.com/v1';
const STORAGE_API = 'https://storage.googleapis.com/storage/v1';
const SCHEDULER_API = 'https://cloudscheduler.googleapis.com/v1';
const ARTIFACT_API = 'https://artifactregistry.googleapis.com/v1';
export const ALLOWED_HOSTS = Object.freeze(['cloudfunctions.googleapis.com', 'run.googleapis.com', 'cloudresourcemanager.googleapis.com',
  'cloudbuild.googleapis.com', 'storage.googleapis.com', 'cloudscheduler.googleapis.com', 'artifactregistry.googleapis.com']);
const MAX_PAGES = 50;
// Variables the platform or the CLI sets. They are not the user env the dotenv files define.
export const PLATFORM_ENV = Object.freeze(['EVENTARC_CLOUD_EVENT_SOURCE', 'FUNCTION_REGION', 'FUNCTION_TARGET', 'LOG_EXECUTION_ID',
  'FUNCTION_SIGNATURE_TYPE', 'K_SERVICE', 'K_REVISION', 'PORT']);
export const CLI_ENV = Object.freeze(['FIREBASE_CONFIG', 'GCLOUD_PROJECT']);
export const SNAPSHOT_SCHEMA = 'parqueen-functions-inventory/v3';
const RUN_GLOBAL_API = 'https://run.googleapis.com/apis/serving.knative.dev/v1';
const OP_NAME = /^projects\/([^/]+)\/locations\/([a-z0-9-]+)\/operations\/([A-Za-z0-9._-]{1,200})$/;
const OP_TYPE = 'type.googleapis.com/google.cloud.functions.v2.OperationMetadata';
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

export class MetadataError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const fail = (code, detail) => { throw new MetadataError(code, detail); };
const sha256 = s => createHash('sha256').update(s).digest('hex');
const isStr = v => typeof v === 'string' && v.length > 0;
const req = (v, code, detail) => { if (v === undefined || v === null || v === '') fail(code, detail); return v; };
const intOf = (v, code, detail) => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < 0) fail(code, detail);
  return n;
};
export const envDigest = env => sha256(JSON.stringify(Object.keys(env || {}).sort().map(k => [k, env[k]])));

const FN_PARENT = `projects/${PROJECT.id}/locations/`;
const RUN_PARENT = `projects/${PROJECT.id}/locations/${REGION}/services/`;
const FN_NAME = /^projects\/([^/]+)\/locations\/([a-z0-9-]+)\/functions\/([A-Za-z][A-Za-z0-9_-]{0,62})$/;
const RUN_NAME = /^projects\/([^/]+)\/locations\/([a-z0-9-]+)\/services\/([a-z0-9-]{1,63})$/;
const REV_NAME = /^projects\/([^/]+)\/locations\/([a-z0-9-]+)\/services\/([a-z0-9-]{1,63})\/revisions\/([a-z0-9-]{1,63})$/;
const BUILD_NAME = /^projects\/(\d+)\/locations\/([a-z0-9-]+)\/builds\/([0-9a-f-]{36})$/;
const succeeded = (conds, type) => Array.isArray(conds) && conds.some(c => c && c.type === type && c.state === 'CONDITION_SUCCEEDED');

export function hashedEnvOf(fn) {
  const env = fn?.serviceConfig?.environmentVariables || {};
  return Object.fromEntries(Object.entries(env).filter(([k]) => !PLATFORM_ENV.includes(k)));
}
export function userEnvOf(fn) {
  return Object.fromEntries(Object.entries(hashedEnvOf(fn)).filter(([k]) => !CLI_ENV.includes(k)));
}

// One secret binding, with the project that holds the secret. Google names our own project by its id, by its
// number, or not at all; all three read the same here. Any other project stays visible in the row.
function secretRow({ key, secret, version, projectId }, id) {
  const project = String(projectId ?? '');
  if (!isStr(key) || !/^[\w-]+$/.test(secret || '') || !isStr(String(version ?? '')) || !/^[a-z0-9.:-]*$/.test(project)) fail('metadata-incomplete', `${id} secret`);
  return `${key}=${['', PROJECT.number].includes(project) ? PROJECT.id : project}/${secret}@${version}`;
}

// The event trigger of a function, or null. Release stages compare it with the reviewed declaration.
function eventTriggerRow(t, id) {
  if (!t) return null;
  if (!isStr(t.eventType) || !Array.isArray(t.eventFilters ?? [])) fail('metadata-incomplete', `${id}.eventTrigger`);
  return {
    eventType: t.eventType, retry: t.retryPolicy === 'RETRY_POLICY_RETRY', serviceAccountEmail: t.serviceAccountEmail || null,
    filters: (t.eventFilters || []).map(f => ({ attribute: f.attribute, value: f.value, operator: f.operator || null }))
      .sort((a, b) => (a.attribute < b.attribute ? -1 : 1)),
  };
}

// One Cloud Function, fully qualified, required fields enforced, raw units kept.
export function functionRow(fn) {
  const m = FN_NAME.exec(fn?.name || '');
  if (!m) fail('metadata-name', String(fn?.name));
  const [, project, region, id] = m;
  if (project !== PROJECT.id) fail('metadata-project', fn.name);
  if (fn.environment !== 'GEN_2') fail('metadata-generation', `${id} ${fn.environment}`);
  const sc = fn.serviceConfig || {}; const bc = fn.buildConfig || {}; const labels = fn.labels || {};
  for (const k of ['state', 'updateTime']) req(fn[k], 'metadata-incomplete', `${id}.${k}`);
  for (const k of ['service', 'revision', 'availableMemory', 'availableCpu', 'serviceAccountEmail', 'ingressSettings', 'uri']) req(sc[k], 'metadata-incomplete', `${id}.serviceConfig.${k}`);
  for (const k of ['runtime', 'entryPoint', 'build']) req(bc[k], 'metadata-incomplete', `${id}.buildConfig.${k}`);
  const src = bc.source?.storageSource || {};
  const prov = bc.sourceProvenance?.resolvedStorageSource || {};
  for (const [o, where] of [[src, 'source'], [prov, 'sourceProvenance']]) for (const k of ['bucket', 'object', 'generation']) req(o[k], 'metadata-incomplete', `${id}.${where}.${k}`);
  const hash = labels['firebase-functions-hash'];
  if (!/^[0-9a-f]{40}$/.test(hash || '')) fail('metadata-hash', id);
  const service = RUN_NAME.exec(sc.service); const revision = /^[a-z0-9-]{1,63}$/.test(sc.revision) ? sc.revision : null;
  if (!service || service[1] !== PROJECT.id || service[2] !== region) fail('metadata-parent', `${id} service ${sc.service}`);
  if (!revision || !revision.startsWith(`${service[3]}-`)) fail('metadata-parent', `${id} revision`);
  const build = BUILD_NAME.exec(bc.build);
  if (!build || build[1] !== PROJECT.number || build[2] !== region) fail('metadata-parent', `${id} build`);
  if (!/^\d+$/.test(String(src.generation)) || !/^\d+$/.test(String(prov.generation))) fail('metadata-generation-id', id);
  if (sc.vpcConnector || sc.vpcConnectorEgressSettings) fail('metadata-unsupported', `${id} vpc`);
  const env = userEnvOf(fn);
  return {
    name: fn.name, id, region, state: fn.state, environment: fn.environment, hash,
    callable: labels['deployment-callable'] === 'true',
    eventTrigger: eventTriggerRow(fn.eventTrigger, id),
    labelsSha256: digestOf(Object.fromEntries(Object.entries(labels).filter(([k]) => k !== 'firebase-functions-hash'))),
    updateTime: fn.updateTime,
    build: { name: bc.build, runtime: bc.runtime, entryPoint: bc.entryPoint,
      source: { bucket: src.bucket, object: src.object, generation: String(src.generation) },
      provenance: { bucket: prov.bucket, object: prov.object, generation: String(prov.generation) } },
    runtime: {
      service: sc.service, revision, uri: sc.uri, serviceAccountEmail: sc.serviceAccountEmail,
      availableMemory: sc.availableMemory, availableCpu: String(sc.availableCpu),
      timeoutSeconds: intOf(sc.timeoutSeconds, 'metadata-incomplete', `${id}.timeoutSeconds`),
      // proto3 JSON omits zero: an absent minInstanceCount is 0. An absent maxInstanceCount is no limit.
      minInstanceCount: sc.minInstanceCount === undefined ? 0 : intOf(sc.minInstanceCount, 'metadata-type', `${id}.minInstanceCount`),
      maxInstanceCount: sc.maxInstanceCount === undefined ? 'unlimited' : intOf(sc.maxInstanceCount, 'metadata-type', `${id}.maxInstanceCount`),
      maxInstanceRequestConcurrency: intOf(sc.maxInstanceRequestConcurrency, 'metadata-incomplete', `${id}.maxInstanceRequestConcurrency`),
      ingressSettings: sc.ingressSettings, allTrafficOnLatestRevision: sc.allTrafficOnLatestRevision === true,
      secrets: (sc.secretEnvironmentVariables || []).map(s => secretRow(s, id)).sort(),
      secretVolumes: (sc.secretVolumes || []).length,
      envKeys: Object.keys(env).sort(), envSha256: envDigest(env),
    },
  };
}

function revisionRow(rev, expectedName) {
  if (!rev || rev.name !== expectedName) fail('metadata-inconsistent', `revision ${expectedName}`);
  const c = (rev.containers || [])[0] || {}; const s = (rev.containerStatuses || [])[0] || {};
  if ((rev.containers || []).length !== 1) fail('metadata-unsupported', `${expectedName} containers`);
  // The configured image must be pinned by digest, and the running container must report exactly
  // that reference (Cloud Run reports `repository@sha256:<digest>`).
  const at = String(c.image || '').lastIndexOf('@sha256:');
  const digest = at > 0 ? c.image.slice(at + 1) : null;
  if (!/^sha256:[0-9a-f]{64}$/.test(digest || '') || s.imageDigest !== c.image) fail('metadata-image', expectedName);
  return { name: rev.name, image: c.image, imageDigest: digest, ready: succeeded(rev.conditions, 'Ready') };
}

// The keys of bindings whose secret is not in this project (a row reads KEY=project/SECRET@version).
export const foreignSecretKeys = row => row.runtime.secrets.filter(s => !s.slice(s.indexOf('=') + 1).startsWith(`${PROJECT.id}/`)).map(s => s.split('=')[0]);

// The digest of a service's whole invocation policy. `members` lists who holds run.invoker, when the check is on.
const iamDigest = (bindings, checkOff) => digestOf(checkOff ? { bindings, invokerIamDisabled: true } : bindings);
export const invokerDigest = members => iamDigest(members.length ? [{ role: 'roles/run.invoker', members, condition: null }] : [], false);

// One Cloud Run service, with every route kept (including tags and 0% routes).
export function serviceRow(svc, iam, revisions) {
  const m = RUN_NAME.exec(svc?.name || '');
  if (!m || !svc.name.startsWith(RUN_PARENT)) fail('metadata-parent', String(svc?.name));
  const generation = intOf(svc.generation, 'metadata-incomplete', `${svc.name}.generation`);
  const observed = intOf(svc.observedGeneration, 'metadata-incomplete', `${svc.name}.observedGeneration`);
  const route = t => ({ type: req(t.type, 'metadata-traffic', svc.name), revision: t.revision ? String(t.revision).split('/').pop() : null,
    percent: t.percent === undefined ? 0 : intOf(t.percent, 'metadata-traffic', svc.name), tag: t.tag || null });
  const traffic = (svc.traffic || []).map(route);
  const statuses = (svc.trafficStatuses || []).map(t => ({ ...route(t), uri: t.uri || null }));
  if (!traffic.length || !statuses.length) fail('metadata-traffic', svc.name);
  for (const t of statuses) if (!t.revision) fail('metadata-traffic', `${svc.name} unresolved route`);
  if (statuses.reduce((n, t) => n + t.percent, 0) !== 100) fail('metadata-traffic', `${svc.name} percent`);
  if (!iam || typeof iam !== 'object') fail('metadata-iam', svc.name);
  const bindings = (iam.bindings || []).map(b => ({ role: b.role, members: [...(b.members || [])].sort(), condition: b.condition || null }))
    .sort((a, b) => (a.role < b.role ? -1 : 1));
  const invoker = bindings.filter(b => b.role === 'roles/run.invoker').flatMap(b => b.members).sort();
  return {
    name: svc.name, generation, observedGeneration: observed, reconciling: svc.reconciling === true,
    ready: svc.terminalCondition?.type === 'Ready' && svc.terminalCondition?.state === 'CONDITION_SUCCEEDED',
    uri: req(svc.uri, 'metadata-incomplete', `${svc.name}.uri`), ingress: req(svc.ingress, 'metadata-incomplete', `${svc.name}.ingress`),
    latestReadyRevision: svc.latestReadyRevision ? svc.latestReadyRevision.split('/').pop() : null,
    traffic, trafficStatuses: statuses,
    // With the invoker check switched off, anyone may call the service whatever its policy says: the digest differs then.
    iamSha256: iamDigest(bindings, svc.invokerIamDisabled === true), invokerPublic: invoker.includes('allUsers'), invokerSha256: digestOf(invoker),
    revisions,
  };
}

async function pool(items, width, fn) {
  const out = new Array(items.length); let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  return out;
}

// get(url, { bytes }) -> parsed JSON body (or a Buffer). The only capability these adapters receive.
export function liveAdapters({ get }) {
  if (typeof get !== 'function') fail('metadata-config');
  const pages = async (url, key) => {
    const out = []; let token = '';
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) fail('metadata-pagination');
      const q = new URLSearchParams({ pageSize: '100', ...(token ? { pageToken: token } : {}) });
      const body = await get(`${url}?${q}`);
      if (!body || typeof body !== 'object' || Array.isArray(body)) fail('metadata-response');
      if (Array.isArray(body.unreachable) && body.unreachable.length) fail('metadata-unreachable', body.unreachable.join(','));
      if (body[key] !== undefined && !Array.isArray(body[key])) fail('metadata-response');
      out.push(...(body[key] || []));
      if (!body.nextPageToken) break;
      if (body.nextPageToken === token) fail('metadata-pagination', 'repeated page token');
      token = body.nextPageToken;
    }
    return out;
  };

  const project = async () => {
    const p = await get(`${CRM_API}/projects/${PROJECT.id}`);
    if (p?.projectId !== PROJECT.id || String(p?.projectNumber) !== PROJECT.number || p?.lifecycleState !== 'ACTIVE') fail('metadata-project', 'id, number or state');
    return { id: PROJECT.id, number: PROJECT.number };
  };

  const snapshot = async () => {
    const proj = await project();
    const fnRaw = await pages(`${FUNCTIONS_API}/${FN_PARENT}-/functions`, 'functions');
    const functions = fnRaw.map(functionRow).sort((a, b) => (a.name < b.name ? -1 : 1));
    if (new Set(functions.map(f => f.name)).size !== functions.length) fail('metadata-duplicate', 'function');
    const svcRaw = await pages(`${RUN_API}/projects/${PROJECT.id}/locations/${REGION}/services`, 'services');
    for (const s of svcRaw) if (!RUN_NAME.test(s?.name || '')) fail('metadata-parent', String(s?.name));
    // Per-service reads run with bounded concurrency; results are ordered by name, so the snapshot
    // does not depend on completion order.
    const services = await pool(svcRaw, 6, async (s) => {
      const iam = await get(`${RUN_API}/${s.name}:getIamPolicy`);
      const revNames = [...new Set((s.trafficStatuses || []).map(t => t.revision).filter(Boolean))].sort();
      const revisions = [];
      for (const r of revNames) {
        const full = r.includes('/') ? r : `${s.name}/revisions/${r}`;
        if (!REV_NAME.test(full) || !full.startsWith(`${s.name}/revisions/`)) fail('metadata-parent', full);
        revisions.push(revisionRow(await get(`${RUN_API}/${full}`), full));
      }
      return serviceRow(s, iam, revisions);
    });
    services.sort((a, b) => (a.name < b.name ? -1 : 1));
    if (new Set(services.map(s => s.name)).size !== services.length) fail('metadata-duplicate', 'service');
    // Every function in the region must point at a listed service, and no two at the same one.
    const owners = new Map();
    for (const f of functions) {
      if (f.region !== REGION) continue;
      if (!services.some(s => s.name === f.runtime.service)) fail('metadata-inconsistent', `${f.id} service not listed`);
      if (owners.has(f.runtime.service)) fail('metadata-inconsistent', `${f.runtime.service} shared`);
      owners.set(f.runtime.service, f.name);
    }
    // Every region: the global listing's names must contain exactly the regional listing for REGION.
    const runServicesAllRegions = await allRegionServices();
    const regional = runServicesAllRegions.filter(n => n.startsWith(RUN_PARENT));
    if (regional.join('\n') !== services.map(x => x.name).join('\n')) fail('metadata-inconsistent', 'global and regional Cloud Run listings differ');
    return { schema: SNAPSHOT_SCHEMA, project: proj, region: REGION, functions, services, scope: { runServicesAllRegions } };
  };

  // Cloud Run's v1 global listing (one GET, every region). Items carry their region as a label.
  const allRegionServices = async () => {
    const body = await get(`${RUN_GLOBAL_API}/namespaces/${PROJECT.id}/services`);
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.kind !== 'ServiceList' || (body.items !== undefined && !Array.isArray(body.items))) fail('metadata-response', 'global Cloud Run listing');
    if (body.metadata?.continue) fail('metadata-pagination', 'global Cloud Run listing is paginated');
    const names = (body.items || []).map((i) => {
      const name = i?.metadata?.name; const region = i?.metadata?.labels?.['cloud.googleapis.com/location'];
      if (!/^[a-z0-9-]{1,63}$/.test(name || '') || !/^[a-z0-9-]+$/.test(region || '') || i?.metadata?.namespace !== PROJECT.number && i?.metadata?.namespace !== PROJECT.id) fail('metadata-response', 'global Cloud Run item');
      return `projects/${PROJECT.id}/locations/${region}/services/${name}`;
    }).sort();
    if (new Set(names).size !== names.length) fail('metadata-duplicate', 'global Cloud Run listing');
    return names;
  };

  // Cloud Functions long-running operations in one region, reduced to what recovery needs. The
  // request resource (which carries env values) is never kept. Unknown shapes refuse.
  const operations = async (region) => {
    if (!/^[a-z0-9-]+$/.test(String(region))) fail('metadata-config', 'region');
    const raw = await pages(`${FUNCTIONS_API}/${FN_PARENT}${region}/operations`, 'operations');
    return raw.map((o) => {
      const m = OP_NAME.exec(o?.name || '');
      if (!m || m[1] !== PROJECT.id || m[2] !== region) fail('metadata-operation', String(o?.name));
      const md = o.metadata || {};
      if (md['@type'] !== OP_TYPE || !ISO_TIME.test(md.createTime || '') || (md.endTime !== undefined && !ISO_TIME.test(md.endTime))) fail('metadata-operation', `${o.name} metadata`);
      if (md.target !== undefined && typeof md.target !== 'string') fail('metadata-operation', `${o.name} target`);
      if (o.done !== undefined && typeof o.done !== 'boolean') fail('metadata-operation', `${o.name} done`);
      return { name: o.name, target: md.target || null, verb: typeof md.verb === 'string' ? md.verb : null, createTime: md.createTime, endTime: md.endTime || null,
        done: o.done === true, errorCode: o.error ? (Number.isInteger(o.error.code) ? o.error.code : -1) : null };
    }).sort((a, b) => (a.name < b.name ? -1 : 1));
  };

  // Settled: every service observed at its generation, not reconciling, ready; read twice identically.
  const stableSnapshot = async ({ reads = LIMITS.settleReads, sleep = ms => new Promise(r => setTimeout(r, ms)), intervalMs = LIMITS.settleIntervalMs } = {}) => {
    let prev = null;
    for (let i = 0; i < reads; i++) {
      let snap = null;
      try { snap = await snapshot(); } catch (e) { if (e instanceof MetadataError && e.code === 'metadata-traffic') snap = null; else throw e; }
      const settled = snap && snap.services.every(s => s.generation === s.observedGeneration && !s.reconciling && s.ready && s.revisions.every(r => r.ready));
      if (settled && prev && digestOf(prev) === digestOf(snap)) return Object.freeze({ snapshot: snap, sha256: digestOf(snap) });
      prev = settled ? snap : null;
      if (i + 1 < reads) await sleep(intervalMs);
    }
    fail('inventory-unstable', `no two consecutive settled reads in ${reads}`);
  };

  // Post-write artifact linkage for one function row: its build succeeded, the provenance object
  // is the uploaded object, and the uploaded archive bytes (returned for comparison).
  const linkage = async (row) => {
    const build = await get(`${BUILD_API}/${row.build.name}`);
    if (build?.id !== row.build.name.split('/').pop()) fail('linkage-build', 'build record');
    if (build?.status !== 'SUCCESS') fail('linkage-build', String(build?.status));
    const s = row.build.source; const p = row.build.provenance;
    if (s.bucket !== p.bucket || s.object !== p.object || s.generation !== p.generation) fail('linkage-source', 'provenance differs from source');
    const bytes = await get(`${STORAGE_API}/b/${encodeURIComponent(s.bucket)}/o/${encodeURIComponent(s.object)}?alt=media&generation=${s.generation}`, { bytes: true });
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) fail('linkage-upload', 'no bytes');
    // The image digests the build reports, if it reports any.
    const buildImages = (build.results?.images || []).map(i => i?.digest).filter(d => /^sha256:[0-9a-f]{64}$/.test(d || ''));
    return { buildStatus: build.status, buildCreateTime: build.createTime || null, upload: bytes,
      buildId: build.id, sourceGeneration: s.generation, buildImages };
  };

  // The env the CLI hashed for one function (user env, then the CLI's own), values in memory only,
  // for the corroborating firebase-functions-hash prediction. Never logged or journaled.
  const hashedEnv = async (name) => {
    if (!FN_NAME.test(String(name)) || !String(name).startsWith(FN_PARENT)) fail('metadata-config', 'function name');
    const fn = await get(`${FUNCTIONS_API}/${name}`);
    if (fn?.name !== name || fn.environment !== 'GEN_2') fail('metadata-inconsistent', name);
    return hashedEnvOf(fn);
  };

  // Every Cloud Scheduler job in the region, without request bodies or headers.
  const schedules = async () => {
    const parent = `projects/${PROJECT.id}/locations/${REGION}/jobs/`;
    const raw = await pages(`${SCHEDULER_API}/${parent.slice(0, -1)}`, 'jobs');
    const rows = raw.map((j) => {
      if (typeof j?.name !== 'string' || !j.name.startsWith(parent)) fail('metadata-parent', String(j?.name));
      for (const k of ['schedule', 'state']) req(j[k], 'metadata-incomplete', `${j.name}.${k}`);
      return { name: j.name, schedule: j.schedule, timeZone: j.timeZone || null, state: j.state,
        targetSha256: digestOf({ uri: j.httpTarget?.uri ?? null, topic: j.pubsubTarget?.topicName ?? null }) };
    }).sort((a, b) => (a.name < b.name ? -1 : 1));
    if (new Set(rows.map(r => r.name)).size !== rows.length) fail('metadata-duplicate', 'scheduler job');
    return rows;
  };

  // The image repository the CLI writes to: only whether it already has a cleanup policy.
  const artifactRepository = async () => {
    const name = `projects/${PROJECT.id}/locations/${REGION}/repositories/gcf-artifacts`;
    const repo = await get(`${ARTIFACT_API}/${name}`);
    if (repo?.name !== name) fail('metadata-inconsistent', name);
    return { hasCleanupPolicy: Object.keys(repo.cleanupPolicies || {}).length > 0, optedOut: repo.labels?.['firebase-functions-cleanup-opted-out'] === 'true' };
  };

  return Object.freeze({ project, snapshot, stableSnapshot, linkage, hashedEnv, operations, schedules, artifactRepository });
}

// Only GETs to the fixed hosts leave this module; any other URL is refused before a request.
export function restrictedGet(fetchBody) {
  return async (url, options = {}) => {
    let u; try { u = new URL(url); } catch { fail('metadata-host', 'invalid url'); }
    if (u.protocol !== 'https:' || !ALLOWED_HOSTS.includes(u.host) || u.username || u.password || u.port || u.hash) fail('metadata-host', u.host);
    return fetchBody(u.origin, u.pathname, Object.fromEntries(u.searchParams), { bytes: options.bytes === true });
  };
}

// GET-only client using the pinned Firebase CLI's stored global login: the same principal the
// deploy uses. Returns the client and a hashed identity of that principal for the journal.
export async function cliGet(toolsRoot) {
  const pkg = JSON.parse(readFileSync(join(toolsRoot, 'package.json'), 'utf8'));
  if (pkg.version !== TOOLCHAIN.firebaseTools.version) fail('cli-version');
  const r = createRequire(join(toolsRoot, 'package.json'));
  const { requireAuth } = r('./lib/requireAuth.js'); const { Client } = r('./lib/apiv2.js'); const { getGlobalDefaultAccount } = r('./lib/auth.js');
  const account = getGlobalDefaultAccount();
  if (!account?.user?.email) fail('metadata-auth', 'no stored login');
  await requireAuth({ project: PROJECT.id, user: account.user, tokens: account.tokens });
  return { get: clientGet(Client), principalSha256: sha256(`firebase-cli-login:${account.user.email.toLowerCase()}`) };
}

function clientGet(Client) {
  const clients = new Map();
  return restrictedGet(async (origin, pathname, queryParams, { bytes }) => {
    if (!clients.has(origin)) clients.set(origin, new Client({ urlPrefix: origin, auth: true }));
    if (!bytes) return (await clients.get(origin).get(pathname, { queryParams })).body;
    const res = await clients.get(origin).request({ method: 'GET', path: pathname, queryParams, responseType: 'stream', resolveOnHTTPError: false });
    const chunks = []; for await (const c of res.body) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks);
  });
}

// The same GET-only client on a clean runner: application default credentials from the federation
// file. There is no stored login, and the CLI is told to find none.
export async function federatedGet(toolsRoot, credentialsFile, { env = process.env } = {}) {
  const pkg = JSON.parse(readFileSync(join(toolsRoot, 'package.json'), 'utf8'));
  if (pkg.version !== TOOLCHAIN.firebaseTools.version) fail('cli-version');
  const { principalSha256 } = parseFederationCredential(readFileSync(credentialsFile, 'utf8'));
  const r = createRequire(join(toolsRoot, 'package.json'));
  const { requireAuth } = r('./lib/requireAuth.js'); const { Client } = r('./lib/apiv2.js'); const { getGlobalDefaultAccount } = r('./lib/auth.js');
  if (getGlobalDefaultAccount()) fail('metadata-auth', 'a stored login would take precedence over the deploy identity');
  env.GOOGLE_APPLICATION_CREDENTIALS = credentialsFile;
  await requireAuth({ project: PROJECT.id });
  return { get: clientGet(Client), principalSha256 };
}
