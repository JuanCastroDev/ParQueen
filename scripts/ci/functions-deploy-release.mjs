// Release stages: bounded, reviewed batches of named functions, run by the same runner, journal,
// signed decision, sealed workspace and session hook as Operations A and B. This module holds only
// what differs for more than one target: the declared shape of each function, the state required
// before, and the state required after. It reads nothing and writes nothing.
//
// The reviewed list is functions-deploy-release.json (a controller file: it must match main byte for
// byte). `functions-deploy-release-manifest.mjs` regenerates it from the functions source.
import { PROJECT, REGION, CLI_DEFAULTS } from './functions-deploy-policy.mjs';
import { digestOf, stableJson } from './functions-deploy-artifact.mjs';
import { foreignSecretKeys, invokerDigest } from './functions-deploy-live.mjs';

export const DEFAULT_BUCKET = '$DEFAULT_BUCKET';
const fnName = id => `projects/${PROJECT.id}/locations/${REGION}/functions/${id}`;
const serviceName = id => `projects/${PROJECT.id}/locations/${REGION}/services/${id.toLowerCase()}`;
export const scheduleJobName = id => `projects/${PROJECT.id}/locations/${REGION}/jobs/firebase-schedule-${id}-${REGION}`;

const isReset = v => v === null || v === undefined || (v && typeof v === 'object' && (v.nonLiteral === 'ResetValue' || v.absent === true));
const orNull = v => (isReset(v) ? null : v);

// What the source declares for one discovered endpoint, in the manifest's shape.
export function specOf(ep) {
  const o = ep.options || {};
  const spec = {
    name: ep.id, trigger: ep.trigger,
    serviceAccount: o.serviceAccountEmail ?? null,
    maxInstances: orNull(o.maxInstances), memoryMb: orNull(o.availableMemoryMb), timeoutSeconds: orNull(o.timeoutSeconds),
    secrets: Array.isArray(o.secretEnvironmentVariables) ? o.secretEnvironmentVariables.map(s => s.key).sort() : [],
  };
  if (ep.event) {
    const filters = Object.entries(ep.event.eventFilters || {})
      .map(([attribute, value]) => ({ attribute, value: attribute === 'bucket' ? DEFAULT_BUCKET : value, operator: null }));
    for (const [attribute, value] of Object.entries(ep.event.eventFilterPathPatterns || {})) filters.push({ attribute, value, operator: 'match-path-pattern' });
    spec.event = { eventType: ep.event.eventType, filters: filters.sort((a, b) => (a.attribute < b.attribute ? -1 : 1)), retry: ep.event.retry === true };
  }
  if (ep.schedule) spec.schedule = { schedule: ep.schedule.schedule, timeZone: orNull(ep.schedule.timeZone) };
  return spec;
}

// Each name must select exactly itself: CLI 15.31.0 also matches every id starting `<name>-`.
export function selectorProblems(op, discovered) {
  const ids = discovered.map(d => d.id); const p = [];
  if (new Set(ids).size !== ids.length) p.push('discovery has duplicate ids');
  for (const f of op.functions) {
    const matches = ids.filter(d => d === f.name || d.startsWith(`${f.name}-`));
    if (matches.length !== 1 || matches[0] !== f.name) p.push(`${f.name} selects ${matches.join(',') || 'nothing'}`);
  }
  return p;
}
export const selectorOf = op => op.functions.map(f => `functions:${f.name}`).join(',');

export function declaredProblems(op, discovered) {
  const p = [];
  for (const want of op.functions) {
    const ep = discovered.find(d => d.id === want.name);
    if (!ep) { p.push(`${want.name} not discovered`); continue; }
    if (ep.platform !== 'gcfv2') p.push(`${want.name} platform ${JSON.stringify(ep.platform)}`);
    if ((ep.unknownKeys || []).length) p.push(`${want.name} unknown endpoint keys ${ep.unknownKeys.join(',')}`);
    if (!(isReset(ep.region) || stableJson(ep.region) === stableJson([REGION]))) p.push(`${want.name} region ${JSON.stringify(ep.region)}`);
    const o = ep.options || {};
    const allowed = new Set(['serviceAccountEmail', 'maxInstances', 'availableMemoryMb', 'timeoutSeconds', 'secretEnvironmentVariables', 'labels']);
    for (const [k, v] of Object.entries(o)) if (!allowed.has(k) && !isReset(v)) p.push(`${want.name} declares option ${k}`);
    if (o.labels && stableJson(o.labels) !== '{}') p.push(`${want.name} declares labels`);
    const declared = specOf(ep);
    const reviewed = Object.fromEntries(Object.entries(want).filter(([k]) => !['mode', 'replacesServiceAccount'].includes(k)));
    if (stableJson(declared) !== stableJson(reviewed)) p.push(`${want.name} source declaration differs from the reviewed release manifest`);
  }
  return p;
}

