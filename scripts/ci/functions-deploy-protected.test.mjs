// The protected runner's controls: where it may run, which identity it accepts, what the launcher
// will start, the locked toolchain and the workflow that carries them. No network, no production.
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as P from './functions-deploy-policy.mjs';
import { DEPLOY_IDENTITY, impersonationUrl, parseFederationCredential } from './functions-deploy-credentials.mjs';
import { launchArgumentProblems, launchEnvironment, processRun, productionLauncher } from './functions-deploy-launcher.mjs';
import { accessToken, storageRequest, gcsStore } from './functions-deploy-journal-gcs.mjs';
import { federatedGet } from './functions-deploy-live.mjs';
import { parseArgs } from './functions-single-deploy.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = p => readFileSync(join(REPO_ROOT, ...p.split('/')), 'utf8').replace(/\r\n/g, '\n');
const tmp = () => mkdtempSync(join(tmpdir(), 'pqpr-'));
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

const hostedEnv = () => ({
  GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: P.REPOSITORY, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
  GITHUB_WORKFLOW_REF: `${P.REPOSITORY}/.github/workflows/backend-deploy.yml@refs/heads/main`, RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Windows',
  GITHUB_API_URL: 'https://api.github.com',
});

// The shape google-github-actions/auth v3.1.0 writes.
const credential = (over = {}) => ({
  type: 'external_account', audience: DEPLOY_IDENTITY.audience, subject_token_type: DEPLOY_IDENTITY.subjectTokenType, token_url: DEPLOY_IDENTITY.tokenUrl,
  credential_source: { url: 'https://pipelines.actions.githubusercontent.com/abc/idtoken?audience=x', headers: { Authorization: 'Bearer test' },
    format: { type: 'json', subject_token_field_name: 'value' } },
  service_account_impersonation_url: impersonationUrl(DEPLOY_IDENTITY.serviceAccount), ...over,
});
const parse = over => parseFederationCredential(JSON.stringify(credential(over)));

describe('protected environment', () => {
  it('accepts only the reviewed workflow on main, on a GitHub-hosted Windows runner', () => {
    expect(P.protectedEnvironmentProblems(hostedEnv())).toEqual([]);
    for (const [key, value] of [['GITHUB_EVENT_NAME', 'push'], ['GITHUB_REF', 'refs/heads/feature'], ['RUNNER_ENVIRONMENT', 'self-hosted'],
      ['GITHUB_REPOSITORY', 'someone/ParQueen'], ['GITHUB_WORKFLOW_REF', `${P.REPOSITORY}/.github/workflows/other.yml@refs/heads/main`], ['GITHUB_ACTIONS', undefined]]) {
      expect(P.protectedEnvironmentProblems({ ...hostedEnv(), [key]: value })).toHaveLength(1);
    }
    expect(P.protectedEnvironmentProblems({})).toHaveLength(7);
  });
  it('allows only the public API address GitHub sets itself, and only on the protected runner', () => {
    const env = { GITHUB_API_URL: 'https://api.github.com' };
    expect(P.ambientProblems(env)).toEqual(['GITHUB_API_URL']);
    expect(P.ambientProblems(env, { hosted: true })).toEqual([]);
    expect(P.ambientProblems({ GITHUB_API_URL: 'https://example.test' }, { hosted: true })).toEqual(['GITHUB_API_URL']);
    expect(P.ambientProblems({ GOOGLE_APPLICATION_CREDENTIALS: 'x', FIREBASE_TOKEN: 'x', HTTPS_PROXY: 'x' }, { hosted: true }))
      .toEqual(['FIREBASE_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS', 'HTTPS_PROXY']);
  });
});

