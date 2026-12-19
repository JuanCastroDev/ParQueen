# Founder execution

This is the single maintained runbook for future open, reviewed candidates. Historical PR-specific wrappers are evidence, not supported entrypoints. PR433 and T937 are complete: do not execute their old handoffs again. Backend deployment HOLD is unchanged.

## Authority and prerequisites

Only the founder may run genuine private validation and separately authorize signing. The controller does not publish evidence, run CI, change readiness, merge or deploy. Synthetic tests do not grant founder approval.

Run the controller from a **clean physical trusted-main checkout**, with both local `main` and `origin/main` matching authoritative GitHub main. Its controller, signer, public verifier, guard and anchor must match main. A new unmerged controller must never receive an actual founder key. For this tooling change's own review, use the existing trusted-main procedure; activate this controller only after its reviewed merge.

Required inputs: installed Node/Git/GitHub CLI, authenticated read access to the repository, exact reviewed open PR/head/base/tree, clean candidate checkout with locked dependencies installed, candidate objects available in the trusted checkout, genuine successor in founder-controlled storage and the active public key ID from the existing trust anchor. Normal repository governance still applies. The controller will refuse missing, dirty, obsolete or changed inputs; it will not fetch, reconcile or repair them.

Designate one stable founder-controlled output parent outside **every** repository checkout, such as a local application-data directory. Use that same root for every operation on a candidate. Resolve junctions/symlinks before supplying paths. Each head has one exclusive `candidate-<head>` directory within that root; repeated preparation returns `EXISTING_SESSION` instead of creating a replacement. Each execution attempt still has a unique UUID and preserves prior attempts. Keep this storage private and backed up. It contains local paths and execution logs; sanitize review handoffs. Do not put a private key in a checkout or execution directory.

Location checks must positively establish that the parent is outside a repository. Missing Git, process failure, permissions, dubious ownership and unknown diagnostics block preparation/reporting. A generic nonzero exit is not proof of an external location. Correct the environment through ordinary reviewed procedures; do not override the check.

Candidate lifecycle enforcement is scoped to this designated storage root. It is not a machine-wide or cross-device registry. The founder must inventory all prior roots/attempts before preparation and must never choose a different root to bypass retirement, a lock or unknown signing history. Old PR/UUID sessions for the same head in the selected root block automatic adoption. Operational manifests/receipts now use workflow schema v2; old records are preserved, not converted or rebound. The signed provenance evidence schema remains v1 and is unchanged.

## Prepare (no private validation or signing)

The following PowerShell template is for a future candidate, not PR433. Enter the independently reviewed identities; do not substitute a merge SHA for its signed candidate SHA.

```powershell
$Trusted = Read-Host 'Physical path of clean trusted-main checkout'
$Node = (Get-Command node -CommandType Application).Source
$Controller = Join-Path $Trusted 'scripts/ci/founder-workflow.mjs'
Set-Location -LiteralPath $Trusted
Get-ChildItem Env: | Where-Object Name -Match '^PARQUEEN.*SIGNING.*KEY' | Remove-Item
$Pr = Read-Host 'Open reviewed PR number'
$Head = Read-Host 'Exact reviewed head SHA'
$Base = Read-Host 'Exact authoritative main/base SHA'
$Tree = Read-Host 'Exact reviewed tree SHA'
$Candidate = Read-Host 'Physical clean candidate checkout path'
$Successor = Read-Host 'Existing genuine successor artifact path'
$KeyId = Read-Host 'Active public signing key identifier (not a key path)'
$OutputRoot = Read-Host 'Designated stable physical output parent outside all checkouts (never a bypass root)'
& $Node $Controller prepare --pr $Pr --head $Head --base $Base --tree $Tree --candidate $Candidate --successor $Successor --key-id $KeyId --output-root $OutputRoot
if ($LASTEXITCODE -ne 0) { throw 'Preparation blocked; inspect the reason. Do not continue.' }
```

