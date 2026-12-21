# Single-function Cloud Functions deployment

Status: **remediation candidate, not approved.** Production execution is disabled in code
(`PRODUCTION_EXECUTION_ENABLED = false` in `scripts/ci/functions-deploy-policy.mjs`) until the
founder decides FD-G1 to FD-G4 below. Nothing here lifts the backend deployment HOLD.

Two operations exist, in this order only:

| Operation | Function | What it may change | Prerequisites |
|---|---|---|---|
| **A** | `sendMessage` | Replace the denied revision with main's source: App Check enforced, max 20 instances, `parqueen-user` service account, product access, the transactional account-deletion fence, authentication, moderation and membership checks. | Physical iPhone TestFlight App Check proof (≤ 7 days old), A plan, A founder decision with its own HOLD exception. |
| **B** | `generateSmartReplies` | Replace the denied revision with the retired handler: authentication and product access, then `{ replies: [] }`. Max 20 instances, `parqueen-ai` service account. The `GEMINI_API_KEY` binding is the only removal allowed. | A verified **A** receipt in the same environment's journal, A still exactly as receipted on a fresh read, B plan, B founder decision with its own HOLD exception. |

An A decision never authorizes B, and B never runs first. A `generateSmartReplies` that is still
at its recorded denied starting revision is the expected pending state after A. It does not
invalidate A. Any other change to it, any other denied state, and any change anywhere else
fails A.

## Components (one framework)

| File | Role |
|---|---|
| `scripts/ci/functions-single-deploy.mjs` | The only entry point. Modes: `inspect`, `execute`, `reconcile`, `status`. A bare or invalid invocation prints usage and exits 2. |
| `scripts/ci/functions-deploy-policy.mjs` | The reviewed A/B policy: project and number, region, denied hashes and revisions, source invariants, runtime, required tests, toolchain digests, environment allowlist and refused variables, and limits. |
| `scripts/ci/functions-deploy-artifact.mjs` | Sealed manifest from main's Git blobs, the disposable workspace, the lockfile-exact install check, the CLI source hash and the upload-zip comparison. |
| `scripts/ci/functions-deploy-authority.mjs` | **Verification only.** It checks founder deployment decisions and device proofs against the existing trust anchor. It never signs. |
| `scripts/ci/functions-deploy-journal.mjs` | Durable journal: single-use decisions, project-wide lock with fencing, hash-chained records anchored in the decision file, and unresolved attempts that block. |
| `scripts/ci/functions-deploy-live.mjs` | Read-only GET adapters: a strict, complete, fully qualified, stable production inventory, plus upload linkage through build and storage. |
| `scripts/ci/functions-deploy-discover.cjs` | Offline discovery of the endpoints the sealed workspace declares, with raw region and options. |
| `scripts/ci/functions-deploy-session-guard.mjs` | Predeploy hook in the default `firebase.json`. It refuses any Functions deploy the runner did not start. This is a consistency check, **not** authority (see T13). |
| `scripts/ci/deploy-surface-check.mjs` | PR-gate pin check for every tracked file that can register or scope a deploy. |

The legacy Stage A handoff runner and its manifest are unchanged. They name neither function, and
a policy test keeps it that way.

## How an operation runs

1. **Inspect** (read-only): `node scripts/ci/functions-single-deploy.mjs inspect --operation A --plan scripts/ci/functions-deploy-plans/operation-a.json --plan-pr <N> [--device-proof proof.json]`
   - Refuses ambient credentials and overrides by name (`FIREBASE_*`, `GOOGLE_*`, `GCLOUD_*`, `CLOUDSDK_*`, proxies, `NODE_OPTIONS`, CA overrides, `XDG_CONFIG_HOME`, `GH_HOST`, the session variable), before any read.
   - Verifies the pinned Node and Firebase CLI by content digest, not version.
   - Resolves `main` from GitHub and fetches it from the canonical public URL into the runner's own cache. Replacement objects are ignored, the tree must match, and the clock must agree with GitHub's.
   - Verifies the controller files and trust anchor against the bytes on main.
   - Verifies the source PR and the plan PR separately: merged into main, head unchanged, required checks green, critical paths classified, founder evidence verified by the existing verifier, and every changed path identical on main.
   - Seals the functions workspace from main's blobs into a fresh directory, installs exactly the lockfile with scripts disabled, runs offline discovery, and checks the source invariants and required test files.
   - Reads the complete production inventory twice and requires it to be stable. Then it checks the exact start state and the prerequisites, and prints the readable delta and the decision fields to sign.
