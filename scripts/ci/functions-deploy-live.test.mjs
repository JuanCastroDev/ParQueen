import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  liveAdapters, functionRow, servedTraffic, parseMemory, hashedEnvOf, userEnvOf, restrictedGet, discoverAdapter, cliGet, MetadataError,
} from './functions-deploy-live.mjs';
import { envDigest } from './functions-single-deploy.mjs';

// No test here contacts Google Cloud: `get` is an in-memory fake keyed by URL.
const P = 'parkqueen-46475363-ccf36';
const FN_API = 'https://cloudfunctions.googleapis.com/v2';
const RUN_API = 'https://run.googleapis.com/v2';
const svcName = id => `projects/${P}/locations/us-central1/services/${id.toLowerCase()}`;
const ENV = { A_USER_VAR: 'x', FIREBASE_CONFIG: '{"projectId":"p"}', GCLOUD_PROJECT: P, LOG_EXECUTION_ID: 'true', FUNCTION_TARGET: 't' };

function fn(id, over = {}) {
  return {
    name: `projects/${P}/locations/us-central1/functions/${id}`, environment: 'GEN_2', state: 'ACTIVE', updateTime: 't0',
    labels: { 'firebase-functions-hash': `h-${id}`, 'deployment-callable': 'true' },
    buildConfig: { runtime: 'nodejs22', source: { storageSource: { generation: '7' } } },
    serviceConfig: {
      service: svcName(id), revision: `${id.toLowerCase()}-00001-abc`, availableMemory: '256Mi', availableCpu: '1', timeoutSeconds: 60,
      maxInstanceCount: 20, maxInstanceRequestConcurrency: 80, ingressSettings: 'ALLOW_ALL',
      serviceAccountEmail: 'sa@example.iam.gserviceaccount.com', environmentVariables: { ...ENV },
      secretEnvironmentVariables: [{ key: 'K', version: '3' }],
    },
    ...over,
  };
}
function svc(id, over = {}) {
  return {
    name: svcName(id), generation: '4', observedGeneration: '4', reconciling: false,
    latestReadyRevision: `${svcName(id)}/revisions/${id.toLowerCase()}-00001-abc`,
    trafficStatuses: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }], ...over,
  };
}
function fakeGet({ pages = [[fn('alpha'), fn('beta')]], services = {}, unreachable = [], functions = {} } = {}) {
  const calls = [];
  const get = async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (u.host === 'cloudfunctions.googleapis.com' && u.pathname.endsWith('/locations/-/functions')) {
      const i = Number(u.searchParams.get('pageToken') || 0);
      return { functions: pages[i], ...(i + 1 < pages.length ? { nextPageToken: String(i + 1) } : {}), ...(unreachable.length ? { unreachable } : {}) };
    }
    if (u.host === 'run.googleapis.com') { const id = u.pathname.split('/').pop(); return services[id] ?? svc(pages.flat().find(f => f.name.toLowerCase().endsWith(`/${id}`)).name.split('/').pop()); }
    const id = u.pathname.split('/').pop();
    return functions[id] ?? pages.flat().find(f => f.name.endsWith(`/${id}`));
  };
  return { get, calls };
}
const code = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code || e.message; } };
const codeSync = (f) => { try { f(); return 'ok'; } catch (e) { return e.code || e.message; } };

