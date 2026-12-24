// Required-scenario gate for the Functions deploy guard (PR gate, DEPLOY GUARD step).
//
// A passing exit code from vitest proves only that whatever ran did not fail. This gate reads the
// vitest JSON report and fails unless every scenario named in the reviewed manifest
// (scripts/ci/functions-deploy-scenarios.json) ran and passed, every guard suite produced results,
// and nothing in the guard suites was skipped, filtered out, marked todo or failed. Deleting a test
// together with its suite entry, or filtering tests by name, therefore fails here; changing the
// manifest is a scripts/ci change and needs provenance-critical review like the guard itself.
//
// Usage:
//   node scripts/ci/functions-deploy-scenarios.mjs <vitest-json-report>
//   node scripts/ci/functions-deploy-scenarios.mjs --print <vitest-json-report>   (manifest for a reviewed update)
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_PATH = 'scripts/ci/functions-deploy-scenarios.json';
export const MANIFEST_SCHEMA = 'parqueen-functions-deploy-scenarios/v1';
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const rel = f => relative(ROOT, resolve(f)).split('\\').join('/');

// Every test in the report as { file, title, status }.
export function testsOf(report) {
  if (!report || !Array.isArray(report.testResults)) throw new Error('not a vitest JSON report');
  return report.testResults.flatMap(f => (f.assertionResults || []).map(t => ({
    file: rel(f.name), title: [...(t.ancestorTitles || []), t.title].join(' > '), status: t.status,
  })));
}

export function check(report, manifest, suites) {
  const problems = [];
  if (!manifest || manifest.schema !== MANIFEST_SCHEMA || !Array.isArray(manifest.scenarios) || !manifest.scenarios.length) return ['scenario manifest missing or malformed'];
  let tests;
  try { tests = testsOf(report); } catch (e) { return [e.message]; }
  const files = new Set((report.testResults || []).map(f => rel(f.name)));
  for (const s of suites) if (!files.has(s)) problems.push(`no results from ${s}`);
  for (const f of report.testResults) if (f.status !== 'passed') problems.push(`${rel(f.name)} ${f.status}${f.message ? `: ${String(f.message).split('\n')[0]}` : ''}`);
  for (const t of tests) if (t.status !== 'passed') problems.push(`${t.status}: ${t.file} > ${t.title}`);
  const passed = new Set(tests.filter(t => t.status === 'passed').map(t => `${t.file}\n${t.title}`));
  for (const s of manifest.scenarios) if (!passed.has(`${s.file}\n${s.title}`)) problems.push(`required scenario did not run and pass: ${s.file} > ${s.title}`);
  return problems;
}

export function manifestFrom(report) {
  const scenarios = testsOf(report).filter(t => t.status === 'passed').map(({ file, title }) => ({ file, title }))
    .sort((a, b) => (a.file === b.file ? (a.title < b.title ? -1 : 1) : (a.file < b.file ? -1 : 1)));
  return { schema: MANIFEST_SCHEMA, scenarios };
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const print = args[0] === '--print';
  const reportPath = print ? args[1] : args[0];
  let report = null; try { report = JSON.parse(readFileSync(reportPath, 'utf8')); } catch { /* reported below */ }
  if (print) {
    console.log(JSON.stringify(manifestFrom(report), null, 2));
  } else {
    const { DEPLOY_GUARD_SUITES } = await import('./functions-deploy.vitest.config.mjs');
    let manifest = null; try { manifest = JSON.parse(readFileSync(resolve(ROOT, MANIFEST_PATH), 'utf8')); } catch { /* reported below */ }
    const problems = report ? check(report, manifest, DEPLOY_GUARD_SUITES) : ['vitest JSON report missing or unreadable'];
    if (problems.length) {
      console.error('DEPLOY GUARD SCENARIOS: INCOMPLETE');
      for (const p of problems) console.error(`- ${p}`);
      process.exitCode = 1;
    } else console.log(`DEPLOY GUARD SCENARIOS: ${manifest.scenarios.length} required scenarios ran and passed`);
  }
}
