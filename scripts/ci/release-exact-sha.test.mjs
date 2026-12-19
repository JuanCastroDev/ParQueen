import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  APPROVED_TEST_TRANSITIONS,
  BASELINES_FILE,
  EXPECTED_CHECKS,
  REVIEWED_PACKAGE_SCRIPT_CHANGES,
  VERIFIER_FILES,
  baselinesPath,
  HIGH_SECURITY_SEVERITY,
  MAX_ACCEPTANCE_DAYS,
  RISK_ACCEPTANCES_FILE,
  acceptanceErrors,
  approvedTestTransition,
  checkVerifierRecord,
  collectEvidence,
  compareCodeql,
  readSarifSubject,
  riskAcceptancesPath,
  disposition,
  failedTests,
  gitBlobId,
  isLifecycleScript,
  packageJsonViolation,
  parseNameStatus,
  parseOutcomes,
  scopeViolations,
  semanticViolation,
  subjectEvidence,
  testTransitionErrors,
  validateInputs,
} from './release-exact-sha.mjs';
import { decisionForPath } from './provenance-change-guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'release-exact-sha.mjs');
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const T1 = '1'.repeat(40);
const T2 = '2'.repeat(40);
const C = 'c'.repeat(40);
const allow = { baselines: [{ sha: A }] };
const entries = paths => paths.map(p => ({ status: 'M', path: p }));
const noBlob = () => null;
const sha = v => createHash('sha256').update(v).digest('hex');
const root = mkdtempSync(path.join(tmpdir(), 'pq-exact-sha-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('input validation', () => {
  it('accepts full SHAs, a release/ branch and an approved baseline', () => {
    expect(validateInputs({ releaseSha: B, releaseBranch: 'release/narrow-three-feature-20261125', baselineSha: A }, allow).errors).toEqual([]);
  });

  it('rejects short or uppercase SHAs, non-release branches, unknown baselines and equal commits', () => {
    const errs = input => validateInputs(input, allow).errors.join('|');
    expect(errs({ releaseSha: 'abc123', releaseBranch: 'release/x', baselineSha: A })).toMatch(/release_sha/);
    expect(errs({ releaseSha: B.toUpperCase(), releaseBranch: 'release/x', baselineSha: A })).toMatch(/release_sha/);
    for (const branch of ['main', 'feature/x', 'release/', 'release/../main', 'release/x.lock', 'release/a b']) {
      expect(errs({ releaseSha: B, releaseBranch: branch, baselineSha: A })).toMatch(/release_branch/);
    }
    expect(errs({ releaseSha: B, releaseBranch: 'release/x', baselineSha: 'c'.repeat(40) })).toMatch(/not an approved/);
    expect(errs({ releaseSha: A, releaseBranch: 'release/x', baselineSha: A })).toMatch(/same commit/);
  });

  it('ships exactly the verified live baselines with complete reviewed verifier bindings', () => {
    const file = JSON.parse(readFileSync(BASELINES_FILE, 'utf8'));
    expect(file.baselines.map(b => [b.sha, b.hostingVersion])).toEqual([
      ['a7d53cc8ef2738331cb5d9c8394b21b8cb3ecaab', 'f8a02be15a2e22ca'],
      ['4b0fab57fa4a194a5fd66a84caa478edf8ad27b0', '9868ef3d932a7f84'],
    ]);
    for (const baseline of file.baselines) {
      expect(baseline.hostingSite).toBe('parkqueen-46475363-ccf36');
      const { historical, currentPolicy } = baseline.verifier;
      for (const f of VERIFIER_FILES) {
        expect(historical[f].blob).toMatch(/^[0-9a-f]{40}$/);
        expect(historical[f].sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(currentPolicy[f].sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    }
    const guardBlob = file.baselines.map(b => b.verifier.historical['scripts/ci/provenance-change-guard.mjs'].blob);
    expect(guardBlob).toEqual(['7b0b0eea1626a7b84c0b83cf69c76335e2243ebe', '0a9d8ac59910511035c7aa0e246c6da9ffa92d03']);
  });

  it('pins the current trusted policy to the guard in this checkout (LF bytes)', () => {
    const file = JSON.parse(readFileSync(BASELINES_FILE, 'utf8'));
    for (const baseline of file.baselines) {
      for (const f of VERIFIER_FILES) {
        const lf = readFileSync(path.join(HERE, path.basename(f)), 'utf8').replace(/\r\n/g, '\n');
        expect(sha(lf), `${baseline.sha.slice(0, 7)} ${f}`).toBe(baseline.verifier.currentPolicy[f].sha256);
      }
    }
  });

  it('ignores the local record and policy overrides inside GitHub Actions', () => {
    expect(baselinesPath({ GITHUB_ACTIONS: 'true', PARQUEEN_RELEASE_BASELINES: '/tmp/evil.json' })).toBe(BASELINES_FILE);
    expect(baselinesPath({ PARQUEEN_RELEASE_BASELINES: 'x.json' })).toBe(path.resolve('x.json'));
  });
});

describe('workflow provenance policy', () => {
  it('classifies the exact-SHA workflow and its helper as provenance-critical', () => {
    expect(decisionForPath('.github/workflows/release-exact-sha-verify.yml')).toBe('critical');
    expect(decisionForPath('scripts/ci/release-exact-sha.mjs')).toBe('critical');
    expect(decisionForPath('scripts/ci/release-production-baselines.json')).toBe('critical');
    expect(decisionForPath('scripts/ci/release-codeql-risk-acceptances.json')).toBe('critical');
  });

  it('ships a valid risk acceptance record and ignores local overrides inside GitHub Actions', () => {
    const record = JSON.parse(readFileSync(RISK_ACCEPTANCES_FILE, 'utf8'));
    expect(acceptanceErrors(record)).toEqual([]);
    expect(riskAcceptancesPath({ GITHUB_ACTIONS: 'true', PARQUEEN_RELEASE_RISK_ACCEPTANCES: '/tmp/x.json' })).toBe(RISK_ACCEPTANCES_FILE);
    expect(riskAcceptancesPath({ PARQUEEN_RELEASE_RISK_ACCEPTANCES: 'x.json' })).toBe(path.resolve('x.json'));
  });
});

describe('workflow definition', () => {
  const wf = readFileSync(path.join(HERE, '..', '..', '.github', 'workflows', 'release-exact-sha-verify.yml'), 'utf8');
  const job = name => {
    const start = wf.indexOf(`\n  ${name}:\n`);
    expect(start).toBeGreaterThan(-1);
    const next = wf.slice(start + 1).search(/\n {2}[a-z][a-z-]*:\n/);
    return next === -1 ? wf.slice(start) : wf.slice(start, start + 1 + next);
  };

  it('checks out full history for both verify subjects and still binds commit and tree', () => {
    const verify = job('verify');
    expect(verify).toMatch(/fetch-depth: 0/);
    expect(verify).not.toMatch(/fetch-depth: 1/);
    expect(verify).toContain('[ "$head" = "$SUBJECT_SHA" ]');
    expect(verify).toContain('[ "$tree" = "$SUBJECT_TREE" ]');
    expect(verify).toContain('git rev-parse --is-shallow-repository');
    expect(verify).toMatch(/subject: \[release, baseline\]/);
  });

  it('pins the same firebase-tools as PR Gate (Firestore emulator v1.22.0)', () => {
    const gate = readFileSync(path.join(HERE, '..', '..', '.github', 'workflows', 'pr-gate.yml'), 'utf8');
    const pins = text => [...text.matchAll(/firebase-tools@(\d+\.\d+\.\d+)/g)].map(m => m[1]);
    expect(pins(wf)).toEqual(['15.31.0']);
    expect(pins(gate)).toEqual(['15.31.0']);
  });

  it('analyzes release and baseline with one CodeQL definition and compares them', () => {
    const codeql = job('codeql');
    expect(codeql).toMatch(/subject: \[release, baseline\]/);
    expect(codeql).toMatch(/language: \[javascript-typescript, actions\]/);
    expect(codeql.match(/codeql-action\/init@33d7b85da1a04171e211befe2c739303b9a4c066/g)).toHaveLength(1);
    expect(codeql.match(/codeql-action\/analyze@33d7b85da1a04171e211befe2c739303b9a4c066/g)).toHaveLength(1);
    expect(codeql).toContain('queries: security-and-quality');
    expect(codeql).toContain('upload: never');
    expect(codeql).toContain('post-processed-sarif-path:');
    expect(codeql).toContain('subject.txt');
    const compare = job('codeql-compare');
    expect(compare).toContain('release-exact-sha.mjs codeql-compare');
    expect(compare).toContain('if: always()');
    expect(job('evidence')).toMatch(/needs: \[authorize, verify, gitleaks, codeql, codeql-compare\]/);
    expect(wf).not.toMatch(/release-exact-sha\.mjs codeql(\s|$)/);
  });
});

describe('scope policy', () => {
  it('rejects backend, rules, CI policy, runtime source, S7, claim/handoff, Street Intelligence, install and verification config paths', () => {
    const blocked = [
      'functions/index.js', 'functions/package-lock.json', 'firestore.rules', 'storage.rules', 'firestore.indexes.json',
      'firestore.interim.rules', 'firebase.interim-rules.json', '.firebaserc', 'data/runtime-source/x.json',
      'scripts/ci/provenance-change-guard.mjs', '.github/workflows/pr-gate.yml', '.github/workflows/release-exact-sha-verify.yml',
      'scripts/release-preflight/run-all.mjs', 'test-fixtures/production-baseline/x.rules', 'utils/s7Locks.ts',
      'views/street-parking/useInterestFlow.ts', 'views/street-parking/claimSpotCallable.ts',
      'views/street-parking/completeHandoffSuccessCallable.ts', 'views/street-parking/activeIncomingClaim.ts',
      'utils/canonicalCurbClient.ts', 'utils/streetIntelligence.ts', 'views/street-parking/StreetIntelligenceCard.tsx',
      'package-lock.json', '.npmrc', '.yarnrc.yml', 'android/app/google-services.json', 'vite.config.ts',
      'vite.rules.config.ts', 'playwright.config.ts', 'productionBuildConfig.ts', 'sentryRelease.ts', 'tsconfig.json',
      '.gitleaks.toml', '.gitleaksignore',
    ];
    expect(scopeViolations(entries(blocked), noBlob).map(v => v.path)).toEqual(blocked);
  });

  it('allows the narrow release surface', () => {
    const allowed = [
      'App.tsx', 'views/onboarding-v2/OnboardingV2View.tsx', 'views/LocationPromptView.tsx', 'views/sign-scanner/SignScannerView.tsx',
      'views/street-parking/HeaderBar.tsx', 'views/street-parking/types.ts', 'views/StreetParkingView.tsx', 'utils/geolocation.ts',
      'components/LoadingScreen.tsx', 'public/theme-boot.js', 'index.html', 'i18n/en.ts', 'i18n/streetIntelligenceSafetyCopy.test.ts',
      'views/admin/StreetIntelligenceHealthPage.tsx', 'capacitor.config.ts', 'android/app/src/main/java/app/parqueen/MainActivity.java',
      '.env.production', 'knip.json', 'e2e/smoke.spec.ts',
    ];
    expect(scopeViolations(entries(allowed), noBlob)).toEqual([]);
  });

  it('checks both sides of a rename and rejects renaming a semantic file', () => {
    expect(scopeViolations(parseNameStatus('R100\tfunctions/old.js\tutils/new.ts\n').entries, noBlob).map(v => v.path)).toEqual(['functions/old.js']);
    expect(scopeViolations(parseNameStatus('R090\tpackage.json\tpkg.json\n').entries, noBlob).map(v => v.why)).toContain('package.json was renamed');
  });

  it('fails closed on unparseable name-status output', () => {
    expect(parseNameStatus('M\n').error).toBeTruthy();
    expect(parseNameStatus('R100\tonly-one\n').error).toBeTruthy();
  });

  it('allows firebase.json only when hosting.headers change', () => {
    const base = JSON.stringify({ hosting: { public: 'dist', headers: [] }, functions: { source: 'functions' } });
    const headers = JSON.stringify({ hosting: { public: 'dist', headers: [{ source: '/theme-boot.js' }] }, functions: { source: 'functions' } });
    const predeploy = JSON.stringify({ hosting: { public: 'dist', headers: [] }, functions: { source: 'functions', predeploy: ['x'] } });
    const hostingPredeploy = JSON.stringify({ hosting: { public: 'dist', headers: [], predeploy: ['npm run x'] }, functions: { source: 'functions' } });
    expect(semanticViolation('firebase.json', base, headers)).toBeNull();
    expect(semanticViolation('firebase.json', base, predeploy)).toMatch(/more than hosting.headers/);
    expect(semanticViolation('firebase.json', base, hostingPredeploy)).toMatch(/more than hosting.headers/);
    expect(semanticViolation('firebase.json', base, '{')).toMatch(/not valid JSON/);
  });
});

describe('approved test transitions (T904)', () => {
  // Synthetic transitions with the same shape and checks as the pinned production entries.
  const REL = { baselineSha: A, releaseSha: B, releaseTree: T1 };
  const TEST_PATH = 'views/street-parking/FooCurb.test.tsx';
  const OLD = "expect(readSavedSpot()).toBeTruthy();\nexpect(owner).toBe('a');\n";
  const NEW = "expect(readSavedSpot(Date.now(), 'a')).toBeTruthy();\nexpect(owner).toBe('a');\n";
  const fixture = (overrides = {}) => Object.freeze({
    id: 'TT-test', path: TEST_PATH, waives: 'Street Intelligence', ...REL,
    before: { blob: gitBlobId(OLD), sha256: sha(OLD) },
    after: { blob: gitBlobId(NEW), sha256: sha(NEW) },
    ...overrides,
  });
  const bytes = (files) => (side, file) => {
    const v = files[side]?.[file];
    return v == null ? null : Buffer.from(v, 'utf8');
  };
  const ctxFor = (files = { baseline: { [TEST_PATH]: OLD }, release: { [TEST_PATH]: NEW } }, identity = REL) => (
    { identity, readBlobBytes: bytes(files) });
  const scope = (nameStatus, ctx = ctxFor(), transitions = [fixture()]) =>
    scopeViolations(parseNameStatus(nameStatus).entries, noBlob, ctx, transitions);

  it('pins exactly the four reviewed saved-spot transitions, bound to one release identity', () => {
    expect(testTransitionErrors(APPROVED_TEST_TRANSITIONS)).toEqual([]);
    expect(Object.isFrozen(APPROVED_TEST_TRANSITIONS)).toBe(true);
    expect(APPROVED_TEST_TRANSITIONS.every(t => Object.isFrozen(t))).toBe(true);
    expect(APPROVED_TEST_TRANSITIONS.map(t => [t.path, t.before.blob, t.after.blob, t.before.sha256, t.after.sha256])).toEqual([
      ['utils/qaCurbFieldTest.test.ts', '61fad50c16ea62480d843da586e6c9669ce69327', '9326680290269dc5d0fe84f3f1dec9db8ade6295',
        '598b575acd629cc144ba6aa8810eb287c8df3205bd1779ec6bc5255eb0a4719d', '13b44112a7ff2f7c75e63a52c3e63fe8c099472122b2c2b86c32716846555f0f'],
      ['views/street-parking/CurbSideCrossSection.test.tsx', '145c648e90eb2063a6a7001ce2f485749f5fd6b3', 'a327fae18fe6f22c58b3aa3ac882d001acdf3be5',
        '0d11a1b3adc4a490b33fde26c8f5f6ba3c1ce00fca45718c36faa65f9a5b0f3d', '1a627920d9f8ea192ccebc78df9c70645a4e5aca6fc72b26c0a9a83cd2c90d78'],
      ['views/street-parking/QaCurbFieldTest.test.tsx', 'e83ee63edc43dce20cc1f16aaf1c16d1da8006a7', '6c64ee25ebeac9ecd20ea9613bec80944e7d5e06',
        'd931b9218f181dfac91f9a51956a6d28164b21fe6f3c02cbc94989a6e6cff48c', '674a67aef8b2f59577c30a7165193a79f5bf8189b2b3fb819a78167f7d59e088'],
      ['views/street-parking/StreetParkingView.streetIntel.test.tsx', 'fbdd603617c6c8c01202fe15f90e105b47348796', 'afd79d2ffaf1e3c638d481f962e9cd2efe08463b',
        '52c9544c9ec0b89e59c20dd73ba02ebe4a65e996b6ebc1f74e98b905c726c2c6', 'c84007a10efbfa695745aa223791198a38da99c78d8f5ab04431fca29e0d30f6'],
    ]);
    for (const t of APPROVED_TEST_TRANSITIONS) {
      expect(t).toMatchObject({
        waives: 'Street Intelligence',
        baselineSha: 'a7d53cc8ef2738331cb5d9c8394b21b8cb3ecaab',
        releaseSha: '29a77da49757ca501f82a07b9d8943d2b3595511',
        releaseTree: '8e8774e2126e780dea9e007a84f30be8a21fc34e',
      });
      // Each path is forbidden only as Street Intelligence, and is still forbidden without the exception.
      expect(scopeViolations(entries([t.path]), noBlob).map(v => v.why)).toEqual(['Street Intelligence']);
    }
    // The baseline must be a registered production baseline; a7d53cc is still registered.
    expect(JSON.parse(readFileSync(BASELINES_FILE, 'utf8')).baselines.map(b => b.sha)).toContain('a7d53cc8ef2738331cb5d9c8394b21b8cb3ecaab');
  });

  it('computes git blob ids exactly as git does', () => {
    expect(gitBlobId('')).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
    expect(gitBlobId('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
  });

  it('allows the exact pinned transition and nothing else', () => {
    expect(scope(`M\t${TEST_PATH}\n`)).toEqual([]);
    expect(approvedTestTransition({ status: 'M', path: TEST_PATH }, ctxFor(), [fixture()])?.id).toBe('TT-test');
  });

  it('rejects an additional Street Intelligence test that has no transition', () => {
    expect(scope(`M\t${TEST_PATH}\nM\tutils/otherCurb.test.ts\n`).map(v => v.path)).toEqual(['utils/otherCurb.test.ts']);
  });

  it('rejects any runtime Street Intelligence change, even alongside an approved test', () => {
    const v = scope(`M\t${TEST_PATH}\nM\tutils/canonicalCurbClient.ts\nM\tutils/streetIntelligence.ts\nA\thooks/useCurbThing.ts\n`);
    expect(v.map(x => x.path)).toEqual(['utils/canonicalCurbClient.ts', 'utils/streetIntelligence.ts', 'hooks/useCurbThing.ts']);
  });

  it('rejects a single changed byte in the approved test (release side or baseline side)', () => {
    const oneByte = NEW.replace("'a'", "'b'");
    expect(scope(`M\t${TEST_PATH}\n`, ctxFor({ baseline: { [TEST_PATH]: OLD }, release: { [TEST_PATH]: oneByte } })).map(v => v.why)).toEqual(['Street Intelligence']);
    expect(scope(`M\t${TEST_PATH}\n`, ctxFor({ baseline: { [TEST_PATH]: OLD + ' ' }, release: { [TEST_PATH]: NEW } })).map(v => v.why)).toEqual(['Street Intelligence']);
    // CRLF instead of LF is a different file too.
    expect(scope(`M\t${TEST_PATH}\n`, ctxFor({ baseline: { [TEST_PATH]: OLD }, release: { [TEST_PATH]: NEW.replace(/\n/g, '\r\n') } }))).toHaveLength(1);
  });

  it('rejects a modified test that removes its security assertions', () => {
    const weakened = "expect(readSavedSpot(Date.now(), 'a')).toBeTruthy();\n";
    expect(scope(`M\t${TEST_PATH}\n`, ctxFor({ baseline: { [TEST_PATH]: OLD }, release: { [TEST_PATH]: weakened } }))).toHaveLength(1);
  });

  it('rejects a record whose old or new content hash or blob id does not match', () => {
    const wrongOldHash = fixture({ before: { blob: gitBlobId(OLD), sha256: sha('other') } });
    const wrongNewHash = fixture({ after: { blob: gitBlobId(NEW), sha256: sha('other') } });
    const wrongNewBlob = fixture({ after: { blob: gitBlobId('other'), sha256: sha(NEW) } });
    for (const t of [wrongOldHash, wrongNewHash, wrongNewBlob]) {
      expect(scope(`M\t${TEST_PATH}\n`, ctxFor(), [t]).map(v => v.why)).toEqual(['Street Intelligence']);
    }
  });

  it('rejects a different baseline, release commit or release tree', () => {
    for (const identity of [{ ...REL, baselineSha: C }, { ...REL, releaseSha: C }, { ...REL, releaseTree: T2 }]) {
      expect(scope(`M\t${TEST_PATH}\n`, { ...ctxFor(), identity })).toHaveLength(1);
    }
    // Missing or partial identity, or no byte reader, fails closed.
    expect(scope(`M\t${TEST_PATH}\n`, { readBlobBytes: ctxFor().readBlobBytes })).toHaveLength(1);
    expect(scope(`M\t${TEST_PATH}\n`, { identity: REL })).toHaveLength(1);
    expect(scope(`M\t${TEST_PATH}\n`, {})).toHaveLength(1);
  });

  it('rejects a renamed, deleted, added or type-changed approved test', () => {
    expect(scope(`R100\t${TEST_PATH}\tviews/street-parking/FooCurb2.test.tsx\n`).length).toBeGreaterThan(0);
    expect(scope(`R100\tutils/x.test.ts\t${TEST_PATH}\n`).map(v => v.path)).toContain(TEST_PATH);
    expect(scope(`D\t${TEST_PATH}\n`)).toHaveLength(1);
    expect(scope(`A\t${TEST_PATH}\n`)).toHaveLength(1);
    expect(scope(`T\t${TEST_PATH}\n`)).toHaveLength(1);
  });

  it('never waives another forbidden classification on the same path or anywhere else', () => {
    // A path that is also a claim/handoff client file cannot be approved at all.
    const claimPath = 'views/street-parking/claimCurb.test.tsx';
    const claimT = fixture({ path: claimPath });
    expect(testTransitionErrors([claimT]).join()).toMatch(/must be forbidden only as Street Intelligence/);
    expect(scope(`M\t${claimPath}\n`, ctxFor({ baseline: { [claimPath]: OLD }, release: { [claimPath]: NEW } }), [claimT]).map(v => v.why))
      .toEqual(['claim, handoff or lifecycle client']);
    // Dependency, rules, Functions and provenance-policy changes in the same candidate still fail.
    const v = scope(`M\t${TEST_PATH}\nM\tpackage-lock.json\nM\tfirestore.rules\nM\tfunctions/index.js\nM\tscripts/ci/release-exact-sha.mjs\nM\tscripts/ci/provenance-trust-anchor.json\n`);
    expect(v.map(x => x.path)).toEqual(['package-lock.json', 'firestore.rules', 'functions/index.js',
      'scripts/ci/release-exact-sha.mjs', 'scripts/ci/provenance-trust-anchor.json']);
  });

  it('fails closed on a malformed transition list (every malformed record waives nothing)', () => {
    const bad = [
      fixture({ waives: 'security rules' }),
      // A test forbidden only as S7 lock work: only Street Intelligence can ever be waived.
      fixture({ path: 'utils/s7LockFoo.test.ts', waives: 'S7 lock work' }),
      fixture({ path: 'utils/canonicalCurbClient.ts' }),
      fixture({ path: '../x/FooCurb.test.tsx' }),
      fixture({ releaseSha: 'abc' }),
      fixture({ before: { blob: 'x', sha256: sha(OLD) } }),
      fixture({ after: { blob: gitBlobId(OLD), sha256: sha(OLD) } }),
    ];
    for (const t of bad) {
      expect(testTransitionErrors([t]).length).toBeGreaterThan(0);
      // Wherever the path itself is forbidden, the malformed record waives nothing.
      if (scopeViolations(entries([t.path]), noBlob).length) {
        expect(scope(`M\t${t.path}\n`, ctxFor({ baseline: { [t.path]: OLD }, release: { [t.path]: NEW } }), [t]).length).toBeGreaterThan(0);
      }
    }
    expect(testTransitionErrors([fixture(), fixture()]).join()).toMatch(/duplicate path/);
    expect(testTransitionErrors('nope')).toEqual(['approved test transitions must be a list']);
    // One malformed record disables the whole list, including well-formed entries.
    expect(scope(`M\t${TEST_PATH}\n`, ctxFor(), [fixture(), fixture({ path: 'functions/x.test.js' })])).toHaveLength(1);
  });

  it('the real pinned entries do not apply to other contents or other releases', () => {
    const [t] = APPROVED_TEST_TRANSITIONS;
    const identity = { baselineSha: t.baselineSha, releaseSha: t.releaseSha, releaseTree: t.releaseTree };
    const ctx = { identity, readBlobBytes: () => Buffer.from('not the reviewed bytes\n') };
    expect(scopeViolations(entries([t.path]), noBlob, ctx).map(v => v.why)).toEqual(['Street Intelligence']);
    expect(scopeViolations(entries([t.path]), noBlob, { ...ctx, identity: { ...identity, releaseSha: B } })).toHaveLength(1);
  });
});

describe('package.json lifecycle and script scope', () => {
  const [reviewedName] = Object.keys(REVIEWED_PACKAGE_SCRIPT_CHANGES);
  // Real before/after strings are not stored here; build a pair whose hashes match the reviewed record.
  const narrow = JSON.parse(spawnSync('git', ['show', '4617e1bcb3fd21b96a265fd83eaef7000fe0228c:package.json'], { cwd: HERE, encoding: 'utf8' }).stdout || 'null');
  const baseline = JSON.parse(spawnSync('git', ['show', 'a7d53cc8ef2738331cb5d9c8394b21b8cb3ecaab:package.json'], { cwd: HERE, encoding: 'utf8' }).stdout || 'null');
  const pkg = (scripts = {}, top = {}) => ({ name: 'x', scripts: { build: 'vite build', test: 'vitest', ...scripts }, dependencies: { react: '18' }, ...top });

  it('treats npm lifecycle hooks and pre/post scripts as lifecycle', () => {
    for (const n of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack', 'prepublishOnly', 'prebuild', 'postbuild', 'pretest', 'postci']) {
      expect(isLifecycleScript(n), n).toBe(true);
    }
    expect(isLifecycleScript('build')).toBe(false);
    expect(Object.keys(REVIEWED_PACKAGE_SCRIPT_CHANGES).some(isLifecycleScript)).toBe(false);
  });

  it('fails closed on added, changed or removed lifecycle scripts', () => {
    const base = pkg({ prepare: 'husky' });
    for (const [name, value] of [['preinstall', 'node x'], ['install', 'node x'], ['postinstall', 'node x'], ['prebuild', 'node x'], ['postbuild', 'node x'], ['prepack', 'x']]) {
      expect(packageJsonViolation(base, pkg({ prepare: 'husky', [name]: value })), name).toMatch(new RegExp(`lifecycle script ${name}`));
    }
    expect(packageJsonViolation(base, pkg({ prepare: 'node evil.js' }))).toMatch(/lifecycle script prepare/);
    expect(packageJsonViolation(base, pkg({}))).toMatch(/lifecycle script prepare/);
  });

  it('fails closed on unreviewed script, dependency and other top-level changes', () => {
    expect(packageJsonViolation(pkg(), pkg({ lint: 'eslint .' }))).toMatch(/unreviewed script lint/);
    expect(packageJsonViolation(pkg(), pkg({ build: 'echo skip' }))).toMatch(/unreviewed script build/);
    expect(packageJsonViolation(pkg(), pkg({}, { dependencies: { react: '19' } }))).toMatch(/changes dependencies/);
    expect(packageJsonViolation(pkg(), pkg({}, { overrides: { x: '1' } }))).toMatch(/changes overrides/);
    expect(packageJsonViolation(pkg(), pkg({}, { workspaces: ['a'] }))).toMatch(/changes workspaces/);
    expect(packageJsonViolation(pkg(), pkg({}, { type: 'module' }))).toMatch(/changes type/);
  });

  it('allows only the reviewed script change, with exactly the reviewed values', () => {
    expect(packageJsonViolation(pkg({ [reviewedName]: 'old' }), pkg({ [reviewedName]: 'new' }))).toMatch(/unreviewed script/);
  });

  it.skipIf(!narrow || !baseline)('accepts the narrow candidate package.json against a7d53cc', () => {
    expect(packageJsonViolation(baseline, narrow)).toBeNull();
    expect(packageJsonViolation(baseline, { ...narrow, scripts: { ...narrow.scripts, postinstall: 'node x' } })).toMatch(/lifecycle/);
  });
});

// SARIF shaped like the CodeQL action's post-processed output (rules live in tool.extensions).
const CLEAR = 'js/clear-text-storage-of-sensitive-data';
const XSS = 'js/xss';
const UNUSED = 'js/unused-local-variable';
const RULES = [
  { id: CLEAR, properties: { tags: ['security', 'external/cwe/cwe-312'], 'security-severity': '7.5' } },
  { id: XSS, properties: { tags: ['security'], 'security-severity': '6.1' } },
  { id: UNUSED, properties: { tags: ['maintainability'] }, defaultConfiguration: { level: 'note' } },
];
const at = (file, line) => ({ physicalLocation: { artifactLocation: { uri: file, uriBaseId: '%SRCROOT%' }, region: { startLine: line } } });
const flow = (...steps) => ({ threadFlows: [{ locations: steps.map(([f, l]) => ({ location: at(f, l) })) }] });
const res = (rule, file, line, fp, { message, level, flows } = {}) => ({
  ruleId: rule, rule: { id: rule, toolComponent: { index: 0 } }, ...(level ? { level } : {}),
  message: { text: message ?? `message for ${rule}` },
  locations: [at(file, line)],
  partialFingerprints: { primaryLocationLineHash: fp },
  ...(flows ? { codeFlows: flows } : {}),
});
const sarif = (results, { version = '2.27.6', rules = RULES, exec = true, category = '/language:javascript-typescript/' } = {}) => ({
  version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'CodeQL', semanticVersion: version }, extensions: [{ name: 'codeql/javascript-queries', rules }] },
    automationDetails: { id: category },
    invocations: [{ executionSuccessful: exec }],
    results,
  }],
});
const IDENTITY = { language: 'javascript-typescript', releaseSha: B, releaseTree: T1, baselineSha: A };
const NOW = Date.parse('2026-12-02T12:00:00Z');
// Source lines by side: the release moved the geolocation source down by 20 lines, unchanged.
const SOURCES = {
  baseline: { 'views/Map.tsx': { 10: '  const { longitude, latitude } = position.coords;', 50: '  localStorage.setItem(KEY, JSON.stringify(spot));' } },
  release: { 'views/Map.tsx': { 30: '  const { longitude, latitude } = position.coords;', 70: '  localStorage.setItem(KEY, JSON.stringify(spot));', 80: '  const extra = navigator.geolocation;' } },
};
const readLine = (side, file, line) => SOURCES[side]?.[file]?.[line] ?? null;
const storage = (side, { fp = 'aaaaaaaa11112222:1', line = side === 'release' ? 70 : 50, src = side === 'release' ? 30 : 10, message, level, more = [] } = {}) =>
  res(CLEAR, 'views/Map.tsx', line, fp, { message: message ?? 'This stores sensitive data returned by an access to latitude as clear text.', level, flows: [flow(['views/Map.tsx', src], ['views/Map.tsx', line]), ...more] });
const acceptance = over => ({
  id: 'RA-1', language: 'javascript-typescript', ruleId: CLEAR, path: 'views/Map.tsx', primaryLocationLineHash: 'aaaaaaaa11112222:1',
  releaseSha: B, releaseTree: T1, baselineSha: A, securitySeverity: 7.5, approvedBy: 'founder', approvedAt: '2026-12-01T00:00:00Z',
  expiresAt: '2026-12-15T00:00:00Z', reason: 'pre-existing, byte-identical operation', review: 'docs/security/x.md', remediation: 'tracked', ...over,
});
const compare = (baselineResults, releaseResults, opts = {}) => compareCodeql({
  baseline: readSarifSubject(opts.baselineDocs ?? [sarif(baselineResults, opts.baselineSarif)], 'baseline'),
  release: readSarifSubject(opts.releaseDocs ?? [sarif(releaseResults, opts.releaseSarif)], 'release'),
  changed: opts.changed ?? ['views/Map.tsx', 'App.tsx'],
  acceptances: opts.acceptances ?? { acceptances: [] },
  identity: { ...IDENTITY, ...opts.identity },
  now: opts.now ?? NOW,
  readLine: opts.readLine ?? readLine,
});

describe('CodeQL baseline comparison', () => {
  it('treats findings with the same rule, path and fingerprint as unchanged even when lines moved', () => {
    const r = compare([res(UNUSED, 'App.tsx', 64, 'bbbbbbbb00000001:1')], [res(UNUSED, 'App.tsx', 90, 'bbbbbbbb00000001:1')]);
    expect(r.result).toBe('PASS');
    expect(r.unchanged).toEqual([expect.objectContaining({ rule: UNUSED, line: 90, baselineLine: 64, matchedBy: 'fingerprint' })]);
    expect(r.counts).toMatchObject({ new: 0, unchanged: 1, resolved: 0, baselineTotal: 1, releaseTotal: 1 });
  });

  it('pairs a non-security finding whose line text changed by rule, path and unique message', () => {
    // The real case: `import { ChevronLeft }` became `import { ChevronLeft, X }`; ChevronLeft is still unused.
    const r = compare([res(UNUSED, 'App.tsx', 64, 'dca16aa226881d96:1', { message: 'Unused import ChevronLeft.' })],
      [res(UNUSED, 'App.tsx', 70, '0123456789abcdef:1', { message: 'Unused import ChevronLeft.' })]);
    expect(r.result).toBe('PASS');
    expect(r.unchanged).toEqual([expect.objectContaining({ line: 70, baselineLine: 64, matchedBy: 'context' })]);
  });

  it('fails on any new finding, security or not, and reports resolved ones', () => {
    const quality = compare([], [res(UNUSED, 'App.tsx', 3, 'cccccccc00000001:1', { message: 'Unused import Foo.' })]);
    expect(quality.result).toBe('FAIL');
    expect(quality.new).toEqual([expect.objectContaining({ rule: UNUSED, why: 'no baseline counterpart' })]);
    const security = compare([res(UNUSED, 'App.tsx', 3, 'cccccccc00000001:1')], [res(XSS, 'views/Map.tsx', 80, 'dddddddd00000001:1')]);
    expect(security.result).toBe('FAIL');
    expect(security.new).toHaveLength(1);
    expect(security.resolved).toEqual([expect.objectContaining({ rule: UNUSED, file: 'App.tsx' })]);
    const sameRuleOtherMessage = compare([res(UNUSED, 'App.tsx', 3, 'cccccccc00000001:1', { message: 'Unused import Foo.' })],
      [res(UNUSED, 'App.tsx', 3, 'eeeeeeee00000001:1', { message: 'Unused import Bar.' })]);
    expect(sameRuleOtherMessage.result).toBe('FAIL');
    expect(sameRuleOtherMessage.new).toHaveLength(1);
    expect(sameRuleOtherMessage.resolved).toHaveLength(1);
  });

  it('fails a security finding whose fingerprint changed instead of guessing it is the same', () => {
    const r = compare([storage('baseline')], [storage('release', { fp: 'ffffffff99999999:1' })]);
    expect(r.result).toBe('FAIL');
    expect(r.changed).toEqual([expect.objectContaining({ rule: CLEAR, baselineFingerprint: 'aaaaaaaa11112222:1' })]);
    expect(r.unchanged).toEqual([]);
  });

  it('fails ambiguous pairings', () => {
    const twoCandidates = compare(
      [res(UNUSED, 'App.tsx', 3, '1111111100000001:1', { message: 'Unused import A.' }), res(UNUSED, 'App.tsx', 9, '2222222200000001:1', { message: 'Unused import A.' })],
      [res(UNUSED, 'App.tsx', 5, '3333333300000001:1', { message: 'Unused import A.' })]);
    expect(twoCandidates.result).toBe('FAIL');
    expect(twoCandidates.ambiguous).toHaveLength(1);
    const fp = '1111111100000001:1';
    const msgChanged = compare(
      [res(UNUSED, 'App.tsx', 3, fp, { message: 'Unused variable a.' }), res(UNUSED, 'App.tsx', 3, fp, { message: 'Unused variable b.' })],
      [res(UNUSED, 'App.tsx', 3, fp, { message: 'Unused variable a.' }), res(UNUSED, 'App.tsx', 3, fp, { message: 'Unused variable c.' })]);
    expect(msgChanged.result).toBe('FAIL');
    expect(msgChanged.ambiguous).toEqual([expect.objectContaining({ message: 'Unused variable c.' })]);
    expect(msgChanged.unchanged).toHaveLength(1);
  });

  it('pairs several results that share one fingerprint (several findings on one line)', () => {
    const fp = '1111111100000001:1';
    // Real shape: two unused variables declared on one line, and two identical regex findings on one line.
    const two = [res(UNUSED, 'App.tsx', 3, fp, { message: 'Unused variable a.' }), res(UNUSED, 'App.tsx', 3, fp, { message: 'Unused variable b.' })];
    const same = compare(two, [...two].reverse());
    expect(same.result).toBe('PASS');
    expect(same.unchanged).toHaveLength(2);
    const identical = res(XSS, 'views/Map.tsx', 70, '4444444400000001:1');
    expect(compare([identical, identical], [identical, identical]).unchanged).toHaveLength(2);
    const extra = compare([res(UNUSED, 'App.tsx', 3, fp)], [res(UNUSED, 'App.tsx', 3, fp), res(UNUSED, 'App.tsx', 3, fp)]);
    expect(extra.result).toBe('FAIL');
    expect(extra.new).toEqual([expect.objectContaining({ why: 'additional result with an existing fingerprint' })]);
    const fewer = compare(two, [two[0]]);
    expect(fewer.result).toBe('PASS');
    expect(fewer.resolved).toEqual([expect.objectContaining({ message: 'Unused variable b.' })]);
  });

  it('fails materially worsened security findings', () => {
    const accepted = { acceptances: [acceptance()] };
    const level = compare([storage('baseline')], [storage('release', { level: 'error' })], { acceptances: accepted });
    expect(level.result).toBe('FAIL');
    expect(level.worsened[0].why).toContain('level warning -> error');
    const message = compare([storage('baseline')], [storage('release', { message: 'This stores sensitive data returned by an access to latitude as clear text.\nThis stores sensitive data returned by an access to password as clear text.' })], { acceptances: accepted });
    expect(message.result).toBe('FAIL');
    expect(message.worsened[0].why).toContain('password');
    const source = compare([storage('baseline')], [storage('release', { more: [flow(['views/Map.tsx', 80], ['views/Map.tsx', 70])] })], { acceptances: accepted });
    expect(source.result).toBe('FAIL');
    expect(source.worsened[0].why).toContain('navigator.geolocation');
    const severity = compare([storage('baseline')], [storage('release')], {
      releaseSarif: { rules: RULES.map(r => (r.id === CLEAR ? { ...r, properties: { ...r.properties, 'security-severity': '9.0' } } : r)) },
      acceptances: accepted,
    });
    expect(severity.result).toBe('FAIL');
    expect(severity.worsened[0].why).toContain('security-severity 7.5 -> 9');
    expect(severity.accepted).toEqual([]);
  });

  it('fails closed when a data-flow source line cannot be read', () => {
    const r = compare([storage('baseline')], [storage('release')], { readLine: () => null });
    expect(r.result).toBe('FAIL');
    expect(r.ambiguous[0].why).toBe('data-flow source context could not be read');
  });

  it('blocks an unchanged high-severity security finding in changed code until it has an approved acceptance', () => {
    const r = compare([storage('baseline')], [storage('release')]);
    expect(r.result).toBe('BLOCKED');
    expect(r.unchanged).toHaveLength(1);
    expect(r.needsAcceptance).toEqual([expect.objectContaining({ rule: CLEAR, fingerprint: 'aaaaaaaa11112222:1', severity: 7.5, flowFiles: ['views/Map.tsx'] })]);
    const ok = compare([storage('baseline')], [storage('release')], { acceptances: { acceptances: [acceptance()] } });
    expect(ok.result).toBe('PASS');
    expect(ok.accepted).toEqual([expect.objectContaining({ acceptance: 'RA-1', expiresAt: '2026-12-15T00:00:00Z' })]);
    expect(ok.needsAcceptance).toEqual([]);
  });

  it('requires acceptance only for high or critical findings the release touches', () => {
    expect(compare([storage('baseline')], [storage('release')], { changed: ['App.tsx'] }).result).toBe('PASS');
    const medium = res(XSS, 'views/Map.tsx', 70, '4444444400000001:1');
    expect(compare([medium], [medium]).result).toBe('PASS');
    expect(HIGH_SECURITY_SEVERITY).toBe(7);
    // Sink in an untouched file, data flow through a changed file: still required.
    const through = side => res(CLEAR, 'utils/store.ts', 5, '5555555500000001:1', { flows: [flow(['views/Map.tsx', side === 'release' ? 30 : 10], ['utils/store.ts', 5])] });
    const lines = (side, file, line) => (file === 'utils/store.ts' ? 'x' : readLine(side, file, line));
    expect(compare([through('baseline')], [through('release')], { readLine: lines }).result).toBe('BLOCKED');
  });

  it('applies an acceptance only to its exact finding, release identity and validity window', () => {
    const run = (a, now) => compare([storage('baseline')], [storage('release')], { acceptances: { acceptances: [a] }, now });
    expect(run(acceptance(), Date.parse('2026-12-15T00:00:00Z')).result).toBe('BLOCKED');
    expect(run(acceptance(), Date.parse('2026-11-30T00:00:00Z')).result).toBe('BLOCKED');
    expect(run(acceptance({ releaseSha: 'c'.repeat(40) })).result).toBe('BLOCKED');
    expect(run(acceptance({ releaseTree: T2 })).result).toBe('BLOCKED');
    expect(run(acceptance({ baselineSha: 'c'.repeat(40) })).result).toBe('BLOCKED');
    expect(run(acceptance({ primaryLocationLineHash: 'aaaaaaaa11112222:2' })).result).toBe('BLOCKED');
    expect(run(acceptance({ language: 'actions' })).result).toBe('BLOCKED');
    expect(run(acceptance({ securitySeverity: 5 })).result).toBe('BLOCKED');
    expect(run(acceptance({ path: 'views/Other.tsx' })).result).toBe('BLOCKED');
    expect(run(acceptance()).needsAcceptance).toEqual([]);
    expect(run(acceptance(), Date.parse('2026-12-20T00:00:00Z')).needsAcceptance[0].notes).toEqual(['RA-1: expired 2026-12-15T00:00:00Z']);
  });

  it('never lets an acceptance cover a new, changed or ambiguous security finding', () => {
    const accepted = { acceptances: [acceptance()] };
    expect(compare([], [storage('release')], { acceptances: accepted }).result).toBe('FAIL');
    expect(compare([storage('baseline')], [storage('release', { fp: 'ffffffff99999999:1' })], { acceptances: accepted }).result).toBe('FAIL');
    expect(compare([storage('baseline')], [storage('release'), storage('release')], { acceptances: accepted }).result).toBe('FAIL');
  });

  it('fails closed on a malformed acceptance record', () => {
    const bad = a => compare([storage('baseline')], [storage('release')], { acceptances: { acceptances: [acceptance(a)] } });
    expect(bad({ expiresAt: '2027-01-15T00:00:00Z' }).errors).toEqual([`acceptance RA-1: lifetime exceeds ${MAX_ACCEPTANCE_DAYS} days`]);
    expect(bad({ approvedBy: '' }).result).toBe('FAIL');
    expect(bad({ releaseSha: 'abc' }).result).toBe('FAIL');
    expect(bad({ expiresAt: '2026-12-15' }).result).toBe('FAIL');
    expect(bad({ primaryLocationLineHash: 'nope' }).result).toBe('FAIL');
    expect(compare([], [], { acceptances: { acceptances: [acceptance(), acceptance()] } }).errors).toContain('acceptance RA-1: duplicate id');
    expect(compare([], [], { acceptances: {} }).result).toBe('FAIL');
  });

  it('fails closed on missing, invalid or inconsistent SARIF', () => {
    const one = [res(UNUSED, 'App.tsx', 3, '1111111100000001:1')];
    const failsWith = (opts, text) => {
      const r = compare(one, one, opts);
      expect(r.result).toBe('FAIL');
      expect(r.errors.join('\n')).toContain(text);
    };
    failsWith({ releaseDocs: [] }, 'release: no SARIF output');
    failsWith({ baselineDocs: [{ error: 'upload.sarif is not valid JSON' }] }, 'not valid JSON');
    failsWith({ releaseDocs: [sarif(one), sarif(one)] }, 'expected exactly one SARIF file');
    failsWith({ releaseDocs: [{ version: '2.0.0', runs: [] }] }, 'not a SARIF 2.1.0 document');
    failsWith({ releaseSarif: { exec: false } }, 'unsuccessful execution');
    failsWith({ releaseSarif: { version: '2.27.7' } }, 'CodeQL versions differ');
    failsWith({ releaseSarif: { rules: RULES.filter(r => r.id !== UNUSED) } }, 'no rule metadata');
    failsWith({ baselineSarif: { rules: [...RULES, { id: 'js/extra', properties: {} }] } }, 'same query set');
    failsWith({ releaseSarif: { category: '/language:actions/' } }, 'categories differ');
    failsWith({ releaseSarif: { rules: [] } }, 'no rule metadata');
    failsWith({ identity: { releaseTree: null } }, 'identity releaseTree is missing');
    const withoutFingerprint = { ...one[0], partialFingerprints: {} };
    expect(compare(one, [withoutFingerprint]).errors).toEqual(['release: js/unused-local-variable at App.tsx:3 has no primaryLocationLineHash fingerprint']);
    const absolute = res(UNUSED, '/home/runner/work/App.tsx', 3, '1111111100000001:1');
    expect(compare(one, [absolute]).errors[0]).toContain('no usable repository-relative primary location');
    const scan = sarif(one); scan.runs[0].tool.driver.name = 'Semgrep';
    failsWith({ releaseDocs: [scan] }, 'not CodeQL');
  });
});

describe('outcome parsing', () => {
  const full = codes => EXPECTED_CHECKS.map(c => `${c}\t${codes?.[c] ?? 0}`).join('\n') + '\n';
  it('accepts exactly the expected checks', () => {
    expect(parseOutcomes(full()).errors).toEqual([]);
  });
  it('rejects missing, unexpected, duplicate and malformed outcomes', () => {
    expect(parseOutcomes(full().replace('typecheck\t0\n', '')).errors).toContain('missing check typecheck');
    expect(parseOutcomes(full() + 'deploy\t0\n').errors).toContain('unexpected check deploy');
    expect(parseOutcomes(full() + 'typecheck\t0\n').errors).toContain('duplicate check typecheck');
    expect(parseOutcomes(full().replace('e2e\t0', 'e2e\tsuccess')).errors.join()).toMatch(/malformed/);
    expect(parseOutcomes(full().replace('e2e\t0', 'e2e\t2')).errors.join()).toMatch(/malformed/);
    expect(parseOutcomes('').errors.length).toBe(EXPECTED_CHECKS.length);
  });
});

const MANIFEST = `${'a'.repeat(64)}  ./assets/index-abc.js\n${'b'.repeat(64)}  ./index.html\n`;

describe('disposition is fail-closed', () => {
  const vitestOk = { numTotalTests: 10, numFailedTests: 0, success: true, testResults: [] };
  const subject = (head, tree, codes = {}, failed = []) => ({
    head, tree, errors: [],
    outcomes: Object.fromEntries(EXPECTED_CHECKS.map(c => [c, codes[c] ?? 0])),
    vitest: failed.length ? { numTotalTests: 10, numFailedTests: failed.length, success: false } : vitestOk,
    failedTests: failed,
    manifest: (codes['production-build'] ?? 0) === 0 ? MANIFEST : null,
  });
  const good = () => ({
    auth: { ok: true, releaseSha: B, releaseTree: T1, baselineSha: A, baselineTree: T2 },
    provenance: { ok: true },
    branchUnchanged: true,
    release: subject(B, T1),
    baseline: subject(A, T2),
    gitleaks: { code: 0 },
    codeql: { 'javascript-typescript': { code: 0 }, actions: { code: 0 } },
  });

  it('passes only with complete evidence for both subjects and every check green', () => {
    expect(disposition(good())).toEqual({ result: 'PASS', reasons: [] });
  });

  it('blocks (never passes) when a CodeQL comparison needs a risk acceptance, and still fails real failures', () => {
    const needs = { 'javascript-typescript': { code: 2 }, actions: { code: 0 } };
    expect(disposition({ ...good(), codeql: needs })).toEqual({
      result: 'BLOCKED',
      reasons: ['CodeQL javascript-typescript: unchanged high-severity security finding(s) in changed code need an approved risk acceptance'],
    });
    expect(disposition({ ...good(), codeql: needs, gitleaks: { code: 1 } }).result).toBe('FAIL');
    expect(disposition({ ...good(), codeql: { 'javascript-typescript': { code: 2 }, actions: { code: 1 } } }).result).toBe('FAIL');
    expect(disposition({ ...good(), codeql: { 'javascript-typescript': { code: 3 }, actions: { code: 0 } } }).result).toBe('FAIL');
  });

  it('never passes without the baseline', () => {
    const d = disposition({ ...good(), baseline: null });
    expect(d.result).toBe('FAIL');
    expect(d.reasons).toContain('baseline evidence is missing');
  });

  it('fails on identity, provenance, branch, secret-scan or CodeQL gaps', () => {
    expect(disposition({ ...good(), release: { ...subject(B, T1), head: A } }).result).toBe('FAIL');
    expect(disposition({ ...good(), baseline: { ...subject(A, T2), tree: T1 } }).result).toBe('FAIL');
    expect(disposition({ ...good(), auth: null }).result).toBe('FAIL');
    expect(disposition({ ...good(), provenance: null }).result).toBe('FAIL');
    expect(disposition({ ...good(), branchUnchanged: false }).result).toBe('FAIL');
    expect(disposition({ ...good(), gitleaks: { error: 'missing' } }).result).toBe('FAIL');
    expect(disposition({ ...good(), gitleaks: { code: 1 } }).result).toBe('FAIL');
    expect(disposition({ ...good(), codeql: { 'javascript-typescript': { code: 0 } } }).result).toBe('FAIL');
  });

  it('fails when a subject reports evidence errors (incomplete or unknown outcomes)', () => {
    expect(disposition({ ...good(), release: { ...subject(B, T1), errors: ['missing check e2e'] } }).result).toBe('FAIL');
    expect(disposition({ ...good(), baseline: { ...subject(A, T2), errors: ['unexpected check deploy'] } }).result).toBe('FAIL');
  });

  it('fails when unit tests "pass" without a real report, for the release AND the baseline', () => {
    for (const side of ['release', 'baseline']) {
      const s = side === 'release' ? subject(B, T1) : subject(A, T2);
      const bad = [
        { vitest: null },
        { vitest: { numTotalTests: 0, numFailedTests: 0 } },
        { vitest: { numTotalTests: 10, numFailedTests: 1 } },
        { vitest: { numTotalTests: 10, numFailedTests: 0, success: false } },
        { failedTests: ['x > y'] },
      ];
      for (const patch of bad) {
        const d = disposition({ ...good(), [side]: { ...s, ...patch } });
        expect(d.result, `${side} ${JSON.stringify(patch)}`).toBe('FAIL');
        expect(d.reasons.some(r => r.startsWith(`${side}:`))).toBe(true);
      }
    }
  });

  it('fails when a recorded unit-test failure is contradicted by a clean report', () => {
    const contradicted = { ...subject(A, T2, { 'unit-tests': 1 }), vitest: { numTotalTests: 10, numFailedTests: 0, success: true }, failedTests: [] };
    const d = disposition({ ...good(), release: subject(B, T1, { 'unit-tests': 1 }, ['a > x']), baseline: contradicted });
    expect(d.result).toBe('FAIL');
    expect(d.reasons.join()).toContain('baseline: unit-tests failed but vitest.json reports a clean run');
  });

  it('fails when a successful build has no usable manifest, for the release AND the baseline', () => {
    for (const side of ['release', 'baseline']) {
      const s = side === 'release' ? subject(B, T1) : subject(A, T2);
      for (const [label, manifest] of [
        ['missing', null],
        ['empty', ''],
        ['blank lines', '\n\n'],
        ['malformed hash', `${'z'.repeat(64)}  ./index.html\n`],
        ['short hash', `abc  ./index.html\n`],
        ['no path', `${'a'.repeat(64)}\n`],
        ['no index.html', `${'a'.repeat(64)}  ./assets/x.js\n`],
        ['duplicate path', `${'a'.repeat(64)}  ./index.html\n${'b'.repeat(64)}  ./index.html\n`],
      ]) {
        const d = disposition({ ...good(), [side]: { ...s, manifest } });
        expect(d.result, `${side} ${label}`).toBe('FAIL');
        expect(d.reasons.join(), `${side} ${label}`).toMatch(new RegExp(`${side}: dist-manifest`));
      }
    }
  });

  it('does not require a manifest when the build genuinely failed, and keeps the comparison policy', () => {
    const noBuild = (h, t) => subject(h, t, { 'production-build': 1 });
    expect(noBuild(B, T1).manifest).toBeNull();
    expect(disposition({ ...good(), release: noBuild(B, T1), baseline: noBuild(A, T2) }).result).toBe('BLOCKED');
    const releaseOnly = disposition({ ...good(), release: noBuild(B, T1) });
    expect(releaseOnly.result).toBe('FAIL');
    expect(releaseOnly.reasons.join()).toContain('production-build failed on the release only');
  });

  it('blocks shared failures, fails new ones and fails uncomparable unit-test failures', () => {
    const shared = ['a > x'];
    expect(disposition({ ...good(), release: subject(B, T1, { 'unit-tests': 1 }, shared), baseline: subject(A, T2, { 'unit-tests': 1 }, shared) }).result).toBe('BLOCKED');
    expect(disposition({ ...good(), release: subject(B, T1, { e2e: 1 }), baseline: subject(A, T2, { e2e: 1 }) }).result).toBe('BLOCKED');
    const fresh = disposition({ ...good(), release: subject(B, T1, { 'unit-tests': 1 }, ['a > x', 'b > new']), baseline: subject(A, T2, { 'unit-tests': 1 }, shared) });
    expect(fresh.result).toBe('FAIL');
    expect(fresh.reasons.join()).toContain('b > new');
    expect(disposition({ ...good(), release: subject(B, T1, { 'unit-tests': 1 }), baseline: subject(A, T2) }).result).toBe('FAIL');
    expect(disposition({ ...good(), release: subject(B, T1, { e2e: 1 }) }).result).toBe('FAIL');
  });

  it('names failing tests relative to the repository', () => {
    expect(failedTests({ testResults: [
      { name: '/home/runner/work/ParQueen/ParQueen/functions/a.test.js', status: 'failed', assertionResults: [{ status: 'failed', ancestorTitles: ['S'], title: 't' }] },
      { name: 'C:\\w\\utils\\b.test.ts', status: 'failed', assertionResults: [] },
    ] })).toEqual(['functions/a.test.js > S > t', 'utils/b.test.ts [suite]']);
  });
});

describe('partial artifact downloads', () => {
  const lay = (dir, files) => {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      writeFileSync(path.join(dir, p), text);
    }
  };
  const outcomes = EXPECTED_CHECKS.map(c => `${c}\t0`).join('\n') + '\n';
  const vitest = JSON.stringify({ numTotalTests: 5, numFailedTests: 0, success: true, testResults: [] });
  const complete = {
    'authorize/authorize.json': JSON.stringify({ ok: true, releaseSha: B, releaseTree: T1, baselineSha: A, baselineTree: T2 }),
    'authorize/provenance.json': JSON.stringify({ ok: true }),
    'verify-release/head.txt': `${B}\n`, 'verify-release/tree.txt': `${T1}\n`, 'verify-release/outcomes.tsv': outcomes, 'verify-release/vitest.json': vitest,
    'verify-release/dist-manifest.sha256': MANIFEST,
    'verify-baseline/head.txt': `${A}\n`, 'verify-baseline/tree.txt': `${T2}\n`, 'verify-baseline/outcomes.tsv': outcomes, 'verify-baseline/vitest.json': vitest,
    'verify-baseline/dist-manifest.sha256': MANIFEST,
    'gitleaks/exit.txt': '0\n', 'codeql-javascript-typescript/exit.txt': '0\n', 'codeql-actions/exit.txt': '0\n',
  };
  const decide = (omit, replace = {}) => {
    const dir = mkdtempSync(path.join(root, 'ev-'));
    lay(dir, { ...Object.fromEntries(Object.entries(complete).filter(([p]) => !omit.some(o => p.startsWith(o)))), ...replace });
    return disposition(collectEvidence(dir, { BRANCH_UNCHANGED: 'true' }));
  };

  it('fails when only the baseline vitest.json is missing from otherwise passing evidence', () => {
    const d = decide(['verify-baseline/vitest.json']);
    expect(d.result).toBe('FAIL');
    expect(d.reasons).toContain('baseline: unit-tests passed without a valid vitest.json');
  });

  it('fails on a malformed baseline vitest.json', () => {
    expect(decide([], { 'verify-baseline/vitest.json': '{not json' }).result).toBe('FAIL');
  });

  it.each([
    ['missing release manifest', ['verify-release/dist-manifest.sha256'], {}, /release: dist-manifest.sha256 is missing/],
    ['empty release manifest', [], { 'verify-release/dist-manifest.sha256': '' }, /release: dist-manifest.sha256 is empty/],
    ['malformed release manifest', [], { 'verify-release/dist-manifest.sha256': 'not a manifest\n' }, /release: dist-manifest.sha256 has 1 malformed/],
    ['missing baseline manifest after a successful baseline build', ['verify-baseline/dist-manifest.sha256'], {}, /baseline: dist-manifest.sha256 is missing/],
  ])('fails on %s', (_label, omit, replace, reason) => {
    const d = decide(omit, replace);
    expect(d.result).toBe('FAIL');
    expect(d.reasons.join('\n')).toMatch(reason);
  });

  it('records no manifest digest unless the manifest is present and well-formed', () => {
    const dir = mkdtempSync(path.join(root, 'rep-'));
    lay(dir, { ...complete, 'verify-release/dist-manifest.sha256': '' });
    const out = mkdtempSync(path.join(root, 'rep-out-'));
    const r = spawnSync(process.execPath, [SCRIPT, 'report'], { encoding: 'utf8', env: childEnv({ EVIDENCE_DIR: dir, OUT_DIR: out, BRANCH_UNCHANGED: 'true' }) });
    expect(r.status).toBe(1);
    const ev = JSON.parse(readFileSync(path.join(out, 'evidence.json'), 'utf8'));
    expect(ev.disposition).toBe('FAIL');
    expect(ev.ciBuildManifestSha256).toBeNull();
  });

  it('passes with every artifact present', () => {
    expect(decide([]).result).toBe('PASS');
  });

  it('records the CodeQL comparison and blocks on a comparison that needs acceptance', () => {
    const comparison = JSON.stringify({ result: 'BLOCKED', counts: { new: 0, needsAcceptance: 1 } });
    const dir = mkdtempSync(path.join(root, 'ev-'));
    lay(dir, { ...complete, 'codeql-javascript-typescript/exit.txt': '2\n', 'codeql-javascript-typescript/comparison.json': comparison });
    const collected = collectEvidence(dir, { BRANCH_UNCHANGED: 'true' });
    expect(collected.codeqlComparison['javascript-typescript']).toEqual(JSON.parse(comparison));
    expect(collected.codeqlComparison.actions).toBeNull();
    expect(disposition(collected).result).toBe('BLOCKED');
  });

  it.each([
    ['verify-baseline/'], ['verify-release/'], ['verify-release/head.txt'], ['verify-baseline/tree.txt'],
    ['verify-release/outcomes.tsv'], ['verify-release/vitest.json'], ['authorize/authorize.json'], ['authorize/provenance.json'],
    ['gitleaks/'], ['codeql-actions/'], ['codeql-javascript-typescript/'],
  ])('fails when %s did not download', omit => {
    expect(decide([omit]).result).toBe('FAIL');
  });

  it('fails when the branch re-check did not succeed', () => {
    const dir = mkdtempSync(path.join(root, 'ev-'));
    lay(dir, complete);
    expect(disposition(collectEvidence(dir, { BRANCH_UNCHANGED: 'false' })).result).toBe('FAIL');
  });

  it('reports subject evidence errors precisely', () => {
    const dir = mkdtempSync(path.join(root, 'subj-'));
    lay(dir, { 'head.txt': 'nope', 'outcomes.tsv': 'e2e\t0\n' });
    const s = subjectEvidence(dir);
    expect(s.errors).toEqual(expect.arrayContaining(['head.txt is missing or malformed', 'tree.txt is missing or malformed', 'missing check typecheck']));
  });
});

