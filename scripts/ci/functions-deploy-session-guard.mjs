// Fail-closed Functions predeploy check. A consistency check, NOT an authorization boundary.
//
// Registered in the default firebase.json. Firebase CLI 15.31.0 gives a predeploy hook the parent
// environment plus GCLOUD_PROJECT, PROJECT_DIR and RESOURCE_DIR; it never sees --only, and an
// alternate --config, gcloud, the APIs and the console never run it. So this hook cannot stop a
// principal who holds deploy permissions (that is IAM's job, founder decision FD-G4). What it does:
//   - with no live runner session, every functions deploy from the default config is refused
//     (`firebase deploy`, `--only functions`, `npm run deploy` in functions/);
//   - every production session is refused while production execution is disabled
//     (PRODUCTION_SESSIONS_ENABLED mirrors PRODUCTION_EXECUTION_ENABLED; a policy test keeps them
//     equal), so even a hand-made session cannot carry a production deploy through this hook;
//   - inside a session, it re-verifies the runner's sealed workspace against its manifest and the
//     tarball-verified dependency tree (every path, size and byte, no extra or missing file, no
//     link) and consumes the session's one-time nonce from the runner process that minted it.
// It imports only Node built-ins and the artifact module, which the runner places beside it in
// the workspace from verified main.
import { realpathSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { digestOf, verifyWorkspace } from './functions-deploy-artifact.mjs';

export const SESSION_ENV = 'PARQUEEN_FUNCTIONS_DEPLOY_SESSION';
export const BINDING_KEYS = Object.freeze(['environment', 'project', 'root', 'source', 'manifestPath', 'manifestSha256', 'dependenciesPath', 'dependenciesSha256',
  'argsSha256', 'attemptId']);
export const PRODUCTION_SESSIONS_ENABLED = false;

export async function check(env = process.env, { fetchImpl = fetch, now = Date.now } = {}) {
  const s = JSON.parse(env[SESSION_ENV] || 'null');
  if (!s || typeof s !== 'object' || !/^[0-9a-f]{64}$/.test(s.nonce) || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535
    || !Number.isSafeInteger(s.expires) || now() >= s.expires || !s.binding || typeof s.binding !== 'object') throw Error('no session');
  const b = s.binding;
  if (Object.keys(b).sort().join() !== [...BINDING_KEYS].sort().join()) throw Error('binding');
  if (b.environment !== 'simulation' && !(b.environment === 'production' && PRODUCTION_SESSIONS_ENABLED)) throw Error('environment');
  if (!env.PROJECT_DIR || !env.RESOURCE_DIR || env.GCLOUD_PROJECT !== b.project) throw Error('project');
  if (realpathSync(env.PROJECT_DIR) !== realpathSync(b.root) || realpathSync(env.RESOURCE_DIR) !== realpathSync(b.source)) throw Error('dirs');
  const manifest = JSON.parse(readFileSync(b.manifestPath, 'utf8'));
  if (digestOf(manifest) !== b.manifestSha256) throw Error('manifest');
  const dependencies = JSON.parse(readFileSync(b.dependenciesPath, 'utf8'));
  if (digestOf(dependencies) !== b.dependenciesSha256) throw Error('dependencies');
  const verdict = verifyWorkspace(b.root, manifest, { dependencies });
  if (!verdict.ok) throw Error('workspace');
  const response = await fetchImpl(`http://127.0.0.1:${s.port}/consume`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { authorization: `Bearer ${s.nonce}`, 'x-parqueen-binding': digestOf(b) },
  });
  if (response.status !== 204) throw Error('consume');
}

const invokedDirectly = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  check().catch(() => {
    console.error('Functions deploy refused: use scripts/ci/functions-single-deploy.mjs (see docs/FUNCTIONS_SINGLE_DEPLOY.md).');
    process.exitCode = 1;
  });
}
