# Single-function Cloud Functions deployment

Status: **candidate, not approved.** It does not lift the backend deployment HOLD. A deploy
still needs a founder-approved HOLD exception that names the plan.

## What it is

- **`scripts/ci/functions-single-deploy.mjs`** is the only sanctioned way to
  deploy a Cloud Function. It validates a reviewed plan, builds the CLI command itself, runs
  it, and verifies the result.
- **`scripts/ci/functions-deploy-session-guard.mjs`** is registered in the
  default `firebase.json` predeploy list. Any Functions deploy from the default configuration
  that the runner did not start fails before upload.
- **Plans** live in `scripts/ci/functions-deploy-plans/<date>-<function>.json`. They are reviewed
  and merged like code, so a plan exists only once it is on `main` with founder evidence.
- **`scripts/ci/functions-deploy-live.mjs`** holds the read-only production adapters (live
  inventory and live env), and **`scripts/ci/functions-deploy-discover.cjs`** reads the
  endpoints that the source on disk declares.
- **`scripts/ci/deploy-surface-check.mjs`** runs in every PR gate. It pins the parts of the
  deploy surface that live outside `scripts/ci/` (see "Provenance").

This builds on the Stage A handoff runner (`scripts/ci/parqueen-handoff-runner.mjs`). It reuses
the same one-time loopback nonce consumed by a predeploy hook, the same pinned Firebase CLI
(15.31.0, no shell) and the same exact `FOUNDER GO` authorization line. The Stage A runner keeps
its own manifest and configuration and is unchanged.

## Plan (`parqueen-functions-single-deploy-plan/v1`)

| Field | Meaning |
|---|---|
| `project`, `region`, `codebase` | Exactly `parkqueen-46475363-ccf36`, `us-central1`, `default` |
| `function` | One plain function id. Never `default`, `functions`, a list, a group or a prefix. |
| `functionsTree` | `git rev-parse HEAD:functions` of the main commit that will deploy |
| `expectedHash` | The `firebase-functions-hash` label the deploy must produce. It is predicted from the on-disk upload, the live environment and the declared secrets. |
| `current` | The target's live hash and revision before the deploy. A plan written against a different live state is refused. |
| `runtime` | Every runtime field the target must have **after** the deploy: service account, memory (MiB), CPU (vCPU), timeout (seconds), min/max instances, concurrency, ingress, secrets (`KEY@version`), env keys, env digest. A field the source leaves unset is written as `null`. |
| `inventory` | The live function count and a digest of the names (the other functions must stay identical) |
| `founderEvidence` | `{pr, head, base, tree}` of the PR that merged the plan. It is verified with the same public verifier as the PR gate, against the trust anchor on the deploying commit. |
| `holdException` | The founder's HOLD-exception reference for this one operation |

## What the runner refuses before the CLI runs

- input other than `{root, plan}`, or a plan outside the plan directory;
- a checkout that is a link or junction, is dirty, or has untracked or ignored files in the
  upload (the CLI uploads what is on disk, not what is committed);
- `HEAD` not equal to local `main` and `origin/main`; a plan or `firebase.json` that differs
  from `HEAD`;
- a project absent from `.firebaserc`, a different region, or a different `functions/` tree;
- a `firebase.json` with any functions codebase other than the single `default` one (CLI
  15.31.0 treats a selector that names a codebase as the whole codebase);
- founder evidence whose PR head is absent locally or has a different `functions/` tree from
  the one being deployed (tree equality, not ancestry, so squash merges still bind);
- a target that matches zero or several discovered endpoints (prefix and group rules of CLI
  15.31.0);
- source-declared options for the target that differ from the plan;
- a live inventory that differs in count or names, or a live target whose hash, revision, env
  keys or env digest differ;
- a live target that is not `ACTIVE`, serves split traffic, or whose live env does not match its
  own recorded env digest;
