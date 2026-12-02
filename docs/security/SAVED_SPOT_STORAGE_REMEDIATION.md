# Saved-spot storage remediation (CodeQL alert #3, issue #400)

Follows [`CODEQL_ALERT_3_SAVED_SPOT_REVIEW.md`](CODEQL_ALERT_3_SAVED_SPOT_REVIEW.md). This is the immediate, web-and-native
correction. It does not deploy anything. It does not change the three-screen release (`4617e1b`) or risk acceptance
`RA-20261201-codeql-3-saved-spot`, which still expires 2026-12-15T20:34:43Z and covers only that release.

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
| A different account on the same device | Yes, after a non-logout session end | **No.** The spot records `ownerUid` and is deleted when another account reads it. | A spot saved before this change is adopted by the first signed-in account. That is the same exposure as before, once. |

## What changed

| Area | Before | After |
| --- | --- | --- |
| Writers | 10 direct `localStorage` calls in the view, plus the helper | Only `utils/savedSpot.ts` touches the key. A contract test fails if any other source file does. |
| Persisted fields | Whatever object was in state, plus write-back of every parsed field | Explicit allowlist (`toPersistedSavedSpot`), 26 fields. `gpsAccuracyMeters` and unknown fields are never written. |
| Validation | Finite `lat`/`lng`/`savedAt` checked; invalid entries ignored but kept | Range-checked coordinates; `savedAt` not in the future; owner, session and Ping-link ids must be safe document-id parts; enums and optional metadata repaired. Invalid entries are **deleted**. |
| Expiry | On the next read only | On read, **at app start, and on every return to the foreground** (`visibilitychange`, `pageshow`, Capacitor `resume`). An expired session also leaves the map's memory. |
| Ownership | None | `ownerUid` recorded on save. Another account's spot is deleted on read. An unowned (legacy) spot is adopted. |
| Updates | Full-object overwrite from the render closure | `updateSavedSpot(sessionId, fn)`: read-modify-write against the stored session. It does nothing for an ended, expired or different session. |
| Failed Ping rollback | Rewrote a stale snapshot; in-memory link left set | Removes only this attempt's link (`withoutLinkedPing`). Keeps the rest of the session, clears the in-memory link, and never reports the Ping as shared. |
| Logout and deletion | `localStorage.clear()` keeping only device preferences | Unchanged. A contract test pins that the saved spot is not among the restored keys. |

Coordinates keep full precision. The map marker, the "near my car" check, the curb-side request, and the location of
a Ping shared from My Car all use the saved coordinates. Ambiguous-curb and side-confirmation candidates are issued
for those exact request coordinates. Rounding would add error near curb-side boundaries, and GPS error (several
metres) already dominates any privacy gain from dropping decimals. The address is kept because it is shown on the My
Car card and published with a My Car Ping. The 24-hour lifetime is unchanged: it is the product's parking-session
window, and shortening it would end real sessions.

## Migration and rollback

- **In-place upgrade (web and Android):** the key is unchanged.
  - A session written by the released app is read, validated, and rewritten once in the minimal form.
  - The rewrite keeps the coordinates, address, sessionId, Ping link and curb state, and drops `gpsAccuracyMeters`.
  - Nothing native changes. WebView storage survives `adb install -r` and store updates as before.
  - Tests cover this with a payload in the released app's exact shape.
- **Rollback to the released app:** the minimal form is a valid input for the released reader. Coordinates,
  `savedAt` and `sessionId` are present and well typed. That reader back-fills `gpsAccuracyMeters: null` and keeps the
  extra `ownerUid` field harmlessly. No data migration is needed in either direction.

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