describe('federated deploy identity', () => {
  it('accepts the reviewed pool and account and binds the principal to the account', () => {
    expect(parse()).toEqual({ account: DEPLOY_IDENTITY.serviceAccount,
      principalSha256: createHash('sha256').update(`federated:${DEPLOY_IDENTITY.serviceAccount}`).digest('hex') });
  });
  it('refuses a key file, a user login, another account or pool, and any other token source', () => {
    expect(code(() => parseFederationCredential('not json'))).toBe('credential-json');
    expect(code(() => parse({ type: 'service_account', private_key: 'x' }))).toBe('credential-type');
    expect(code(() => parse({ type: 'authorized_user' }))).toBe('credential-type');
    expect(code(() => parse({ private_key: 'x' }))).toBe('credential-keys');
    expect(code(() => parse({ audience: DEPLOY_IDENTITY.audience.replace('parqueen-deploy', 'other') }))).toBe('credential-audience');
    expect(code(() => parse({ token_url: 'https://sts.example.test/v1/token' }))).toBe('credential-token-url');
    expect(code(() => parse({ service_account_impersonation_url: impersonationUrl('someone@example.iam.gserviceaccount.com') }))).toBe('credential-account');
    expect(code(() => parse({ service_account_impersonation_url: undefined }))).toBe('credential-account');
    expect(code(() => parse({ universe_domain: 'example.test' }))).toBe('credential-universe');
    for (const source of [{ executable: { command: 'x' } }, { file: 'C:\\token' }, { url: 'http://pipelines.actions.githubusercontent.com/x' },
      { url: 'https://actions.githubusercontent.com.example.test/x' }, { url: 'https://example.test/x' }, {}]) {
      expect(code(() => parse({ credential_source: source }))).toBe('credential-source');
    }
  });
  it('uses the federation file with no stored login, and refuses when the CLI has one', async () => {
    const tools = tmp(); mkdirSync(join(tools, 'lib'));
    const file = join(tools, 'gha-creds.json'); writeFileSync(file, JSON.stringify(credential()));
    writeFileSync(join(tools, 'package.json'), JSON.stringify({ name: 'firebase-tools', version: P.TOOLCHAIN.firebaseTools.version }));
    writeFileSync(join(tools, 'lib', 'requireAuth.js'), 'exports.requireAuth = async o => { globalThis.pqAuth = o; };');
    writeFileSync(join(tools, 'lib', 'apiv2.js'), 'exports.Client = class {};');
    writeFileSync(join(tools, 'lib', 'auth.js'), 'exports.getGlobalDefaultAccount = () => null;');
    const env = {};
    const out = await federatedGet(tools, file, { env });
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe(file);
    expect(out.principalSha256).toBe(parse().principalSha256);
    expect(globalThis.pqAuth).toEqual({ project: P.PROJECT.id });
    await expect(out.get('https://example.test/x')).rejects.toThrow('metadata-host');
    const signedIn = tmp(); mkdirSync(join(signedIn, 'lib'));
    for (const f of ['package.json', 'lib/requireAuth.js', 'lib/apiv2.js']) writeFileSync(join(signedIn, f), readFileSync(join(tools, f)));
    writeFileSync(join(signedIn, 'lib', 'auth.js'), 'exports.getGlobalDefaultAccount = () => ({ user: {} });');
    await expect(federatedGet(signedIn, file, { env: {} })).rejects.toThrow('metadata-auth');
  });
});

