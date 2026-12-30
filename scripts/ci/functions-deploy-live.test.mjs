// T10: the read-only production inventory is complete, strict, fully qualified and stable, or it
// is an error. Production-shaped fixtures only; no network.
import { describe, it, expect } from 'vitest';
import { liveAdapters, restrictedGet, functionRow, serviceRow, ALLOWED_HOSTS } from './functions-deploy-live.mjs';
import { invokerProblems } from './functions-deploy-release.mjs';
import { fakeCloud, PID, NUM } from './functions-deploy-fixtures.mjs';

const fast = cloud => liveAdapters({ get: cloud.get });
const stable = a => a.stableSnapshot({ intervalMs: 0, sleep: async () => {} });
const fnOf = (cloud, id) => [...cloud.fns.values()].find(f => f.name.endsWith(`/functions/${id}`));
const svcOf = (cloud, id) => cloud.svcs.get(`projects/${PID}/locations/us-central1/services/${id}`);
async function code(p) { try { await p; } catch (e) { return e.code; } throw new Error('expected an error'); }

describe('T10 complete, strict inventory', () => {
  it('reads every page, every service in the region (including standalone and tagged routes) and is stable', async () => {
    const cloud = fakeCloud(undefined, { pageSize: 2 });
    const { snapshot, sha256 } = await stable(fast(cloud));
    expect(snapshot.functions.map(f => f.id)).toEqual(['awardCrowns', 'claimSpot', 'generateSmartReplies', 'joinWaitlist', 'sendMessage']);
    expect(snapshot.services.length).toBe(6);
    const ssr = snapshot.services.find(s => s.name.endsWith('/ssr-standalone'));
    expect(ssr.trafficStatuses.find(t => t.tag === 'canary')).toMatchObject({ revision: 'ssr-standalone-00002-old', percent: 0 });
    expect(ssr.revisions.map(r => r.name.split('/').pop())).toEqual(['ssr-standalone-00002-old', 'ssr-standalone-00003-new']);
    expect(snapshot.project).toEqual({ id: PID, number: '768131391875' });
    const sm = snapshot.functions.find(f => f.id === 'sendMessage');
    expect(sm.name).toBe(`projects/${PID}/locations/us-central1/functions/sendMessage`);
    expect(sm.runtime).toMatchObject({ availableMemory: '256Mi', availableCpu: '1', maxInstanceCount: 20, minInstanceCount: 0, timeoutSeconds: 60 });
    expect(snapshot.functions.find(f => f.id === 'awardCrowns').runtime.maxInstanceCount).toBe('unlimited');
    expect(JSON.stringify(snapshot)).not.toContain('https://example.invalid/confirm');
    expect((await stable(fast(cloud))).sha256).toBe(sha256);
  });
  it('fails on unreachable locations, endless or repeated pages, and duplicates', async () => {
    const c1 = fakeCloud(); c1.state.faults.get = u => (u.includes('/locations/-/functions') ? { functions: [], unreachable: ['europe-west1'] } : null);
    expect(await code(fast(c1).snapshot())).toBe('metadata-unreachable');
    const c2 = fakeCloud(); c2.state.faults.get = u => (u.includes('/locations/-/functions') ? { functions: [], nextPageToken: 'same' } : null);
    expect(await code(fast(c2).snapshot())).toBe('metadata-pagination');
    const c3 = fakeCloud(undefined, { pageSize: 100 });
    const dup = c3.get; c3.state.faults.get = null;
    const a3 = liveAdapters({ get: async (u, o) => { const r = await dup(u, o); if (u.includes('/locations/-/functions')) r.functions.push(r.functions[0]); return r; } });
    expect(await code(a3.snapshot())).toBe('metadata-duplicate');
  });
  it('fails on a missing hash, runtime, generation, build, or a misleading unit', async () => {
    const cases = {
      'metadata-hash': c => { delete fnOf(c, 'sendMessage').labels['firebase-functions-hash']; },
      'metadata-incomplete': c => { delete fnOf(c, 'sendMessage').buildConfig.runtime; },
      'metadata-type': c => { fnOf(c, 'sendMessage').serviceConfig.maxInstanceCount = '20 instances'; },
      'metadata-generation-id': c => { fnOf(c, 'sendMessage').buildConfig.source.storageSource.generation = 'latest'; },
    };
    for (const [want, edit] of Object.entries(cases)) { const c = fakeCloud(); edit(c); expect(await code(fast(c).snapshot())).toBe(want); }
    const c = fakeCloud(); delete svcOf(c, 'sendmessage').observedGeneration;
    expect(await code(fast(c).snapshot())).toBe('metadata-incomplete');
  });
  it('fails on a cross-project or cross-region parent and a build in another project', async () => {
    const c1 = fakeCloud(); fnOf(c1, 'sendMessage').serviceConfig.service = 'projects/other-project/locations/us-central1/services/sendmessage';
    expect(await code(fast(c1).snapshot())).toBe('metadata-parent');
    const c2 = fakeCloud(); fnOf(c2, 'sendMessage').buildConfig.build = fnOf(c2, 'sendMessage').buildConfig.build.replace(/projects\/\d+/, 'projects/111');
    expect(await code(fast(c2).snapshot())).toBe('metadata-parent');
    const c3 = fakeCloud(); fnOf(c3, 'sendMessage').name = fnOf(c3, 'sendMessage').name.replace(PID, 'other-project');
    expect(await code(fast(c3).snapshot())).toBe('metadata-project');
  });
  it('fails on an unpinned or mismatched image and on a project number mismatch', async () => {
    const c1 = fakeCloud();
    const rev = c1.revs.get(`projects/${PID}/locations/us-central1/services/sendmessage/revisions/sendmessage-00010-ney`);
    rev.containers[0].image = 'us-central1-docker.pkg.dev/x/y/z:latest';
    expect(await code(fast(c1).snapshot())).toBe('metadata-image');
    const c2 = fakeCloud();
    c2.revs.get(`projects/${PID}/locations/us-central1/services/sendmessage/revisions/sendmessage-00010-ney`).containerStatuses[0].imageDigest = 'x@sha256:' + '0'.repeat(64);
    expect(await code(fast(c2).snapshot())).toBe('metadata-image');
    const c3 = fakeCloud(); const base = c3.get;
    expect(await code(liveAdapters({ get: async (u, o) => (u.includes('cloudresourcemanager') ? { projectId: PID, projectNumber: '1', lifecycleState: 'ACTIVE' } : base(u, o)) }).snapshot())).toBe('metadata-project');
  });
  it('is not stable while a service reconciles, is not ready, or changes between reads', async () => {
    const c1 = fakeCloud(); svcOf(c1, 'claimspot').observedGeneration = '3';
    expect(await code(stable(fast(c1)))).toBe('inventory-unstable');
    const c2 = fakeCloud(); svcOf(c2, 'claimspot').terminalCondition.state = 'CONDITION_RECONCILING';
    expect(await code(stable(fast(c2)))).toBe('inventory-unstable');
    const c3 = fakeCloud(); let n = 0; const base = c3.get;
    const drifting = liveAdapters({ get: async (u, o) => { const r = await base(u, o); if (u.endsWith('/functions/joinWaitlist') || (u.includes('/locations/-/functions') && r.functions)) { for (const f of r.functions || []) if (f.name.endsWith('joinWaitlist')) f.updateTime = `2026-12-0${(n++ % 9) + 1}T00:00:00.000Z`; } return r; } });
    expect(await code(drifting.stableSnapshot({ intervalMs: 0, sleep: async () => {}, reads: 4 }))).toBe('inventory-unstable');
  });
  it('records IAM drift and keeps env values out of rows', () => {
    const c = fakeCloud();
    const f = functionRow(fnOf(c, 'sendMessage'));
    expect(f.runtime.envKeys).toEqual(['FEATURE_FLAG', 'WAITLIST_CONFIRM_BASE_URL']);
    expect(JSON.stringify(f)).not.toMatch(/example\.invalid\/confirm/);
    const s = svcOf(c, 'sendmessage');
    const rev = [{ name: `${s.name}/revisions/sendmessage-00010-ney`, image: 'i', imageDigest: 'sha256:' + '1'.repeat(64), ready: true }];
    const a = serviceRow(s, { bindings: [{ role: 'roles/run.invoker', members: ['allUsers'] }] }, rev);
    const b = serviceRow(s, { bindings: [{ role: 'roles/run.invoker', members: ['allUsers', 'user:someone@example.invalid'] }] }, rev);
    expect(a.iamSha256).not.toBe(b.iamSha256);
    expect(JSON.stringify(b)).not.toContain('someone@example.invalid');
  });
  it('names the project of every secret binding: ours by id, number or omission alike, another one as another', () => {
    const c = fakeCloud(); const base = fnOf(c, 'generateSmartReplies');
    const secrets = (projectId, over = {}) => functionRow({ ...base, serviceConfig: { ...base.serviceConfig, secretEnvironmentVariables: [{ key: 'K', secret: 'S', version: '3', ...(projectId === undefined ? {} : { projectId }), ...over }] } }).runtime.secrets;
    for (const ours of [PID, NUM, '', undefined]) expect(secrets(ours)).toEqual([`K=${PID}/S@3`]);
    for (const other of ['another-project', '1', `${PID}-2`]) expect(secrets(other)).toEqual([`K=${other}/S@3`]);
    for (const [project, over] of [[`${PID}/x`], [`projects/${PID}`], [PID, { secret: `projects/${PID}/secrets/S` }], [PID, { version: undefined }]]) {
      expect(() => secrets(project, over)).toThrow(/^metadata-incomplete: generateSmartReplies secret/);
    }
  });
  it('accepts a new trigger that only its own account may invoke, and no wider policy', () => {
    const c = fakeCloud(); const s = svcOf(c, 'sendmessage');
    const rev = [{ name: `${s.name}/revisions/sendmessage-00010-ney`, image: 'i', imageDigest: 'sha256:' + '1'.repeat(64), ready: true }];
    const own = `serviceAccount:parqueen-user@${PID}.iam.gserviceaccount.com`; const invoker = 'roles/run.invoker';
    const bind = (role, ...members) => ({ role, members });
    const problems = (trigger, bindings, over = {}, mode = 'create') => invokerProblems({ name: 'f', mode, trigger, serviceAccount: own.split(':')[1] },
      serviceRow({ ...s, ...over }, { etag: 'x', ...(bindings ? { bindings } : {}) }, rev));
    const wide = ['f may be invoked by others than its own account'];
    const everyone = [bind(invoker, 'allUsers')];
    for (const trigger of ['event', 'schedule']) {
      for (const bindings of [undefined, [], [bind(invoker, own)]]) expect(problems(trigger, bindings)).toEqual([]);
      for (const bindings of [everyone, [bind(invoker, 'allAuthenticatedUsers')], [bind(invoker, 'domain:example.invalid')], [bind(invoker, 'group:all@example.invalid')],
        [bind(invoker, 'user:someone@example.invalid')], [bind(invoker, `serviceAccount:other@${PID}.iam.gserviceaccount.com`)], [bind(invoker, own, 'allAuthenticatedUsers')],
        [bind(invoker, own), bind('roles/run.admin', 'allUsers')], [bind('roles/run.servicesInvoker', 'allAuthenticatedUsers')], [bind('projects/x/roles/custom', own)],
        [{ ...bind(invoker, own), condition: { expression: 'true' } }]]) expect(problems(trigger, bindings), JSON.stringify(bindings)).toEqual(wide);
      // The policy names nobody, but nobody is checked.
      for (const bindings of [undefined, [bind(invoker, own)]]) expect(problems(trigger, bindings, { invokerIamDisabled: true })).toEqual(wide);
      expect(problems(trigger, everyone, {}, 'update')).toEqual([]);
    }
    expect(problems('callable', everyone)).toEqual([]);
    expect(problems('callable', [bind(invoker, own)])).toEqual(['f public invoker is false']);
  });
});