// ── Real git: authorization and the historical-verifier transition ─────────────────────────────
const gitEnv = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const run = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...gitEnv } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const childEnv = extra => ({ ...process.env, GITHUB_ACTIONS: '', GITHUB_OUTPUT: '', GITHUB_EVENT_NAME: '', PARQUEEN_PROVENANCE_SIGNING_KEY: '', ...extra });

function makeRepo(name) {
  const dir = path.join(root, name);
  const origin = `${dir}.git`;
  run(['init', '-q', '--bare', origin], root);
  run(['init', '-q', '-b', 'main', dir], root);
  run(['config', 'core.autocrlf', 'false'], dir);
  run(['remote', 'add', 'origin', origin], dir);
  const write = (file, text) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), text); };
  const commit = msg => { run(['add', '-A'], dir); run(['commit', '-q', '-m', msg], dir); return run(['rev-parse', 'HEAD'], dir); };
  return { dir, write, commit };
}

describe('authorize against real git repositories', () => {
  const repo = makeRepo('auth');
  repo.write('App.tsx', 'base\n');
  repo.write('firebase.json', JSON.stringify({ hosting: { public: 'dist', headers: [] } }));
  const baseline = repo.commit('base');
  repo.write('App.tsx', 'feature\n');
  repo.write('firebase.json', JSON.stringify({ hosting: { public: 'dist', headers: [{ source: '/theme-boot.js' }] } }));
  const release = repo.commit('feature');
  run(['checkout', '-q', '-b', 'scope-bad'], repo.dir);
  repo.write('functions/index.js', 'x\n');
  const bad = repo.commit('backend');
  run(['push', '-q', 'origin', `${release}:refs/heads/release/good`, `${bad}:refs/heads/release/bad`, `${baseline}:refs/heads/main`], repo.dir);
  const allowlist = path.join(root, 'auth-baselines.json');
  writeFileSync(allowlist, JSON.stringify({ baselines: [{ sha: baseline }] }));

  const authorize = (releaseSha, branch) => {
    const out = mkdtempSync(path.join(root, 'out-'));
    const r = spawnSync(process.execPath, [SCRIPT, 'authorize'], {
      cwd: repo.dir, encoding: 'utf8',
      env: childEnv({ RELEASE_SHA: releaseSha, RELEASE_BRANCH: branch, BASELINE_SHA: baseline, OUT_DIR: out, PARQUEEN_RELEASE_BASELINES: allowlist }),
    });
    return { code: r.status, text: r.stdout + r.stderr, record: JSON.parse(readFileSync(path.join(out, 'authorize.json'), 'utf8')) };
  };

  it('authorizes the exact branch head and records commit, tree and inventory', () => {
    const r = authorize(release, 'release/good');
    expect(r.code).toBe(0);
    expect(r.record).toMatchObject({ ok: true, releaseSha: release, baselineSha: baseline, changedFiles: 2, violations: [] });
    expect(r.record.releaseTree).toBe(run(['rev-parse', `${release}^{tree}`], repo.dir));
  });

  it('fails closed when the branch points elsewhere, is missing, or the release leaves scope', () => {
    expect(authorize(release, 'release/bad').text).toMatch(/points to .* not the authorized/);
    expect(authorize(release, 'release/missing').text).toMatch(/not on origin/);
    const scoped = authorize(bad, 'release/bad');
    expect(scoped.code).toBe(1);
    expect(scoped.record.violations).toEqual([{ path: 'functions/index.js', why: 'Cloud Functions source or dependencies' }]);
  });

  it('fails closed when the baseline is not an ancestor', () => {
    run(['checkout', '-q', '--orphan', 'other'], repo.dir);
    repo.write('App.tsx', 'unrelated\n');
    const unrelated = repo.commit('unrelated');
    run(['push', '-q', 'origin', `${unrelated}:refs/heads/release/unrelated`], repo.dir);
    expect(authorize(unrelated, 'release/unrelated').text).toMatch(/not an ancestor/);
  });
});