describe('launcher', () => {
  const args = ['deploy', '--project', P.PROJECT.id, '--only', 'functions:sendMessage', '--non-interactive'];
  it('cannot be built while production execution is disabled', () => {
    expect(P.PRODUCTION_EXECUTION_ENABLED).toBe(false);
    expect(code(() => productionLauncher({ toolchain: { nodePath: process.execPath, cliRoot: tmp() }, credentialsFile: 'c.json' })))
      .toBe('production-execution-disabled');
  });
  it('starts only a scoped functions deploy of the pinned project, never a simulation argument', () => {
    expect(launchArgumentProblems(args)).toEqual([]);
    expect(launchArgumentProblems([...args.slice(0, 4), 'functions:a,functions:b', '--non-interactive', '--force'])).toEqual([]);
    for (const bad of [[...args, P.SIMULATION_ONLY_ARG], [...args, '--config', 'x.json'], ['deploy', '--project', 'other', '--only', 'functions:a'],
      [...args.slice(0, 4), 'functions'], [...args.slice(0, 4), 'functions:a,hosting'], ['login'], null]) {
      expect(launchArgumentProblems(bad).length).toBeGreaterThan(0);
    }
  });
  it('passes the arguments and environment through, and reports exit, failure to start and timeout', async () => {
    const dir = tmp(); const script = join(dir, 'fake-cli.js'); const out = join(dir, 'seen.json');
    writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: process.argv.slice(2), env: process.env.PQ_ONLY, cwd: process.cwd() }));
      if (process.argv[2] === 'hang') setInterval(() => {}, 1000); else process.exitCode = 3;`);
    const env = { SYSTEMROOT: process.env.SYSTEMROOT || '', PQ_ONLY: 'yes' };
    const ran = await processRun(process.execPath, script, args, { cwd: dir, env, timeoutMs: 30000 });
    expect(ran).toEqual({ code: 3, signal: null, timedOut: false, error: null });
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ args, env: 'yes' });
    expect((await processRun(join(dir, 'missing.exe'), script, args, { cwd: dir, env, timeoutMs: 30000 })).error).toBe('ENOENT');
    expect((await processRun(process.execPath, script, ['hang'], { cwd: dir, env, timeoutMs: 500 })).timedOut).toBe(true);
  }, 60000);
});

describe('what the pinned CLI needs beside the sealed workspace', () => {
  it('keeps the CLI debug log out of the workspace, its permission forecasts off, and adds nothing else but the credential', () => {
    const cwd = join(tmp(), 'ws');
    const env = launchEnvironment({ PATH: 'p' }, { cwd, credentialsFile: 'c.json' });
    expect(Object.keys(env).sort()).toEqual(['FIREBASE_DEBUG_PATH', 'FIREBASE_SKIP_INFORMATIONAL_IAM', 'GOOGLE_APPLICATION_CREDENTIALS', 'PATH']);
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe('c.json');
    // The launcher cannot be built while execution is disabled, so that it uses this is checked as text.
    expect(read('scripts/ci/functions-deploy-launcher.mjs')).toContain('env: launchEnvironment(env, { cwd, credentialsFile })');
    expect(relative(cwd, env.FIREBASE_DEBUG_PATH).split(sep)).toEqual(['..', 'cli-log', 'firebase-debug.log']);
  });
  it('writes a shim that starts the installed SDK from where the CLI looks for it', async () => {
    const root = tmp(); const seen = join(root, 'seen.json');
    const target = join(root, 'functions', 'node_modules', 'firebase-functions', 'lib', 'bin', 'firebase-functions.js');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));`);
    const shim = join(root, ...P.SDK_SHIM.path.split('/')); mkdirSync(dirname(shim), { recursive: true }); writeFileSync(shim, P.SDK_SHIM.text);
    expect(P.SDK_SHIM.path).toBe('node_modules/.bin/firebase-functions');
    expect(P.SDK_SHIM.text).toBe("#!/usr/bin/env node\nrequire('../../functions/node_modules/firebase-functions/lib/bin/firebase-functions.js');\n");
    const ran = await processRun(process.execPath, shim, ['source-dir'], { cwd: root, env: { SYSTEMROOT: process.env.SYSTEMROOT || '' }, timeoutMs: 30000 });
    expect(ran.code).toBe(0);
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toEqual(['source-dir']);
  });
});