- any function currently serving a refused revision, on any traffic share;
- dotenv files in the upload that, loaded by the pinned CLI's own loader, give env keys or an
  env digest different from the plan (the CLI deploys and hashes that env, not the live env);
- a predicted hash that differs from `expectedHash`;
- an `expectedHash` on the refusal list (`sendMessage` `7bf241d5…` and `generateSmartReplies`
  `f19ec110…`);
- the waitlist anti-downgrade guard refusing;
- founder evidence that is missing or rejected;
- an approval line different from the one printed, or a CLI version other than 15.31.0.

**Approval binds the plan and the live state.** The printed line is
`FOUNDER GO <project> functions:<id> <head> plan:<16 hex> live:<16 hex>`: the first 16 hex of
the plan file's sha256 and of the before-inventory's sha256. Editing the plan, or any live
change between `prepare` and `execute` (a revision, hash, traffic or runtime field of any
function), changes the line, so an earlier approval no longer matches and the run is refused.

The command is always `firebase deploy --project <project> --only functions:<id> --non-interactive`.

## After the CLI

The runner reads the full live inventory again and writes a receipt. **VERIFIED** only if all
of these hold:

- the CLI exited 0;
- the predeploy hook consumed the session;
- no function was added or removed;
- every other function is identical in every recorded field;
- the target has the planned hash, a new revision, state `ACTIVE`, exactly the planned
  runtime fields, and serves 100% of traffic from that new revision;
- no other function's traffic changed.

Anything else is **FAIL**: stop and escalate. The receipt records digests of both inventories.

A failed CLI run, an interrupted run (the launcher throws) and a partial deploy still produce a
receipt: the runner always reads the after-inventory and lists every change, and marks the run
unverified. If the after-inventory cannot be read, the receipt says so and the live inventory
must be checked by hand before anything else. Any function left serving a refused revision
(`sendmessage-00010-ney`, `generatesmartreplies-00015-qeb`) is a problem in the receipt.

## Production adapters (read-only)

| Adapter | Source | Fails closed on |
|---|---|---|
| `listFunctions` | Cloud Functions v2 `functions.list` for `locations/-` (every page), plus Cloud Run `services.get` for each function's service | unreachable locations, a duplicate id, pagination that does not end, non-GEN_2, a missing field, a function and service that disagree, a service whose observed generation lags or that is reconciling, traffic that does not sum to 100 or that cannot be resolved to a revision, an unknown memory or CPU unit |
| `liveEnv` | Cloud Functions v2 `functions.get` | a record for a different function or region |
| `discover` | `functions-deploy-discover.cjs`, run in a child process with a minimal environment against the on-disk `functions/` | a load error, or no endpoints |
| HTTP client | the pinned CLI's own client and the founder's CLI login | any host other than `cloudfunctions.googleapis.com` and `run.googleapis.com`, any non-https URL, any non-GET request, a CLI that is not 15.31.0 |

**Hash inputs.** CLI 15.31.0 hashes `sha1(sourceHash + sha1(env) + sha1(secretVersions))`.
The env it hashes is the live env without platform-set keys, and it **includes**
`FIREBASE_CONFIG` and `GCLOUD_PROJECT`. The user env recorded in plans and rows excludes those
two. `liveEnv` therefore returns the hashed env; `envKeys` and `envDigest` describe the user env.

**Read-only verification against production (2026-12-19).**
- The adapters listed 53 functions, all ACTIVE, GEN_2, with a hash label and one serving
  revision each.
- Each target's row matched its live configuration.
- From the exact deployed source trees, the hash prediction reproduced both live hashes
  (`sendMessage` and `generateSmartReplies`) bit for bit.
- Both of those functions currently serve a refused revision. That is expected, and it is why
  `prepare` today refuses any plan until they are replaced.

`prepare` performs no write. A dry run of `prepare` for a real plan is still required before
first use, together with the HOLD exception.

## Provenance (Option 1)

