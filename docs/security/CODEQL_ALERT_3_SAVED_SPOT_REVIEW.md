# Security review: CodeQL alert #3 (saved spot in localStorage) for narrow release 4617e1b

Reviewed 2026-12-01 for the exact-SHA verification of release `4617e1bcb3fd21b96a265fd83eaef7000fe0228c`
(tree `8c8e083d18e9efe1e9cccf66b029ee01296ea667`) against the approved production baseline
`a7d53cc8ef2738331cb5d9c8394b21b8cb3ecaab`.

## Finding

| | |
| --- | --- |
| Alert | #3, `js/clear-text-storage-of-sensitive-data` (CWE-312, CWE-315, CWE-359), security-severity 7.5 (high) |
| Open since | 2026-10-09 on `main`; also reported on the production lineage (`hotfix/branded-loading-a7d53cc`) |
| Sink | `views/StreetParkingView.tsx` `handleMyCarPing`, failure branch: `localStorage.setItem(SAVED_SPOT_KEY, JSON.stringify(savedSpot));` (baseline line 1851, release line 1871) |
| Sources | `const { longitude, latitude, accuracy } = position.coords;` and `const newLocation: [number, number] = [longitude, latitude];` in the geolocation watcher (baseline 1393/1409, release 1413/1429) |
| Fingerprint | `primaryLocationLineHash` `7e0ac62a993b1b1e:1`, identical in the baseline analysis (CodeQL 2.27.4, analysis 2179518413) and on `main` 41b929c (CodeQL 2.27.6) |

## What is stored, where, and for how long

- Key `pq_saved_spot`, the "My Car" saved parking spot (`utils/savedSpot.ts`, `SavedSpot`): the user's own parked
  position (`lat`, `lng`, `gpsAccuracyMeters`), a reverse-geocoded `address`, a timestamp, a random session id, the id
  of the Ping the user shared, and public curb-rule metadata for that segment.
- Device-local browser storage of the app's own origin (web) or WebView (Android). Not sent anywhere by this write.
  The same coordinates and address are what the user deliberately publishes when sharing the spot as a Ping.
- Lifetime: dropped on read after 24 hours (`SAVED_SPOT_TTL_MS`), removed when the session ends
  (`localStorage.removeItem(SAVED_SPOT_KEY)`), and cleared with all account state on logout (`database.ts`
  `logoutUser`) and account deletion (`App.tsx` `clearLocalAccountState`). Identical in baseline and release.
- The flagged write is the failure path of sharing a Ping: it restores the exact object that was stored before the
  optimistic update. It adds no field and no new data.

## Baseline and release equivalence

- The flagged line is byte-identical, and the whole `handleMyCarPing` handler (136 lines) is byte-identical between
  the baseline and the release.
- The 45-line geolocation window that contains both data-flow sources is byte-identical (shifted by 20 lines).
- `utils/savedSpot.ts`: storage key, `SavedSpot` type, read/write/clear functions and TTL are unchanged; the only
  difference is the removal of the unused `effectiveParkingSide` helper.
- All nine `localStorage.setItem(SAVED_SPOT_KEY, ...)` sites exist in both, with the same statements.
- The release adds no new location-bearing storage. Its new writes are: onboarding flags and language, the
  onboarding intention (`find` / `leave` / `explore` and a timestamp), a vehicle-hint flag, and Sign Scanner recent
  scans (`utils/recentScans.ts`: a short title, verdict and timestamp, at most five; explicitly no photo and no
  location). None carries coordinates or an address.

## Exposure assessment

Who can read it: someone with the unlocked device or the same browser profile, malicious code running in the app's
origin (XSS or a compromised dependency), or a malicious browser extension with access to the origin. Encrypting the
value inside the same JavaScript context would not stop any of these, because the key would sit next to the data.

Severity in context: the data is the user's own, current parking location, kept at most 24 hours and cleared on
logout. It is sensitive (CWE-359) but not a credential, not another user's data, and not a location history.