const mib = (text) => { const m = /^(\d+)(Mi|Gi|M|G)$/.exec(String(text)); return m ? Number(m[1]) * (m[2].startsWith('G') ? 1024 : 1) : NaN; };
const secretKeys = row => row.runtime.secrets.map(s => s.split('=')[0]).sort();

// The account an existing target may run under before its stage writes: the declared one, or the old one
// the manifest names. (After a partial attempt some targets already have the declared one.)
const accountBefore = (want, row) => (want.replacesServiceAccount && row.runtime.serviceAccountEmail === want.replacesServiceAccount
  ? { ...want, serviceAccount: want.replacesServiceAccount } : want);
// Declared identity and runtime against one live row. Used before (a deploy must not silently change
// anything) and after.
export function runtimeProblems(want, row) {
  const p = []; const r = row.runtime; const id = want.name;
  if (r.serviceAccountEmail !== want.serviceAccount) p.push(`${id} service account differs from the reviewed one`);
  if (want.maxInstances !== null && r.maxInstanceCount !== want.maxInstances) p.push(`${id} maxInstanceCount ${r.maxInstanceCount}`);
  if (mib(r.availableMemory) !== (want.memoryMb ?? 256)) p.push(`${id} memory ${r.availableMemory}`);
  if (r.timeoutSeconds !== (want.timeoutSeconds ?? CLI_DEFAULTS.timeoutSeconds)) p.push(`${id} timeout ${r.timeoutSeconds}`);
  if (r.minInstanceCount !== CLI_DEFAULTS.minInstanceCount) p.push(`${id} minInstanceCount ${r.minInstanceCount}`);
  if (r.ingressSettings !== CLI_DEFAULTS.ingressSettings) p.push(`${id} ingress ${r.ingressSettings}`);
  if (stableJson(secretKeys(row)) !== stableJson(want.secrets)) p.push(`${id} secrets ${secretKeys(row).join(',') || 'none'}`);
  for (const k of foreignSecretKeys(row)) p.push(`${id} secret ${k} is in another project`);
  if (r.secretVolumes) p.push(`${id} has secret volumes`);
  if (row.callable !== (want.trigger === 'callable')) p.push(`${id} callable marker differs`);
  p.push(...triggerProblems(want, row));
  return p;
}
export function triggerProblems(want, row) {
  const t = row.eventTrigger; const id = want.name;
  if (want.trigger !== 'event') return t ? [`${id} has an event trigger`] : [];
  if (!t) return [`${id} has no event trigger`];
  const p = [];
  if (t.eventType !== want.event.eventType) p.push(`${id} event type ${t.eventType}`);
  const got = t.filters.map(f => ({ ...f, value: f.attribute === 'bucket' ? DEFAULT_BUCKET : f.value }));
  if (stableJson(got) !== stableJson(want.event.filters)) p.push(`${id} event filters differ`);
  if (t.retry !== want.event.retry) p.push(`${id} retry policy differs`);
  if (t.serviceAccountEmail !== want.serviceAccount) p.push(`${id} trigger service account differs`);
  return p;
}

// Scheduled functions own one Cloud Scheduler job each.
export function scheduleProblems(op, jobs, present) {
  const p = [];
  for (const want of op.functions.filter(f => f.trigger === 'schedule')) {
    const job = jobs.find(j => j.name === scheduleJobName(want.name));
    if (!present.includes(want.name)) { if (job) p.push(`${want.name} has a scheduler job but no function`); continue; }
    if (!job) { p.push(`${want.name} has no scheduler job`); continue; }
    if (job.schedule !== want.schedule.schedule) p.push(`${want.name} schedule "${job.schedule}" differs`);
    if (want.schedule.timeZone !== null && job.timeZone !== want.schedule.timeZone) p.push(`${want.name} time zone ${job.timeZone}`);
    if (job.state !== 'ENABLED') p.push(`${want.name} scheduler job ${job.state}`);
  }
  return p;
}

