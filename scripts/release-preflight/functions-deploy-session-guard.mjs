// Fail-closed Functions predeploy boundary (local candidate, not approved).
//
// Registered in the default firebase.json. Firebase CLI 15.31.0 gives a predeploy hook only
// GCLOUD_PROJECT, PROJECT_DIR and RESOURCE_DIR (lifecycleHooks.getChildEnvironment); it never
// sees --only. So this hook does not and cannot validate the selector. It proves something
// narrower: the deploy was launched by a live functions-single-deploy runner session whose
// one-time nonce it consumes, for this project, this checkout, this commit, this firebase.json
// and these exact upload bytes. The runner alone constructs the selector.
//
// Without a session every functions deploy from the default config is refused, including
// `firebase deploy`, `--only functions`, `--only functions:default` and `npm run deploy` in
// functions/. A copied or replayed session fails: the nonce is single-use, short-lived and
// accepted only by the runner process that minted it.
import { realpathSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { SESSION_ENV, sessionDigest, sourceHashOfDir } from './functions-single-deploy.mjs';

export async function check(env = process.env, { fetchImpl = fetch, git = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim() } = {}) {
  const s = JSON.parse(env[SESSION_ENV] || 'null');
  if (!s || typeof s !== 'object' || !/^[0-9a-f]{64}$/.test(s.nonce) || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535
    || !Number.isSafeInteger(s.expires) || Date.now() >= s.expires || !s.binding || typeof s.binding !== 'object') throw Error('no session');
  const b = s.binding;
  if (!env.PROJECT_DIR || !env.RESOURCE_DIR || env.GCLOUD_PROJECT !== b.project) throw Error('project');
  if (realpathSync(env.PROJECT_DIR) !== realpathSync(b.root) || realpathSync(env.RESOURCE_DIR) !== realpathSync(b.source)) throw Error('dirs');
  if (git(b.root, ['rev-parse', 'HEAD']) !== b.head) throw Error('head');
  const config = readFileSync(join(b.root, 'firebase.json'));
  if (createHash('sha256').update(config).digest('hex') !== b.configSha256) throw Error('config');
  if (sourceHashOfDir(b.source) !== b.sourceHash) throw Error('source');
  const response = await fetchImpl(`http://127.0.0.1:${s.port}/consume`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { authorization: `Bearer ${s.nonce}`, 'x-parqueen-binding': sessionDigest(b) },
  });
  if (response.status !== 204) throw Error('consume');
}

const invokedDirectly = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  check().catch(() => {
    console.error('Functions deploy refused: use scripts/release-preflight/functions-single-deploy.mjs with a reviewed plan (see docs/FUNCTIONS_SINGLE_DEPLOY.md).');
    process.exitCode = 1;
  });
}