describe('historical verifier binding (transition)', () => {
  // The baseline carries an OLDER guard: today's guard without the exact-SHA workflow policy entry.
  const current = Object.fromEntries(VERIFIER_FILES.map(f => [f, readFileSync(path.join(HERE, path.basename(f)))]));
  const olderGuard = Buffer.from(current['scripts/ci/provenance-change-guard.mjs'].toString('utf8')
    .split(/\r?\n/).filter(l => !l.includes("'.github/workflows/release-exact-sha-verify.yml'") && !l.includes('Defines exact-SHA release evidence')).join('\n'));
  const repo = makeRepo('hist');
  repo.write('App.tsx', 'base\n');
  repo.write('scripts/ci/provenance-change-guard.mjs', olderGuard);
  repo.write('scripts/ci/provenance-evidence.mjs', current['scripts/ci/provenance-evidence.mjs']);
  repo.write('scripts/ci/provenance-trust-anchor.json', current['scripts/ci/provenance-trust-anchor.json']);
  const baseline = repo.commit('baseline with older verifier');
  repo.write('App.tsx', 'feature\n');
  const clean = repo.commit('client change');
  repo.write('.github/workflows/release-exact-sha-verify.yml', 'name: x\n');
  const policy = repo.commit('touches the exact-SHA workflow');
  run(['checkout', '-q', '-b', 'backend', clean], repo.dir);
  repo.write('functions/x.js', 'x\n');
  const backend = repo.commit('backend');

  const record = overrides => ({
    sha: baseline,
    verifier: {
      historical: Object.fromEntries(VERIFIER_FILES.map(f => [f, {
        blob: run(['rev-parse', `${baseline}:${f}`], repo.dir),
        sha256: sha(f.endsWith('change-guard.mjs') ? olderGuard : current[f]),
      }])),
      currentPolicy: Object.fromEntries(VERIFIER_FILES.map(f => [f, { sha256: sha(current[f]) }])),
      ...overrides,
    },
  });
  const provenance = (releaseSha, rec) => {
    const file = path.join(mkdtempSync(path.join(root, 'rec-')), 'baselines.json');
    writeFileSync(file, JSON.stringify({ baselines: [rec] }));
    const out = mkdtempSync(path.join(root, 'prov-'));
    const r = spawnSync(process.execPath, [SCRIPT, 'provenance'], {
      cwd: repo.dir, encoding: 'utf8',
      env: childEnv({ RELEASE_SHA: releaseSha, BASELINE_SHA: baseline, OUT_DIR: out, PARQUEEN_RELEASE_BASELINES: file }),
    });
    const result = existsSync(path.join(out, 'provenance.json')) ? JSON.parse(readFileSync(path.join(out, 'provenance.json'), 'utf8')) : null;
    return { code: r.status, text: r.stdout + r.stderr, result };
  };

  it('passes when the reviewed historical verifier and the current policy both clear the diff', () => {
    const r = provenance(clean, record());
    expect(r.text).toContain('PROVENANCE_PASS');
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({ ok: true, historicalVerifier: { pass: true }, currentPolicy: { pass: true, notClear: [] } });
  });

  it('rejects a baseline verifier that is not the reviewed version', () => {
    const rec = record();
    rec.verifier.historical['scripts/ci/provenance-change-guard.mjs'].sha256 = 'f'.repeat(64);
    expect(provenance(clean, rec).text).toMatch(/not the reviewed historical verifier/);
    const rec2 = record();
    rec2.verifier.historical['scripts/ci/provenance-evidence.mjs'].blob = 'e'.repeat(40);
    expect(provenance(clean, rec2).code).toBe(1);
  });

  it('rejects a current policy that changed since review', () => {
    const rec = record();
    rec.verifier.currentPolicy['scripts/ci/provenance-change-guard.mjs'].sha256 = '0'.repeat(64);
    expect(provenance(clean, rec).text).toMatch(/not the reviewed trusted policy/);
  });

  it('fails closed when the current policy is stricter than the historical verifier', () => {
    const r = provenance(policy, record());
    expect(r.code).toBe(1);
    expect(r.result.historicalVerifier.pass).toBe(true);
    expect(r.result.currentPolicy.notClear).toEqual([{ file: '.github/workflows/release-exact-sha-verify.yml', decision: 'critical' }]);
  });

  it('fails closed on a provenance-critical path, with no founder-evidence route', () => {
    const r = provenance(backend, record());
    expect(r.code).toBe(1);
    expect(r.result.historicalVerifier.pass).toBe(false);
    expect(r.result.currentPolicy.notClear.map(c => c.file)).toEqual(['functions/x.js']);
  });

  it('rejects a record without a reviewed verifier binding', () => {
    expect(checkVerifierRecord({ sha: baseline }, () => null, () => null).length).toBe(VERIFIER_FILES.length);
  });
});

