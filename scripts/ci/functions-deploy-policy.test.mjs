// T09/T13/T15: the reviewed A/B policy holds against this tree, the Hosting baseline registry and
// its verifier pins are intact, and the narrow Hosting route stays narrow. Read-only on this
// checkout; Git is used only to read committed objects.
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as P from './functions-deploy-policy.mjs';
import { sourceInvariantProblems, requiredTestProblems, liveRuntimeProblems, REPO_ROOT } from './functions-single-deploy.mjs';
import { git } from './functions-deploy-artifact.mjs';
import { semanticViolation, VERIFIER_FILES } from './release-exact-sha.mjs';

const read = p => readFileSync(join(REPO_ROOT, ...p.split('/')), 'utf8');
const sha = b => createHash('sha256').update(b).digest('hex');
const lfSha = s => sha(Buffer.from(String(s).replace(/\r\n/g, '\n')));
// The policy compares LF text (a Windows checkout may hold CRLF); mutate the same LF text.
const INDEX = read('functions/index.js').replace(/\r\n/g, '\n');
const A = P.operation('A'); const B = P.operation('B');

describe('T09 main keeps the A/B source safeguards', () => {
  it('this tree satisfies both operations exactly', () => {
    expect(sourceInvariantProblems(A, INDEX)).toEqual([]);
    expect(sourceInvariantProblems(B, INDEX)).toEqual([]);
    for (const l of P.REQUIRED_SOURCE_LINES) expect(INDEX).toContain(l);
  });
  // Each mutation edits only the exact slice it names, so a hit elsewhere in index.js cannot pass.
  const within = (start, end, from, to) => (src) => {
    const i = src.indexOf(start); const j = src.indexOf(end, i + start.length);
    if (i < 0 || j < 0) throw new Error(`slice ${start} not found`);
    const part = src.slice(i, j);
    if (!part.includes(from)) throw new Error(`${JSON.stringify(from)} not in slice ${start}`);
    return src.slice(0, i) + part.replace(from, to) + src.slice(j);
  };
  const aOpts = (from, to) => within('\nexports.sendMessage = onCall(', '\n);\n', from, to);
  const aBody = (from, to) => within('async function sendMessageHandler(request) {', '\nexports.sendMessage = onCall(', from, to);
  const bAll = (from, to) => within('\nexports.generateSmartReplies = onCall(', '\n);\n', from, to);
  const mutations = {
    A: [
      ['App Check off', aOpts('enforceAppCheck: true,', 'enforceAppCheck: false,')],
      ['cap unset', aOpts('maxInstances: 20,', '')],
      ['cap changed', aOpts('maxInstances: 20,', 'maxInstances: 10,')],
      ['cap null', aOpts('maxInstances: 20,', 'maxInstances: null,')],
      ['service account changed', aOpts("serviceAccount: 'parqueen-user@", "serviceAccount: 'parqueen-ai@")],
      ['product access removed', aBody('await assertProductAccess(request.auth.uid);', '')],
      ['transactional fence removed', aBody('throwIfDeleting(await tx.get(db.doc(`accountLifecycle/${uid}`)));', '')],
      ['moderation removed', aBody('const moderation = moderateMessageServer(trimmedText);', 'const moderation = { ok: true };')],
      ['membership check removed', aBody('!chatData.participants.includes(uid)', 'false')],
      ['Gemini reference added', aBody('await assertProductAccess(request.auth.uid);', 'await assertProductAccess(request.auth.uid); await generateContent(request.data);')],
    ],
    B: [
      ['Gemini reintroduced', bAll('    return { replies: [] };', '    const r = await generateContent(request.data);\n    return { replies: [] };')],
      ['payload forwarded', bAll('    return { replies: [] };', '    return { replies: [], echo: request.data };')],
      ['wrong response shape', bAll('    return { replies: [] };', '    return { replies: [""] };')],
      ['cap changed', bAll('maxInstances: 20,', 'maxInstances: 30,')],
      ['product access removed', bAll('await assertProductAccess(request.auth.uid);', '')],
      ['secret binding added', bAll('{ enforceAppCheck: false,', "{ secrets: ['GEMINI_API_KEY'], enforceAppCheck: false,")],
      ['logging added', bAll('    return { replies: [] };', '    console.log(request.auth.uid);\n    return { replies: [] };')],
    ],
  };
  for (const [opId, list] of Object.entries(mutations)) {
    for (const [name, mutate] of list) {
      it(`${opId} refuses: ${name}`, () => {
        const changed = mutate(INDEX);
        expect(changed).not.toBe(INDEX);
        expect(sourceInvariantProblems(P.operation(opId), changed).length).toBeGreaterThan(0);
      });
    }
  }
  it('requires every regression test and imported safeguard module', () => {
    const entries = [...A.requiredTests, ...B.requiredTests, ...P.REQUIRED_SOURCE_FILES].map(path => ({ path }));
    for (const f of entries) expect(existsSync(join(REPO_ROOT, f.path)), f.path).toBe(true);
    expect(requiredTestProblems(A, { entries })).toEqual([]);
    expect(requiredTestProblems(B, { entries: entries.filter(e => e.path !== B.requiredTests[0]) })).toEqual([`required file ${B.requiredTests[0]} missing`]);
  });
  it('fixes the runtime each operation may produce', () => {
    const row = (o, extra = {}) => ({ callable: true, runtime: { ...P.CLI_DEFAULTS, serviceAccountEmail: o.runtime.serviceAccountEmail, maxInstanceCount: 20, secrets: [], ...extra } });
    expect(liveRuntimeProblems(A, row(A))).toEqual([]);
    expect(liveRuntimeProblems(A, row(A, { serviceAccountEmail: B.runtime.serviceAccountEmail })).length).toBe(1);
    expect(liveRuntimeProblems(A, row(A, { maxInstanceCount: 'unlimited' })).length).toBe(1);
    expect(liveRuntimeProblems(A, row(A, { ingressSettings: 'ALLOW_INTERNAL_ONLY' })).length).toBe(1);
    expect(liveRuntimeProblems(A, row(A, { secrets: [`GEMINI_API_KEY=${P.PROJECT.id}/GEMINI_API_KEY@1`] })).length).toBe(1);
    expect(liveRuntimeProblems(B, row(B, { secrets: [`GEMINI_API_KEY=${P.PROJECT.id}/GEMINI_API_KEY@1`] }))).toEqual([]);
    expect(liveRuntimeProblems(B, row(B, { secrets: ['GEMINI_API_KEY=another-project/GEMINI_API_KEY@1'] }))).toEqual(['generateSmartReplies secret GEMINI_API_KEY is in another project']);
    expect(A.runtime.serviceAccountEmail).toBe(`parqueen-user@${P.PROJECT.id}.iam.gserviceaccount.com`);
    expect(B.runtime.serviceAccountEmail).toBe(`parqueen-ai@${P.PROJECT.id}.iam.gserviceaccount.com`);
    expect(B.secretsRemovable).toEqual(['GEMINI_API_KEY']);
    expect(A.secretsRemovable).toEqual([]);
    expect(B.predecessor).toBe('A');
    expect(A.start).toEqual({ hash: P.DENIED.hashes[0], revision: P.DENIED.revisions[0] });
  });
});

