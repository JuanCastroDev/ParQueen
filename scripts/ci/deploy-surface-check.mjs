// Deploy-surface pin check (provenance Option 1). Runs unconditionally in the PR gate.
//
// The Functions deploy guard lives in scripts/ci/, where every change is provenance-critical.
// What registers and scopes it lives outside scripts/ci/ and would otherwise be a clear path:
//   - firebase.json (the predeploy hooks, the functions source and codebases), minus `hosting`;
//   - every other root firebase*.json (an alternate config is how a deploy skips the hooks);
//   - .firebaserc (which project an alias deploys to);
//   - scripts/release-preflight/waitlist-deploy-guard.mjs (the other predeploy hook).
// This check fails unless those match scripts/ci/deploy-surface-pins.json, so changing any of
// them requires changing the pins, which is a founder-evidence change. firebase.json's `hosting`
// key is excluded on purpose: Hosting-header edits keep their reviewed narrow-release route.
//
// Usage: node scripts/ci/deploy-surface-check.mjs [--print]
import { readFileSync, readdirSync, existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PINS_FILE = 'scripts/ci/deploy-surface-pins.json';
export const PINS_SCHEMA = 'parqueen-deploy-surface-pins/v1';
const sha = b => createHash('sha256').update(b).digest('hex');
const lf = s => String(s).replace(/\r\n/g, '\n');
const stable = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
const json = (root, file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
const withoutHosting = (j) => { const c = { ...j }; delete c.hosting; return c; };

export const SURFACE = Object.freeze({
  'firebase.json#non-hosting': root => sha(stable(withoutHosting(json(root, 'firebase.json')))),
  'firebase.*.json#non-hosting': root => sha(stable(readdirSync(root).filter(f => /^firebase\..+\.json$/.test(f)).sort()
    .map(f => [f, sha(stable(withoutHosting(json(root, f))))]))),
  '.firebaserc': root => sha(stable(json(root, '.firebaserc'))),
  'scripts/release-preflight/waitlist-deploy-guard.mjs': root => sha(lf(readFileSync(join(root, 'scripts/release-preflight/waitlist-deploy-guard.mjs'), 'utf8'))),
});

export function measure(root) {
  const got = {}; const problems = [];
  for (const [k, f] of Object.entries(SURFACE)) {
    try { got[k] = f(root); } catch (e) { problems.push(`${k} unreadable (${e.code || 'invalid'})`); }
  }
  return { got, problems };
}

export function check(root, pinsDoc) {
  const { got, problems } = measure(root);
  if (!pinsDoc || pinsDoc.schema !== PINS_SCHEMA || !pinsDoc.pins || typeof pinsDoc.pins !== 'object') {
    return { ok: false, problems: [...problems, 'pins file missing or malformed'], got };
  }
  for (const k of Object.keys(SURFACE)) if (k in got && got[k] !== pinsDoc.pins[k]) problems.push(`${k} differs from the reviewed pin`);
  for (const k of Object.keys(pinsDoc.pins)) if (!(k in SURFACE)) problems.push(`unknown pin ${k}`);
  return { ok: problems.length === 0, problems, got };
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1])
  && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  if (process.argv.includes('--print')) {
    console.log(JSON.stringify({ schema: PINS_SCHEMA, pins: measure(root).got }, null, 2));
  } else {
    let pins = null; try { pins = json(root, PINS_FILE); } catch { /* reported below */ }
    const r = check(root, pins);
    if (r.ok) console.log('DEPLOY_SURFACE: PINNED');
    else {
      console.error('DEPLOY_SURFACE: CHANGED');
      for (const p of r.problems) console.error(`- ${p}`);
      console.error(`A deploy-surface change must update ${PINS_FILE} in the same PR (provenance-critical). See docs/FUNCTIONS_SINGLE_DEPLOY.md.`);
      process.exitCode = 1;
    }
  }
}
