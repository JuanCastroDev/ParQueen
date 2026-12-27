# Guarded Cloud Functions deployment

Status: **remediation candidate, not approved.** Production execution is disabled in code
(`PRODUCTION_EXECUTION_ENABLED = false` in `scripts/ci/functions-deploy-policy.mjs`) until the
founder decides FD-G1 to FD-G5 below. While it is disabled `execute` in production refuses before
it reads anything, the launcher (`functions-deploy-launcher.mjs`) refuses to be built, and the
predeploy hook refuses every production session. The launcher and the protected runner exist but
have never run against production. Activation is a reviewed change to both switches, made after the
founder decisions and a read-only dry run. Nothing here lifts the backend deployment HOLD.

Two single-function operations run first, in this order only, then the release stages R1 to R9 (below):

| Operation | Function | What it may change | Prerequisites |
|---|---|---|---|
| **A** | `sendMessage` | Replace the denied revision with main's source: App Check enforced, max 20 instances, `parqueen-user` service account, product access, the transactional account-deletion fence, authentication, moderation and membership checks. | Physical iPhone TestFlight App Check proof (≤ 7 days old), A plan, A founder decision with its own HOLD exception. |
| **B** | `generateSmartReplies` | Replace the denied revision with the retired handler: authentication and product access, then `{ replies: [] }`. Max 20 instances, `parqueen-ai` service account. The `GEMINI_API_KEY` binding is the only removal allowed. | A verified **A** receipt in the same environment's journal, A still exactly as receipted on a fresh read, B plan, B founder decision with its own HOLD exception. |

An A decision never authorizes B, and B never runs first. A `generateSmartReplies` that is still
at its recorded denied starting revision is the expected pending state after A. It does not
invalidate A. Any other change to it, any other denied state, and any change anywhere else
fails A.

## Release stages (after A and B)

The rest of the backend is deployed as bounded batches of at most ten named functions, by the same runner: the same
sealed source, journal, founder decision, HOLD clause, predeploy session and after-read. The list is
`scripts/ci/functions-deploy-release.json`, a controller file. It records, for each function, whether it is new, its
trigger, runtime service account, limits, secrets, event path and retry, or schedule.
`node scripts/ci/functions-deploy-release-manifest.mjs` checks it against `functions/index.js` (`--write` regenerates it).

| Stage | Content | Needed for 1.0 |
|---|---|---|
| R1 | New callables: `openConversation`, `startRequest`, `submitReport`, `discoverPings` | Yes |
| R2 | New record triggers: `recordConversationEvents`, `syncBlockAuthority`, `syncPublicProfile`, `screenClientReport`, `screenClientChat` | Yes |
| R3 | New push triggers: `notifyNewMessage`, `pushHandoffProgress`, `pushHandoffNotice` | Yes |
| R4 | Handoff chain: `completeHandoffSuccess` (new to production), `awardCrowns`, `updateTrustOnFeedback`, `cleanupAbandonedArrivedHandoffs` | Yes |
| R5 | Changed: `deleteAccount`, `analyzeSign`, `adminUpdateReport`, `expireStaleWaitlistSignups`, `initUserPrivateAccount`, `notifyNearbyUsers`, `processScheduledClaims` | Yes |
| R6 to R9 | The 40 functions whose code did not change, so production matches one commit | No |

`sendMessage` and `generateSmartReplies` are never in a stage. `generateListingDescription` is left out: no screen
reaches it.

Each stage has its own plan (`function` is the exact comma-joined name list) and its own founder decision, whose HOLD
statement quotes that list. Order is enforced: R1 needs a verified B, and each later stage needs the one before it,
with those functions unchanged since the receipt. Index and rules deploys are not functions and stay outside the
runner; follow the rollout runbook for where they fall.

**Before** a stage writes: every existing target runs under the reviewed identity, limits, secrets, trigger and retry
policy, with the dotenv env; every new one is absent; scheduled jobs exist and are enabled; the fleet (committed
baseline plus what verified receipts created) matches production exactly.
**After:** only the named functions changed or appeared; each new callable is publicly invokable and each new trigger is
not; hashes are the predicted labels; uploads equal the sealed manifest; no scheduler job or other service changed.
Anything else is `failed` or `unresolved`, exactly as for A and B.

