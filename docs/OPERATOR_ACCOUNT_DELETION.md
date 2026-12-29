# Operator-assisted account deletion

For a person who asks by e-mail to delete their account and cannot sign in, because self-service deletion needs a
fresh SMS code to the account's number.

**State:** not deployed, and off. Every call is refused until the founder's account ID is configured (see Activation).

## What it is

`adminEraseAccount`, a callable, plus **Admin > Users > Deletion request…**. It decides whether ONE named account may
be erased. The erasure itself is the self-service one (`eraseAccount` in `functions/index.js`): the same ordered,
resumable steps, the same fence and job record, the same records kept with the account's identity removed (reports,
moderation log, the other driver's history).

## Who may call it

All of: a current admin (live role, not revoked, not disabled); the one account named in
`OPERATOR_DELETION_FOUNDER_UID`; signed in within the last 10 minutes; a valid App Check token.

## What it requires of the account

| Action | Refused unless |
| --- | --- |
| `request` | The account is suspended (access blocked and sign-in disabled), is not staff and is not the caller. `account_email` also needs a verified e-mail on the profile. One open request per account. |
| `withdraw` | Erasure has not started. |
| `erase` | The request that `status` showed (its ID is sent with the confirmation), the same ticket, `ERASE <account ID>` typed, **14 days** since that request, and the same suspension still in place (lifting it, even if re-applied, means starting again) with sign-in still disabled. `account_email` also needs the address still verified. At most 5 a day. |

Everything that makes a request eligible is read again inside the transaction that accepts the deletion, so a request
withdrawn and recorded again, even under the same ticket, has to be checked and confirmed again.

A deletion that the owner started with a fresh sign-in and could not finish may be recorded and completed without a
suspension or a wait: the account is already unusable.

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
- Once erasure has started it cannot be withdrawn, and the account cannot be unsuspended.
- If the function is killed mid-run, the job stays `running`; a new call is refused for up to 10 minutes, then resumes.
- A second call while one is running is refused. A call after completion answers that it is complete.
- "Complete" is reported only when the job record says so.

## What is recorded

`accountErasureRequests/{accountId}`: request ID, ticket, method, state, timestamps, founder ID. `adminAuditLog`: one entry per
event (`user.erase.request`, `start`, `partial`, `complete`, `withdraw`) with the account ID, ticket, method and
founder ID. No name, number, e-mail, document or free text. Clients cannot read either collection.

Not handled: an account whose sign-in was deleted by hand before any erasure started. Never do that.

## Deploying it switched off (the deploy guard's route)

1. Deploy through the reviewed rollout. This is a **new** function: release stage R5 creates it, with the
   `parqueen-account` runtime identity it shares with `deleteAccount` and App Check enforcement. Every call is refused.
2. After it exists in production, add it to `scripts/ci/functions-deploy-fleet.json` from
   `docs/release/operator-deletion-fleet-additions.json`.

## Activation (separate founder approval; not authorized, and no route exists yet)

The deploy guard keeps this feature off. It refuses every operation and release stage while
`OPERATOR_DELETION_FOUNDER_UID` is in the environment to be deployed, or set on the live `adminEraseAccount` as a
variable or secret. Do not set it in the console or with `firebase deploy`: neither is an approved route, and every
later guarded deployment would be refused until it is removed.

Turning it on needs all of:

1. R5 ended `verified`, so the unsuspend that excludes erasure is live.
2. Approved verification rules and timelines in the written procedure (counsel).
3. A reviewed, provenance-signed change that removes the entry from `DISABLED_SETTINGS` in
   `scripts/ci/functions-deploy-policy.mjs` **and** provides a reviewed way to set the value on this one function. The
   guard cannot do that today: it also refuses any environment that differs from the live one.
4. The founder's explicit authorization. The named account needs the admin role; removing the value turns the
   feature off again.
5. A rehearsal on a synthetic account before the first real request.

The admin screen ships with Hosting. While the feature is off, every call it makes is refused.
