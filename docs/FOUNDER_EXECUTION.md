# Founder execution

This is the single maintained runbook for future open, reviewed candidates. Historical PR-specific wrappers are evidence, not supported entrypoints. PR433 and T937 are complete: do not execute their old handoffs again. Backend deployment HOLD is unchanged.

## Authority and prerequisites

Only the founder may run genuine private validation and separately authorize signing. The controller does not publish evidence, run CI, change readiness, merge or deploy. Synthetic tests do not grant founder approval.

Run the controller from a **clean physical trusted-main checkout**, with both local `main` and `origin/main` matching authoritative GitHub main. Its controller, signer, public verifier, guard and anchor must match main. A new unmerged controller must never receive an actual founder key. For this tooling change's own review, use the existing trusted-main procedure; activate this controller only after its reviewed merge.

Required inputs: installed Node/Git/GitHub CLI, authenticated read access to the repository, exact reviewed open PR/head/base/tree, clean candidate checkout with locked dependencies installed, candidate objects available in the trusted checkout, genuine successor in founder-controlled storage and the active public key ID from the existing trust anchor. Normal repository governance still applies. The controller will refuse missing, dirty, obsolete or changed inputs; it will not fetch, reconcile or repair them.

Use an existing output parent outside **every** repository checkout, such as a founder-controlled local application-data directory. Resolve junctions/symlinks before supplying paths. Every preparation creates a unique directory; each execution uses a new attempt. Keep this local storage private and backed up. It contains local paths and execution logs; sanitize review handoffs. Do not put a private key in the candidate, trusted checkout or execution directory.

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
$OutputRoot = Read-Host 'Existing physical output parent outside all checkouts'
& $Node $Controller prepare --pr $Pr --head $Head --base $Base --tree $Tree --candidate $Candidate --successor $Successor --key-id $KeyId --output-root $OutputRoot
if ($LASTEXITCODE -ne 0) { throw 'Preparation blocked; inspect the reason. Do not continue.' }
```

Save the returned `session` path. It contains an immutable manifest binding candidate and trusted code, changed files, runner/suite, package/lock identities, installed runner entry, Node and genuine artifact. Manifest/receipts are unsigned operational records; they do not replace signed v1 evidence or prove a compromised workstation trustworthy.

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

## Publication handoff

Only after separate authorization, use the unchanged repository publication procedure: preserve original signed bytes, create the exact-head evidence ref without overwrite, fetch independently, require byte equality and trusted public verification, then run the applicable checks. Do not use historical bootstrap exceptions. The local workflow never performs these remote actions. Retire completed candidate instructions without deleting their evidence.