// `--force` is needed only because the pinned CLI refuses, non-interactively, to create a newly
// retried event function without it. It also silences other prompts, so each thing those prompts
// guard is checked first: no deletion is possible with a named selector over exported functions, no
// trigger or runtime change is allowed by runtimeProblems, and the cleanup-policy prompt is covered
// by requiring a policy to exist already.
export function needsForce(op, present) {
  return op.functions.some(f => f.trigger === 'event' && f.event.retry && !present.includes(f.name));
}
export function artifactPolicyProblems(repo) {
  if (!repo) return ['the gcf-artifacts repository is unreadable'];
  return repo.hasCleanupPolicy || repo.optedOut ? [] : ['gcf-artifacts has no cleanup policy: --force would create one'];
}

// Which targets exist now. A function marked `create` may already exist only if an earlier attempt of
// this same stage in the journal tried to create it (a failed or partial deploy): that attempt then
// has to be named by the new founder decision, which the journal enforces.
export function targetState(op, snap, { priorAttempted = [] } = {}) {
  const present = []; const create = []; const problems = [];
  for (const f of op.functions) {
    const rows = snap.functions.filter(x => x.id === f.name);
    const svc = snap.services.some(s => s.name === serviceName(f.name));
    if (rows.length > 1 || (rows.length === 1 && rows[0].name !== fnName(f.name))) { problems.push(`${f.name} is not unique in ${REGION}`); continue; }
    if (rows.length === 1) {
      present.push(f.name);
      if (f.mode === 'create' && !priorAttempted.includes(f.name)) problems.push(`${f.name} already exists, but the reviewed manifest says it is new`);
    } else {
      create.push(f.name);
      if (f.mode !== 'create') problems.push(`${f.name} is missing from production, but the reviewed manifest says it exists`);
      if (svc) problems.push(`${f.name} has a Cloud Run service but no function`);
      if (f.secrets.length) problems.push(`${f.name}: creating a function with secrets is not supported`);
    }
  }
  return { present, create, problems };
}

// A new callable is reachable by the public (App Check and auth are enforced in code). A new trigger or schedule
// has either no policy of its own (the CLI writes none for an event) or exactly its own account as the invoker:
// any other member, role or condition, or a switched-off check, is refused. The CLI sets a callable's public
// invoker only when it creates the function, so this holds for every function a stage creates, also for one that
// an earlier attempt of the stage made. Roles inherited from the project are not part of a service's policy.
export function invokerProblems(want, svc) {
  if (want.mode !== 'create' || !svc) return [];
  if (want.trigger === 'callable') return svc.invokerPublic ? [] : [`${want.name} public invoker is false`];
  const reviewed = [[], [`serviceAccount:${want.serviceAccount}`]].map(invokerDigest);
  return reviewed.includes(svc.iamSha256) ? [] : [`${want.name} may be invoked by others than its own account`];
}

// Rows of a verified receipt, for either receipt shape.
export const receiptRows = receipt => (receipt.after.targets ? receipt.after.targets : [{ target: receipt.after.target, service: receipt.after.service }]);

export function beforeProblems(op, snap, { predecessorReceipt, state, h }) {
  const p = [...state.problems];
  for (const d of h.deniedOccurrences(snap)) p.push(`unexpected denied state ${d}`);
  if (!predecessorReceipt) p.push(`no verified ${op.predecessor} receipt`);
  else for (const { target, service } of receiptRows(predecessorReceipt)) {
    const now = snap.functions.find(f => f.name === target.name);
    if (stableJson(now ?? null) !== stableJson(target)) p.push(`${target.id} changed since the ${op.predecessor} receipt`);
    else if (stableJson(h.svcOf(snap, now) ?? null) !== stableJson(service)) p.push(`${target.id} service changed since the ${op.predecessor} receipt`);
  }
  for (const want of op.functions.filter(f => state.present.includes(f.name))) {
    const row = snap.functions.find(f => f.id === want.name);
    p.push(...h.servingProblems(snap, row, row.runtime.revision), ...runtimeProblems(accountBefore(want, row), row), ...invokerProblems(want, h.svcOf(snap, row)));
  }
  return p;
}

