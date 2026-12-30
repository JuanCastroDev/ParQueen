# Guarded Cloud Functions deployment

Status: **built for review, not approved for production.** The founder approved the design of
FD-G1 to FD-G5 and FD-R2-1 on 2026-12-27 (below). That approves no activation. Production execution
is disabled in code (`PRODUCTION_EXECUTION_ENABLED = false` in
`scripts/ci/functions-deploy-policy.mjs`). While it is disabled `execute` in production refuses before
it reads anything, the launcher (`functions-deploy-launcher.mjs`) refuses to be built, and the
predeploy hook refuses every production session. The launcher and the protected runner exist but
have never run against production. Activation is a reviewed change to both switches, made after the
setup below, a read-only dry run and the founder's separate authorization. Nothing here lifts the backend deployment HOLD.

Two single-function operations run first, in this order only, then the release stages R1 to R9 (below):

| Operation | Function | What it may change | Prerequisites |
|---|---|---|---|
| **A** | `sendMessage` | Replace the denied revision with main's source: App Check enforced, max 20 instances, `parqueen-user` service account, product access, the transactional account-deletion fence, authentication, moderation and membership checks. | Physical iPhone TestFlight App Check proof (≤ 7 days old), A plan, A founder decision with its own HOLD exception. |
| **B** | `generateSmartReplies` | Replace the denied revision with the retired handler: authentication and product access, then `{ replies: [] }`. Max 20 instances, `parqueen-ai` service account. The `GEMINI_API_KEY` binding is the only removal allowed; it may also stay, unchanged and unused (below). | A verified **A** receipt in the same environment's journal, A still exactly as receipted on a fresh read, B plan, B founder decision with its own HOLD exception. |

An A decision never authorizes B, and B never runs first. A `generateSmartReplies` that is still
at its recorded denied starting revision is the expected pending state after A. It does not
invalidate A. Any other change to it, any other denied state, and any change anywhere else
fails A.

**The Gemini binding after B.** The pinned Functions SDK (7.4.0) and CLI do not clear a secret binding that the source
stops declaring (firebase-tools issue 11439, fixed in firebase-functions 7.4.1). So B is `verified` with the binding
gone or exactly as it was. The deployed handler does not use it; the source invariants of B prove that. Clearing it
takes a new reviewed `functions/` source.

**Functions that share a denied label.** A label names an upload, not a function. `DENIED_LABEL_SIBLINGS` in the
policy records three functions that share one with a denied revision, each at its exact revision. A denied label
anywhere else still refuses.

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
| R5 | Changed: `deleteAccount`, `analyzeSign`, `adminUpdateReport`, `expireStaleWaitlistSignups`, `initUserPrivateAccount`, `notifyNearbyUsers`, `processScheduledClaims`, `adminSuspendUser`, `adminUnsuspendUser`, and `adminEraseAccount` (new to production, off) | Yes |
| R6 to R9 | The 38 functions whose own code did not change (their dependencies did), so production matches one commit | No |

**Operator-assisted erasure stays off.** `adminEraseAccount` refuses every call until `OPERATOR_DELETION_FOUNDER_UID` is
in its deployed environment. The guard refuses every operation and stage (`disabled-setting`) while that name is in the
environment to be deployed, even empty, or set on the live function as a variable or a secret. The list is
`DISABLED_SETTINGS` in `scripts/ci/functions-deploy-policy.mjs`. Setting the value by hand therefore stops every later
guarded deployment, urgent ones included, until it is removed. Turning the feature on needs its own reviewed change;
see "Activation" in `docs/OPERATOR_ACCOUNT_DELETION.md`. `adminEraseAccount` shares R5 with `adminUnsuspendUser`, whose
new version is what keeps unsuspend and erase apart: do not turn the feature on unless R5 ended `verified`.

`sendMessage` and `generateSmartReplies` are never in a stage. `generateListingDescription` is left out: no screen
reaches it.

Each stage has its own plan (`function` is the exact comma-joined name list) and its own founder decision, whose HOLD
statement quotes that list. Order is enforced: R1 needs a verified B, and each later stage needs the one before it,
with those functions unchanged since the receipt. Index and rules deploys are not functions and stay outside the
runner; follow the rollout runbook for where they fall.

