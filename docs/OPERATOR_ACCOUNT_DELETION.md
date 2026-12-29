# Operator-assisted account deletion

For a person who asks by e-mail to delete their account and cannot sign in, because self-service deletion needs a
fresh SMS code to the account's number.

**State:** not deployed, and off. Two settings must exist before it can erase anything, neither is set or bound
anywhere, and the list of keys that may sign an activation (`functions/operatorDeletionTrust.json`) is empty, so no
valid activation can exist yet. The hold, the notice period and the channels are provisional, **pending legal review**.

## What it is

`adminEraseAccount`, a callable, plus **Admin > Users > Deletion request…**. It decides whether ONE named account may
be erased. The erasure itself is the self-service one (`eraseAccount` in `functions/index.js`): the same ordered,
resumable steps, the same fence and job record, the same records kept with the account's identity removed (reports,
moderation log, the other driver's history).

## Who may call it

All of: a current admin (live role, not revoked, not disabled); the one account named in
`OPERATOR_DELETION_FOUNDER_UID`; signed in within the last 10 minutes (not for withdrawing, closing and halting); a
valid App Check token. That sign-in is an SMS code, which is **not enough to erase anyone**. Recording a request,
recording a notice, erasing, opening the window and recovering each also need, every time:

- **A valid activation** (`OPERATOR_DELETION_ACTIVATION`): a document signed with an offline Ed25519 key. It names the
  project, this function, a digest of all deployed files (aside from tests, the packages that the lock file pins, and dot
  files; `.npmrc` counts, because it can change how those packages are installed), the founder's account, the security
  keys, the approved procedure (its digest, hold, notice period, channels, exceptions), a data epoch, and an end at most
  180 days after issue. Missing, expired, altered, signed by an unlisted or revoked key, or made for another source:
  refused.
- **A security key** (WebAuthn, PIN or fingerprint required, phishing-resistant). The server answers the first call
  with a challenge that is a digest of that exact action, account, ticket and request; the browser asks for the key and
  sends the action again. One use, five minutes. A confirmation for one account cannot be used for another.

Checking status, withdrawing, closing and halting never need the activation or the key. The last three also accept an
older sign-in, so stopping does not depend on receiving a code. If the admin role, the sign-in or this function is out of
reach, halt by hand: that needs only the Firebase console.

## The control record

`serverControls/operatorDeletion`, unreadable to clients. Erasing, first time or resumed, needs it **open**.

| State | Meaning | Allowed |
| --- | --- | --- |
| open | Opened with the security key; closes itself after one hour | everything |
| closed | The normal state, and what an ended window reads as | requests and notices, not erasing |
| halted | **Halt now**, or by hand in Firestore: set `halt` to `true` or `state` to `halted` | status, withdraw, recover |
| unverifiable | Missing, malformed or unreadable | the same as halted |

- A halt stops a running erasure before its next step and before its sign-in record is deleted. What is already erased
  stays erased; the account stays blocked and the job `failed`, resumable later. **Halt now** can be pressed while an
  erasure runs.
- Every other change of the record while an erasure runs stops it too: a halt that was already recovered, closing,
  opening again. Only the end of the hour does not: an erasure accepted in time finishes.
- **Recover** (security key) leads to closed, never to open. Closing does not lift a halt.
- Lift a halt made by hand with **Recover** too. Never just remove the field: an erasure that is running might not notice
  that there was a halt.
- A window opened under another activation or data epoch reads as closed.
- An owner deleting their own account uses none of this and is never stopped by it.

## What it requires of the account

| Action | Refused unless |
| --- | --- |
| `notice`, `notice_exception` | The request is waiting; the channel or exception is one the signed procedure allows; the account has that contact (`no_contact_route` is refused if it has a verified e-mail). Recording again restarts the notice period. |
| `request` | The account is suspended (access blocked and sign-in disabled), is not staff and is not the caller. `account_email` also needs a verified e-mail on the profile. One open request per account. |
| `withdraw` | This request has not been accepted for erasure, and the account is not erased yet. An earlier deletion that nobody is known to have asked for does not prevent it; the account stays blocked by that one. |
| `erase` | The request that `status` showed (its ID is sent with the confirmation), the same ticket, `ERASE <account ID>` typed, **the hold** since that request (14 days or more, from the signed procedure), a recorded notice or exception that is at least the signed notice period old, the same data epoch, an open control record, and the same suspension still in place (lifting it, even if re-applied, means starting again) with sign-in still disabled. `account_email` also needs the address still verified. At most 5 a day. |

Everything that makes a request eligible is read again inside the transaction that accepts the deletion, so a request
withdrawn and recorded again, even under the same ticket, has to be checked and confirmed again. A request or notice whose
stored time cannot be read, after an edit or an import for example, is never old enough: withdraw it and start again. Any
damaged request can be withdrawn, unless its erasure was accepted; only a damaged ticket has to be corrected by hand first.

### A deletion its owner started

