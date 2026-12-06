# T912: Android APK installation authorization gate (draft)

**T913 follow-up:** See [Windows/ADB containment audit](T913_WINDOWS_ADB_CONTAINMENT.md). CI can validate this script's offline behavior, but only founder-controlled host setup can prevent direct ADB bypass.

**Disposition:** CODE CANDIDATE ONLY. This file, its tests, and the launcher do not authorize an Android install, Android Studio deployment, production rollout, Firebase changes, or Street Intelligence activation.

## Why / boundaries

T911 (#408) is merged but not installed on the Galaxy S20. An earlier unauthorized Street Intelligence APK replaced a known-good S20 build. A build command is not approval to replace the app.

The repo audit at main 71ff6d0192467e81068c2e46a1b44464bb639ffb found:
- \`scripts/android-development-build.mjs\`: builds/syncs \`assembleDebug\`; explicitly **does not install**.
- \`scripts/android/build-street-intel-qa.mjs\`: builds a separate \`app.parqueen.qa\` emulator-focused package; **does not install**.
- \`package.json\`: offers \`android:dev:apk\` / \`cap:sync:android\` but no app-install script.
- Android Gradle and Capacitor tooling CAN install via \`installDebug\`, Android Studio Run, \`cap run android\`, or direct \`adb install\`. Agents and external tools can also invoke ADB outside these repo scripts. Repository search is not proof that every local/agent action was enumerated.
- Old onboarding instructions mention \`adb install -r\`, but that instruction is NOT standalone permission.

**Security limit:** This launcher cannot enforce a host-wide policy. An agent with direct ADB access, the ability to modify the launcher, a founder private signing key, or write access to the replay ledger can bypass some or all guarantees. **Do not call the device protected until host-level controls are set.**

## Founder custody requirements (manual, outside agent sessions)

1. Establish a dedicated, founder-controlled Windows account / protected execution session that agents cannot impersonate. Remove/deny agents' access to ADB device authorization keys and USB debugging; avoid running agents as the same Windows user that owns the ADB authorization key. PATH edits alone are not access controls. Revoke unwanted Android USB-debugging authorizations.
2. Generate an **Ed25519** key pair using trusted local tools outside the agent context. Keep the private key offline or in a hardware/protected signer unavailable to automation. Do not store it in the repo, chat, CI secrets accessible to agents, environment variables, or the shared user home.
3. Install the reviewed public key at \`%USERPROFILE%\.parqueen\install-gate\founder-public-key.pem\` under the controlled account. Lock down its Windows ACL and the \`used\` replay directory. The code will **deny all installs** when this public key is absent. No CLI key override exists.
4. For each desired operation, collect read-only device identity, the existing APK signer, new APK signer, APK SHA-256, exact source SHA, package ID, and build variant. Create a JSON claims object in the exact format below. Generate a fresh cryptographically random nonce and a 5-minute-or-shorter UTC window.
5. From the **separate trusted signing environment**, create an Ed25519 signature of the exact UTF-8 bytes \`JSON.stringify(claims)\` (no indent or line ending). Base64-encode the raw 64-byte signature. Store \`{"claims":{...},"signature":"..."}\` in a **private local file**. Do not publish the device serial or authorization JSON.
6. In the founder-controlled host session, run the launcher after reviewing its exact source. Keep ADB disconnected/denied in agent sessions. Grant no blanket permission to install or uninstall.

## Signed approval fields

\`\`\`json
{
  "claims": {
    "schema": "parqueen-android-install-v1",
    "action": "install-replace",
    "deviceSerial": "REPLACE_WITH_PRIVATE_ACTUAL_SERIAL",
    "deviceModel": "SM-G981U1",
    "packageId": "app.parqueen",
    "apkSha256": "64 lowercase hex characters",
    "apkSignerSha256": "64 lowercase hex characters",
    "installedSignerSha256": "64 lowercase hex characters",
    "sourceCommit": "40 lowercase hex characters",
    "buildVariant": "debug",
    "issuedAt": "2026-12-05T20:00:00.000Z",
    "expiresAt": "2026-12-05T20:05:00.000Z",
    "nonce": "32 to 64 random lowercase hex characters"
  },
  "signature": "BASE64_ED25519_SIGNATURE_OVER_COMPACT_JSON_CLAIMS"
}
\`\`\`

Dates above are only an illustrative **expired** example, not authorization. The approval action is **replacement only**, never fresh install, uninstall, downgrade, or data clear. Debug/release must match APK metadata; device/installed APK must match the authorized model, serial and signer. The installed signer must equal the new APK signer. This is designed to preserve data, session, and App Check identity; it cannot prove those remain operational after upgrade.

## Running (only after founder review, host isolation and signed approval)

\`\`\`sh
npx vitest run scripts/android-install/gate.test.mjs
npm run test:android-install-gate
node scripts/android-install/gate.mjs --apk ABSOLUTE_PATH_TO_REVIEWED_APK --approval ABSOLUTE_PATH_TO_PRIVATE_APPROVAL_JSON
\`\`\`

Requires \`node\`, \`git\`, Android SDK \`aapt\`, \`apksigner\`, and \`adb\` on the trusted operator PATH. The CLI intentionally has no install-bypass, \`--force\`, public-key override, or \`--device\` flag. It verifies Ed25519 signature and expiry at start, just before replay consumption, and again after consumption immediately before install; exact source commit, APK hash/package/debuggability/signing certificate, physical device model, installed package location/certificate, and rechecks hash. It creates an exclusive replay receipt **before** issuing \`adb -s SERIAL install -r\`. Any failed install consumes the authorization; a new founder signature is required. It does not make an app/data backup and does not perform functional QA.

## What this does NOT establish

- An agent with direct ADB access can still execute \`adb install\` or \`adb shell pm clear\` without using this tool.
- Android Studio, Gradle \`installDebug\`, Capacitor \`run\`, and external launchers are not intercepted.
- The repo cannot enforce Windows ACLs, physical USB custody, private-key custody, or replay-log integrity.
- A signed hash does not prove the APK was built reproducibly from the claimed source SHA; require separate exact-SHA build provenance and release gate results.
- This is an S20-specific, \`app.parqueen\`-only initial prototype. It does not authorize use for \`app.parqueen.qa\` or other devices.
- No physical device, actual ADB, genuine APK, or production release has been tested in this PR. Fake ADB tests are unit tests only.

## Review / acceptance checklist

- [ ] Complete an independent security review of signer, source identity, replay, time, and TOCTOU handling.
- [ ] Verify the mock tests and normal PR Gate / private provenance pass for the *exact head*.
- [ ] Complete host-level denial tests: an unprivileged agent cannot run ADB against the S20, including absolute binary paths, Android Studio and Gradle routes.
- [ ] Enroll a founder-controlled key and protect public-key/ledger ACLs without exposing the private key.
- [ ] Confirm the real installed S20 build against the verified baseline and investigate any unexpected build identity before proceeding.
- [ ] Separately approve a frozen, narrow T911 Android release candidate; test its signing, app-data preservation, and login/Mapbox/App Check behavior.
- [ ] Only then request one separate signed, single-use founder install authorization. Never infer it from a merge, green CI, or this PR.

Do not merge or install under the authority of this document.
