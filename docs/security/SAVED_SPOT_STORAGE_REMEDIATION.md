# Saved-spot storage remediation (CodeQL alert #3, issue #400)

Follows [`CODEQL_ALERT_3_SAVED_SPOT_REVIEW.md`](CODEQL_ALERT_3_SAVED_SPOT_REVIEW.md). This is the immediate, web-and-native
correction. It does not deploy anything. It does not change the three-screen release (`4617e1b`) or risk acceptance
`RA-20261201-codeql-3-saved-spot`, which still expires 2026-12-15T20:34:43Z and covers only that release.

**Release backport (`release/saved-spot-security-20261202`, from `4617e1b`).** This correction was merged to `main` as
PR #401 (`31db535`, reviewed head `9b91b29`). On the release branch it is applied to the live source with two
differences:
- The release keeps the live claim-handoff flow.
- The release's saved spot has no `meterAvailability` field (a later `main` feature). So the release persists **25
  fields**: the list below without `meterAvailability`.

Everything else in this document applies unchanged.

## Root cause

The "My Car" saved spot (`pq_saved_spot`) is the user's precise parked position, a street address and session
metadata, kept in WebView/browser `localStorage`. Before this change:

1. **Ten direct writes bypassed the helper.** The map view (`views/StreetParkingView.tsx`) called
   `localStorage.setItem(SAVED_SPOT_KEY, JSON.stringify(...))` in ten places. Each serialized whatever object was in
   React state, including any extra fields.
2. **Reads wrote back the whole object.** `readSavedSpot()` back-filled fields and then wrote back everything it
   parsed, unknown fields included.
3. **Some unneeded data was stored.** The GPS accuracy (`gpsAccuracyMeters`) was persisted although no code reads it
   back.
4. **Expired and corrupt data was only purged lazily.** An expired session was only deleted when something next read
   it. A malformed payload was ignored but left in storage.
5. **The failed-Ping rollback was wrong.**
   - It re-serialized a stale copy of the spot taken from the render closure. That copy could overwrite curb updates
     that had landed meanwhile.
   - It left the in-memory link (`linkedPingIdRef`) pointing at a Ping that was never created.
6. **A saved spot was not tied to an account.** Normal logout and account deletion clear all account-scoped storage.
   An auth session that ended any other way left the previous account's spot on the device, where the next account
   would see it and could publish it as a Ping.

The CodeQL alert pointed at the rollback write (item 5), which serialized the state object that carries the geolocation
data-flow sources.

## Threat model

| Adversary | Can read the saved spot before | After this change | Notes |
| --- | --- | --- | --- |
| Someone holding the unlocked device | Yes, through the app UI or web devtools on a desktop browser | Yes, while a session is current (≤ 24 h); less data; expired, corrupt and other-account entries are deleted promptly | The owner deliberately saved this spot. The app shows it on purpose. |
| Physical access to a locked or lost Android device, or its backups | Only with a device compromise; app data is excluded from backup (`android:allowBackup="false"`) | Unchanged | Android file-based encryption protects app data at rest. |
| Same-origin JavaScript (XSS, compromised dependency) | Yes | **Yes** | No storage reachable from the app's JavaScript can be hidden from JavaScript running in the same origin. Encrypting in JS does not help: the key would sit next to the data. The CSP (`script-src 'self'` plus listed Google hosts, `object-src 'none'`, `frame-ancestors 'none'`) is the control here. It is unchanged and not weakened. |
| Malicious browser extension (web only) | Yes, with access to the origin | **Yes** | Outside the app's control. |
| Native storage compromise (rooted device, OS exploit) | Yes | Yes | Keystore or Keychain storage would raise the bar for offline extraction. It would not stop a live in-process attacker. See the native evaluation below. |
| A different account on the same device | Yes, after a non-logout session end | **No.** The spot records `ownerUid`. Every read and update names the signed-in account, returns nothing without one, and deletes another account's spot. | A spot saved before this change is shown only when its own My Car Ping link proves the owner, or after the signed-in user confirms it is theirs. See "Sessions saved before this change". |

## What changed