**Before** a stage writes: every existing target runs under the reviewed identity, limits, secrets, trigger and retry
policy, with the dotenv env (where the manifest names a `replacesServiceAccount`, exactly that account is accepted too;
after the stage only the declared one is); every new one is absent; scheduled jobs exist and are enabled; the fleet (committed
baseline plus what verified receipts created) matches production exactly.
**After:** only the named functions changed or appeared; each new callable is publicly invokable and each new trigger only
by its own account: no other member, role or condition, and the invoker check on (a repeat checks this before it writes, too); hashes are the predicted labels; uploads equal the sealed manifest; no
scheduler job or other service changed. Anything else is `failed` or `unresolved`, exactly as for A and B.
A secret binding counts as unchanged only with the same project, secret and version; the project's id and number are the same project.

**Not covered here:** roles inherited from the project do not appear in a service's own policy. Verify the effective
permissions of the trigger accounts and services in Google Cloud before the first stage.

**Partial deploy.** The attempt is `failed`. A new decision that names it in `resolves` may repeat the same stage;
functions the failed attempt created are then accepted as present and are redeployed, if they are complete. If the new
revision of an existing function never becomes ready, every read refuses (`inventory-unstable`) until its service is ready
again.

**A half-made new function.** The creation of a function can stop part way. The guard does not deploy over what is left:
- It has no service, or one that never becomes ready. Then production cannot be read: `inspect` and `fleet` refuse
  (`metadata-incomplete` or `inventory-unstable`), and the attempt stays `unresolved`, also after `reconcile` or a day's wait.
- It is `FAILED`, or a callable without its public invoker, which the CLI sets only when it creates the function. The
  attempt is `failed`, and `inspect` of the same stage refuses with `start-state` and names the function.

The way out is the same for both. It writes outside the guard, so it needs the founder's written authorization:
1. Delete exactly that function: `gcloud functions delete <name> --region=us-central1 --project=<project id>`. It must be one
   the manifest marks `create` and this attempt made. Never delete a function that existed before the stage.
2. If the attempt reads `unresolved`, run `reconcile`. It then ends `failed`.
3. `inspect` the same stage again and sign, naming the attempt. The repeat creates the function anew.

**`--force`.** The pinned CLI refuses, non-interactively, to create a retried event function without it, so stages
that do (R2, R3) add it. It also silences the CLI's other prompts, so the runner checks what they guard first: named
functions only (nothing can be deleted), no trigger or runtime change, and an existing `gcf-artifacts` cleanup policy
(otherwise the CLI would create one).

**Not proven, and what a reviewer should test.** The pinned CLI has run A, B and the release stages under this guard
only offline, against a local stand-in for Google, not against a project. `inspect` never starts the CLI, so a dry run
does not test the launch. Live trigger, scheduler and repository shapes are modelled from the CLI's source and public
API documents. A secret rotated since a function's last deploy makes that stage end `failed` after the write.

**Invokers of event triggers.** The CLI sets none, and Eventarc calls each trigger as its own runtime account. So the
runtime accounts of the new triggers need `roles/run.invoker` on the project before R2. A grant on a single service,
made after that service is in a receipt, changes its policy and stops the next stage.

**Founder evidence expires** (14 days by default, 30 at most), and every run re-verifies it for the source, the plan and
every transition. After that, a signed renewal keeps it usable up to 60 days after the original private run
([PROVENANCE_RENEWAL.md](PROVENANCE_RENEWAL.md)). Mirror tags and their ruleset are required even without a renewal.

## Components (one framework)