export function afterProblems(op, before, after, { predictedHashes, envSha256, jobsBefore, jobsAfter, h }) {
  const p = [];
  const names = s => s.map(x => x.name).sort().join('\n');
  const created = op.functions.filter(f => !before.functions.some(x => x.name === fnName(f.name))).map(f => f.name);
  const targets = new Set(op.functions.map(f => fnName(f.name)));
  if (names(after.functions) !== names([...before.functions, ...created.map(n => ({ name: fnName(n) }))])) p.push('the set of functions is not exactly the planned one');
  if (names(after.services) !== names([...before.services, ...created.map(n => ({ name: serviceName(n) }))])) p.push('the set of Cloud Run services is not exactly the planned one');
  if (stableJson(before.project) !== stableJson(after.project)) p.push('project changed');
  if (stableJson(jobsBefore) !== stableJson(jobsAfter)) p.push('scheduler jobs changed');
  const targetServices = new Set(op.functions.map(f => serviceName(f.name)));
  for (const f of before.functions) {
    if (targets.has(f.name)) continue;
    const a = after.functions.find(x => x.name === f.name);
    if (a && stableJson(a) !== stableJson(f)) p.push(`${f.id} changed`);
  }
  for (const s of before.services) {
    if (targetServices.has(s.name)) continue;
    const a = after.services.find(x => x.name === s.name);
    if (a && stableJson(a) !== stableJson(s)) p.push(`${s.name.split('/').pop()} service changed`);
  }
  for (const want of op.functions) {
    const id = want.name;
    const ta = after.functions.find(f => f.name === fnName(id));
    if (!ta) { p.push(`${id} is missing after the deploy`); continue; }
    if (ta.hash !== predictedHashes[id]) p.push(`${id} hash is not the predicted label`);
    const sa = h.svcOf(after, ta);
    p.push(...h.servingProblems(after, ta, ta.runtime.revision), ...runtimeProblems(want, ta), ...invokerProblems(want, sa));
    if (ta.build.entryPoint !== id) p.push(`${id} entry point ${ta.build.entryPoint}`);
    if (ta.runtime.envSha256 !== envSha256) p.push(`${id} environment is not the reviewed dotenv`);
    const tb = before.functions.find(f => f.name === ta.name);
    if (tb) {
      if (ta.runtime.revision === tb.runtime.revision) p.push(`${id} revision not replaced`);
      if (ta.build.name === tb.build.name) p.push(`${id} build not replaced`);
      for (const k of ['labelsSha256', 'environment']) if (ta[k] !== tb[k]) p.push(`${id}.${k} changed`);
      // runtimeProblems above already required the declared account; only a recorded old one may give way.
      const mayChange = ['revision', ...(tb.runtime.serviceAccountEmail === want.replacesServiceAccount ? ['serviceAccountEmail'] : [])];
      for (const k of Object.keys(tb.runtime)) if (!mayChange.includes(k) && stableJson(ta.runtime[k]) !== stableJson(tb.runtime[k])) p.push(`${id}.${k} changed`);
      const sb = h.svcOf(before, tb);
      if (sa) for (const k of ['name', 'uri', 'ingress', 'iamSha256', 'invokerPublic', 'invokerSha256']) if (stableJson(sa[k]) !== stableJson(sb[k])) p.push(`${id} service ${k} changed`);
    }
  }
  for (const d of h.deniedOccurrences(after)) p.push(`denied state after: ${d}`);
  return [...new Set(p)];
}

export function plannedDelta(op, before, predictedHashes, { force }) {
  return {
    operation: op.id, project: PROJECT.id, region: REGION,
    functions: op.functions.map((f) => {
      const row = before.functions.find(x => x.id === f.name);
      return { name: f.name, change: row ? 'update' : 'create', trigger: f.trigger, serviceAccount: f.serviceAccount,
        ...(row && row.runtime.serviceAccountEmail !== f.serviceAccount ? { serviceAccountBefore: row.runtime.serviceAccountEmail } : {}),
        hash: { from: row ? row.hash : null, to: predictedHashes[f.name] } };
    }),
    force,
    unchanged: 'every other function, Cloud Run service and scheduler job',
  };
}

// The committed fleet plus what verified release receipts created, so a later stage does not need a
// fleet pull request between stages. Only verified receipts count.
export const effectiveFleet = (fleet, attempts) =>
  withFunctions(fleet, attempts.filter(a => a.status === 'verified').flatMap(a => a.terminal.receipt.created || []));
export function withFunctions(fleet, created) {
  if (!created.length) return fleet;
  const merged = { ...fleet,
    cloudFunctions: [...new Set([...fleet.cloudFunctions, ...created.map(fnName)])].sort(),
    cloudRunServices: [...new Set([...fleet.cloudRunServices, ...created.map(serviceName)])].sort() };
  delete merged.sha256;
  return Object.freeze({ ...merged, sha256: digestOf(merged) });
}