2. **Decision** (outside the runner): the founder signs a `parqueen-founder-deploy-decision/v1` binding every identity printed by inspect, plus a HOLD exception clause for that operation. The runner cannot sign. Signing for this purpose is **FD-G1**.
3. **Execute**: `execute` with `--decision decision.json`. It redoes every inspect check and verifies the decision, then reserves the attempt in the journal, which consumes the decision and takes the lock. It rechecks main, the decision's expiry, the inventory and the workspace. Then it launches the pinned CLI with exactly `deploy --project parkqueen-46475363-ccf36 --only functions:<id> --non-interactive`, an allowlisted environment and a one-time session the hook must consume.
4. **Outcome**: a stable after-read decides.
   - No change and the CLI exited: `not-applied`.
   - Exactly the planned transition, the predicted label, the hook consumed, and an uploaded archive equal to the sealed manifest file by file: `verified`, with a receipt.
   - Anything else: `failed`. A failed attempt blocks the next operation until a later founder decision names it in `resolves`.
   - An after-read that cannot complete leaves the attempt `unresolved`, which also blocks.
5. **Reconcile**: `reconcile --attempt <id> [--process-gone]` re-reads production for an unresolved attempt and records a terminal outcome without launching anything. After a crash during launch, `--process-gone` (the operator confirms the CLI is no longer running) is required.

`status` prints the journal: attempts, what blocks and the lock holder.

## Simulation

The test fixtures run the same runner end to end. They use disposable Git repositories, an
ephemeral anchor and keys, a fake cloud reached through the real GET adapter, and a fake CLI that
runs the workspace's real hook and deploys with an independent label and zip oracle.
Simulation uses its own journal (`journal-simulation`, environment marker). Its receipts, keys
and decisions can never satisfy production: the environment is bound into every decision, proof
and journal record, and production verifies against the anchor on main.

## Founder decisions this candidate cannot make (production stays disabled)

- **FD-G1 · Deployment signing.** Whether the existing founder key may sign `functions-deploy-go` decisions and device proofs, or another approval channel is used. No new signer and no trust-anchor change were made.
- **FD-G2 · Shared durable store.** The journal is a local filesystem store under `%LOCALAPPDATA%/ParQueen/functions-deploy`. Exclusion across machines needs a shared store with conditional writes, which is new infrastructure.
- **FD-G3 · Independent runner trust.** The runner checks its own files against main. A protected execution environment that is independent of the checkout would be new infrastructure.
- **FD-G4 · IAM.** Today any principal with deploy rights can bypass the runner. Restricting the deploy identity and adding audit alerting are IAM and cloud changes.
- **FD-G5 · Legacy route.** Keep, retire, or bring the Stage A handoff route under the same journal.

## Tests

`.github/workflows/pr-gate.yml`, step **DEPLOY GUARD**, runs
`vitest run --config scripts/ci/functions-deploy.vitest.config.mjs`, with the signing variable
forced empty. That config lists every guard suite:

- `functions-single-deploy.*.e2e.mjs`: the runner end to end. Lifecycle and T03–T13, against disposable repositories and a fake cloud. They are heavy, so the root suite does not run them (they do not match `*.test.*`).
- `functions-deploy-policy.test.mjs`: T09, T13, T15 and the gate wiring.
- `functions-deploy-artifact.test.mjs`: T01 and T02.
- `functions-deploy-authority.test.mjs`: T05 and T06.
- `functions-deploy-journal.test.mjs`: T12, including a multi-process race.
- `functions-deploy-live.test.mjs`: T10.
- `deploy-surface-check.test.mjs`: T14.
- the waitlist guard tests.

`node scripts/ci/deploy-surface-check.mjs --print` regenerates the pins for a reviewed change.