| Area | Before | After |
| --- | --- | --- |
| Writers | 10 direct `localStorage` calls in the view, plus the helper | Only `utils/savedSpot.ts` touches the key. A contract test fails if any other source file does. |
| Persisted fields | Whatever object was in state, plus write-back of every parsed field | Explicit allowlist (`toPersistedSavedSpot`), 26 fields. `gpsAccuracyMeters` and unknown fields are never written. |
| Validation | Finite `lat`/`lng`/`savedAt` checked; invalid entries ignored but kept | Range-checked coordinates; `savedAt` not in the future; owner, session and Ping-link ids must be safe document-id parts; enums and optional metadata repaired. Invalid entries are **deleted**. |
| Expiry | On the next read only | On read, **at app start, and on every return to the foreground** (`visibilitychange`, `pageshow`, Capacitor `resume`). An expired session also leaves the map's memory. |
| Ownership | None | `ownerUid` recorded on save; an unowned spot is never written. `readSavedSpot(now, ownerUid)` and `updateSavedSpot(ownerUid, …)` require the account (enforced by the compiler) and return nothing without one. Another account's spot is deleted on read. A legacy spot needs proof or confirmation. |
| Map state | React state set independently of storage, in ten places | One hook, `useSavedSpotSession(ownerUid)`. Storage is the source of truth and the map mirrors what was stored. State loaded for another account is never rendered, and an account change reloads before paint. |
| Updates | Full-object overwrite from the render closure | `updateSavedSpot` is a read-modify-write against the stored session and reports `updated`, `gone`, `write_failed` or `unavailable`. On `gone` the map drops the session. On `write_failed` it shows the unchanged stored value. Only blocked storage falls back to the in-memory session (private mode, as before). Curb and address results are merged onto the stored session, never a render-time copy. |
| Failed Ping rollback | Rewrote a stale snapshot; in-memory link left set | Removes only this attempt's link (`withoutLinkedPing`). Keeps the rest of the session, clears the in-memory link, and never reports the Ping as shared. If the rollback write itself fails, the link is still dropped from the map. |
| Ping publication | Linked and created even if the session ended or the account changed during the awaits | `publishMyCarPing` links before the create and publishes nothing if the link reports the session `gone`. It also publishes nothing if the link cannot be stored. |
| Logout and deletion | `localStorage.clear()` keeping only device preferences | Unchanged. A contract test pins that the saved spot is not among the restored keys. |

Coordinates keep full precision. The map marker, the "near my car" check, the curb-side request, and the location of
a Ping shared from My Car all use the saved coordinates. Ambiguous-curb and side-confirmation candidates are issued
for those exact request coordinates. Rounding would add error near curb-side boundaries, and GPS error (several
metres) already dominates any privacy gain from dropping decimals. The address is kept because it is shown on the My
Car card and published with a My Car Ping. The 24-hour lifetime is unchanged: it is the product's parking-session
window, and shortening it would end real sessions.

## Migration and rollback

- **In-place upgrade (web and Android):** the key is unchanged and nothing native changes. WebView storage survives
  `adb install -r` and store updates as before. Every session lasts at most 24 hours, so migration only matters for
  the first day after the update.
- **Sessions saved before this change** carry no owner. They are handled by the narrowest rule that never assigns a
  location to the wrong account:
  - **Proven owner.** A session with a My Car Ping link of the form `mycar_<uid>_<sessionId>` (its own session id)
    was shared by that account; only the signed-in owner can create that id. That account gets it back with no
    prompt. The owner is recorded and the session is rewritten in the minimal form. Any other account deletes it on
    read.
  - **Owner unknown** (no link). The session is not shown, not adopted and not rewritten. The signed-in user sees
    "Is this parked car yours?" with no address, map marker or other location detail.
    - "Yes, it's mine" records them as the owner and opens My Car.
    - "Not mine, remove it" deletes it.
    - Dismissing leaves it hidden until the next start; it expires within 24 hours regardless.
  - **Fail closed.** If the owner cannot be written (proof or confirmation), nothing is shown and the session stays
    unverified. Nothing is offered while signed out or before auth resolves.
  - Tests use payloads in the released app's exact shape, with and without a link.
- **Rollback to the released app:** the minimal form is a valid input for the released reader. Coordinates,
  `savedAt` and `sessionId` are present and well typed. That reader back-fills `gpsAccuracyMeters: null` and keeps the
  extra `ownerUid` field harmlessly. A test runs the released reader's acceptance rules against everything this
  version writes. The released reader ignores `ownerUid`, so a rollback also brings back its account-blind behaviour.

## Independent review of `0e38bb6` (review 6144460983)

