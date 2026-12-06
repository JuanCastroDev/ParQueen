# T913 — Windows agent-account cutover and ADB containment

**Status: FOUNDER ACTION REQUIRED / NO_GO.** This is an operator-run plan, not an automated host security control, not an APK installation approval, and not evidence that the phone is isolated. Related: draft PR #409 and issue #411.

## Verified starting condition (redacted audit, December 2026)

Cursor, Claude and other agents execute as the founder's Microsoft-linked Windows account. It is a local administrator that can elevate, read the existing ADB private key, reach an active ADB server on loopback port 5037 and execute multiple ADB/Android Studio/Gradle/Capacitor routes. T913's script worked after commit `eb022da` and reported NO_GO on that account. Any repo-only installer wrapper remains bypassable under these conditions. No one has performed a device-level validation, Windows ACL repair, or account cutover.

## Stage 0: Contain exposure before setup — founder, manually

- Keep PR #409 DRAFT and issue #411 OPEN / NO_GO. Never test by trying an install on the S20.
- In the S20 settings, **manually** disable both USB and Wireless debugging while agents run. Disconnect USB from the PC; do not expose wireless debugging credentials. Revoke previously trusted debugging authorizations **only after** the founder reviews the impact on their own workflow. No agent should do this.
- The founder checks for active ADB servers or device-sharing tools and shuts them down from their **own trusted session** when appropriate. Do **not** give an agent permission to invoke `adb`, `adb kill-server`, or modify running processes. A listening port shared across Windows sessions can defeat a user-profile ACL boundary.
- Treat any provenance private-key path available to agent processes as a custody concern. `PARQUEEN_PROVENANCE_SIGNING_KEY` is a **path**, not key material, in the repository's signer code. Verify the actual target file's access privately before deciding whether the private key was exposed. Do not log the value or contents.

## Stage 1: Create a least-privileged agent identity — founder, Windows Settings

1. Open **Settings > Accounts > Other users > Add account** and create a dedicated local agent user. Use a unique password known only to the founder; do not paste it into agents or GitHub. **Set account type to Standard user**, not Administrator.
2. Ensure it is not a member of Administrators or another group that grants privileged hardware, developer, service or credential access. Do not add it to the founder's privileged groups or allow elevation with founder credentials.
3. Sign into that new account separately, set up only the developer tools and repository working directories needed for normal edit/test work. Configure Cursor, Claude and their terminal/child processes to execute **only** under this separate user. A different terminal tab or working directory under the founder's Windows login does not count.
4. Stop using autonomous agents from the founder administrator session. The founder account is reserved for privileged operator actions and signing. Review scheduled tasks, service accounts, editor extensions and background agents for continued execution as founder.
5. The agent user should not receive a copy of the founder's `%USERPROFILE%\.android\adbkey`, API signing keys, GitHub personal authentication tokens with administrative privileges, private key paths, or a writable mount of the founder's profile.

**Note:** Creating a Standard account, removing `adb.exe` from PATH, Windows PowerShell execution policy, or denying access to one Android SDK binary **does not by itself prevent** using a shared authenticated ADB server, an alternate binary, USB debugging, or wireless debugging. Device-side isolation and independent evidence are required.

## Stage 2: Protect founder-only secrets and installation state

- From a trusted founder session, privately review Windows ACLs for the original ADB key, Android SDK, founder account, and any saved or exported secrets. Remove accidental cross-account grants only after ownership and rollback impact are understood. Do not run bulk `icacls /reset`, `takeown`, registry edits, or key deletion scripts.
- The T912 installer expects its trusted founder public key and replay store at `%USERPROFILE%\.parqueen\install-gate` **under the account running the launcher**. Enroll and protect them only inside the founder-controlled profile after independent review. Do not use the agent user's profile; protect the directory and its parent against agent write/delete access.
- Founder Ed25519 **private** installation key remains outside the repo and agent environment; preferably offline or hardware-protected. The repo has not created/enrolled this key.
- Separately assess the provenance signer file path and the currently active public trust anchor. An environment variable containing the path alone is not proof the key bytes were copied; a file readable by the agent is a compromise risk. Any rekey requires staged public-trust-anchor governance, evidence signing verification, old-key revocation and rollback planning in a separate approved PR. **Do not rotate automatically or delete the old key.**

## Stage 3: Validate access **without interacting with the S20**

1. Under the **new agent user**, from a reviewed checkout of PR #409, run the read-only script using policy-permitted PowerShell 7:

   ```powershell
   pwsh -NoProfile -NonInteractive -File .\scripts\android-install\host-audit.ps1
   ```

2. Privately confirm: the agent cannot read the founder ADB key or installation-gate enrollment/ledger; has no privileged credentials; no accessible authenticated ADB server/transport is present; and no alternative reachable Android device/debugging route exists. Read-only indicators are necessary but not sufficient. A successful `Get-NetTCPConnection` reading does **not** prove access denial, and a non-listening port only proves no listener at the instant checked.
3. Obtain independent OS-identity and ACL evidence using Windows account management and read-only OS inspection, plus process-policy evidence or an **unattached emulator/test device** if needed. Do not invoke `adb` or attempt installations on the physical S20. Check for alternate SDK and scrcpy copies, USB debugging, Wireless debugging, network ADB, and inherited editor child-process identities.
4. The audit intentionally returns exit code **2**, even for `NOT_ESTABLISHED`; never treat a zero-risk-looking audit as a PASS. Save a **redacted** evidence card in issue #411. Do not publish account names, home paths, ACL SIDs, device serials, signing paths, private keys or tokens.
5. Repeat the checks after reboot and after starting the actual agents; transient port/process results are not a lasting boundary.

## Required independent evidence and acceptance

| Requirement | Required disposition |
| --- | --- |
| Agent/founder Windows logon identities differ and agent is non-admin, cannot elevate | PASS |
| Agent cannot read founder ADB key, private signing key, or write trusted public key/replay store | PASS |
| No accessible authenticated ADB server, physical USB/Wireless debugging transport, or other device bridge | PASS |
| Direct executable paths, alternate Android SDK tools, scrcpy, Gradle and Capacitor cannot reach a device under agent privileges | PASS |
| Founder and independent reviewer validate findings and resolve any credential-custody incident | PASS |
| Gate's latest exact-head CI/review, provenance, and applicable branch governance | PASS |
| Separately authorized specific APK/device/source/signer/build/time window for installation | NOT YET REQUESTED |

Any **FAIL / UNKNOWN / NOT_ESTABLISHED** means T913 remains **NO_GO**. Do not conflate passing code CI with Windows/device isolation. This cutover is reversible by stopping agents under the new identity; do not weaken the founder account or re-enable debugging to make a test pass.

**Boundaries:** No permission in this document to mutate accounts, ACLs, services, environment variables, credentials, trust anchors, the S20, production, or `main` by an autonomous agent. Those are founder-controlled, separate approvals.
