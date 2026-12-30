// Functions deployment policy: Operations A and B as reviewed code.
//
// Plans, founder decisions and live inventories are checked against this file. None of them can
// widen it. It lives under scripts/ci/, so every change to it is provenance-critical.
//
// Operation A replaces sendMessage, and only sendMessage. Operation B replaces generateSmartReplies,
// and only after a verified Operation A. Both start from the contained revisions listed in DENIED.
// See docs/FUNCTIONS_SINGLE_DEPLOY.md.

import { readFileSync } from 'node:fs';

export const REPOSITORY = 'JuanCastroDev/ParQueen';
export const CANONICAL_GIT_URL = 'https://github.com/JuanCastroDev/ParQueen.git';
export const GITHUB_API = 'https://api.github.com';
export const MAIN_BRANCH = 'main';
export const PROJECT = Object.freeze({ id: 'parkqueen-46475363-ccf36', number: '768131391875' });
export const REGION = 'us-central1';
export const CODEBASE = 'default';
export const PLAN_DIR = 'scripts/ci/functions-deploy-plans/';
export const PLAN_SCHEMA = 'parqueen-functions-single-deploy-plan/v2';

// Production execution needs founder decisions that this repository cannot make for itself:
// FD-G1 deployment-decision and device-evidence signing, FD-G2 a cross-machine journal, FD-G3 a
// protected controller, FD-G4 deploy identity and audit, FD-G5 the legacy Stage A route. While this
// is false, `execute` in production refuses before it reads any authority or makes any request, the
// launcher (functions-deploy-launcher.mjs) refuses to be built, and the predeploy hook refuses every
// production session. Activation is a reviewed change to this flag and the hook's, made only after
// the founder decisions and a read-only dry run.
export const PRODUCTION_EXECUTION_ENABLED = false;
export const PRODUCTION_EXECUTION_BLOCKERS = Object.freeze([
  'FD-G1 (design approved): no deploy signing key is committed to the deploy trust anchor',
  'FD-G2 (design approved): the private journal store is not set up',
  'FD-G3 (design approved): the protected environment is not set up and the launcher is not reviewed',
  'FD-G4 (design approved): the federated deploy identity, bypass denial and audit alerting are not set up',
  'FD-G5 (design approved): the legacy Stage A route stays prohibited until it is retired after the first verified deployment',
]);
// Appended to the CLI arguments in simulation. The pinned Firebase CLI rejects unknown options
// before it reads any configuration ("unknown option"), so a simulation can never drive a real CLI.
export const SIMULATION_ONLY_ARG = '--parqueen-simulation-only';

// Switched-off features stay off. Each setting here turns one on, so no operation or stage runs while
// it is in the environment to be deployed, or set on the live function that reads it. Removing an
// entry is the activation decision: a reviewed change to this file, with its own founder authorization.
export const DISABLED_SETTINGS = Object.freeze([
  Object.freeze({ key: 'OPERATOR_DELETION_FOUNDER_UID', function: 'adminEraseAccount', feature: 'operator-assisted account erasure' }),
]);

// Revisions that must never serve again, identified by firebase-functions-hash label and by
// Cloud Run revision name. A label match under any revision name is denied too.
export const DENIED = Object.freeze({
  hashes: Object.freeze(['7bf241d51c34e498a7c3f104730cc102bce535e6', 'f19ec1102f899804093629e875c5b386f46d98ea']),
  revisions: Object.freeze(['sendmessage-00010-ney', 'generatesmartreplies-00015-qeb']),
});
// A label names an upload, not a function: these three recorded starts share one with a denied revision.
// Each is accepted only at exactly this revision with this label; a denied label anywhere else refuses.
export const DENIED_LABEL_SIBLINGS = Object.freeze([
  Object.freeze({ function: 'analyzeSign', hash: DENIED.hashes[1], revision: 'analyzesign-00015-yok' }),
  Object.freeze({ function: 'generateListingDescription', hash: DENIED.hashes[1], revision: 'generatelistingdescription-00015-law' }),
  Object.freeze({ function: 'exchangePhoneAuthSession', hash: DENIED.hashes[0], revision: 'exchangephoneauthsession-00001-guz' }),
]);