describe('codeql-compare command against real git commits', () => {
  const repo = makeRepo('codeql');
  const body = pad => `${'// filler\n'.repeat(pad)}const { longitude, latitude } = position.coords;\n${'// more\n'.repeat(39)}localStorage.setItem(KEY, JSON.stringify(spot));\n`;
  repo.write('views/Map.tsx', body(9));
  const baseline = repo.commit('baseline');
  repo.write('views/Map.tsx', body(29));
  const release = repo.commit('release moves the code down 20 lines');
  const releaseTree = run(['rev-parse', `${release}^{tree}`], repo.dir);
  // Source line 10/30, sink line 50/70, as in the fixtures above.
  const finding = side => storage(side);

  const invoke = ({ subjects = {}, docs = {}, accept = [], auth = {}, env = {} } = {}) => {
    const dir = mkdtempSync(path.join(root, 'cmp-'));
    const write = (p, text) => { mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); writeFileSync(path.join(dir, p), text); };
    for (const side of ['baseline', 'release']) {
      if (docs[side] !== null) write(`sarif-${side}/upload.sarif`, JSON.stringify(docs[side] ?? sarif([finding(side)])));
      write(`sarif-${side}/subject.txt`, `${subjects[side] ?? (side === 'release' ? release : baseline)}\n`);
    }
    write('authorize/authorize.json', JSON.stringify({ ok: true, releaseSha: release, releaseTree, baselineSha: baseline, ...auth }));
    write('authorize/changed-files.txt', 'views/Map.tsx\n');
    write('acceptances.json', JSON.stringify({ acceptances: accept }));
    const r = spawnSync(process.execPath, [SCRIPT, 'codeql-compare'], {
      cwd: repo.dir, encoding: 'utf8',
      env: childEnv({
        LANGUAGE: 'javascript-typescript', RELEASE_SHA: release, BASELINE_SHA: baseline,
        RELEASE_SARIF_DIR: path.join(dir, 'sarif-release'), BASELINE_SARIF_DIR: path.join(dir, 'sarif-baseline'),
        AUTHORIZE_JSON: path.join(dir, 'authorize/authorize.json'), CHANGED_FILES: path.join(dir, 'authorize/changed-files.txt'),
        OUT_DIR: path.join(dir, 'out'), PARQUEEN_RELEASE_RISK_ACCEPTANCES: path.join(dir, 'acceptances.json'), ...env,
      }),
    });
    const report = existsSync(path.join(dir, 'out/comparison.json')) ? JSON.parse(readFileSync(path.join(dir, 'out/comparison.json'), 'utf8')) : null;
    return { code: r.status, text: r.stdout + r.stderr, report };
  };
  const approved = () => [acceptance({ releaseSha: release, releaseTree, baselineSha: baseline, approvedAt: new Date(Date.now() - 3600e3).toISOString().replace(/\.\d+Z$/, 'Z'), expiresAt: new Date(Date.now() + 7 * 86400e3).toISOString().replace(/\.\d+Z$/, 'Z') })];

  it('reads data-flow source lines from both commits and blocks without an acceptance (exit 2)', () => {
    const r = invoke();
    expect(r.code).toBe(2);
    expect(r.report.result).toBe('BLOCKED');
    expect(r.report.needsAcceptance).toHaveLength(1);
    expect(r.report.identity).toEqual({ language: 'javascript-typescript', releaseSha: release, releaseTree, baselineSha: baseline });
    expect(r.text).toContain('CODEQL_COMPARE javascript-typescript: BLOCKED');
  });

  it('passes with an approved acceptance bound to the exact identity (exit 0)', () => {
    const r = invoke({ accept: approved() });
    expect(r.code).toBe(0);
    expect(r.report.accepted).toEqual([expect.objectContaining({ acceptance: 'RA-1' })]);
  });

  it('fails closed on a missing SARIF, an unbound SARIF, or bad authorization (exit 1)', () => {
    expect(invoke({ docs: { release: null } }).code).toBe(1);
    expect(invoke({ subjects: { baseline: release } }).report.errors[0]).toContain('baseline SARIF is not bound');
    expect(invoke({ auth: { ok: false } }).code).toBe(1);
    expect(invoke({ env: { RELEASE_SHA: baseline } }).report.errors).toContain('authorization identity does not match the dispatched identity');
    expect(invoke({ env: { PARQUEEN_RELEASE_RISK_ACCEPTANCES: path.join(root, 'nope.json') } }).code).toBe(1);
  });

  it('fails when a data-flow source line changed between the commits', () => {
    const moved = sarif([storage('release', { src: 31 })]);
    const r = invoke({ docs: { release: moved }, accept: approved() });
    expect(r.code).toBe(1);
    expect(r.report.worsened[0].why).toContain('new data-flow source');
  });
});