describe('T15 Hosting baselines and the narrow route', () => {
  const doc = JSON.parse(read('scripts/ci/release-production-baselines.json'));
  it('keeps both production baseline registrations', () => {
    expect(doc.baselines.map(b => [b.sha.slice(0, 8), b.hostingSite, b.hostingVersion])).toEqual([
      ['a7d53cc8', P.PROJECT.id, 'f8a02be15a2e22ca'],
      ['4b0fab57', P.PROJECT.id, '9868ef3d932a7f84'],
    ]);
    for (const x of doc.baselines) expect(x.sha).toMatch(/^[0-9a-f]{40}$/);
  });
  for (const [i, label] of [[0, 'a7d53cc8'], [1, '4b0fab57']]) {
    it(`baseline ${label}: three historical blob and digest pins match its commit, and current policy matches this tree`, () => {
      const b = doc.baselines[i];
      expect(Object.keys(b.verifier.historical).sort()).toEqual([...VERIFIER_FILES].sort());
      expect(Object.keys(b.verifier.currentPolicy).sort()).toEqual([...VERIFIER_FILES].sort());
      for (const f of VERIFIER_FILES) {
        const blob = git(REPO_ROOT, ['rev-parse', `${b.sha}:${f}`]).trim();
        expect(blob, f).toBe(b.verifier.historical[f].blob);
        expect(sha(git(REPO_ROOT, ['cat-file', 'blob', blob], { encoding: 'buffer' })), f).toBe(b.verifier.historical[f].sha256);
        expect(lfSha(read(f)), f).toBe(b.verifier.currentPolicy[f].sha256);
      }
    });
  }
  it('keeps the narrow route narrow: headers only', () => {
    const cfg = read('firebase.json'); const j = JSON.parse(cfg);
    const withHeader = structuredClone(j); (Array.isArray(withHeader.hosting) ? withHeader.hosting[0] : withHeader.hosting).headers = [{ source: '/x', headers: [{ key: 'X-T', value: '1' }] }];
    expect(semanticViolation('firebase.json', cfg, JSON.stringify(withHeader))).toBe(null);
    for (const edit of [x => { x.functions.predeploy = []; }, x => { (Array.isArray(x.hosting) ? x.hosting[0] : x.hosting).predeploy = ['node x.mjs']; }, x => { x.functions.source = 'other'; }]) {
      const y = structuredClone(j); edit(y);
      expect(semanticViolation('firebase.json', cfg, JSON.stringify(y))).toBe('firebase.json changes more than hosting.headers');
    }
  });
});

