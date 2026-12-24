// Deploy-surface pin check (provenance Option 1). Runs unconditionally in the PR gate.
//
// The Functions deploy guard lives in scripts/ci/, where every change is provenance-critical.
// What registers and scopes deploys elsewhere would otherwise be a clear path, so it is pinned in
// scripts/ci/deploy-surface-pins.json and any change to it needs a provenance-critical pin change.
// The surface is discovered from the tracked tree, not from a fixed list of names:
//   - every tracked JSON whose name starts with `firebase` or `deploy` (any directory), every
//     tracked `.firebaserc`, and every tracked JSON with a top-level `functions` or `hosting`
//     section or a `predeploy`/`postdeploy` key at any depth: pinned whole, except Hosting
//     `headers` (the narrow Hosting-header route stays unpinned; Hosting hooks, rewrites to
//     functions and everything else in Hosting are pinned);
//   - every package.json script that mentions `firebase` or `deploy` at all (case-insensitive;
//     not a guess at which spellings of the CLI invocation deploy);
//   - every tracked JSON-like file (`.json`, `.jsonc`, `.json5`, `.firebaserc`) must be strict JSON:
//     the CLI accepts `--config <any file>`, so a file this check cannot read is refused, not skipped;
//   - scripts/release-preflight/waitlist-deploy-guard.mjs (the other predeploy hook).
// A new, removed or changed surface fails. Untracked files are not deployed by the runner, which
// builds its workspace from verified main only.
//
// Usage: node scripts/ci/deploy-surface-check.mjs [--print]
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PINS_FILE = 'scripts/ci/deploy-surface-pins.json';
export const PINS_SCHEMA = 'parqueen-deploy-surface-pins/v2';
export const HOOK_FILES = Object.freeze(['scripts/release-preflight/waitlist-deploy-guard.mjs']);
const sha = b => createHash('sha256').update(b).digest('hex');
const lf = s => String(s).replace(/\r\n/g, '\n');
const stable = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));

const hasHookKey = (v) => {
  if (Array.isArray(v)) return v.some(hasHookKey);
  if (!v || typeof v !== 'object') return false;
  return Object.keys(v).some(k => k === 'predeploy' || k === 'postdeploy' || hasHookKey(v[k]));
};
const withoutHostingHeaders = (j) => {
  if (!j || typeof j !== 'object' || Array.isArray(j) || !('hosting' in j)) return j;
  const strip = h => (h && typeof h === 'object' && !Array.isArray(h) ? Object.fromEntries(Object.entries(h).filter(([k]) => k !== 'headers')) : h);
  return { ...j, hosting: Array.isArray(j.hosting) ? j.hosting.map(strip) : strip(j.hosting) };
};
export const isNamedSurface = path => /(^|\/)\.firebaserc$/.test(path) || /(^|\/)(firebase|deploy)[^/]*\.json$/i.test(path);

// tracked: list of repository-relative paths; read(path) -> string.
export function measure(tracked, read) {
  const got = {}; const problems = [];
  for (const path of tracked) {
    if (path === PINS_FILE || path.split('/').includes('node_modules')) continue;
    const isJson = /\.(json|jsonc|json5)$/i.test(path) || /(^|\/)\.firebaserc$/.test(path);
    if (!isJson) continue;
    let text; let json;
    try { text = read(path); } catch { problems.push(`${path} unreadable`); continue; }
    try { json = JSON.parse(text.replace(/^\uFEFF/, '')); } catch {
      problems.push(`${path} is not valid JSON`);
      continue;
    }
    if (basename(path) === 'package.json') {
      const scripts = Object.entries(json?.scripts || {}).filter(([k, v]) => /firebase|deploy/i.test(`${k} ${v}`)).sort();
      if (scripts.length) got[`${path}#deploy-scripts`] = sha(stable(scripts));
      continue;
    }
    const sectioned = json && typeof json === 'object' && !Array.isArray(json) && ('functions' in json || 'hosting' in json);
    if (isNamedSurface(path) || sectioned || hasHookKey(json)) got[path] = sha(stable(withoutHostingHeaders(json)));
  }
  for (const f of HOOK_FILES) {
    try { got[f] = sha(lf(read(f))); } catch { problems.push(`${f} unreadable`); }
  }
  return { got, problems };
}

export function check(tracked, read, pinsDoc) {
  const { got, problems } = measure(tracked, read);
  if (!pinsDoc || pinsDoc.schema !== PINS_SCHEMA || !pinsDoc.pins || typeof pinsDoc.pins !== 'object') {
    return { ok: false, problems: [...problems, 'pins file missing or malformed'], got };
  }
  for (const k of Object.keys(got)) {
    if (!(k in pinsDoc.pins)) problems.push(`${k} is an unpinned deploy surface`);
    else if (got[k] !== pinsDoc.pins[k]) problems.push(`${k} differs from the reviewed pin`);
  }
  for (const k of Object.keys(pinsDoc.pins)) if (!(k in got)) problems.push(`${k} is pinned but no longer present`);
  return { ok: problems.length === 0, problems, got };
}

export function trackedFiles(root) {
  return execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1])
  && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const read = p => readFileSync(join(root, ...p.split('/')), 'utf8');
  const tracked = trackedFiles(root);
  if (process.argv.includes('--print')) {
    console.log(JSON.stringify({ schema: PINS_SCHEMA, pins: measure(tracked, read).got }, null, 2));
  } else {
    let pins = null; try { pins = JSON.parse(read(PINS_FILE)); } catch { /* reported below */ }
    const r = check(tracked, read, pins);
    if (r.ok) console.log(`DEPLOY_SURFACE: PINNED (${Object.keys(r.got).length} surfaces)`);
    else {
      console.error('DEPLOY_SURFACE: CHANGED');
      for (const p of r.problems) console.error(`- ${p}`);
      console.error(`A deploy-surface change must update ${PINS_FILE} in the same PR (provenance-critical). See docs/FUNCTIONS_SINGLE_DEPLOY.md.`);
      process.exitCode = 1;
    }
  }
}