const sa = name => `${name}@${PROJECT.id}.iam.gserviceaccount.com`;

// What the pinned CLI (15.31.0) writes for an option the source leaves unset
// (gcp/cloudfunctionsv2.js, deploy/functions/prepare.js, backend.js). A deploy of a function whose
// live value differs would silently change it, so such a value refuses before any write.
export const CLI_DEFAULTS = Object.freeze({
  availableMemory: '256Mi',
  availableCpu: '1',
  maxInstanceRequestConcurrency: 80,
  timeoutSeconds: 60,
  minInstanceCount: 0,
  ingressSettings: 'ALLOW_ALL',
});

// Source text each operation's artifact must contain (LF-normalized functions/index.js), and text
// its handler must not contain. These are static checks; the behaviour itself is covered by the
// required tests and CI checks below.
const SOURCE = Object.freeze({
  A: Object.freeze({
    exportName: 'sendMessage',
    options: Object.freeze([
      "region: 'us-central1',",
      'enforceAppCheck: true,',
      'maxInstances: 20,',
      `serviceAccount: '${sa('parqueen-user')}',`,
    ]),
    optionsForbidden: Object.freeze(['secrets', 'enforceAppCheck: false']),
    handler: 'sendMessageHandler',
    handlerOrder: Object.freeze([
      "if (!request.auth) throw new HttpsError('unauthenticated'",
      'await assertProductAccess(request.auth.uid);',
      'const moderation = moderateMessageServer(trimmedText);',
      'db.runTransaction(async (tx) => {',
      'throwIfDeleting(await tx.get(db.doc(`accountLifecycle/${uid}`)));',
      'userRecordDenies(callerSnap.exists ? callerSnap.data() : null)',
      '!chatData.participants.includes(uid)',
    ]),
    handlerForbidden: Object.freeze(['gemini', 'generateContent']),
  }),
  B: Object.freeze({
    exportName: 'generateSmartReplies',
    options: Object.freeze([
      `{ enforceAppCheck: false, maxInstances: 20, serviceAccount: '${sa('parqueen-ai')}' }`,
    ]),
    optionsForbidden: Object.freeze(['secrets']),
    handler: null,
    handlerOrder: Object.freeze([
      'if (!request.auth) throw new HttpsError("unauthenticated"',
      'await assertProductAccess(request.auth.uid);',
      'return { replies: [] };',
    ]),
    handlerForbidden: Object.freeze(['request.data', 'gemini', 'generateContent', 'fetch(', 'GoogleGenerativeAI', 'console.', 'logger', 'secrets']),
  }),
});

// Shared safeguards both handlers rely on: the access, deletion-fence and moderation helpers must
// come from their reviewed modules, and those modules must be in the artifact.
export const REQUIRED_SOURCE_LINES = Object.freeze([
  "const { assertProductAccess, userRecordDenies, throwIfDeleting } = require('./productAccess');",
  "const { checkBannedWords, checkContactInfo, normalizeText, moderateMessageServer } = require('./moderation');",
]);
export const REQUIRED_SOURCE_FILES = Object.freeze(['functions/productAccess.js', 'functions/moderation.js']);