describe('switched-off features', () => {
  it('names the setting the erasure function actually reads', () => {
    expect(P.DISABLED_SETTINGS.map(s => `${s.function}:${s.key}`)).toContain('adminEraseAccount:OPERATOR_DELETION_FOUNDER_UID');
    expect(read('functions/accountErasureOperator.js')).toContain('process.env.OPERATOR_DELETION_FOUNDER_UID');
  });
  it('are not turned on by a committed environment file', () => {
    const files = readdirSync(join(REPO_ROOT, 'functions')).filter(f => /^\.env(\.|$)/.test(f));
    expect(files).toContain(`.env.${P.PROJECT.id}`);
    for (const f of files) {
      for (const { key } of P.DISABLED_SETTINGS) expect(read(`functions/${f}`)).not.toMatch(new RegExp(`^\\s*(export\\s+)?${key}\\s*=`, 'm'));
    }
  });
});

describe('PR gate wiring', () => {
  it('runs every deploy-guard suite through the guard config, with the signing variable empty', async () => {
    const { DEPLOY_GUARD_SUITES } = await import('./functions-deploy.vitest.config.mjs');
    const wf = read('.github/workflows/pr-gate.yml');
    const start = wf.indexOf('- name: DEPLOY GUARD — Functions deploy guard tests'); const end = wf.indexOf('\n      - name:', start + 1);
    const step = wf.slice(start, end < 0 ? undefined : end);
    expect(step).toContain('node node_modules/vitest/vitest.mjs run --config scripts/ci/functions-deploy.vitest.config.mjs');
    expect(step).toContain("PARQUEEN_PROVENANCE_SIGNING_KEY: ''");
    // G14 round 2: unconditional, with its own Node, and followed by the required-scenario gate.
    expect(step).not.toMatch(/^\s+if:/m);
    expect(step).toContain('--reporter=json --outputFile="$RUNNER_TEMP/deploy-guard-results.json"');
    expect(step).toContain('node scripts/ci/functions-deploy-scenarios.mjs "$RUNNER_TEMP/deploy-guard-results.json"');
    const node = wf.slice(wf.indexOf('- name: DEPLOY GUARD — Node 22'), start);
    expect(node).toContain('uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020');
    expect(node).not.toMatch(/^\s+if:/m);
    const suites = readdirSync(join(REPO_ROOT, 'scripts', 'ci'))
      .filter(f => /^(functions-(single-)?deploy|deploy-surface-check).*\.(test|e2e)\.mjs$/.test(f)).map(f => `scripts/ci/${f}`);
    expect(suites.filter(f => f.endsWith('.e2e.mjs'))).toHaveLength(19);
    expect([...DEPLOY_GUARD_SUITES].sort()).toEqual([...suites, 'scripts/release-preflight/waitlist-deploy-guard.test.mjs'].sort());
  });
  it('keeps the end-to-end suites out of the root suite (they do not match *.test.*)', () => {
    for (const f of readdirSync(join(REPO_ROOT, 'scripts', 'ci')).filter(x => x.endsWith('.e2e.mjs'))) expect(f).not.toMatch(/\.(test|spec)\./);
  });
});