1. **Account-scoped reads were not enforced end to end.**
   - Root cause: `ownerUid` was an optional parameter, so callers could omit it. Three save paths and the My Car
     button did, and so did `updateSavedSpot`.
   - The account-change effect kept any state that already had an owner, so it did not reconcile with storage.
   - Fix: the parameter is required on every read and update (the compiler rejects an omission), and the map reaches
     storage only through `useSavedSpotSession`. Tests: `utils/savedSpot.test.ts` "account isolation" and
     `hooks/useSavedSpotSession.test.tsx` "account isolation", "authentication not yet resolved" and "My Car button
     and restore".
2. **React state could diverge from storage.**
   - Root cause: `applySavedSpotUpdate` ignored the result of `updateSavedSpot` and applied the change to state anyway.
   - The curb handlers also rebuilt the session from a render-time copy, which could drop a Ping link made meanwhile.
   - Fix: state mirrors the stored result, and curb results are patches merged onto the stored session. Publication
     stops when the session is gone or the link cannot be stored. Tests: "late callbacks and storage failures" and
     "My Car Ping publication" in `hooks/useSavedSpotSession.test.tsx`, plus "session-keyed updates" in
     `utils/savedSpot.test.ts`.
3. **Legacy unowned sessions were adopted silently.**
   - Fix: proof by Ping link, otherwise an explicit confirmation that reveals no location. Tests: "sessions saved
     before ownership was recorded" in both suites, and "in-place upgrade and rollback" in `utils/savedSpot.test.ts`.

Mutation checks: each of the following, reintroduced on its own, fails at least one of these tests:
- silent adoption;
- an owner-less read;
- state applied after a failed write;
- no render-time owner mask;
- no reload on account change;
- publishing after the session ended;
- a phantom link after a failed rollback write;
- stale state after `gone`.

## Native secure storage: evaluated, not in this change

- Capacitor has no first-party secure-storage plugin. Moving the spot to Keystore (Android) or Keychain (iOS) would
  need:
  - a third-party native plugin with its own supply-chain review;
  - an async storage API in place of today's synchronous one;
  - a one-time migration out of WebView storage;
  - native rebuilds and device QA on both platforms.
- It would protect the value at rest against offline extraction from a compromised or rooted device.
- It would **not** protect against XSS or a compromised dependency: same-origin JavaScript can call the same plugin
  through the bridge.
- On the web there is no equivalent, so the web build would still store the spot in `localStorage`.
- Recommendation: track it as a separate change if the product wants defence against offline device compromise. It is
  not required to close the exposure this alert describes, and it cannot close that exposure.

## Remaining exposure

- **The saved spot is still clear text in same-origin web storage** while a parking session is current.
  - JavaScript in the app's origin can read it, as can a malicious extension on the web.
  - This is inherent to keeping My Car recoverable across restarts in a web context.
  - CodeQL 2.27.6 no longer reports alert #3 on this branch (full analysis, see below). That means the flagged
    flow is gone: a stale render-state copy of the spot, carrying the geolocation sources, written straight to
    storage. It does **not** mean the saved spot stopped being stored in clear text. The single remaining write in
    `utils/savedSpot.ts` still stores the minimal form in `localStorage`.
  - If a later CodeQL version reports that write, the report is accurate. It must not be dismissed as a false
    positive or downgraded.
- **Confirming an unverified spot is the user's word, not proof.** For the first 24 hours after the update, a
  pre-update spot without a Ping link can be claimed by whoever is signed in and answers "Yes, it's mine". That
  account is then shown it. The prompt itself shows no location, so an honest wrong account learns nothing. Someone
  who signs in on the device and claims a spot that is not theirs can see it. This is the remaining migration risk
  and needs an explicit founder decision before deployment. The stricter alternative is to delete every unowned
  spot at upgrade, which ends real parking sessions.

## CodeQL evidence (commit 8fce074)

- **PR run 46792164307.** This is a diff-informed analysis, reported only on changed lines. It found 0 results.
- **Full branch analysis, run 46792565436** (`workflow_dispatch`, JavaScript/TypeScript analysis 2293499313). It found
  81 results.
  - Every open alert on `main` b194ee3 is still open on the branch, **except #3**.
  - There are no new alerts.
  - There is no `js/clear-text-storage-of-sensitive-data` result.
  - On `main` itself, alert #3 stays open until this change merges.
- **The parking timer stores its own copy of the address.** `pq_parking_timer` holds the address in `localStorage`
  (no coordinates) for the reminder notification text. It is cleared when the timer ends and on logout. It is out of
  scope here and is a candidate for the same treatment.
- **QA-only location data in `sessionStorage`.** QA package builds keep a location burst in `sessionStorage`
  (`pq_qa_location_burst`). It is not present in production builds.