| File | Role |
|---|---|
| `scripts/ci/functions-single-deploy.mjs` | The only entry point. Modes: `inspect`, `execute`, `reconcile`, `dispose`, `status`, `fleet`, `revoke`. A bare or invalid invocation prints usage and exits 2. Production `execute` refuses before reading any file or credential. |
| `scripts/ci/functions-deploy-release.mjs`, `.json` | Release stages: the reviewed list and the multi-function before and after checks. |
| `scripts/ci/functions-deploy-fleet.json` | The reviewed fleet baseline: every Cloud Function and every Cloud Run service, in every region, by canonical name. Read from verified main. |
| `scripts/ci/functions-deploy-policy.mjs` | The reviewed A/B policy: project and number, region, denied hashes and revisions, source invariants, runtime, required tests, toolchain digests, environment allowlist and refused variables, and limits. |
| `scripts/ci/functions-deploy-artifact.mjs` | Sealed manifest from main's Git blobs, the disposable workspace, the dependency check (every installed file byte-compared with the lockfile's own tarball, read from npm's content-addressed cache by the lockfile's sha512 and re-hashed), the CLI source hash and the upload-zip comparison. |
| `scripts/ci/functions-deploy-authority.mjs` | **Verification only.** It checks founder deployment decisions and device proofs against the **deploy** trust anchor (`functions-deploy-trust-anchor.json`), which may not list a provenance key. It never signs. |
| `scripts/ci/functions-deploy-sign.mjs` | The founder's tool: makes the deploy key (encrypted, outside every repository) and signs one decision or device proof. Interactive terminals only. The guard never imports it. |
| `scripts/ci/provenance-renewal.mjs`, `provenance-withdrawals.json` | Verifies the append-only evidence history of a merged head. Also the renewal signer (founder machine only). |
| `scripts/ci/functions-deploy-evidence.mjs` | The accepted evidence set and its digest, the mirror ruleset, journal rollback, and coverage of the whole sealed workspace. |
| `scripts/ci/functions-test-evidence.mjs` | PR-gate per-test evidence (FD-R2-1). |
| `scripts/ci/functions-deploy-journal.mjs` | Durable journal: single-use decisions, project-wide lock with fencing, a monotonic attempt sequence, hash-chained records anchored in the decision file, a stage grammar with terminal/evidence agreement, an append-only hash-chained ledger of intents and terminals, and unresolved attempts that block. **Local tamper detection only** (see below). |
| `scripts/ci/functions-deploy-live.mjs` | Read-only GET adapters: a strict, fully qualified, stable production inventory, the names of every Cloud Run service in every region, Cloud Functions operations on the target, plus upload linkage through build and storage. |
| `scripts/ci/functions-deploy-discover.cjs` | Offline discovery of the endpoints the sealed workspace declares, with raw region and options. |
| `scripts/ci/functions-deploy-session-guard.mjs` | Predeploy hook in the default `firebase.json`. It refuses any Functions deploy the runner did not start. This is a consistency check, **not** authority (see T13). |
| `scripts/ci/deploy-surface-check.mjs` | PR-gate pin check for every tracked file that can register or scope a deploy. Any tracked JSON-like file that is not strict JSON is refused. |
| `scripts/ci/functions-deploy-scenarios.mjs` + `.json` | PR-gate required-scenario check over the guard suite's JSON report. |

The legacy Stage A handoff route is prohibited (FD-G5): its `executeStage` refuses. Its manifest is
unchanged and names neither function; policy tests keep both that way.

## How an operation runs

1. **Inspect** (read-only): `node scripts/ci/functions-single-deploy.mjs inspect --operation A --plan scripts/ci/functions-deploy-plans/operation-a.json --plan-pr <N> [--transition-prs <N>,<N>] [--device-proof proof.json]`
   - Refuses ambient credentials and overrides by name (`FIREBASE_*`, `GOOGLE_*`, `GCLOUD_*`, `CLOUDSDK_*`, proxies, `NODE_OPTIONS`, CA overrides, `XDG_CONFIG_HOME`, `GH_HOST`, the session variable), before any read. The protected runner then sets `GOOGLE_APPLICATION_CREDENTIALS` itself, for its own reads; the second check accepts it there only at exactly that path.
   - Verifies the pinned Node and Firebase CLI by content digest, not version.
   - Resolves `main` from GitHub and fetches it from the canonical public URL into the runner's own cache. Replacement objects are ignored, the tree must match, and the clock must agree with GitHub's.
   - Verifies the controller files and trust anchor against the bytes on main.
   - Verifies main's active rules (both required checks from GitHub Actions, strict, no force-push, no deletion).
   - Verifies the source PR and the plan PR separately: merged into main, head unchanged, critical paths classified, founder evidence verified by the existing verifier through its renewal history and mirrors, every changed path identical in the PR's merge result, and every deployable path (and the plan) unchanged on main since that merge.
   - Behaviour evidence: for the source head and the plan head, the newest run of `pr-gate.yml` (event `pull_request`) and of `provenance-change-guard.yml` (event `pull_request_target`) on that exact SHA succeeded, and the named steps (Functions integration and isolated suites, DEPLOY GUARD, DEPLOY SURFACE) ran and succeeded. A skipped step is not evidence.
   - Seals the functions workspace from main's blobs into a fresh directory, installs exactly the lockfile with scripts disabled, adds one file of its own (`node_modules/.bin/firebase-functions`, which the CLI needs to start the SDK; sealed, never uploaded), runs offline discovery, and checks the source invariants and required test files.
   - Reads the production inventory until it is stable, checks the exact start state and the prerequisites, then requires the function and Cloud Run service names, in every region, to equal the reviewed fleet baseline on main. It prints the readable delta and the decision fields to sign.