describe('row mapping (units the plan uses)', () => {
  it('normalizes a live function and its Cloud Run service into one inventory row', () => {
    const r = functionRow(fn('sendMessage'), svc('sendMessage'));
    expect(r).toEqual({
      fn: 'sendMessage', region: 'us-central1', state: 'ACTIVE', hash: 'h-sendMessage', revision: 'sendmessage-00001-abc',
      updateTime: 't0', sourceGeneration: '7', runtime: 'nodejs22', serviceAccount: 'sa@example.iam.gserviceaccount.com',
      memory: 256, cpu: 1, timeout: 60, minInstances: 0, maxInstances: 20, concurrency: 80, ingress: 'ALLOW_ALL',
      secrets: ['K@3'], envKeys: ['A_USER_VAR'], envDigest: envDigest({ A_USER_VAR: 'x' }), trigger: 'callable',
      traffic: [{ revision: 'sendmessage-00001-abc', percent: 100 }],
    });
    expect(JSON.stringify(r)).not.toContain('"x"');
  });
  it('keeps the CLI-added env in the hashed env, and only the user env in the row', () => {
    expect(Object.keys(hashedEnvOf(fn('a')))).toEqual(['A_USER_VAR', 'FIREBASE_CONFIG', 'GCLOUD_PROJECT']);
    expect(Object.keys(userEnvOf(fn('a')))).toEqual(['A_USER_VAR']);
  });
  it('parses memory units and refuses anything else', () => {
    expect(parseMemory('256Mi')).toBe(256); expect(parseMemory('1Gi')).toBe(1024);
    expect(codeSync(() => parseMemory('256MB'))).toBe('metadata-memory');
  });
  it('reports what Cloud Run actually serves, including a split, and refuses an incomplete status', () => {
    expect(servedTraffic(svc('a', { trafficStatuses: [{ revision: `${svcName('a')}/revisions/a-2`, percent: 90 }, { revision: `${svcName('a')}/revisions/a-1`, percent: 10 }] })))
      .toEqual([{ revision: 'a-1', percent: 10 }, { revision: 'a-2', percent: 90 }]);
    expect(codeSync(() => servedTraffic(svc('a', { trafficStatuses: [] })))).toBe('metadata-traffic');
    expect(codeSync(() => servedTraffic(svc('a', { trafficStatuses: [{ revision: 'r', percent: 60 }] })))).toBe('metadata-traffic');
    expect(codeSync(() => servedTraffic(svc('a', { latestReadyRevision: undefined })))).toBe('metadata-traffic');
  });
  it('refuses metadata it cannot fully verify', () => {
    expect(codeSync(() => functionRow(fn('a', { environment: 'GEN_1' }), svc('a')))).toBe('metadata-generation');
    expect(codeSync(() => functionRow(fn('a', { updateTime: undefined }), svc('a')))).toBe('metadata-incomplete');
    expect(codeSync(() => functionRow(fn('a', { name: 'bogus' }), svc('a')))).toBe('metadata-name');
    expect(codeSync(() => functionRow(fn('a'), svc('b')))).toBe('metadata-inconsistent');
    expect(codeSync(() => functionRow(fn('a'), svc('a', { observedGeneration: '3' })))).toBe('metadata-stale');
    expect(codeSync(() => functionRow(fn('a'), svc('a', { reconciling: true })))).toBe('metadata-stale');
    const badCpu = fn('a'); badCpu.serviceConfig.availableCpu = 'lots';
    expect(codeSync(() => functionRow(badCpu, svc('a')))).toBe('metadata-cpu');
  });
});