describe('private journal store', () => {
  const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => String(body) });
  function fakeFetch(storage) {
    const calls = [];
    const fetch = async (url, options = {}) => {
      calls.push({ url: String(url), options });
      if (String(url).startsWith('https://pipelines.actions.githubusercontent.com/')) return answer(200, { value: 'oidc-token' });
      if (url === DEPLOY_IDENTITY.tokenUrl) return answer(200, { access_token: 'sts-token' });
      if (String(url).startsWith('https://iamcredentials.googleapis.com/')) return answer(200, { accessToken: 'sa-token' });
      return storage(String(url), options);
    };
    return { fetch, calls };
  }
  const text = JSON.stringify(credential());
  it('exchanges the workflow token and impersonates only the reviewed account', async () => {
    const { fetch, calls } = fakeFetch(() => answer(500));
    expect(await accessToken(text, fetch)).toBe('sa-token');
    expect(calls).toHaveLength(3);
    expect(calls[1].options.body).toContain('subject_token=oidc-token');
    expect(calls[2]).toMatchObject({ url: impersonationUrl(DEPLOY_IDENTITY.serviceAccount), options: { headers: { authorization: 'Bearer sts-token' } } });
    await expect(accessToken(JSON.stringify(credential({ token_url: 'https://example.test' })), fetch)).rejects.toThrow('credential-token-url');
    expect(calls).toHaveLength(3);
  });
  it('creates only if absent: a precondition failure is a refusal, not an error', async () => {
    let status = 200;
    const { fetch, calls } = fakeFetch(() => answer(status, {}));
    const create = () => storageRequest({ op: 'create', name: 'journal/00000001.json', text: '{}' }, { credentialText: text, fetch });
    expect(await create()).toBe(true);
    expect(calls.at(-1).url).toBe(`https://storage.googleapis.com/upload/storage/v1/b/${P.JOURNAL_STORE.bucket}/o?uploadType=media&name=journal%2F00000001.json&ifGenerationMatch=0`);
    status = 412; expect(await create()).toBe(false);
    status = 403; await expect(create()).rejects.toThrow('store-create');
  });
  it('lists every page, reads an object and refuses a name outside its three folders', async () => {
    const { fetch } = fakeFetch(url => (url.includes('alt=media') ? answer(200, 'body') : url.includes('pageToken=next')
      ? answer(200, { items: [{ name: 'journal/b' }] }) : answer(200, { items: [{ name: 'journal/a' }], nextPageToken: 'next' })));
    const go = request => storageRequest(request, { credentialText: text, fetch });
    expect(await go({ op: 'list', name: 'journal/' })).toEqual(['journal/a', 'journal/b']);
    expect(await go({ op: 'read', name: 'inbox/go.json' })).toBe('body');
    for (const name of ['other/x', 'inbox/../journal/x', 'inbox/a/b', '', undefined]) await expect(go({ op: 'read', name })).rejects.toThrow('store-name');
  });
  it('runs each request in a child and never passes the child error text on', () => {
    const file = join(tmp(), 'absent.json');
    expect(code(() => gcsStore({ credentialsFile: file, env: { SYSTEMROOT: process.env.SYSTEMROOT || '' } }).list('journal/'))).toBe('store-unreachable');
    const seen = [];
    gcsStore({ credentialsFile: 'c.json', send: r => seen.push(r) }).create('journal/x', 't');
    expect(seen).toEqual([{ op: 'create', name: 'journal/x', text: 't', credentialsFile: 'c.json' }]);
  });
});

describe('captured launcher output', () => {
  it('sends the CLI output to the record and nowhere else', async () => {
    const dir = tmp(); const script = join(dir, 'fake-cli.js');
    writeFileSync(script, `process.stdout.write('out-line'); process.stderr.write('err-line');`);
    const env = { SYSTEMROOT: process.env.SYSTEMROOT || '' };
    let recorded = null;
    const ran = await processRun(process.execPath, script, [], { cwd: dir, env, timeoutMs: 30000, record: (t) => { recorded = t; } });
    expect(ran).toEqual({ code: 0, signal: null, timedOut: false, error: null });
    expect(recorded).toContain('out-line'); expect(recorded).toContain('err-line');
    const broken = await processRun(process.execPath, script, [], { cwd: dir, env, timeoutMs: 30000, record: () => { throw new Error('store'); } });
    expect(broken.code).toBe(0);
  }, 60000);
});

describe('command line', () => {
  it('reports success for an execute only when the deployment was verified', () => {
    expect(P.exitCode('execute', 'verified')).toBe(0);
    for (const status of ['not-applied', 'failed', 'unresolved', 'lock-cleared', undefined]) expect(P.exitCode('execute', status)).toBe(1);
    for (const status of ['verified', 'not-applied', 'lock-cleared']) expect(P.exitCode('reconcile', status)).toBe(0);
    for (const status of ['failed', 'unresolved']) expect(P.exitCode('reconcile', status)).toBe(1);
    for (const mode of ['inspect', 'status', 'fleet', 'revoke']) expect(P.exitCode(mode, undefined)).toBe(0);
    for (const status of ['disposable', 'abandoned']) expect(P.exitCode('dispose', status)).toBe(0);
    expect(P.exitCode('dispose', 'unresolved')).toBe(1);
  });
  it('takes the credential and toolchain together or not at all', () => {
    const flags = ['--credentials-file', 'c.json', '--toolchain-dir', 'd'];
    expect(parseArgs(['status', ...flags])).toEqual({ mode: 'status', credentialsFile: 'c.json', toolsDir: 'd' });
    expect(parseArgs(['status', ...flags.slice(0, 2)])).toBeNull();
    expect(parseArgs(['status', ...flags.slice(2)])).toBeNull();
  });
});