describe('GET-only transport', () => {
  it('refuses any host, scheme, port or credential outside the fixed list before a request', async () => {
    let requests = 0;
    const get = restrictedGet(async () => { requests++; return {}; });
    for (const url of ['https://evil.example/x', 'http://run.googleapis.com/v2/x', 'https://run.googleapis.com:8443/v2/x', 'https://user:pw@run.googleapis.com/v2/x', 'not a url', 'https://run.googleapis.com/v2/x#frag']) {
      expect(await code(get(url))).toBe('metadata-host');
    }
    expect(requests).toBe(0);
    await get('https://run.googleapis.com/v2/projects/x');
    expect(requests).toBe(1);
    // Release stages add two read-only hosts: scheduler jobs and the image repository's cleanup policy.
    expect(ALLOWED_HOSTS).toEqual(['cloudfunctions.googleapis.com', 'run.googleapis.com', 'cloudresourcemanager.googleapis.com', 'cloudbuild.googleapis.com', 'storage.googleapis.com', 'cloudscheduler.googleapis.com', 'artifactregistry.googleapis.com']);
  });
  it('links an upload only through a successful build whose provenance is the uploaded object', async () => {
    const c = fakeCloud();
    c.deploy('sendMessage', { hash: 'a'.repeat(40), upload: Buffer.from('zip-bytes') });
    const a = fast(c);
    const { snapshot } = await stable(a);
    const row = snapshot.functions.find(f => f.id === 'sendMessage');
    expect((await a.linkage(row)).upload.toString()).toBe('zip-bytes');
    const b = c.builds.get(row.build.name.split('/').pop()); b.status = 'FAILURE';
    expect(await code(a.linkage(row))).toBe('linkage-build');
    b.status = 'SUCCESS';
    expect(await code(a.linkage({ ...row, build: { ...row.build, provenance: { ...row.build.provenance, generation: '1' } } }))).toBe('linkage-source');
  });
});