describe('listFunctions and liveEnv (fail closed)', () => {
  it('reads every page and every service, sorted by id', async () => {
    const { get } = fakeGet({ pages: [[fn('zeta'), fn('alpha')], [fn('mid')]] });
    const rows = await liveAdapters({ get, project: P }).listFunctions();
    expect(rows.map(r => r.fn)).toEqual(['alpha', 'mid', 'zeta']);
  });
  it('refuses unreachable locations, duplicates and endless pagination', async () => {
    expect(await code(liveAdapters({ get: fakeGet({ unreachable: ['europe-west1'] }).get, project: P }).listFunctions())).toBe('metadata-unreachable');
    const dup = fn('alpha'); dup.name = dup.name.replace('us-central1', 'europe-west1');
    expect(await code(liveAdapters({ get: fakeGet({ pages: [[fn('alpha'), dup]] }).get, project: P }).listFunctions())).toBe('metadata-duplicate');
    const endless = async () => ({ functions: [], nextPageToken: 'again' });
    expect(await code(liveAdapters({ get: endless, project: P }).listFunctions())).toBe('metadata-pagination');
    expect(await code(liveAdapters({ get: async () => null, project: P }).listFunctions())).toBe('metadata-response');
  });
  it('a broken service anywhere in the inventory refuses the whole inventory', async () => {
    const { get } = fakeGet({ pages: [[fn('alpha'), fn('beta')]], services: { beta: svc('beta', { observedGeneration: '1' }) } });
    expect(await code(liveAdapters({ get, project: P }).listFunctions())).toBe('metadata-stale');
  });
  it('liveEnv returns the env the CLI hashed and refuses a mismatched record', async () => {
    const { get } = fakeGet();
    expect(await liveAdapters({ get, project: P }).liveEnv('alpha')).toEqual({ A_USER_VAR: 'x', FIREBASE_CONFIG: '{"projectId":"p"}', GCLOUD_PROJECT: P });
    const other = fakeGet({ functions: { alpha: fn('beta') } });
    expect(await code(liveAdapters({ get: other.get, project: P }).liveEnv('alpha'))).toBe('metadata-inconsistent');
    expect(await code(liveAdapters({ get, project: P }).liveEnv('../x'))).toBe('metadata-config');
  });
  it('only ever issues GETs, to the two metadata APIs, for this project', async () => {
    const { get, calls } = fakeGet();
    await liveAdapters({ get, project: P }).listFunctions();
    expect(calls.every(u => u.startsWith(`${FN_API}/projects/${P}/`) || u.startsWith(`${RUN_API}/projects/${P}/`))).toBe(true);
    expect(codeSync(() => liveAdapters({ get, project: 'Bad Project' }))).toBe('metadata-config');
  });
  it('the restricted client refuses any other host, scheme, port or credentials in the URL', async () => {
    const seen = [];
    const g = restrictedGet(async (origin, path) => { seen.push(origin + path); return {}; });
    await g(`${FN_API}/projects/${P}/locations/-/functions`);
    for (const bad of ['http://cloudfunctions.googleapis.com/v2/x', 'https://evil.example/v2/x', 'https://run.googleapis.com:8443/v2/x',
      'https://u:p@run.googleapis.com/v2/x', 'not a url']) expect(await code(g(bad))).toBe('metadata-host');
    expect(seen).toHaveLength(1);
  });
  it('the CLI-backed client refuses a Firebase CLI that is not the pinned version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pq-cli-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '13.0.0' }));
    expect(await code(cliGet(dir, P))).toBe('cli-version');
  });
  it('errors are MetadataError with a code', async () => {
    try { parseMemory('?'); } catch (e) { expect(e).toBeInstanceOf(MetadataError); }
  });
});

describe('discover (declared endpoints of the source that would upload)', () => {
  it('loads the functions source in its own process and returns CLI endpoint ids, including groups', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pq-discover-'));
    mkdirSync(join(root, 'functions'));
    writeFileSync(join(root, 'functions', 'index.js'), [
      "exports.sendMessage = { __endpoint: { serviceAccountEmail: 'sa@x', maxInstances: 20, secretEnvironmentVariables: [] } };",
      "exports.grp = { inner: { __endpoint: { availableMemoryMb: 512, secretEnvironmentVariables: [{ key: 'K' }] } } };",
      'exports.helper = 3;',
    ].join('\n'));
    const rows = await discoverAdapter()(root);
    expect(rows.map(r => r.id)).toEqual(['grp-inner', 'sendMessage']);
    expect(rows[1].runtime).toMatchObject({ serviceAccount: 'sa@x', maxInstances: 20, memory: null, secretKeys: [] });
    expect(rows[0].runtime).toMatchObject({ memory: 512, secretKeys: ['K'] });
  });
  it('fails closed when the source cannot be loaded or prints nothing usable', async () => {
    expect(await code(discoverAdapter({ exec: () => { throw new Error('boom'); } })('x'))).toBe('discovery-failed');
    expect(await code(discoverAdapter({ exec: () => 'not json' })('x'))).toBe('discovery-output');
    expect(await code(discoverAdapter({ exec: () => '[]' })('x'))).toBe('discovery-output');
  });
});