**Partial deploy.** The attempt is `failed`. A new decision that names it in `resolves` may retry the same stage;
functions the failed attempt created are then accepted as present and are redeployed.

**`--force`.** The pinned CLI refuses, non-interactively, to create a retried event function without it, so stages
that do (R2, R3) add it. It also silences the CLI's other prompts, so the runner checks what they guard first: named
functions only (nothing can be deleted), no trigger or runtime change, and an existing `gcf-artifacts` cleanup policy
(otherwise the CLI would create one).

**Not proven, and what a reviewer should test.** Multi-function behaviour of the real CLI was read from its source,
not run against a project. Live trigger, scheduler and repository shapes are modelled from those sources and public
API documents. A secret rotated since a function's last deploy makes that stage end `failed` after the write. A
first-time Eventarc or invoker grant the deploying identity cannot make ends in a failed or partial deploy.

**Founder evidence expires** (14 days by default, 30 at most), and every run re-verifies the source PR's evidence. Run
the stages inside that window, or publish a new attestation for the same head first. The runner does not relax this.

## Components (one framework)

| File | Role |
|---|---|
| `scripts/ci/functions-single-deploy.mjs` | The only entry point. Modes: `inspect`, `execute`, `reconcile`, `status`, `fleet`, `revoke`. A bare or invalid invocation prints usage and exits 2. Production `execute` refuses before reading any file or credential. |
| `scripts/ci/functions-deploy-release.mjs`, `.json` | Release stages: the reviewed list and the multi-function before and after checks. |
| `scripts/ci/functions-deploy-fleet.json` | The reviewed fleet baseline: every Cloud Function and every Cloud Run service, in every region, by canonical name. Read from verified main. |
| `scripts/ci/functions-deploy-policy.mjs` | The reviewed A/B policy: project and number, region, denied hashes and revisions, source invariants, runtime, required tests, toolchain digests, environment allowlist and refused variables, and limits. |
| `scripts/ci/functions-deploy-artifact.mjs` | Sealed manifest from main's Git blobs, the disposable workspace, the dependency check (every installed file byte-compared with the lockfile's own tarball, read from npm's content-addressed cache by the lockfile's sha512 and re-hashed), the CLI source hash and the upload-zip comparison. |
| `scripts/ci/functions-deploy-authority.mjs` | **Verification only.** It checks founder deployment decisions and device proofs against the existing trust anchor. It never signs. |
| `scripts/ci/functions-deploy-journal.mjs` | Durable journal: single-use decisions, project-wide lock with fencing, a monotonic attempt sequence, hash-chained records anchored in the decision file, a stage grammar with terminal/evidence agreement, an append-only hash-chained ledger of intents and terminals, and unresolved attempts that block. **Local tamper detection only** (see below). |
| `scripts/ci/functions-deploy-live.mjs` | Read-only GET adapters: a strict, fully qualified, stable production inventory, the names of every Cloud Run service in every region, Cloud Functions operations on the target, plus upload linkage through build and storage. |
| `scripts/ci/functions-deploy-discover.cjs` | Offline discovery of the endpoints the sealed workspace declares, with raw region and options. |
| `scripts/ci/functions-deploy-session-guard.mjs` | Predeploy hook in the default `firebase.json`. It refuses any Functions deploy the runner did not start. This is a consistency check, **not** authority (see T13). |
| `scripts/ci/deploy-surface-check.mjs` | PR-gate pin check for every tracked file that can register or scope a deploy. Any tracked JSON-like file that is not strict JSON is refused. |
| `scripts/ci/functions-deploy-scenarios.mjs` + `.json` | PR-gate required-scenario check over the guard suite's JSON report. |

The legacy Stage A handoff runner and its manifest are unchanged. They name neither function, and
a policy test keeps it that way.

## How an operation runs

