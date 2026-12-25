# DRAFT: safety report retention

**DRAFT for the founder's approval. Not in force, not legal advice, and not a
claim about what any law requires.** The mechanism exists in code and is off.

## Proposal

A safety report and its sealed evidence are deleted **90 days after a moderator
closes it** (reviewed or dismissed).

Kept longer while any of these is true:

| Exception | Ends when |
|---|---|
| The report is still waiting for review (including reopened) | It is closed; the 90 days start then |
| Legal hold: `legalHold` set on the report | Someone removes it |
| Another report about the same driver is waiting for review | That report is closed |
| The reported driver is suspended or blocked | The restriction is lifted |

What remains after a purge: the admin audit entry (which admin, which action,
when, against which account, and the admin's note), with the reporter and chat
ids cleared.

## How it works

- `functions/reportRetention.js`, run by the existing daily
  `expireStaleWaitlistSignups` job. No new function or identity.
- Off unless `REPORT_RETENTION_DAYS` is set on the functions. Values under 30 are
  ignored, so a typo cannot delete recent reports.
- At most 500 reports a day. Deletion cannot be undone.
- Legal hold is set by hand (`reports/{id}.legalHold = true` in the console).
  There is no admin screen for it.
- Tested in `functions/reportRetention.integration.test.js`.

## Related: what account deletion already removes

Independent of this draft. When a reporter deletes their account, their report
stays without their id, message ids, the Ping and its address. Their note and
quoted messages stay only while the report is still waiting for review.

## Not covered by this draft

Retention of admin audit entries, the content-moderation log (kept without
account id or text), account-deletion fence records, provider logs and backups.
None of these has a set period.

## Questions for the founder

1. Is 90 days after closure the period? If so, set
   `REPORT_RETENTION_DAYS=90` at deployment.
2. Are the four exceptions right? Should anyone else be able to place a hold, and
   do you want it in the admin screen?
3. When a reporter deletes their account while the report is still open, their
   note and quoted messages are kept until it is closed. Should they be removed
   immediately instead, even though the reviewer would lose them?
4. Has anyone qualified reviewed retention and the deletion notice for the places
   ParQueen operates? Not done here.

The privacy policy says records are kept "only while needed". Turning this on
should be accompanied by stating the period there.