Every file under `scripts/ci/` is provenance-critical, so the guard, its adapters, the plans
and the pins change only with founder evidence. Four inputs that register or scope the guard
live elsewhere and are pinned in `scripts/ci/deploy-surface-pins.json`:
- `firebase.json` without its `hosting` key;
- every other root `firebase.*.json`, also without `hosting` (an alternate configuration is
  how a deploy skips the predeploy hooks);
- `.firebaserc`;
- `scripts/release-preflight/waitlist-deploy-guard.mjs`.

The PR gate runs `deploy-surface-check.mjs` on every PR. A change to any of those inputs fails
the gate unless the pins change in the same PR, which makes the change provenance-critical.
Hosting-only `firebase.json` edits are not pinned, so the narrow Hosting route and both
exact-SHA Hosting baselines are unaffected. The guard's tests run in the gate for every
`scripts/ci/` or Functions change.

## Threat analysis

This guard prevents **accidental** expansion of a deploy. It does not prevent a **deliberate**
bypass by someone who holds deploy permissions: that is an IAM question (below).

**Prevented (accidental expansion):**
- `firebase deploy` and `--only functions` or `functions:default` from the default
  configuration;
- `npm run deploy` in `functions/` (whose script is `firebase deploy --only functions`);
- `--except hosting`;
- a mistyped or extra selector, since the runner builds the only selector;
- a stale or other branch, uncommitted or untracked files, a moved `main`, or a wrong project;
- redeploying a contained revision.

**Not prevented. These are deliberate bypasses by a principal who holds deploy permissions:**

| Path | Why the guard cannot stop it |
|---|---|
| `firebase deploy --config other.json` | The CLI runs only the predeploy hooks of the configuration it loads. Committing such a file with a `functions` section fails the deploy-surface check, but a file that is never committed is not seen. |
| Setting the session variable by hand | The nonce is single-use, expires, and is accepted only by the runner process that minted it. A same-user process that reads a live runner's environment during its window could still race it. |
| `gcloud functions deploy`, `gcloud run deploy`, the Cloud Functions or Cloud Run APIs, the console | No Firebase hook runs |
| `gcloud run services update-traffic` to an old revision | It changes serving without a deploy. Old revisions are retained. |
| Another Firebase CLI version or a modified CLI | It would still run the default hook, but nothing binds the selector |

**The predeploy hook never sees `--only`.** CLI 15.31.0 gives hooks only `GCLOUD_PROJECT`,
`PROJECT_DIR` and `RESOURCE_DIR`. The hook proves only that a live runner session launched the
deploy for this project, checkout, commit, configuration and upload bytes. Exact-target
enforcement is the runner building the argument list.

## IAM (assessed separately; not changed)

Deliberate bypass can be prevented only by limiting who can deploy:
- a dedicated deployer service account holding the deploy roles;
- people holding no direct deploy roles;
- an Organization Policy or Cloud Audit Logs alerting on any
  `google.cloud.functions.v2.FunctionService.UpdateFunction` or Cloud Run
  `ReplaceService`/`UpdateService` not attributable to a recorded receipt.

These are founder decisions outside this change.

## Recovery without restoring contained behaviour

- **Never** route traffic to, or redeploy, a revision whose hash is on the refusal list.
- If the new revision misbehaves, deploy a corrected reviewed commit through a new plan.
- To take a function out of service, merge a reviewed change setting
  `ingressSettings: 'ALLOW_INTERNAL_ONLY'` and deploy it through a plan. Old clients then get
  an error and nothing is processed.
- Direct traffic or ingress edits are not part of this procedure: they drift from the recorded
  source and bypass the receipt.

## Interactions

- **Narrow client releases** (`scripts/ci/release-exact-sha.mjs`) forbid changes to
  `scripts/release-preflight/` and to `firebase.json` beyond hosting headers, relative to a
  production baseline. A narrow Hosting release is cut from its baseline, so this main-line
  change is not part of one.
- **Founder evidence** expires after 30 days (`MAX_EVIDENCE_LIFETIME_MS`). A plan deployed
  later needs fresh evidence.