describe('T13 legacy route and execution switch', () => {
  it('the legacy route refuses to start a deploy (FD-G5)', async () => {
    const legacy = await import('./parqueen-handoff-runner.mjs');
    expect(legacy.LEGACY_ROUTE_PROHIBITED).toBe(true);
    await expect(legacy.executeStage({ stage: 'callable', project: P.PROJECT.id }, `FOUNDER GO ${P.PROJECT.id} callable functions:completeHandoffSuccess`))
      .rejects.toThrow('prohibited (FD-G5)');
  });
  it('the legacy handoff manifest offers no A/B path', () => {
    const manifest = JSON.parse(read('scripts/ci/parqueen-handoff-release.json'));
    expect(P.legacyRouteProblems(manifest)).toEqual([]);
    expect(P.legacyRouteProblems({ stages: { x: ['generateSmartReplies'] } })).toEqual(['legacy Stage A manifest names generateSmartReplies']);
  });
  it('production execution stays disabled until FD-G1 to FD-G5 are decided, and the hook agrees', async () => {
    expect(P.PRODUCTION_EXECUTION_ENABLED).toBe(false);
    expect(P.PRODUCTION_EXECUTION_BLOCKERS.map(b => b.slice(0, 5))).toEqual(['FD-G1', 'FD-G2', 'FD-G3', 'FD-G4', 'FD-G5']);
    const hook = await import('./functions-deploy-session-guard.mjs');
    expect(hook.PRODUCTION_SESSIONS_ENABLED).toBe(P.PRODUCTION_EXECUTION_ENABLED);
  });
  it('refuses ambient credentials, overrides and the signing variable by name', () => {
    const env = { FIREBASE_TOKEN: '', GOOGLE_APPLICATION_CREDENTIALS: '', CLOUDSDK_CONFIG: '', HTTPS_PROXY: '', NODE_OPTIONS: '', NODE_EXTRA_CA_CERTS: '',
      PARQUEEN_FUNCTIONS_DEPLOY_SESSION: '', XDG_CONFIG_HOME: '', GH_HOST: '', CLOUD_RUN_URL: '', SSL_CERT_FILE: '' };
    expect(P.ambientProblems(env).length).toBe(Object.keys(env).length);
    expect(P.ambientProblems({ PATH: 'x', SYSTEMROOT: 'y', USERPROFILE: 'z' })).toEqual([]);
    expect(P.CHILD_ENV_ALLOWLIST).not.toContain('PARQUEEN_PROVENANCE_SIGNING_KEY');
  });
});

describe('G10 round 2: the committed production fleet baseline', () => {
  it('parses as a canonical baseline for the pinned project and region, naming both operations, read from main only', async () => {
    const R = await import('./functions-single-deploy.mjs');
    const fleet = R.parseFleet(read(P.FLEET_PATH));
    expect(fleet.project).toEqual(P.PROJECT);
    expect(fleet.regions).toEqual([P.REGION]);
    expect(P.CONTROLLER_FILES).not.toContain(P.FLEET_PATH);
    expect(P.WORKSPACE_PATHS.some(w => P.FLEET_PATH.startsWith(w))).toBe(false);
    // Its keys are not Firebase config keys: the deploy-surface check does not see a config in it.
    const { measure } = await import('./deploy-surface-check.mjs');
    expect(Object.keys(measure([P.FLEET_PATH], p => read(p)).got)).toEqual(['scripts/release-preflight/waitlist-deploy-guard.mjs']);
  });
});