export const OPERATIONS = Object.freeze({
  A: Object.freeze({
    id: 'A',
    function: 'sendMessage',
    predecessor: null,
    requiresDeviceProof: true,
    // The target's state before A, and the only other denied state allowed to remain after A.
    start: Object.freeze({ hash: DENIED.hashes[0], revision: DENIED.revisions[0] }),
    pendingAfter: Object.freeze({ function: 'generateSmartReplies', hash: DENIED.hashes[1], revision: DENIED.revisions[1] }),
    // Fixed after-state runtime. Fields not listed must stay exactly as they were.
    runtime: Object.freeze({ serviceAccountEmail: sa('parqueen-user'), maxInstanceCount: 20, secrets: Object.freeze([]) }),
    declared: Object.freeze({ serviceAccount: sa('parqueen-user'), maxInstances: 20, secretKeys: Object.freeze([]) }),
    secretsRemovable: Object.freeze([]),
    source: SOURCE.A,
    requiredTests: Object.freeze([
      'functions/sendMessage.integration.test.js',
      'functions/sendMessageAppCheck.transport.test.js',
      'functions/sendMessageRestrictedAccount.integration.test.js',
      'functions/productAccess.integration.test.js',
    ]),
  }),
  B: Object.freeze({
    id: 'B',
    function: 'generateSmartReplies',
    predecessor: 'A',
    requiresDeviceProof: false,
    start: Object.freeze({ hash: DENIED.hashes[1], revision: DENIED.revisions[1] }),
    pendingAfter: null,
    runtime: Object.freeze({ serviceAccountEmail: sa('parqueen-ai'), maxInstanceCount: 20, secrets: Object.freeze([]) }),
    declared: Object.freeze({ serviceAccount: sa('parqueen-ai'), maxInstances: 20, secretKeys: Object.freeze([]) }),
    // The one permitted runtime change besides the revision: the Gemini binding may go away. The pinned
    // Functions SDK and CLI do not clear it when the source merely stops declaring it (firebase-tools
    // issue 11439), so it may also stay exactly as it was. SOURCE.B proves the handler does not use it.
    secretsRemovable: Object.freeze(['GEMINI_API_KEY']),
    source: SOURCE.B,
    requiredTests: Object.freeze([
      'functions/geminiCallableOutput.test.js',
      'functions/productAccess.integration.test.js',
    ]),
  }),
});

// Release stages R1..Rn: reviewed batches of named functions that follow Operation B, in order.
// Listed in functions-deploy-release.json. `function` is the exact comma-joined name list: it is what
// the plan names, the founder decision binds and the HOLD statement must quote.
const RELEASE_MANIFEST = JSON.parse(readFileSync(new URL('./functions-deploy-release.json', import.meta.url), 'utf8'));
export const RELEASE_STAGES = Object.freeze(Object.fromEntries(RELEASE_MANIFEST.stages.map((s, i) => [s.id, Object.freeze({
  id: s.id, release: true, title: s.title, predecessor: i === 0 ? 'B' : RELEASE_MANIFEST.stages[i - 1].id,
  requiresDeviceProof: false, requiredTests: Object.freeze([]),
  functions: Object.freeze(s.functions.map(f => Object.freeze(f))), function: s.functions.map(f => f.name).join(','),
})])));

export const releaseSpec = name => Object.values(RELEASE_STAGES).flatMap(s => s.functions).find(f => f.name === name) || null;
export const findOperation = id => (Object.hasOwn(OPERATIONS, id) ? OPERATIONS[id] : Object.hasOwn(RELEASE_STAGES, id) ? RELEASE_STAGES[id] : null);

export function operation(id) {
  const op = findOperation(id);
  if (!op) throw new Error(`unknown operation: ${String(id)}`);
  return op;
}