**Conclusion: the narrow release introduces no additional exposure.** The operation, its inputs, the stored shape,
the retention and the clearing are identical to the production baseline that is live today. Not shipping the release
would not reduce this risk. The risk is real but pre-existing, and its proper treatment is a separate change, not a
waiver of new code.

## Recommended disposition

A narrowly scoped, expiring, auditable risk acceptance bound to this exact finding and release identity.
**Founder approved on 2026-12-01 (20:34:43Z), valid until 2026-12-15T20:34:43Z.** The entry is in
`scripts/ci/release-codeql-risk-acceptances.json`; adding it is a provenance-critical change covered by the
founder-signed evidence for this PR head. As proposed:

```json
{
 "id": "RA-20261201-codeql-3-saved-spot",
 "language": "javascript-typescript",
 "ruleId": "js/clear-text-storage-of-sensitive-data",
 "path": "views/StreetParkingView.tsx",
 "primaryLocationLineHash": "7e0ac62a993b1b1e:1",
 "releaseSha": "4617e1bcb3fd21b96a265fd83eaef7000fe0228c",
 "releaseTree": "8c8e083d18e9efe1e9cccf66b029ee01296ea667",
 "baselineSha": "a7d53cc8ef2738331cb5d9c8394b21b8cb3ecaab",
 "securitySeverity": 7.5,
 "approvedBy": "founder",
 "approvedAt": "<UTC time of founder approval>",
 "expiresAt": "<approvedAt + 14 days>",
 "reason": "Pre-existing production finding. The flagged write, its handler, its data-flow sources, the stored shape, retention and clearing are byte-identical to the live baseline; the release adds no location-bearing storage.",
 "review": "docs/security/CODEQL_ALERT_3_SAVED_SPOT_REVIEW.md",
 "remediation": "Separate change: reduce and protect the saved spot at rest (see review), tracked outside this release."
}
```

The acceptance does nothing unless the release's CodeQL result has the same rule, path, fingerprint and severity, is
unchanged against the baseline (no new message lines or data-flow sources, no higher level), and the run verifies
exactly this release SHA, tree and baseline before `expiresAt`. It cannot cover any other finding or release.

## Remediation to schedule separately (not part of this release)

1. Purge an expired saved spot at app start and on resume, not only when it is next read.
2. Store only what the map needs after a failed share; the revert path could write back the pre-share object from
   `readSavedSpot()` instead of re-serializing component state.
3. On Android/iOS, keep the saved spot in OS-protected storage (Keystore/Keychain backed) rather than WebView
   `localStorage`.
4. Tighten the web Content-Security-Policy to reduce the XSS route to same-origin storage.

## The other 13 findings, checked against the production baseline

Matched against CodeQL analysis 2179518413 of the baseline commit itself (not current `main`), by rule, path and the
exact text of the flagged line:

| Release finding | Baseline | Status |
| --- | --- | --- |
| `js/unused-local-variable` App.tsx:70 | App.tsx:64 "Unused import ChevronLeft." | pre-existing; the line also imports `X` now, so its fingerprint changed; same rule, path and message |
| `js/unused-local-variable` App.tsx:151 | App.tsx:139 | pre-existing, identical line |
| `js/unused-local-variable` views/NotificationsView.tsx:5 | :5 | pre-existing, identical line |
| `js/unused-local-variable` views/SettingsView.tsx:6, :9 | :6, :9 | pre-existing, identical lines |
| `js/unused-local-variable` views/admin/StreetIntelligenceHealthPage.tsx:8 | :8 | pre-existing, identical line |
| `js/unused-local-variable` views/StreetParkingView.tsx:3, 274, 275, 463, 800 | :3, 268, 269, 443, 780 | pre-existing, identical lines |
| `js/useless-assignment-to-local` views/StreetParkingView.tsx:864, 880 | :844, 860 | pre-existing, identical lines |

None is a security finding. None was introduced by the release.