A deletion the owner started and could not finish may be recorded and completed without a suspension, hold or notice.
That needs the owner's own evidence: `deleteAccount` writes `ownerAuthorization` (account, time of the fresh sign-in,
time accepted) into the account's deletion fence. An operator's run writes `operatorAuthorization` with its request ID
instead. Neither is inferred from the other. A fence without owner evidence, including every one written before this
version was deployed, blocks the account but proves nothing about who asked: it needs verification, the full hold and a
notice like any other request. The owner's evidence is one server-written record; someone able to write the database
directly could forge it, which is why the security key and the open window are required for this path too.

### Telling the account holder

Use only contact details the account already has. Nothing new is collected, and no message is sent by the app: the
founder sends it, following the approved procedure, and records which channel was used. An exception is a fixed code,
allowed only if the signed procedure lists it, and waits just as long. Both are in the audit log with the request ID.

The server cannot check a carrier bill. `carrier_proof` records the operator's statement that the proof was checked.
The 14-day hold is what gives the real owner time to object; it is not a second reviewer. **The 14 days are a
provisional design decision, pending legal review.**

## Cancelling and restoring access, before erasure starts

- **Cancel:** `withdraw`. Do it on any objection; it only stops a deletion. It does **not** restore access.
- **Restore access:** Users > Unsuspend, as a separate step, only once the person has shown the account is theirs, and
  not if it is also suspended for another reason. If the number now belongs to someone else, leave it suspended.
- Lifting a suspension without withdrawing leaves a request that cannot be used. The screen says so; withdraw it.
- Unsuspend and erase exclude each other. Erase is refused while a suspension change is running, and after an
  unsuspend that did not finish. Once erasure is accepted, an unsuspend restores nothing, including one already running.
- A new request starts a new 14 days. Earlier requests stay in the audit log.
- After `erase` has started there is nothing to cancel or restore.

## Interruption and repeats

- A failed step leaves the account blocked, its sign-in disabled and the job `failed`. The answer says **NOT
  complete**. Run `erase` again; finished steps are skipped and the hold is not restarted.
- Once erasure of a request has started it cannot be withdrawn, and the account cannot be unsuspended.
- If the function is killed mid-run, the job stays `running`; a new call is refused for up to 10 minutes, then resumes.
- A second call while one is running is refused. A call after completion answers that it is complete.
- "Complete" is reported only when the job record says so.

## What is recorded

`accountErasureRequests/{accountId}`: request ID, ticket, method, state, timestamps, hold, data epoch, notice code,
founder ID. `adminAuditLog`: one entry per event (`user.erase.request`, `start`, `partial`, `complete`, `withdraw`) with
the account ID, ticket, method and founder ID, and `operatorDeletion.*` entries for each confirmation (which key, for
what), notice, exception and control change. Each call also writes one log line outside the database: action, outcome
(`done`, `refused`, or `challenge` when the security key was asked for), reason, first four characters of the account
ID, digest of the deployed source. A call refused before its input was read (nobody signed in, another admin, an old
sign-in) is logged without an action. The screen shows username, last two phone digits and creation month for
comparison; they are not stored. No name, number, e-mail, document or free text. Clients cannot read either collection.

Not handled: an account whose sign-in was deleted by hand before any erasure started. Never do that.

## Deploying it switched off: E1

This version changes the Functions source, so its pull request must **not merge while the release rollout still needs
the earlier source**. Order:

1. A, B and R1 to R5 end `verified` from the earlier source. R5 creates `adminEraseAccount` in its first form, off.
2. Decide R6 to R9 (optional): finish them, or skip them in writing. Merging this pull request closes them, because
   main then no longer holds the source they were reviewed from.
3. Merge this pull request with its own founder evidence. It is the source evidence of E1. Mirror it straight after the
   merge, and renew it first if E1 runs after it has expired (`docs/PROVENANCE_RENEWAL.md`).
4. `node scripts/ci/functions-deploy-plans.mjs --pr <this PR> --head <its head> --follow-up E1 --write`, in its own
   reviewed, signed pull request, mirrored and renewed the same way.
5. Run **E1** through the guard with its own signed decision. It redeploys `deleteAccount` and `adminEraseAccount`
   (both use the changed erasure code) and nothing else, after R5's receipt. The guard refuses it while either
   operator-deletion setting is present, so it stays off.
6. Add `adminEraseAccount` to `scripts/ci/functions-deploy-fleet.json` from
   `docs/release/operator-deletion-fleet-additions.json` if R5's follow-up has not.
7. Check that the cloud keeps the files as they were deployed, which cannot be tested beforehand: press **Show control**
   (it answers that the feature is not enabled), then find `jsonPayload.event="operator_deletion"` in **Logs Explorer**.
   Its `source` must be what `node scripts/ci/operator-deletion-activation.mjs source <commit>` prints for the deployed
   commit. If not, stop: an activation for that commit would be refused.

## Activation: E2 (separate founder approval; not authorized, and no route exists yet)

The guard refuses every operation while `OPERATOR_DELETION_FOUNDER_UID` or `OPERATOR_DELETION_ACTIVATION` is in the
environment to be deployed or on the live function. Do not set either in the console or with `firebase deploy`. Turning
the feature on needs all of:

1. E1 ended `verified`, and the source digest in its log line is the commit's (step 7 above).
2. A written procedure approved by counsel: verification, hold, notice period, channels, exceptions, wording.
3. The activation key: `node scripts/ci/operator-deletion-activation.mjs keygen <file outside every repository>`, by
   the founder at a terminal. The public half goes into `functions/operatorDeletionTrust.json`.
4. Two security keys enrolled (below).
5. A reviewed, provenance-signed change that adds that public key, binds the two settings to this one function as
   secrets pinned to one version, and teaches the guard to accept exactly those. **This does not exist yet.** It is
   written after E1, because the activation names the digest of the source it is deployed with.
6. Two alerts: Google Cloud **Logs Explorer**, paste, **Create alert**, the founder's own e-mail. The first reports
   everything the founder's account did or tried, from the moment the security key is asked for, but not mere looking:
   ```
   jsonPayload.event="operator_deletion"
   NOT jsonPayload.action=("status" OR "control")
   NOT jsonPayload.action=NULL_VALUE
   ```
   The second reports calls refused before their input was read: someone else, an old sign-in, a malformed call. Anyone
   signed in to the app can cause these, so they have an alert of their own and cannot bury one of the first kind:
   ```
   jsonPayload.event="operator_deletion"
   jsonPayload.action=NULL_VALUE
   ```
7. The rehearsal below, completed and signed off.
8. The founder's explicit authorization, then the signed activation:
   `... source <commit>` for the digest, `... check <payload> <commit>`, `... sign <payload> <commit> <output>`. Both
   print everything the signature covers. Compare it line by line with your own records: a key's label proves nothing, its
   credential and public key must be the ones `credential` printed for your own keys.

**Turning it off:** Halt now; then remove the settings by a reviewed deployment. Revoking the key in the trust file, or
letting the activation expire, also ends it. Any later deployment with different Functions source ends it as well, until
a new activation is signed: every activation is for one source.

**After restoring the database from a backup:** halt by hand first. A withdrawal made after the backup is gone, so sign
a new activation with a higher `dataEpoch`; every earlier request is then unusable and has to be recorded again.

### Security keys

At least two, kept apart, so that losing one is not an emergency. On **Users > Deletion request > Create key record**,
from the admin site's own address, once per key. Save each record, then:
`node scripts/ci/operator-deletion-activation.mjs credential <record> "<label>" <admin host> https://<admin host>`.
The result goes into the activation's `credentials`. The record is not secret, and creating one changes nothing.

| Option | Cost | Notes |
| --- | --- | --- |
| Two hardware keys (FIDO2) | two purchases | Recommended. Works on any computer; cannot be copied. |
| One hardware key and Windows Hello on the founder's PC | one purchase | Windows Hello must be device-bound: the tool refuses a synced passkey. |
| Windows Hello on two PCs | none | Both are lost with their PCs; each only works on its own. |
| A synced passkey (Apple, Google) | none | Refused unless the activation says `allowSyncedCredentials`. Erasure would then be as safe as that cloud account's recovery. Not recommended. |

**Lost key:** halt; sign a new activation without it, with a replacement. **Both lost:** halting and withdrawing still
work; enrol two new keys and sign a new activation. No code or SMS stands in for a key.

## Rehearsal on synthetic accounts

Automated tests cover the same steps in the emulators with moved timestamps. They do **not** count as the waiting
period: this rehearsal runs for the real number of days, in an isolated project approved for it, never on a real
person's account. Record date, time, person, screenshots and audit entries for each line.

1. Create synthetic accounts S1 (to be erased), S2 (withdrawn), S3 (owner-started). Give each a ping, a conversation and
   a report, and record what should remain afterwards (with identity removed).
2. Before activating: every action except status, withdraw, close, halt and control is refused.
3. Activate. **Show control** must say active and *unverifiable* (no record yet). Recover; it must read closed.
4. Suspend S1. Record the request; decline the security key once (nothing is recorded), then confirm. Compare the
   identity shown with the synthetic ticket. Record the notice.
5. Same day: open, try to erase S1. Refused: hold, with the date. Same on the day before the hold ends.
6. S2: record, notify, withdraw, unsuspend. Its request must no longer be usable, and the account must work.
7. S3: start self-service deletion and interrupt it. Record it here: the method must read *owner started*.
8. Press Halt now. The first alert reaches the founder. Every erase is refused; status and withdraw work. Recover: closed,
   not open. Then call it signed in as an ordinary synthetic user: refused, and the second alert reaches the founder.
9. **After the full hold:** open, erase S1, and halt while it runs. The answer must say NOT complete. Recover, open,
   erase again: complete. Compare what remains with step 1.
10. Leave the window open for an hour: it must read closed.
11. Use the second security key for one action.
12. Restore drill: restore a backup made before step 6 into the isolated project, sign an activation with a higher
    epoch, and confirm that S2's returned request is refused.
13. Turn it off. Every protected action is refused again.

Pass only if every line behaved as written. One failure means fix, redeploy, new activation and a new rehearsal.

The admin screen ships with Hosting. While the feature is off, every call it makes is refused.