// Behaviour evidence: workflow runs bound by workflow file, event and exact head SHA, and the
// named steps that must have RUN and succeeded in them (a skipped step is not evidence). The source
// PR head is the reviewed head whose functions tree is deployed, byte-identical to main's; its PR
// gate run executed the Functions integration and isolated suites on exactly that tree. The plan
// PR head ran the guard suites. No path-filtered workflow is required: plan-only and guard-only
// commits must be able to meet these.
const GATE = '.github/workflows/pr-gate.yml'; const PROVENANCE = '.github/workflows/provenance-change-guard.yml';
export const REQUIRED_WORKFLOWS = Object.freeze({
  source: Object.freeze([
    Object.freeze({ path: GATE, event: 'pull_request', job: 'gate', steps: Object.freeze([
      'FUNCTIONS — Run Functions integration tests (Linux)', 'FUNCTIONS — Run isolated parking fence tests (Linux)', 'FUNCTIONS — Verify required test evidence',
      'DEPLOY GUARD — Functions deploy guard tests']) }),
    Object.freeze({ path: PROVENANCE, event: 'pull_request_target', job: 'private provenance required', steps: Object.freeze([]) }),
  ]),
  plan: Object.freeze([
    Object.freeze({ path: GATE, event: 'pull_request', job: 'gate', steps: Object.freeze(['DEPLOY SURFACE — pinned Firebase deploy configuration', 'DEPLOY GUARD — Functions deploy guard tests']) }),
    Object.freeze({ path: PROVENANCE, event: 'pull_request_target', job: 'private provenance required', steps: Object.freeze([]) }),
  ]),
});
// The active rules on main (GET /repos/{repo}/rules/branches/main, readable without admin): the
// two required checks from GitHub Actions, strict, plus no force-push and no deletion. Bypass actors
// are not visible through this endpoint; who can bypass is IAM (FD-G4).
export const MAIN_RULES = Object.freeze({
  requiredChecks: Object.freeze(['gate', 'private provenance required']), actionsIntegrationId: 15368,
  ruleTypes: Object.freeze(['required_status_checks', 'non_fast_forward', 'deletion']),
});

// The protected mirrors of founder evidence, refs/tags/provenance/<head>/<n>. A tag ruleset must block
// update and deletion. `**/*` matches every depth; a trailing `**` alone would match one level only.
export const MIRROR_RULES = Object.freeze({
  patterns: Object.freeze(['refs/tags/provenance/**/*', 'refs/tags/provenance/*/*', '~ALL']), ruleTypes: Object.freeze(['update', 'deletion']),
});

// The reviewed production fleet: every Cloud Function (all regions) and every Cloud Run service
// (all regions) the project may contain, by canonical name. A snapshot with any name missing or
// any extra name refuses. A legitimate fleet change is a reviewed PR that updates this file
// (`functions-single-deploy.mjs fleet` prints the observed baseline for that PR); the runner reads
// it from verified main, never from the plan or the adapter.
export const FLEET_PATH = 'scripts/ci/functions-deploy-fleet.json';
export const FLEET_SCHEMA = 'parqueen-functions-fleet-baseline/v1';

// Files whose blobs on authoritative main must equal the executing controller's own files.
export const CONTROLLER_FILES = Object.freeze([
  'scripts/ci/functions-single-deploy.mjs',
  'scripts/ci/functions-deploy-policy.mjs',
  'scripts/ci/functions-deploy-authority.mjs',
  'scripts/ci/functions-deploy-journal.mjs',
  'scripts/ci/functions-deploy-journal-remote.mjs',
  'scripts/ci/functions-deploy-journal-gcs.mjs',
  'scripts/ci/functions-deploy-credentials.mjs',
  'scripts/ci/functions-deploy-launcher.mjs',
  'scripts/ci/deploy-toolchain/package.json',
  'scripts/ci/deploy-toolchain/package-lock.json',
  'scripts/ci/functions-deploy-artifact.mjs',
  'scripts/ci/functions-deploy-live.mjs',
  'scripts/ci/functions-deploy-discover.cjs',
  'scripts/ci/functions-deploy-release.mjs',
  'scripts/ci/functions-deploy-release.json',
  'scripts/ci/functions-deploy-session-guard.mjs',
  'scripts/ci/provenance-evidence.mjs',
  'scripts/ci/provenance-change-guard.mjs',
  'scripts/ci/provenance-renewal.mjs',
  'scripts/ci/provenance-withdrawals.json',
  'scripts/ci/functions-deploy-evidence.mjs',
  'scripts/release-preflight/waitlist-deploy-guard.mjs',
]);
export const TRUST_ANCHOR_PATH = 'scripts/ci/provenance-trust-anchor.json';
// The deploy key's public half. Separate from the provenance anchor on purpose (FD-G1).
export const DEPLOY_ANCHOR_PATH = 'scripts/ci/functions-deploy-trust-anchor.json';