1. **Inspect** (read-only): `node scripts/ci/functions-single-deploy.mjs inspect --operation A --plan scripts/ci/functions-deploy-plans/operation-a.json --plan-pr <N> [--device-proof proof.json]`
   - Refuses ambient credentials and overrides by name (`FIREBASE_*`, `GOOGLE_*`, `GCLOUD_*`, `CLOUDSDK_*`, proxies, `NODE_OPTIONS`, CA overrides, `XDG_CONFIG_HOME`, `GH_HOST`, the session variable), before any read.
   - Verifies the pinned Node and Firebase CLI by content digest, not version.
   - Resolves `main` from GitHub and fetches it from the canonical public URL into the runner's own cache. Replacement objects are ignored, the tree must match, and the clock must agree with GitHub's.
   - Verifies the controller files and trust anchor against the bytes on main.
   - Verifies main's active rules (both required checks from GitHub Actions, strict, no force-push, no deletion).
   - Verifies the source PR and the plan PR separately: merged into main, head unchanged, critical paths classified, founder evidence verified by the existing verifier, every changed path identical in the PR's merge result, and every deployable path (and the plan) unchanged on main since that merge.
   - Behaviour evidence: for the source head and the plan head, the newest run of `pr-gate.yml` (event `pull_request`) and of `provenance-change-guard.yml` (event `pull_request_target`) on that exact SHA succeeded, and the named steps (Functions integration and isolated suites, DEPLOY GUARD, DEPLOY SURFACE) ran and succeeded. A skipped step is not evidence.
   - Seals the functions workspace from main's blobs into a fresh directory, installs exactly the lockfile with scripts disabled, runs offline discovery, and checks the source invariants and required test files.
   - Reads the production inventory until it is stable, checks the exact start state and the prerequisites, then requires the function and Cloud Run service names, in every region, to equal the reviewed fleet baseline on main. It prints the readable delta and the decision fields to sign.
