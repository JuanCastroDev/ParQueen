// Functions deployment policy: Operations A and B as reviewed code.
//
// Plans, founder decisions and live inventories are checked against this file. None of them can
// widen it. It lives under scripts/ci/, so every change to it is provenance-critical.
//
// Operation A replaces sendMessage, and only sendMessage. Operation B replaces generateSmartReplies,
// and only after a verified Operation A. Both start from the contained revisions listed in DENIED.
// See docs/FUNCTIONS_SINGLE_DEPLOY.md.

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
// FD-G1 deployment-decision signing, FD-G2 a cross-machine journal, FD-G3 a protected
// controller, FD-G4 deploy identity and audit. Until a reviewed change flips this, `execute` in
// production refuses before it reads any authority or makes any request that could write.
export const PRODUCTION_EXECUTION_ENABLED = false;
export const PRODUCTION_EXECUTION_BLOCKERS = Object.freeze([
  'FD-G1: founder approval to sign deployment decisions and device proofs',
  'FD-G2: a cross-machine journal with conditional creation (or an approved single-controller policy)',
  'FD-G3: a protected execution environment for the controller',
  'FD-G4: a constrained deploy identity, bypass denial and audit reconciliation',
]);

// Revisions that must never serve again, identified by firebase-functions-hash label and by
// Cloud Run revision name. A label match under any revision name is denied too.
export const DENIED = Object.freeze({
  hashes: Object.freeze(['7bf241d51c34e498a7c3f104730cc102bce535e6', 'f19ec1102f899804093629e875c5b386f46d98ea']),
  revisions: Object.freeze(['sendmessage-00010-ney', 'generatesmartreplies-00015-qeb']),
});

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
    // The one permitted runtime change besides the revision: the Gemini binding goes away.
    secretsRemovable: Object.freeze(['GEMINI_API_KEY']),
    source: SOURCE.B,
    requiredTests: Object.freeze([
      'functions/geminiCallableOutput.test.js',
      'functions/productAccess.integration.test.js',
    ]),
  }),
});

export function operation(id) {
  const op = Object.hasOwn(OPERATIONS, id) ? OPERATIONS[id] : null;
  if (!op) throw new Error(`unknown operation: ${String(id)}`);
  return op;
}

// Behaviour evidence: required CI check runs. The source head is the reviewed PR head whose
// functions tree is deployed; the deploying main commit must pass the Linux Functions suite.
export const REQUIRED_CHECKS = Object.freeze({
  sourceHead: Object.freeze(['gate', 'private provenance required']),
  main: Object.freeze(['Sharp Linux verification and Functions integration suite']),
});

// Files whose blobs on authoritative main must equal the executing controller's own files.
export const CONTROLLER_FILES = Object.freeze([
  'scripts/ci/functions-single-deploy.mjs',
  'scripts/ci/functions-deploy-policy.mjs',
  'scripts/ci/functions-deploy-authority.mjs',
  'scripts/ci/functions-deploy-journal.mjs',
  'scripts/ci/functions-deploy-artifact.mjs',
  'scripts/ci/functions-deploy-live.mjs',
  'scripts/ci/functions-deploy-discover.cjs',
  'scripts/ci/functions-deploy-session-guard.mjs',
  'scripts/ci/provenance-evidence.mjs',
  'scripts/ci/provenance-change-guard.mjs',
  'scripts/release-preflight/waitlist-deploy-guard.mjs',
]);
export const TRUST_ANCHOR_PATH = 'scripts/ci/provenance-trust-anchor.json';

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

// Toolchain pinned by content, not by version string. Updating any of them is a reviewed change.
export const TOOLCHAIN = Object.freeze({
  node: Object.freeze({ version: 'v22.23.3', sha256: '9c9245166b4a8e182e0b797da9c20136117ff24368eaff1fec8343a123c8db0e' }),
  firebaseTools: Object.freeze({ version: '15.31.0', treeSha256: 'a59d361df530c2d1306a0a661513ee8064ace56b4d112479a89ec5d85a65fbf4' }),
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
export const ambientProblems = env => Object.keys(env || {}).filter(k => REFUSED_ENV_PATTERNS.some(p => p.test(k))).sort();

// Decision and proof freshness, by the trusted clock (GitHub's Date header).
export const LIMITS = Object.freeze({
  decisionLifetimeMs: 2 * 60 * 60 * 1000,
  deviceProofMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  clockSkewMs: 120 * 1000,
  launchTimeoutMs: 30 * 60 * 1000,
  settleReads: 12,
  settleIntervalMs: 10 * 1000,
});

// The legacy Stage A handoff runner deploys from its own manifest. It must never be a route to
// A or B (FD-G5 decides whether to retire it).
export function legacyRouteProblems(manifest) {
  const names = Object.values(manifest?.stages || {}).flat();
  return Object.values(OPERATIONS).map(o => o.function).filter(f => names.includes(f))
    .map(f => `legacy Stage A manifest names ${f}`);
}
