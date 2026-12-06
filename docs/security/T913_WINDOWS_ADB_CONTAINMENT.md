# T913 — Windows/ADB containment audit (operator-run, read-only)

**This is a test aid, NOT a host lockdown tool and NOT proof of agent isolation.**

The T912 repository gate cannot intercept direct `adb.exe`, Gradle's `installDebug`, Capacitor `run`, Android Studio's Run action, an existing ADB server, or a separately authorized Android Debug Bridge key. An agent that shares the founder's Windows login may access the same `%USERPROFILE%\.android\adbkey` and ADB server socket, bypassing the repo gate entirely. Changing `PATH`, adding an npm command, or editing Gradle is insufficient.

## Safe read-only audit, on the agent's Windows account

From a PowerShell session **under the same Windows identity used by Cursor, Claude or Codex**, at the repository root, use PowerShell 7 (`pwsh`) if its execution policy permits local scripts:

```powershell
pwsh -NoProfile -NonInteractive -File .\scripts\android-install\host-audit.ps1
```

On the audited Windows machine, Windows PowerShell 5.1 was blocked by `Restricted` execution policy; PowerShell 7 was able to run the audit. If `pwsh` is unavailable or its execution policy prevents execution, stop rather than forcing `-ExecutionPolicy Bypass`. Follow an approved policy instead. Linux `pwsh` runs only exercise the non-Windows path and cannot establish Windows host isolation.

This script does **not invoke ADB**, enumerate phone details, connect to devices, stop a server, change files/ACLs, or install anything. It reports basic ADB-key readability and exposure indicators. Treat missing info as **UNKNOWN**, not PASS. Do not paste local usernames, device serials, complete file paths, ACL identities, key contents, or other secrets into a public issue.

## Required containment before any founder-authorized install

1. **Separate OS identity:** Agents must run with their own unprivileged Windows identity. If agents share the founder's Windows login or run elevated, the boundary is **NOT ESTABLISHED**. A Windows local account alone is insufficient if that account can elevate or read the founder's files.
2. **Device authorization:** USB debugging and Wireless debugging should be OFF while agents run, unless the phone is in exclusive founder custody. Revoke prior unauthorized debugging keys manually in Android Developer Options if needed. DO NOT run `adb devices` or other ADB commands from an agent context to “check” isolation; such invocations can launch ADB servers or interact with an attached device.
3. **ADB private key:** Founder-approved `adbkey` must be readable only by the authorized founder Windows account, not by agent accounts or CI. Check alternate `ADB_VENDOR_KEYS` and existing ADB server access. Restrict privileged/elevated access to the founder only.
4. **ADB server boundary:** A running ADB server, usually on loopback port 5037, can expose the phone to other processes even when an agent cannot read the private key. A port scan alone cannot prove permissions. Avoid a shared ADB server and fully disconnect the device from agent-controlled processes.
5. **Other install tools:** The founder must demonstrate that an agent cannot use absolute-path `adb.exe`, Android Studio, `gradlew installDebug`, `cap run android`, Android Device Manager, or network-based ADB to mutate the S20. Prove this without experimenting on the phone: use OS process-policy evidence, separate-account access controls, and controlled tests using an unattached test device or emulator.
6. **Signing key and replay store:** Generate founder Ed25519 private key OFFLINE, never expose it to agents. Protect the public-key enrollment and `used` ledger from agent write/delete access using Windows ACLs and distinct accounts. The repo script uses POSIX modes as hints; Windows security is enforced with ACLs, not `mode: 0o700`.
7. **Binary execution trust:** Run the launcher and Android SDK tools from a reviewed, founder-controlled checkout and PATH. The repo's `git rev-parse HEAD` matches the approval claim, but **does not establish a clean build, reproducible APK, or safe executable lookup**. Verify release provenance independently. Do not execute a compromised agent-created tool from PATH.
8. **Authorization expiry:** The launcher verifies founder signature and expiry at start, after device/APK preflight, and again after consuming the single-use nonce immediately before issuing `adb install -r`. The host clock is not a trusted remote timestamp: a privileged attacker or OS time change can undermine expiry. A denied or failed attempt requires a fresh founder approval.

## Evidence card (complete privately)

- Agent Windows OS identity and founder identity proven different (redacted): PASS / FAIL / NOT_ESTABLISHED
- Agent cannot read founder `adbkey`, `ADB_VENDOR_KEYS`, or replay store: PASS / FAIL / NOT_ESTABLISHED
- Agent cannot access founder's ADB server / USB / Wireless debugging transport: PASS / FAIL / NOT_ESTABLISHED
- Full executable-path installation routes denied by OS/device controls: PASS / FAIL / NOT_ESTABLISHED
- Founder private Ed25519 key never enters agent environment: PASS / FAIL / NOT_ESTABLISHED
- Candidate APK SHA, signer, build variant, device package/signer and exact source release evidence: PASS / FAIL / NOT_ESTABLISHED
- Founder explicitly approved the one-time APK/device/install operation: PASS / FAIL / NOT_ESTABLISHED

**Disposition:** If ANY line is FAIL, UNKNOWN, or NOT_ESTABLISHED, **NO_GO**. Complete this outside agent-controlled workflows. There is no authorization to run a real S20 test as part of this audit.