describe('G10/G12 round 2: all-region names and target operations', () => {
  it('lists every Cloud Run service in every region, and includes them in the snapshot', async () => {
    const cloud = fakeCloud(undefined, { otherRegionServices: [{ id: 'ghost', region: 'europe-west1' }] });
    const { snapshot } = await stable(fast(cloud));
    expect(snapshot.scope.runServicesAllRegions).toContain(`projects/${PID}/locations/europe-west1/services/ghost`);
    expect(snapshot.scope.runServicesAllRegions.filter(n => n.includes('/us-central1/'))).toEqual(snapshot.services.map(x => x.name));
  });
  it('reduces operations to recovery fields, never keeps the request resource, and refuses unknown shapes', async () => {
    const cloud = fakeCloud(); cloud.startOperation('sendMessage');
    const a = fast(cloud);
    const ops = await a.operations('us-central1');
    expect(ops).toHaveLength(1);
    expect(Object.keys(ops[0]).sort()).toEqual(['createTime', 'done', 'endTime', 'errorCode', 'name', 'target', 'verb']);
    expect(JSON.stringify(ops)).not.toContain('NOT_KEPT');
    expect(ops[0]).toMatchObject({ target: `projects/${PID}/locations/us-central1/functions/sendMessage`, done: false, errorCode: null });
    cloud.failOperation('sendMessage', 9);
    expect((await a.operations('us-central1'))[0]).toMatchObject({ done: true, errorCode: 9 });
    const real = cloud.get;
    for (const bad of [{ name: 'projects/other/locations/us-central1/operations/x' }, { name: `projects/${PID}/locations/us-central1/operations/x`, metadata: { '@type': 'other' } },
      { name: `projects/${PID}/locations/us-central1/operations/x`, metadata: { '@type': 'type.googleapis.com/google.cloud.functions.v2.OperationMetadata', createTime: 'yesterday' } }]) {
      const b = liveAdapters({ get: async (u, o) => (u.includes('/operations') ? { operations: [bad] } : real(u, o)) });
      expect(await code(b.operations('us-central1'))).toBe('metadata-operation');
    }
    expect(await code(a.operations('us-central1/../x'))).toBe('metadata-config');
  });
});