// The deploy workspace: exact blobs from verified main, nothing else. Functions dependencies are
// the only accounted-for addition, installed from the lockfile.
export const WORKSPACE_PATHS = Object.freeze([
  'firebase.json',
  '.firebaserc',
  'functions',
  'scripts/release-preflight/waitlist-deploy-guard.mjs',
  'scripts/ci/functions-deploy-session-guard.mjs',
  'scripts/ci/functions-deploy-artifact.mjs',
]);
export const DEPENDENCY_ROOT = 'functions/node_modules';
export const FUNCTIONS_SOURCE = 'functions';
// The pinned CLI starts the Functions SDK through node_modules/.bin/firebase-functions, which an install
// without bin links does not have. The guard writes that one file itself, beside functions/ (where the
// CLI looks next), so it is never uploaded and every installed file still belongs to a locked tarball.
export const SDK_SHIM = Object.freeze({ path: 'node_modules/.bin/firebase-functions',
  text: `#!/usr/bin/env node\nrequire('../../${FUNCTIONS_SOURCE}/node_modules/firebase-functions/lib/bin/firebase-functions.js');\n` });

// Toolchain pinned by content, not by version string. Updating any of them is a reviewed change.
export const TOOLCHAIN = Object.freeze({
  node: Object.freeze({ version: 'v22.23.3', sha256: '9c9245166b4a8e182e0b797da9c20136117ff24368eaff1fec8343a123c8db0e' }),
  // treeSha256: the founder machine's global install. lockedTreeSha256: `npm ci` of
  // scripts/ci/deploy-toolchain with a nested layout, which a clean runner reproduces.
  firebaseTools: Object.freeze({ version: '15.31.0', treeSha256: 'a59d361df530c2d1306a0a661513ee8064ace56b4d112479a89ec5d85a65fbf4',
    lockedTreeSha256: 'e9f8c31805862f0f40e26e49bf5d8a472602692f376b07135f2ce20501199d17' }),
  npm: Object.freeze({ version: '11.20.0', treeSha256: '647e79f0d69d1230d85ceca24566affc9a840cded3cc80532d139eb919853cda' }),
});

// Child processes get only these variables, plus PATH rebuilt from the verified Node directory
// and the system directories. Everything else (tokens, NODE_OPTIONS, proxies, API overrides,
// PARQUEEN_* including the signing-key variable) is dropped.
export const CHILD_ENV_ALLOWLIST = Object.freeze([
  'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'HOME',
  'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LANG', 'TZ',
]);
// Present in the runner's own environment, these would change which principal reads, which hosts
// it talks to, or what code Node loads, so the runner refuses to start. (Children never see them:
// their environment is rebuilt from the allowlist above.) PARQUEEN_PROVENANCE_SIGNING_KEY is not
// refused, because it is a persistent founder variable; the runner never reads it and strips it.
export const REFUSED_ENV_PATTERNS = Object.freeze([
  /^FIREBASE_/i, /^GOOGLE_/i, /^GCLOUD_/i, /^CLOUDSDK_/i, /^CLOUD_[A-Z_]*URL$/i, /_PROXY$/i,
  /^NODE_OPTIONS$/i, /^NODE_EXTRA_CA_CERTS$/i, /^NODE_TLS_REJECT_UNAUTHORIZED$/i, /^NODE_PATH$/i,
  /^XDG_CONFIG_HOME$/i, /^GH_HOST$/i, /^GITHUB_API_URL$/i, /^SSL_CERT_(FILE|DIR)$/i, /^PARQUEEN_FUNCTIONS_DEPLOY_SESSION$/i,
]);
// `hosted` allows one variable every GitHub-hosted runner sets itself, and only at its public value.
// `credentialsFile` allows the one variable the protected runner sets for its own reads, after its
// first check, and only while it names exactly that file.
export const ambientProblems = (env, { hosted = false, credentialsFile = null } = {}) => Object.keys(env || {})
  .filter(k => REFUSED_ENV_PATTERNS.some(p => p.test(k)) && !(hosted && k === 'GITHUB_API_URL' && env[k] === GITHUB_API)
    && !(hosted && credentialsFile && k === 'GOOGLE_APPLICATION_CREDENTIALS' && env[k] === credentialsFile)).sort();

