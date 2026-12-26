'use strict';
// Prints the declared endpoints of <functionsDir>/index.js as JSON:
//   [{ id, platform, region, trigger, options, unknownKeys }]
// Run by the deploy runner inside its sealed workspace, after provenance is verified, in its own
// process with an allowlisted environment (no credentials, no tokens, no PARQUEEN_* variables).
// A demo project is set so loading the code cannot reach a real project. Nothing is deployed or
// called. Raw declared values are reported: `null` means declared-unset (the CLI resets it to its
// default); an absent region means the CLI resolves the region from the live function.
const path = require('node:path');
const dir = path.resolve(process.argv[2] || '');
process.env.GCLOUD_PROJECT = 'demo-functions-deploy-discover';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo-functions-deploy-discover', storageBucket: 'demo-functions-deploy-discover.appspot.com' });
const mod = require(path.join(dir, 'index.js'));
const raw = (v) => {
  if (v === undefined) return { absent: true };
  if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) return v;
  if (Array.isArray(v)) return v.map(raw);
  // Expressions, params and reset markers are not plain values: report their kind, never resolve.
  if (Object.getPrototypeOf(v) !== Object.prototype) return { nonLiteral: v.constructor ? v.constructor.name : 'unknown' };
  return Object.fromEntries(Object.keys(v).sort().map(k => [k, raw(v[k])]));
};
const TRIGGERS = ['callableTrigger', 'httpsTrigger', 'eventTrigger', 'scheduleTrigger', 'taskQueueTrigger', 'blockingTrigger'];
const OPTIONS = ['serviceAccountEmail', 'availableMemoryMb', 'cpu', 'timeoutSeconds', 'minInstances', 'maxInstances', 'concurrency',
  'ingressSettings', 'vpc', 'secretEnvironmentVariables', 'environmentVariables', 'labels', 'omit', 'invoker'];
const rows = [];
const walk = (obj, prefix) => {
  for (const name of Object.keys(obj).sort()) {
    const value = obj[name];
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) continue;
    const id = prefix ? `${prefix}-${name}` : name;
    const e = value.__endpoint;
    if (e) {
      const triggers = TRIGGERS.filter(t => Object.prototype.hasOwnProperty.call(e, t));
      const known = new Set(['platform', 'region', 'entryPoint', ...TRIGGERS, ...OPTIONS]);
      rows.push({
        id,
        platform: raw(e.platform),
        region: raw(e.region),
        trigger: triggers.length === 1 ? triggers[0].replace(/Trigger$/, '') : { ambiguous: triggers },
        options: Object.fromEntries(OPTIONS.filter(k => Object.prototype.hasOwnProperty.call(e, k)).map(k => [k, raw(e[k])])),
        unknownKeys: Object.keys(e).filter(k => !known.has(k)).sort(),
        ...(e.eventTrigger ? { event: raw(e.eventTrigger) } : {}),
        ...(e.scheduleTrigger ? { schedule: raw(e.scheduleTrigger) } : {}),
      });
    } else if (typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype) {
      walk(value, id);
    }
  }
};
walk(mod, '');
process.stdout.write(JSON.stringify(rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))));
process.exit(0);
