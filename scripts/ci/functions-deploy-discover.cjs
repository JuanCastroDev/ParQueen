'use strict';
// Prints the declared endpoints of <functionsDir>/index.js as JSON: [{ id, runtime }].
// Run by functions-deploy-live.mjs discoverAdapter in its own process. A demo project is set
// so loading the code cannot reach a real project; nothing is deployed or called.
const path = require('node:path');
const dir = path.resolve(process.argv[2] || '');
process.env.GCLOUD_PROJECT = 'demo-functions-deploy-discover';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo-functions-deploy-discover', storageBucket: 'demo-functions-deploy-discover.appspot.com' });
const mod = require(path.join(dir, 'index.js'));
const rows = [];
const walk = (obj, prefix) => {
  for (const [name, value] of Object.entries(obj)) {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) continue;
    const id = prefix ? `${prefix}-${name}` : name;
    const e = value.__endpoint;
    if (e) {
      rows.push({
        id,
        runtime: {
          serviceAccount: e.serviceAccountEmail ?? null, memory: e.availableMemoryMb ?? null, cpu: e.cpu ?? null,
          timeout: e.timeoutSeconds ?? null, minInstances: e.minInstances ?? null, maxInstances: e.maxInstances ?? null,
          concurrency: e.concurrency ?? null, ingress: e.ingressSettings ?? null,
          secretKeys: (e.secretEnvironmentVariables || []).map(s => s.key),
        },
      });
    } else if (typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype) {
      walk(value, id);
    }
  }
};
walk(mod, '');
process.stdout.write(JSON.stringify(rows.sort((a, b) => a.id.localeCompare(b.id))));
process.exit(0);