2. **Decision** (outside the runner): the founder signs a `parqueen-founder-deploy-decision/v1` binding every identity printed by inspect, plus a HOLD exception clause for that operation. The runner cannot sign. Signing for this purpose is **FD-G1**.
3. **Execute** (simulation only in this build): `execute` with `--decision decision.json`. It redoes every inspect check and verifies the decision, then reserves the attempt: lock first; then, under the lock, the blockers and the predecessor's **latest** attempt and receipt; then the decision is consumed and the intent written. Inside the reservation it runs one bounded dispatch phase (Stage 5). The phase starts a timeline (monotonic and wall clock) BEFORE its first trusted-time request, so everything after GitHub sampled its Date is charged: main and its rules; the decision and HOLD expiry; the device proof; the founder evidence of both PRs; the toolchain bytes; the inventory; the workspace with its dependencies; a second trusted read (main unchanged, GitHub's clock neither behind the first read nor ahead of the measured elapsed time); and, as the last remote check, the required workflow results of both heads, which must be the very evidence preparation verified (same run id, run attempt and job id): a newer run of any outcome refuses (`workflow-superseded`, or `workflow-not-successful` for a failed, cancelled, queued or running one), and a run that cannot be ordered refuses (`workflow-ambiguous`) (S4-03). Every deadline (decision, HOLD exception, device proof, both founder evidences) must stay valid for the dispatch margin (`LIMITS.dispatchMarginMs`, 2 minutes) past the latest instant the first Date could stand for (`LIMITS.trustedDateResolutionMs`); time already spent is charged, an elapsed time equal to the budget is spent, and a non-finite or backward reading, or monotonic and wall clocks that disagree by more than `LIMITS.clockAgreementMs`, refuses (S4-02). Then it launches the CLI with `deploy --project <id> --only functions:<id> --non-interactive` (plus `--parqueen-simulation-only`, which the real CLI rejects), an allowlisted environment whose per-user directories are empty runner-owned ones, and a one-time session the hook must consume. The session server is the write boundary: the pinned CLI runs the predeploy hook before any step that can write (only permission reads come before it), and the server samples the timeline (refusing a spent budget or an untrustworthy reading), counts the attempt, records a `session-consumed` journal record, samples the timeline again (charging the write; a refusal now leaves the written record, so the attempt stays fenced), and only then lets the hook continue. The gate's result (closed, consumption attempts, admissions) goes into the exit record. The window between the last workflow query and the gate (CLI start-up and its permission reads) is a residual that only a protected execution boundary can close (FD-G3); repeated GitHub queries give no atomic coordination with Google Cloud.
4. **Outcome**: a stable after-read, the Cloud Functions operations and the journal decide (S4-01). Empty or stale reads, elapsed time and a process exit are never evidence that nothing was submitted.
   - An operation on the target still running, an operation listed without a target or time (it could be this attempt), or a read that cannot complete: `unresolved` (blocks; run `reconcile` later).
   - No change, but an operation ran on the target: `failed`.
   - No change and no operation, and an **exit record** (written only after the gate's server closed) states that the gate closed having seen **zero** consumption attempts and admitted nothing, with no `session-consumed` record: `not-applied`, with that no-write evidence journalled. A launch without such an exit record (a crash, a lost, quarantined or truncated record) is never `not-applied`, with or without `--process-gone`: a missing record is no proof (Stage 5). The journal itself rejects `not-applied` after `session-consumed` or without that exit record, and an exit record that says the gate admitted the CLI without a `session-consumed` record before it.
   - No **launch record** when `reconcile` runs: always `unresolved`, whatever production shows and with or without `--process-gone` (S6-R1). The launch record itself may be what was lost, so its absence is no proof that nothing launched. A refusal before the launch is `not-applied` only because `execute` records it itself, as the attempt's terminal, while it still owns the attempt; the journal rejects a `not-applied` without a launch record that a reconcile concluded. A crash between the reservation and the launch therefore stays blocked until the FD-G2 disposition, even when nothing was launched.
   - No change and no operation after the gate opened: `unresolved`, whatever the exit code and however long ago. It blocks and is never relaunched; only a correlated outcome (production changes, or a finished operation on the target appears) ends it, by `reconcile`. An attempt that never surfaces anything stays blocked until an authoritative reconciliation outside this runner (FD-G2).
   - Exactly the planned transition, the predicted label, the hook consumed, and an uploaded archive equal to the sealed manifest file by file: `verified`, with a receipt.
   - Anything else: `failed`. A failed attempt blocks the next operation until a later founder decision names it in `resolves`.
   - An after-read that cannot complete leaves the attempt `unresolved`, which also blocks.
5. **Reconcile**: `reconcile --attempt <id> [--process-gone]` re-reads production for an unresolved attempt and records a terminal outcome without launching anything. After a crash during launch, `--process-gone` (the operator confirms the runner and the CLI are no longer running) is required before reconcile reads anything; it never replaces the exit record, so such an attempt ends only with a correlated outcome, or stays unresolved until the FD-G2 disposition. Reconcile never synthesizes an exit and applies the same outcome rules.

`status` prints the journal: attempts in sequence, what blocks, the lock holder and the ledger head (for external anchoring).
`fleet` prints the observed fleet in baseline form, read-only, for a separately reviewed baseline-update PR.
`revoke --decision-id <uuid>` burns a decision in this machine's journal before it is used.

### What the journal can and cannot prove

Every read re-verifies the hash chains, the decision anchors, the stage grammar (a terminal must agree with the evidence before it), the attempt sequence and the ledger. Editing a record, a terminal status or a ledger entry is detected and blocks. This is **local tamper detection only**: anyone who can write these files can rewrite them consistently, delete the newest attempt together with its ledger entries (rollback), or keep a second journal on another machine. Rollback resistance and cross-machine exclusion require anchoring the ledger head outside this machine (FD-G2).

## Simulation

The test fixtures run the same runner end to end. They use disposable Git repositories, an
ephemeral anchor and keys, a fake cloud reached through the real GET adapter, and a fake CLI that
runs the workspace's real hook and deploys with an independent label and zip oracle.
Simulation uses its own journal (`journal-simulation`, environment marker). Its receipts, keys
and decisions can never satisfy production: the environment is bound into every decision, proof
and journal record, and production verifies against the anchor on main.

## The protected runner (built, not set up, never run)

`.github/workflows/backend-deploy.yml` runs the guard on a GitHub-hosted Windows machine. It is
manual only, from `main` only, behind the `production-backend` environment. Passing
`--credentials-file` and `--toolchain-dir` selects this composition; it then requires:

| Control | What the code does |
|---|---|
| Place | The workflow, event, branch, repository and a GitHub-hosted Windows runner, or it refuses. These variables are a consistency check; the boundary is the credential. |
| Identity | A federated `external_account` file for the reviewed pool and `parqueen-deployer` only. A key file, a user login, another account or another token source is refused, and so is a stored CLI login. |
| Toolchain | The pinned Node and npm, and the Firebase CLI installed by `npm ci` from `scripts/ci/deploy-toolchain` (its tree has its own pin). |
| Journal | The `deploy-journal` branch. A missing branch is refused. Of two runs from one state only one can publish its reservation. The launch record is published before the launch, or nothing is launched. History may only add records. |
| Launcher | The sealed arguments, directory and environment of the attempt, plus the credential path. It accepts only a scoped `--only functions:` deploy of this project, never a simulation argument. |
| Receipt | Per function: build id, source generation, upload digest, serving revision and image digest. A serving image the build did not produce fails the attempt. If the build lists no images the receipt says `not-reported`. |

Set up once, by the founder, before the first dry run:

1. Create the journal branch: `node scripts/ci/functions-deploy-journal-remote.mjs init <empty directory>`.
2. Add a ruleset on `deploy-journal` that blocks force pushes and deletion. Without it, removing the
   newest records by force push cannot be detected.
3. Create the `production-backend` environment (required reviewer, `main` only).
4. Create the workload identity pool `parqueen-deploy`, provider `github`, limited to this
   repository, this environment and `main`, and the `parqueen-deployer` service account.

The repository is public, so the journal branch is public. It holds function, revision, service
account and secret **names**, environment variable names with a digest of their values, digests,
operation ids and times. It holds no secret value and no credential.

Not verified until the first dry run: that the hosted image sets no variable the guard refuses (the
refusal names it), and whether real Cloud Build records list their images.

## Founder decisions this candidate cannot make (production stays disabled)

- **FD-G1 · Deployment signing.** Whether the existing founder key may sign `functions-deploy-go` decisions and device proofs, or another approval channel is used. No new signer and no trust-anchor change were made.
- **FD-G2 · Shared durable store.** On the founder's machine the journal is a local store under `%LOCALAPPDATA%/ParQueen/functions-deploy`. The protected runner shares it on the `deploy-journal` branch (above). Whether that public branch, with its ruleset, is acceptable is the founder's decision.
- **FD-G3 · Independent runner trust.** The runner checks its own files against main. The protected runner above is written and reviewable, but its environment and approval rule do not exist yet. Same-user mutation between the hook's check and the CLI's packaging is detected only after launch (upload comparison) until then.
- **FD-G4 · IAM.** Today any principal with deploy rights can bypass the runner, and who may bypass main's rules is not visible to it. Restricting the deploy identity (which also makes any ancillary CLI action fail) and adding audit alerting are IAM and cloud changes.
- **FD-G5 · Legacy route.** Keep, retire, or bring the Stage A handoff route under the same journal.

## Tests

`.github/workflows/pr-gate.yml`, step **DEPLOY GUARD**, runs on every pull request (no path
filter) with its own Node 22 step. It runs
`vitest run --config scripts/ci/functions-deploy.vitest.config.mjs` with the signing variable
forced empty and a JSON report, then `functions-deploy-scenarios.mjs`, which fails unless every
scenario in `functions-deploy-scenarios.json` ran and passed and nothing was skipped or filtered.
Regenerate that manifest for a reviewed change with `--print <report>`. The config lists every guard suite:

- `functions-single-deploy.*.e2e.mjs`: the runner end to end. Lifecycle and T03–T13, and the Stage 5 invariants (`stage5-recovery`, `stage5-freshness`, `stage5-timing`, `stage5-gate`), against disposable repositories and a fake cloud. They are heavy, so the root suite does not run them (they do not match `*.test.*`).
- `functions-deploy-policy.test.mjs`: T09, T13, T15 and the gate wiring.
- `functions-deploy-artifact.test.mjs`: T01 and T02.
- `functions-deploy-authority.test.mjs`: T05 and T06.
- `functions-deploy-journal.test.mjs`: T12, including a multi-process race.
- `functions-deploy-live.test.mjs`: T10.
- `deploy-surface-check.test.mjs` and `functions-deploy-scenarios.test.mjs`: T14.
- `functions-deploy-protected.test.mjs`: where the protected runner may run, its identity, the launcher, the locked toolchain and the workflow.
- `functions-single-deploy.protected.e2e.mjs`: the shared journal between machines, and the runner publishing to it.
- the waitlist guard tests.

`node scripts/ci/deploy-surface-check.mjs --print` regenerates the pins for a reviewed change.