Save the returned `session` path. `EXISTING_SESSION` means resume that exact history, not permission to sign again. Retirement or an outstanding phase lock refuses repeated preparation. Incomplete manifests, duplicate/legacy same-candidate directories and changed request inputs require controlled review. No automatic repair/import is performed. The immutable manifest binds candidate and trusted code, changed files, runner/suite, package/lock identities, installed runner entry, Node and genuine artifact. These unsigned records do not replace signed v1 evidence or prove a compromised workstation trustworthy.

## Validate (separate founder action)

```powershell
$Session = Read-Host 'Exact physical session path returned by prepare'
& $Node $Controller validate --session $Session
if ($LASTEXITCODE -ne 0) { throw 'Validation blocked; retain all artifacts.' }
```

Success is `VALIDATED`, with actual native exit 0 and a consistent machine report of 11 executed/passed, zero failed/skipped. Capture the returned validation attempt path. `receipt.json` records actual UTC instants, monotonic elapsed time, native outcome, manifest/log/report/native-record hashes and result counts. There is no key prompt or signing in this phase. Repeating this command reuses a complete eligible receipt rather than rerunning its suite. An incomplete attempt has no successful receipt.

## Sign (separate, explicit founder action)

```powershell
$Validation = Read-Host 'Exact VALIDATED attempt path'
& $Node $Controller sign --session $Session --validation $Validation
if ($LASTEXITCODE -ne 0) { throw 'Signing workflow blocked; do not assume signing succeeded.' }
```

Prompt 1 is **CONFIRMATION ONLY**: type exactly `SIGN PR` followed by that PR's number, for example `SIGN PR12345`. Do not enter a path here. A mismatch refuses signing without requesting a key. Prompt 2 is **KEY PATH ONLY**: enter the existing founder-controlled private-key path, never key contents. The locator is passed only to the existing trusted signer, not persisted in manifests or command arguments. Child environment cleanup occurs in finally; inherited signing variables are cleared inside the controller. Clear them in the launching shell too, as shown above.

The controller checks eligibility again around prompts. The signer runs from its physical trusted cwd and absolute physical entry, retaining its own safeguards. No symlink-preservation workaround is used. Its default expiry remains 14 days after actual validation completion; maximum accepted evidence lifetime remains 30 days. This controller uses the existing default, refuses older validation receipts and does not extend expiry.

Success requires native exit 0, the signer completion marker, exact nonempty signed artifact, trusted public verification, canonical byte equality and another public verification. Only `VERIFIED` means the local workflow completed. It is not merge or publication approval.

## Status, recovery and retirement

```powershell
& $Node $Controller status --session $Session
# Only after a prior signing attempt needs verification, not another signature:
$Signing = Read-Host 'Exact existing signing attempt path'
& $Node $Controller verify --session $Session --signing $Signing
# When the instructions are obsolete; never deletes evidence:
& $Node $Controller retire --session $Session
```

`status` distinguishes current eligibility, stale/unavailable remote inputs, retained attempt state and an outstanding lock. `STALE_OR_UNAVAILABLE` is not authorization. `BLOCKED` and `OUTCOME_UNKNOWN` never imply successful validation or signing. Error output uses value-free reason codes; retain local attempt diagnostics.

- Declined confirmation with a complete current validation receipt: invoke the separate sign phase later; do not rerun the suite.
- Interrupted validation without a receipt: preserve artifacts. An explicit validate invocation may create another attempt if there is no outstanding lock or ambiguous signature. It never reconstructs timestamps or exit codes.
- Existing signing attempt: sign refuses a second attempt. Use verify to recover only when actual successful native metadata, marker, artifact and complete validation receipt are retained. Never blindly re-sign. Missing/inconsistent native metadata remains blocked even if a file exists.
- Process interruption leaving `phase.lock`: no automatic lock stealing/removal. Stop for controlled review, establish whether a child remains alive and inspect all possible outputs. The initial controller deliberately has no force/reset operation. Do not start a new session merely to evade an unknown signing outcome.
- Failed signing or incomplete signer receipt: preserve it and seek review; no automated retry is provided. This conservative limitation is preferable to bypassing an incomplete execution record.
- Changed head/base/main, inputs, active key, expired receipt, merged/closed PR or retirement: execution refuses. Equal trees do not authorize a new identity. Retired sessions remain readable; historical cryptographic inspection uses the existing public verifier separately and is not current release approval.

