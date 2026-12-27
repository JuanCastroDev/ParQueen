# Launch configuration: ending support for old clients

Nothing here has run. Backend HOLD is in force.

## Two configurations

| | Transition (rollout) | Launch |
|---|---|---|
| Rules | `firestore.rules` | `firestore.launch.rules` (generated) |
| Firebase config | `firebase.json` | `firebase.launch.json` (written at deploy time, not committed) |
| Functions setting | none | `PARQUEEN_LEGACY_CLIENTS=off` (`launch/functions.launch.env`, generated) |

`node scripts/release/launch-config.mjs` writes the two committed generated files
from `firestore.rules`; with `--config` it writes `firebase.launch.json`, which
the deploy surface guard does not allow in the repository. `scripts/release/launch-config.test.mjs` fails when they are
stale, or when `firestore.rules` gains a `legacy*` switch the generator does not
list. `firestore.rules.launch.test.ts` runs the generated rules in the emulator.
Never edit the generated files.

## What launch closes

| Old-client allowance | Closed by |
|---|---|
| Reading another driver's root account record | `legacyPeerUserReadAllowed` |
| Writing a report directly (no server evidence or rate limit) | `legacyClientReportCreateAllowed` |
| Creating a pair chat directly | `legacyClientChatCreateAllowed` |
| Listing or reading claimed Pings | `legacyClaimedPingListAllowed` |
| Listing open Pings, which ignores blocks | `legacyOpenPingListAllowed` |
| Sign scan with no AI photo consent | `PARQUEEN_LEGACY_CLIENTS` |

Enforcement is by Rules and functions only. No client version number is trusted:
an old or modified client is refused because the path is closed.

Not closed by this: the scan consent field is still the app's own assertion, and
`analyzeSign`, `generateListingDescription` and `generateSmartReplies` do not
enforce App Check.

## Chat context lines in installed builds

A two-person chat carries a context line (`relatedSpotTitle`) written by whichever app created the chat: up to 200
characters, not moderated. The new app does not show it. Builds made before this release do, so for them:

- a line can be read before `screenClientChat` clears it, and until that function is deployed nothing clears it
  (the rules step comes before the function steps);
- lines on chats created before the function exists stay. Nothing removes them; a cleanup would write live data
  and needs its own approval;
- `main`'s rules already allow all of this today.

This ends only when those builds are retired. The launch rules stop a client creating such a chat, but remove no
stored text.

## Retiring installed builds

Do this before the launch rules, using the table below:

1. App Store Connect → TestFlight: expire builds 1 to 14 of version 1.0 once the new build is installed.
2. Replace the sideloaded `app.parqueen` on the founder's S20, and confirm that no other APK was shared.
3. Confirm the live web version is the new one, and reload any tab left open.
4. Set `minIosBuild` and `minAndroidBuild` (below). Old builds do not read them, so this does not replace steps 1 to 3.

## Switching to launch

1. All backend steps in `PR447-BACKEND-ROLLOUT.md` are done, including both
   backfills and `discoverPings`.
2. The new apps are available to every tester who must keep working, and installed builds are retired (above).
3. `node scripts/release/launch-config.mjs --config`, then
   `firebase deploy --config firebase.launch.json --only firestore:rules`
4. Add the line in `launch/functions.launch.env` to the project's functions env
   file and deploy `analyzeSign`.

Roll back: deploy `firestore.rules` with `firebase.json`; remove the line and
deploy `analyzeSign`.

## Minimum supported version (what an old app shows)

Android and iOS builds from this release read `appConfig/client`:
`minAndroidBuild`, `minIosBuild` (numbers; Android `versionCode`, iOS build
number). A lower build shows a full-screen "Update ParQueen" message. A missing
document or failed read shows nothing. Set it in the Firebase console.

It cannot reach builds already installed: they do not read the document. They see
refused requests after launch. It is also not a security control.

`android/app/build.gradle` defaults `versionCode` to 1. Every distributed Android
build needs a higher number than the last for this to mean anything.

## Which old builds are distributed

From repository, GitHub workflow and release records, read on 2026-12-25. Store
consoles and devices were not inspected.

| Channel | Record | Old client allowances it needs |
|---|---|---|
| iOS TestFlight | Successful uploads for builds 1 to 14 of version 1.0 (build 14 from `cbf4f31`, 2026-12-10, not submitted for App Review). Builds expire 90 days after upload, so builds uploaded on 2026-10-05 or earlier (1 to 11) expire by 2027-01-03. | Assume all of them |
| App Store | No record of any submission | – |
| Google Play | No record of any publication; no upload key or Play access on the build machine | – |
| Android sideload | Debug-signed `app.parqueen` on the founder's S20 (latest recorded: a candidate build of 2026-12-08), plus the separate QA app | Assume all of them |
| Web | Hosting records: latest is `4b0fab5` (2026-12-10). A reload gets the current build; a tab left open keeps the old one. | Assume all of them until reload |

"Assume" means: not tested build by build. Every listed build predates this
release, so none uses `discoverPings`, `submitReport` or `openConversation`.

### Only the founder can check

1. App Store Connect → TestFlight: which builds are unexpired, who the testers
   are, whether any external group or public link exists.
2. Play Console: whether an app entry or testing track exists at all.
3. Whether any APK was shared outside the S20.
4. Whether the live web version is still `4b0fab5`.

### Question

> Are the only people running old builds you and testers you can ask to update?
> If yes, launch rules can be deployed as soon as the new builds reach them. If
> anyone else has an old build, say who, and how long they get.

Expiring old TestFlight builds in App Store Connect is the founder's action.
