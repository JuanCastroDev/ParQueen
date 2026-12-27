# PR447 backend rollout: prerequisites and compatibility

Nothing here has run. Backend HOLD is in force. Operations A and B remain NO_GO.

## New functions

Contracts are pinned by `functions/newFunctionContracts.test.js`. Emulator wiring is
checked by `scripts/release-preflight/verify-new-triggers.mjs`.

| Function | Trigger | Retry | Runs as | Needs |
|---|---|---|---|---|
| `openConversation`, `startRequest`, `submitReport`, `discoverPings` | callable, App Check, max 10 | – | `parqueen-user` | Firestore |
| `recordConversationEvents` | `spots/{spotId}` written | yes | `parqueen-system-events` | Firestore, Eventarc |
| `syncBlockAuthority` | `users/{userId}/private/social` written | yes | `parqueen-system-events` | Firestore, Eventarc |
| `syncPublicProfile` | `users/{userId}` written | yes | `parqueen-system-events` | Firestore, Eventarc |
| `screenClientReport` | `reports/{reportId}` created | yes | `parqueen-system-events` | Firestore, Eventarc |
| `screenClientChat` | `chats/{chatId}` created | yes | `parqueen-system-events` | Firestore, Eventarc |
| `completeHandoffSuccess` (on `main` since PR #352) | callable, App Check | – | `parqueen-system-events` | Firestore |
| `notifyNewMessage` | `chats/{chatId}/messages/{messageId}` created | yes | `parqueen-messaging` | Firestore, FCM send, Eventarc |
| `pushHandoffProgress` | `spots/{spotId}` updated | yes | `parqueen-messaging` | Firestore, FCM send, Eventarc |
| `pushHandoffNotice` | `spotNotifications/{notificationId}` created | yes | `parqueen-messaging` | Firestore, FCM send, Eventarc |

"Needs" is what the code calls. Each identity already runs a reviewed function of the
same kind, but **IAM and Eventarc bindings in production have not been verified**.
Before deploying, confirm per identity: Firestore access; for the event functions,
`roles/eventarc.eventReceiver` and `run.invoker` on each new service; for
`parqueen-messaging`, FCM send.

Fleet entries are proposed in `PR447-fleet-additions.json`. They are **not** in
`scripts/ci/functions-deploy-fleet.json`: that baseline must equal what is deployed.
The deploy guard covers only `sendMessage` and `generateSmartReplies`, so deploying
anything else needs its own reviewed path.

## `completeHandoffSuccess`

The app calls it after a claimer reports success. The records show it was **not
deployed**: the read-only inventory of 2026-11-25 lists 53 functions without it,
and the reviewed fleet baseline of 2026-12-21 (53 functions) does not have it
either. No later record of the handoff release running was found. Production was
not queried for this document.

- It is a retry path. New handoffs are completed by the `awardCrowns` trigger.
- Without it, a claimer's "Success" showed a submit error even though the report
  was stored. The app now treats a missing function as "recorded, waiting for the
  server", and still shows success only from the server's own record.
- That needs `awardCrowns`, `updateTrustOnFeedback` and
  `cleanupAbandonedArrivedHandoffs` from this source and the new Rules. The live
  versions predate them.
- Deploy all four from this candidate. Do not use
  `scripts/ci/parqueen-handoff-runner.mjs` for it: that release is pinned to the
  source of `cc20d11` and would deploy older code.

Confirm in the console before deploying: if it already exists, it is updated like
the other changed functions.

## Order

1. `sendMessage`, verified on its own. **Always before `generateSmartReplies`.**
2. `generateSmartReplies`.
3. Indexes. Wait until the collection-group index on `private.blockedUsers` is built.
4. Rules: the transition set, `firestore.rules`, named explicitly. Not `firestore.interim.rules`
   (see below) and not yet the launch rules (step 10).
   `firebase deploy --config firebase.json --only firestore:rules,storage --project parkqueen-46475363-ccf36`
5. The new functions, then the other changed functions. `deleteAccount` must not go
   out before step 3 finishes: it would stop at the block lists (safely, retryable).
6. `node scripts/retire-private-root-fields.js` (dry run), then `--apply`, then `--verify`.
7. `node scripts/backfill-block-restrictions.js` (dry run), then `--apply`.
8. `node scripts/backfill-public-profiles.js` (dry run), then `--apply`.
9. Release the apps. They need `discoverPings` (step 5) and the `spots` indexes
   (step 3): without them the map shows no other driver's Ping.
10. Later, once old clients are retired: the launch configuration
    (`LAUNCH-CONFIGURATION.md`).

Steps 6 to 8 write live data and need separate approval. The two new scripts' command
wrappers have never been run; their core functions are tested.

`firestore.interim.rules`, selected only by `firebase.interim-rules.json`, is not part of this release.
It was prepared (t721u, never published) to harden the ruleset deployed at the time for suspended and
deleted accounts while old clients remained. The transition rules replace it. Its files and tests are
kept as history; publishing it after step 4 would undo the new rules.

## Compatibility stages

| Stage | What works | What is not yet protected or looks different |
|---|---|---|
| New `sendMessage`, old rules (after step 1) | Installed apps send as before. Pair chats with history are unchanged. | A pair chat with no history takes messages only while a live Ping connects the two. |
| New rules, old functions | Installed apps keep their queries and writes. | Per-Ping eligibility only from step 1. Block restrictions are not written. Client reports are not screened. Drivers whose root record still holds private fields appear without a name. Admin user list unchanged. |
| New functions, before the backfills | Installed apps keep working. | Drivers without a `publicProfiles` document would appear anonymous to the new app. Historical one-way blocks are not mirrored until step 7. |
| Final, transition rules | Installed and new apps both work. | An old or modified client can still list a blocked driver's open Ping. Old apps can scan without sending consent and file direct reports (limited, unverified evidence). |
| Launch configuration | New apps only. | Open Pings are served only by `discoverPings`, which leaves out blocked pairs. |

`discoverPings` costs more reads than the old listener, mostly from polling every
30 seconds. Measured in the emulator (`functions/discoverPings.integration.test.js`),
six geohash ranges, 10-minute session, three changes: 0 open Pings 9 -> 210 reads,
10 Pings 19 -> 398, 50 Pings 59 -> 1238, plus 21 invocations each. Spending on this
is a founder decision.

Installed apps after release: the context line under a chat they start is removed
(`screenClientChat`: it was unmoderated free text); a new pair chat stops accepting
messages when its Ping completes or ends (their generic send error); a direct report needs a chat both drivers
share; a claimer can no longer push their own hold past the drive window or the
promised time.

The new app never shows the context line of a two-person chat, stored or saved offline; it shows the line only
on a per-Ping conversation, which the server writes. Installed builds still show it until they are retired. See
"Chat context lines in installed builds" in `LAUNCH-CONFIGURATION.md`.

Handoff notices: a client can now write only the leaving-now notice, in the wording installed builds
send. Cancellation and success notices are written by the server. The delay notice is removed: no
distributed build has a button for it. The cancel and success writes of older builds were checked in
the emulator on 2026-12-26: they are refused the same way under `main`'s rules, so nothing that
worked stops working.

### Evidence

- Old client behaviour against new rules: the `main` versions of the two rules test
  files this work changed ran 514 tests, 506 passed. The 8 differences are intended:
  6 chat creations for a recipient with no account record, 1 report with no shared
  chat, and 1 heading deadline that now keeps the promised hold.
- The other `main` rules suites are unchanged and pass.
- Not covered: a real installed build against the new backend.