// The private journal store (FD-G2): one bucket the deploy identity may only create and read in.
export const JOURNAL_STORE = Object.freeze({
  bucket: 'parqueen-46475363-ccf36-deploy-journal', journal: 'journal/', inbox: 'inbox/', reports: 'reports/',
});
// FD-G3: the only workflow and environment a protected run comes from.
export const DEPLOY_WORKFLOW = '.github/workflows/backend-deploy.yml';
export const DEPLOY_ENVIRONMENT = 'production-backend';
// These variables are a consistency check, not a boundary: anyone can set them. The boundary is the
// credential, which only the protected environment's OIDC token can obtain.
export function protectedEnvironmentProblems(env) {
  const want = {
    GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: REPOSITORY, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: `refs/heads/${MAIN_BRANCH}`,
    GITHUB_WORKFLOW_REF: `${REPOSITORY}/${DEPLOY_WORKFLOW}@refs/heads/${MAIN_BRANCH}`, RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Windows',
  };
  return Object.entries(want).filter(([k, v]) => env?.[k] !== v).map(([k, v]) => `${k} is not ${v}`);
}

// The run's colour. An execute is green only when the deployment was verified: `not-applied` is a safe
// end, but nothing was deployed. For reconcile it is a successful resolution.
export function exitCode(mode, status) {
  if (['inspect', 'status', 'fleet', 'revoke'].includes(mode)) return 0;
  const good = { execute: ['verified'], dispose: ['disposable', 'abandoned'] }[mode] || ['verified', 'not-applied', 'lock-cleared'];
  return good.includes(status) ? 0 : 1;
}

// Decision and proof freshness, by the trusted clock (GitHub's Date header).
export const LIMITS = Object.freeze({
  maxTransitions: 8,
  decisionLifetimeMs: 2 * 60 * 60 * 1000,
  deviceProofMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  clockSkewMs: 120 * 1000,
  launchTimeoutMs: 30 * 60 * 1000,
  settleReads: 12,
  settleIntervalMs: 10 * 1000,
  // S4-02: every deadline (decision, HOLD exception, device proof, both founder evidences) must hold
  // for at least this long after the final trusted-time read, and the predeploy gate refuses once
  // that budget is spent. Equal to the allowed clock skew, so a skewed local clock cannot stretch it.
  dispatchMarginMs: 120 * 1000,
  // Stage 5 (S4-02): GitHub's Date header has whole-second resolution, so the instant it names may be
  // up to this much earlier than the moment GitHub sampled it; dispatch time is charged from it.
  trustedDateResolutionMs: 1000,
  // Stage 5 (S4-02): elapsed time is measured on BOTH the monotonic and the wall clock from the start
  // of the dispatch phase; if they disagree by more than this the readings are untrustworthy.
  clockAgreementMs: 2000,
  // FD-G2: how long after an attempt last could have submitted anything before it may be abandoned.
  // Far beyond the launcher timeout and the workflow's job limit.
  dispositionQuietMs: 24 * 60 * 60 * 1000,
});

// The legacy Stage A handoff runner deploys from its own manifest. It must never be a route to
// A or B (FD-G5 decides whether to retire it).
export function legacyRouteProblems(manifest) {
  const names = Object.values(manifest?.stages || {}).flat();
  return Object.values(OPERATIONS).map(o => o.function).filter(f => names.includes(f))
    .map(f => `legacy Stage A manifest names ${f}`);
}