On POSIX, invoke the same absolute Node/controller paths with quoted arguments from the physical trusted checkout. No PowerShell wrapper is required. Windows junction/argument behavior is covered by focused tests; Linux must pass its own platform checks before cross-platform support is claimed.

PR Gate now classifies `scripts/ci/**`, relevant root configuration/dependencies, workflow changes and fail-closed/release-dispatch paths as TOOLING. Its explicitly named `TOOLING — Linux founder validation (exact candidate)` step runs after the unchanged trusted-base provenance guard. It creates a clean detached checkout at the exact requested head, installs the root lock with `npm ci`, and runs the four original focused files plus tooling-integration and descriptor-read contracts with two workers and unchanged test limits. All prior assertions remain. The initial inventory grew from138 to148 across six files (127 original,12 integration,9 read cases); its historical validation evidence remains valid for its recorded identities.

The current declared inventory is **160 cases across six files:127 original,24 tooling integration,9 descriptor-read**. Windows diagnostics showed that three routing groups accumulated8/8/14 real Bash executions beyond the existing5s per-test limit. Their same15 old/current fixture pairs now have individually identified cases, adding12 test identifiers while preserving every fixture, historical-baseline comparison, category assertion and failure check. Each pair still runs both real Bash workflow bodies. The5s limit, two workers and Bash behavior are unchanged; no timeout override, mock substitution or exclusion is permitted. Future intentional inventory changes require an explicit reviewed update.

The step records actual SHA/tree/platform, lock hash, selected files, native status, timestamps, counts and report/log hashes outside the checkout. The existing pinned artifact action preserves only these records, including failures. Missing/inconsistent reports or identity drift fail the step. Only an actual Linux process with consistent passing results prints `FOUNDER_TOOLING_LINUX_VALIDATED`. A skipped step or an overall green Gate without its execution/report is insufficient. Workflow edits still select every existing broad validation category; no original obligations were removed.

This integration has only local synthetic validation until normal CI is separately authorized. Linux execution remains unverified before that run. Initial adoption still requires independent review, ordinary applicable checks, fresh exact-head founder evidence through the existing trusted-main procedure, authorized publication/merge and merged-SHA validation. The unmerged controller must not handle actual signing material.

A global candidate registry would be needed to enforce lifecycle history across arbitrary roots/devices. That would add durable global ownership, migration/backup and concurrency decisions. It is outside this small controller. Until separately approved, the single-root rule is an operational responsibility, not a claimed technical global guarantee.

Regular evidence reads use one descriptor for metadata checks and bytes, with guaranteed closure and before/after named identity, physical-path and metadata checks. Available no-follow/nonblocking flags are used; Windows does not supply those POSIX flags, so it relies on the retained type/path/identity checks before reading. Unusable or zero file identities fail closed. Filesystem metadata precision varies; this is not atomic directory traversal, an immutable content snapshot or authentication of unsigned receipts. Continue to use founder-controlled local storage, digest correlation and independent public signature verification. Linux behavior and CodeQL resolution require actual CI confirmation.

## Publication handoff

Only after separate authorization, use the unchanged repository publication procedure: preserve original signed bytes, create the exact-head evidence ref without overwrite, fetch independently, require byte equality and trusted public verification, then run the applicable checks. Do not use historical bootstrap exceptions. The local workflow never performs these remote actions. Retire completed candidate instructions without deleting their evidence.