2. **Decision** (outside the runner): the founder signs a `parqueen-founder-deploy-decision/v2` binding every identity printed by inspect, including the digest of the accepted evidence set, plus a HOLD exception clause for that operation. The runner cannot sign. The founder signs with the separate deploy key (FD-G1):
   `node scripts/ci/functions-deploy-sign.mjs sign <inspect report> <output file>`. The HOLD statement it writes names the functions, the window is two hours, and the guard's own verifier must accept the result before it is written.
3. **Execute** (simulation only in this build): `execute` with `--decision decision.json`. It redoes every inspect check and verifies the decision, then reserves the attempt: lock first; then, under the lock, the blockers and the predecessor's **latest** attempt and receipt; then the decision is consumed and the intent written. Inside the reservation it runs one bounded dispatch phase (Stage 5). The phase starts a timeline (monotonic and wall clock) BEFORE its first trusted-time request, so everything after GitHub sampled its Date is charged: main and its rules; the decision and HOLD expiry; the device proof; the founder evidence of both PRs; the toolchain bytes; the inventory; the workspace with its dependencies; a second trusted read (main unchanged, GitHub's clock neither behind the first read nor ahead of the measured elapsed time); and, as the last remote check, the required workflow results of both heads, which must be the very evidence preparation verified (same run id, run attempt and job id): a newer run of any outcome refuses (`workflow-superseded`, or `workflow-not-successful` for a failed, cancelled, queued or running one), and a run that cannot be ordered refuses (`workflow-ambiguous`) (S4-03). Every deadline (decision, HOLD exception, device proof, both founder evidences) must stay valid for the dispatch margin (`LIMITS.dispatchMarginMs`, 2 minutes) past the latest instant the first Date could stand for (`LIMITS.trustedDateResolutionMs`); time already spent is charged, an elapsed time equal to the budget is spent, and a non-finite or backward reading, or monotonic and wall clocks that disagree by more than `LIMITS.clockAgreementMs`, refuses (S4-02). Then it launches the CLI with `deploy --project <id> --only functions:<id> --non-interactive` (plus `--parqueen-simulation-only`, which the real CLI rejects), an allowlisted environment whose per-user directories are empty runner-owned ones, and a one-time session the hook must consume. The session server is the write boundary: the pinned CLI runs the predeploy hook before any step that can write (only permission reads come before it), and the server samples the timeline (refusing a spent budget or an untrustworthy reading), counts the attempt, records a `session-consumed` journal record, samples the timeline again (charging the write; a refusal now leaves the written record, so the attempt stays fenced), and only then lets the hook continue. The gate's result (closed, consumption attempts, admissions) goes into the exit record. The window between the last workflow query and the gate (CLI start-up and its permission reads) is a residual that only a protected execution boundary can close (FD-G3); repeated GitHub queries give no atomic coordination with Google Cloud.
4. **Outcome**: a stable after-read, the Cloud Functions operations and the journal decide (S4-01). Empty or stale reads, elapsed time and a process exit are never evidence that nothing was submitted.
   - An operation on the target still running, an operation listed without a target or time (it could be this attempt), or a read that cannot complete: `unresolved` (blocks; run `reconcile` later).
   - No change, but an operation ran on the target: `failed`.
   - No change and no operation, and an **exit record** (written only after the gate's server closed) states that the gate closed having seen **zero** consumption attempts and admitted nothing, with no `session-consumed` record: `not-applied`, with that no-write evidence journalled. A launch without such an exit record (a crash, a lost, quarantined or truncated record) is never `not-applied`, with or without `--process-gone`: a missing record is no proof (Stage 5). The journal itself rejects `not-applied` after `session-consumed` or without that exit record, and an exit record that says the gate admitted the CLI without a `session-consumed` record before it.
   - No **launch record** when `reconcile` runs: always `unresolved`, whatever production shows and with or without `--process-gone` (S6-R1). The launch record itself may be what was lost, so its absence is no proof that nothing launched. A refusal before the launch is `not-applied` only because `execute` records it itself, as the attempt's terminal, while it still owns the attempt; the journal rejects a `not-applied` without a launch record that a reconcile concluded. A crash between the reservation and the launch therefore stays blocked until the founder abandons it (`dispose`, below), even when nothing was launched.
   - No change and no operation after the gate opened: `unresolved`, whatever the exit code and however long ago. It blocks and is never relaunched; only a correlated outcome (production changes, or a finished operation on the target appears) ends it, by `reconcile`. An attempt that never surfaces anything stays blocked until the founder abandons it (`dispose`, below).
   - Exactly the planned transition, the predicted label, the hook consumed, and an uploaded archive equal to the sealed manifest file by file: `verified`, with a receipt.
   - Anything else: `failed`. A failed (or abandoned) attempt blocks the next operation until a later founder decision names it in `resolves`: sign that decision with `functions-deploy-sign.mjs sign <report> <output> --resolves <attempt id>`. The confirmation screen lists what it resolves.
     This repeats a release stage. A or B can be repeated only while production still shows its recorded revision and label. Once a write has landed, `inspect` of the same operation refuses with `start-state` and the next one with `predecessor-missing`. Going on then takes a new reviewed change: a new recorded start and, because the same source would give the label that is already live, new `functions/` source. The function keeps serving meanwhile.
   - An after-read that cannot complete leaves the attempt `unresolved`, which also blocks.
5. **Reconcile**: `reconcile --attempt <id> [--process-gone]` re-reads production for an unresolved attempt and records a terminal outcome without launching anything. After a crash during launch, `--process-gone` (the operator confirms the runner and the CLI are no longer running) is required before reconcile reads anything; it never replaces the exit record, so such an attempt ends only with a correlated outcome, or stays unresolved until the founder abandons it. Reconcile never synthesizes an exit and applies the same outcome rules.

`status` prints the journal: attempts in sequence, what blocks, the lock holder and the ledger head (for external anchoring).
`fleet` prints the observed fleet in baseline form, read-only, for a separately reviewed baseline-update PR.
`revoke --decision-id <uuid>` burns a decision in the journal before it is used (the shared journal on the protected runner,
otherwise this machine's). On the protected runner it waits for a run that is already in progress.
The protected run is green only when the requested work succeeded: an `execute` that ends `not-applied` is a failed run.

### Abandoning an attempt that can never be resolved (FD-G2)

`reconcile` cannot decide an attempt that crashed before the launch, or whose exit record never arrived while production
shows nothing. `dispose` closes such an attempt as `abandoned`. It launches nothing, changes nothing in production and
never calls the attempt `verified` or `not-applied`.

**Waiting is never enough.** The 24 hours below are a minimum. Every `execute` records its workflow run and attempt in
the intent, and `dispose` asks GitHub whether that exact run attempt is `completed` (a GitHub-hosted runner is
discarded when its job ends). If the run is still queued or running, is not the deploy workflow, is not named in the
intent, or GitHub cannot answer, the attempt stays unresolved. The finished run is part of what the founder signs.

1. Try `reconcile` first.
2. `dispose --attempt <id>` reports what would be signed: the exact journal history, whether production changed, and the
   operations on the target. It writes nothing. It refuses:
   - before 24 hours (`LIMITS.dispositionQuietMs`) after the attempt's last intent, launch, gate or exit record;
   - unless GitHub reports the run attempt that launched it as completed;
   - while an operation that could be the attempt's is running or has no target or time, or while production cannot be read;
   - when `reconcile` can still decide the attempt (a launch record with a changed fleet, a finished operation, or proof
     that the gate stayed closed).
3. Sign the report with the deploy key: `functions-deploy-sign.mjs sign <report> <output>`, then type `ABANDON ATTEMPT`.
   If the screen says production HAS CHANGED, check the functions first.
4. `dispose --attempt <id> --disposition <file>` verifies the signature against the current history and observation (a
   signature over an older picture is refused), keeps the signed document in the journal and closes the attempt. On the
   protected runner, upload the file to the private inbox and give its name as the `disposition` input.
5. The abandoned attempt still blocks. The next deployment needs a new decision that names it (`--resolves <id>`).

A submission that surfaced after the quiet window would show as a fleet that no longer matches the baseline, which
`inspect` refuses. `revoke --decision-id <dispositionId>` burns a signed disposition before use.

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
| Journal | A private Cloud Storage bucket (below). A journal without its first commit is refused. Each publish creates the next numbered commit only if it does not exist, so of two runs from one state only one can publish its reservation. The launch record is published before the launch, or nothing is launched. Commits may only add records. |
| Public log | The repository is public, and so are its workflow logs. Signed documents are read by name from the bucket's `inbox/`. Full results, refusal details and the CLI's output go to `reports/`. The log carries the mode, the outcome, the attempt id and the report's name. |
| Launcher | The sealed arguments, directory and environment of the attempt, plus the paths of the credential and of the CLI's debug log (outside the workspace, where the hook would refuse it), and with the CLI's own permission forecast off (it asks for a right this identity must not have; Google still checks every request). It accepts only a scoped `--only functions:` deploy of this project, never a simulation argument. |
| Receipt | Per function: build id, source generation, upload digest, serving revision and image digest. A serving image the build did not produce fails the attempt. If the build lists no images the receipt says `not-reported`. |

### Why the journal is a bucket and not a private GitHub repository

A private repository can only block history rewriting with rulesets, which GitHub Free does not
offer for private repositories: it needs GitHub Pro (GitHub's 2020 announcement gives $4 a month;
check the current price in your billing settings). The workflow's own token also cannot reach a
second repository, so it would need a long-lived GitHub key stored as a secret. The bucket needs
neither: the same short-lived identity reaches it, the service refuses a second create of a name,
and the deploy account holds no permission to overwrite or delete. A journal of this size is within
Cloud Storage's free allowance in `us-central1`, on the project's existing billing account.

Limits. A principal that may delete objects, or create them, in that bucket can still damage the
journal: deleting the newest commit is not detectable from the chain. The retention policy prevents
deletion (locking it makes that permanent), and the access list must hold only the deploy account
and the founder.

### Set up once, by the founder, before the first dry run

Each step changes production infrastructure or keys and needs the founder's own authorization.

1. **Deploy key.** `node scripts/ci/functions-deploy-sign.mjs keygen <file outside every repository>`,
   or an encrypted Ed25519 key made with OpenSSL. Then commit its public entry to
   `scripts/ci/functions-deploy-trust-anchor.json` in a reviewed pull request. Keep the file and
   passphrase apart. The provenance key is not used.
2. **Bucket** (private, versionless, with retention):

```powershell
gcloud storage buckets create gs://parqueen-46475363-ccf36-deploy-journal --project=parkqueen-46475363-ccf36 --location=us-central1 --uniform-bucket-level-access --public-access-prevention --retention-period=365d
```

   Then remove the project-wide convenience bindings on it (`projectEditor`, `projectViewer`) so that
   no other workload can write there, and grant the deploy account `roles/storage.objectCreator` and
   `roles/storage.objectViewer` **on this bucket only**. Lock the retention policy only after the
   first verified deployment: a lock cannot be undone.
3. **First journal commit.**
   `node scripts/ci/functions-deploy-journal-gcs.mjs genesis <new file>`, then the `gcloud storage cp`
   command it prints.
4. **Environment** `production-backend` in the repository: the founder as required reviewer,
   deployment branches limited to `main`, "prevent self-review" off (the founder starts and approves
   each run), administrator bypass off. (GitHub offers required reviewers on Free only for public
   repositories; making this repository private would remove the control.)
5. **Federation:** the workload identity pool `parqueen-deploy`, provider `github`, and the service
   account `parqueen-deployer`, with no key. The provider's condition:
   `assertion.repository_id=='1138687459' && assertion.ref=='refs/heads/main' && assertion.environment=='production-backend' && assertion.workflow_ref=='JuanCastroDev/ParQueen/.github/workflows/backend-deploy.yml@refs/heads/main'`.
   The last clause keeps any other workflow on `main` from using the identity.
6. **Least-privilege roles** for that account, adjusted only by review: Cloud Functions Admin (it already covers Cloud
   Run, Cloud Build, Artifact Registry and Eventarc as far as the CLI uses them); Cloud Scheduler Viewer and Secret
   Manager Viewer; a custom role with `cloudscheduler.jobs.update`, `firebase.projects.get`,
   `datastore.databases.getMetadata` and `serviceusage.services.use`; Service Account User on each runtime account the
   deployed functions use and on the account that builds them (normally the Compute Engine default account), and on no
   other; Storage Object Viewer on the bucket that holds the functions' uploaded source (normally
   `gcf-v2-sources-768131391875-us-central1`), which the guard downloads to compare; the two journal bucket roles above.
   The list comes from the requests that the pinned CLI makes and from Google's role definitions. It is **not verified**
   against the project: a read-only dry run does not start the CLI.
7. **Bypass and audit:** an alert on function deployments and on changes to this bucket's policy and
   retention made by any principal other than the deploy account.

Tried on the hosted image, without a sign-in: it sets no variable the guard refuses (if a later image does,
the refusal report names it). Not verified until the first dry run: whether real Cloud Build records list their
images. Not verified until the first real operation: the roles in step 6.

### Deployment plans

The runner reads its plan from `main`, and a plan names the reviewed source pull request and head.
After the source is merged, write all eleven in one step, then review them in a pull request of their own or together with
the deploy key:

```powershell
node scripts/ci/functions-deploy-plans.mjs --pr <number> --head <40-character head> --write
```

## Founder decisions (design approved 2026-12-27; activation not authorized)

| Decision | Approved design | State |
|---|---|---|
| FD-G1 signing | A separate deploy key; the provenance key and past evidence unchanged. | Built. The public key is enrolled; no decision has been signed. |
| FD-G2 journal | A private, protected durable journal. | Built on a private bucket. Not created. |
| FD-G3 runner | GitHub-hosted Windows, founder approval, `main` only. | Workflow written. Environment not created. |
| FD-G4 identity | Short-lived federated identity, reviewed least privilege, no credential files. | Code accepts only that identity. No IAM change made. |
| FD-G5 legacy route | Retire after the first verified deployment through the guard; prohibited until then. | `executeStage` refuses. Removal is a later reviewed change. |
| FD-R2-1 test evidence | Machine-readable, from the existing test infrastructure. | Built (below). |

### Per-test evidence (FD-R2-1)

The two Functions steps of the PR gate are unchanged; the scripts they call also write vitest's JSON
report on GitHub Actions. The step **FUNCTIONS — Verify required test evidence** adds the two
emulator-free suites, then fails unless every file in the policy's `requiredTests` ran with every
test passed. It writes `summary.json` (head, report digests, counts) and the reports are kept as the
`functions-test-evidence` artifact. The deploy runner requires that step to have run and succeeded
on the source head. So the source head must be a reviewed head whose gate has this step: the plans
name this tooling's pull request, not an earlier one.

## Tests

`.github/workflows/pr-gate.yml`, step **DEPLOY GUARD**, runs on every pull request (no path
filter) with its own Node 22 step. It runs
`vitest run --config scripts/ci/functions-deploy.vitest.config.mjs` with the signing variable
forced empty and a JSON report, then `functions-deploy-scenarios.mjs`, which fails unless every
scenario in `functions-deploy-scenarios.json` ran and passed and nothing was skipped or filtered.
Regenerate that manifest for a reviewed change with `--print <report>`. The config lists every guard suite:

- `functions-single-deploy.*.e2e.mjs`: the runner end to end. Lifecycle and T03–T13, and the Stage 5 invariants (`stage5-recovery`, `stage5-freshness`, `stage5-timing`, `stage5-gate`), against disposable repositories and a fake cloud. They are heavy, so the root suite does not run them (they do not match `*.test.*`).
- `functions-single-deploy.renewal.e2e.mjs`, `functions-single-deploy.rollout.e2e.mjs` and `functions-deploy-renewal.e2e.mjs`: renewed evidence, whole-workspace coverage across the rollout, and key recovery.
- `functions-deploy-policy.test.mjs`: T09, T13, T15 and the gate wiring.
- `functions-deploy-artifact.test.mjs`: T01 and T02.
- `functions-deploy-authority.test.mjs`: T05 and T06.
- `functions-deploy-journal.test.mjs`: T12, including a multi-process race.
- `functions-deploy-sign.test.mjs` and `functions-deploy-test-evidence.test.mjs`: the signing tool (throwaway keys) and the per-test evidence gate.
- `functions-deploy-plans.test.mjs`: the plan writer's output passes the runner's own plan check.
- `functions-deploy-live.test.mjs`: T10.
- `deploy-surface-check.test.mjs` and `functions-deploy-scenarios.test.mjs`: T14.
- `functions-deploy-protected.test.mjs`: where the protected runner may run, its identity, the launcher, the locked toolchain and the workflow.
- `functions-single-deploy.protected.e2e.mjs`: the private journal between machines, the runner publishing to it, and what reaches the public log.
- the waitlist guard tests.

`node scripts/ci/deploy-surface-check.mjs --print` regenerates the pins for a reviewed change.