describe('locked toolchain', () => {
  it('locks the pinned CLI with a registry source and an integrity for every package', () => {
    const manifest = JSON.parse(read('scripts/ci/deploy-toolchain/package.json'));
    const lock = JSON.parse(read('scripts/ci/deploy-toolchain/package-lock.json'));
    expect(manifest.dependencies).toEqual({ 'firebase-tools': P.TOOLCHAIN.firebaseTools.version });
    expect(lock.packages['node_modules/firebase-tools'].version).toBe(P.TOOLCHAIN.firebaseTools.version);
    const entries = Object.entries(lock.packages).filter(([name]) => name);
    expect(entries.length).toBeGreaterThan(100);
    expect(entries.filter(([, e]) => !e.inBundle && (!String(e.resolved).startsWith('https://registry.npmjs.org/') || !String(e.integrity).startsWith('sha512-')))
      .map(([name]) => name)).toEqual([]);
  });
});

describe('backend-deploy workflow', () => {
  const wf = read('.github/workflows/backend-deploy.yml');
  it('is manual only, from main, behind the protected environment, one run at a time', () => {
    expect(wf.slice(wf.indexOf('\non:'), wf.indexOf('\npermissions:'))).toMatch(/^\non:\n {2}workflow_dispatch:\n/);
    expect(wf).not.toMatch(/^ {2}(push|pull_request|pull_request_target|schedule|workflow_run|workflow_call|repository_dispatch):/m);
    expect(wf).toContain(`environment: ${P.DEPLOY_ENVIRONMENT}\n`);
    expect(wf).toContain("if: github.ref == 'refs/heads/main'\n");
    expect(wf).toContain('group: backend-deploy\n  cancel-in-progress: false\n');
    expect(P.DEPLOY_WORKFLOW).toBe('.github/workflows/backend-deploy.yml');
  });
  it('asks for only these permissions, pins every action by commit and holds no secret', () => {
    const block = wf.slice(wf.indexOf('\npermissions:'), wf.indexOf('\nconcurrency:'));
    expect([...block.matchAll(/^ {2}([a-z-]+): (\w+)/gm)].map(m => `${m[1]}:${m[2]}`))
      .toEqual(['contents:read', 'id-token:write', 'pull-requests:read', 'actions:read']);
    const uses = [...wf.matchAll(/uses: (\S+)/g)].map(m => m[1]);
    expect(uses).toHaveLength(3);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
    expect(wf).not.toMatch(/secrets\.|credentials_json/);
    expect(wf).toContain('export_environment_variables: false\n');
    expect(wf).toContain('persist-credentials: false\n');
  });
  it('never puts an input into script text, and names the reviewed identity', () => {
    const script = wf.slice(wf.indexOf('        run: |'));
    expect(script).not.toContain('${{');
    expect(wf).toContain(`workload_identity_provider: ${DEPLOY_IDENTITY.audience.replace('//iam.googleapis.com/', '')}\n`);
    expect(wf).toContain(`service_account: ${DEPLOY_IDENTITY.serviceAccount}\n`);
    expect(wf).toContain(`node-version: ${P.TOOLCHAIN.node.version.slice(1)}\n`);
    expect(wf).toContain(`npm@${P.TOOLCHAIN.npm.version} `);
  });
  it('checks out the committed bytes and installs npm where the guard looks for it', () => {
    const at = text => { const i = wf.indexOf(text); expect(i).toBeGreaterThan(0); return i; };
    expect(at('git config --global core.autocrlf false')).toBeLessThan(at('uses: actions/checkout@'));
    expect(wf).toContain(`npm install -g npm@${P.TOOLCHAIN.npm.version} --prefix (Split-Path (Get-Command node).Source) `);
  });
});
