# Renewing founder evidence

Founder evidence authorizes a merge. The deploy runner re-verifies the same evidence later, and by then it
may have expired (14 days by default, 30 at most). A **renewal** is a second signed document that says: the
founder ran the private suite again on the same merged head, on this date, for this reason. It lets the
deploy runner keep relying on a merged pull request. It never authorizes a merge.

Status: the standby key and the first mirrors exist. No renewal has been made. Production execution stays
closed (`docs/FUNCTIONS_SINGLE_DEPLOY.md`).

## What does not change

`provenance-change-guard.mjs`, `provenance-evidence.mjs`, `provenance-trust-anchor.json`, the two required
checks and their workflows are byte-identical. A renewal is a different document type
(`parqueen-founder-provenance-renewal/v1`), its signature covers the type name, and the merge verifier refuses
it. The original attestation is never edited, moved or replaced.

## The history of one head

| Place | Holds |
|---|---|
| `refs/parqueen-provenance/evidence/<head>` | The original attestation (link 0), exactly as today |
| `refs/parqueen-provenance/renewals/<head>/<n>` | Renewal `n`, from 1. One commit, one file `renewal.json`, whose only parent is link `n-1` |
| `refs/tags/provenance/<head>/<n>` | A mirror of link `n`, from 0. Always required, also when nothing was renewed |

The mirrors exist because GitHub rulesets protect tags and branches, not custom refs. The runner requires an
active tag ruleset that blocks **update and deletion** of `refs/tags/provenance/**/*`, without exclusions, and
requires both places to name the same commits with no gap.

A renewal states the pull request, head, base, tree, merge commit and critical paths; the original's commit,
digest, id and execution time; the previous link's commit and digest; `main` at the time of renewal; the
hashes of the runner and private suite; the observed results; a written reason (20 to 300 characters, one
line, no address); its execution and expiry times; and the signing key's id.

## What the runner checks, every time

1. The merge is genuine: the merge commit is on main's first-parent line, its parents are the recorded base
   and head, and its tree equals the head's tree. Squash merges are refused.
2. The original passes the **unchanged** merge verifier as of its own dates, with a key active **today**.
3. Each link verifies on its own and against the one before it: sequence, parent, digests, identity, a later
   execution time, an expiry that never moves back, at most 30 days per link.
4. No link is executed, or stays valid, more than **60 days** after the original private run.
5. The newest link is valid **now**. A past validity never authorizes anything.
6. No head or attestation in the history is listed in `scripts/ci/provenance-withdrawals.json`.
7. On main's history, a key was never un-revoked, removed, renamed or replaced, and a withdrawal was never
   removed.
8. An earlier attempt in the deploy journal did not already rely on a later or different link.

The accepted links for the source, the plan and every transition form an ordered list. Its SHA-256 is part of
the founder's signed deploy decision (`parqueen-founder-deploy-decision/v2`), the journal intent and the
receipt, and is derived again immediately before dispatch. A renewal published after signing therefore needs a
new decision.

## The whole sealed workspace

A deploy seals more than `functions/`. When main has changed any other sealed file since the source merged
(turning on production sessions does), each difference must be explained by a merged pull request with its own
founder evidence, named with `--transition-prs 460,461` (at most 8). The changes must connect the source merge
to main step by step. A direct edit, a gap, a repeated or an unneeded number is refused. `functions/` itself
must still equal the source head: a newer Functions source needs its own evidence and its own plans.

## Which pull requests can be renewed

Merged ones with at least one critical path, while their work is current: the private runner and suite are the
same on main, and any `functions/` or deploy-plan file they changed still has the content they merged.
Otherwise the renewal is refused as superseded and new evidence for the newer pull request is needed.

## Founder procedure

Run from a clean checkout of current `main` in which `main`, `origin/main` and `HEAD` agree, with
the published history fetched:

```powershell
git fetch --no-tags origin "+refs/parqueen-provenance/*:refs/parqueen-provenance/*" "+refs/tags/provenance/*:refs/tags/provenance/*" "+refs/pull/<PR>/head:refs/pull/<PR>/head"
```

1. `node scripts/ci/founder-renewal.mjs prepare --pr <PR> --head <sha> --main <sha> --candidate <clean checkout of the head> --successor <private artifact> --key-id <id> --reason "<why>" --output-root <folder outside every checkout>`
2. `node scripts/ci/founder-renewal.mjs validate --session <path>` runs the private suite again.
3. `node scripts/ci/founder-renewal.mjs sign --session <path> --validation <attempt>`: read the inputs, type
   `RENEW PR<PR>`, then give the key path.
4. `node scripts/ci/founder-renewal.mjs publication --session <path>` prints one push. Review and run it. It
   creates the renewal and its mirror together (`--atomic`) and never replaces a ref that holds anything else.
   Then fetch again and run `publication` once more: it must say `ALREADY_PUBLISHED`.

The original's mirror (link 0) is created once per head, before the first deploy that relies on it:
`git push origin <evidence commit>:refs/tags/provenance/<head>/0`.

## When something was interrupted

An expired original or renewal can still be renewed, until day 60. Until the new link is published in both
places the runner refuses. `publication` judges the signed document again by main and the clock of that
moment, whatever was true at signing: a revoked key, a withdrawal, superseded work or a passed expiry stops it.
Update the checkout to current main first; main may have moved since signing.

| What happened | What to do |
|---|---|
| Stopped after signing, before verification | `verify --session <path> --signing <attempt>`. It never signs again |
| Stopped before or during the push, or the push failed | Run `publication` again: same document, same commit, same push |
| `READY_TO_PUBLISH` | Neither ref exists. Review and run the push |
| `HALF_PUBLISHED` | One ref holds exactly this commit, the other is missing. The same push adds the missing one. Find out why first: `--atomic` does not leave this state |
| `ALREADY_PUBLISHED` | Both refs hold this commit. Nothing to run |
| `PUBLISHED_HISTORY_DIFFERS` | Another commit, a gap or a later link is there. Stop and investigate. Nothing here overwrites or deletes |
| The signing record is incomplete and `verify` refuses, or the signed renewal expired or can no longer be used | Keep the session, confirm that no signer is still running and that nothing of it was published, `retire` it, then `prepare` again on current main |

A retired session never verifies, signs or publishes again, and its files stay. Its document may still carry a
valid signature, so never publish it by hand. Do not retire a session that is half published: finish it.

## One-time setup before production relies on this

Repository settings, by the owner, after review:

1. **Tag ruleset.** Settings, Rules, New tag ruleset: enforcement Active, target pattern
   `refs/tags/provenance/**/*`, no exclusion, **Restrict updates** and **Restrict deletions** on, **bypass list
   empty**. Do not restrict creations: the founder must create mirrors.
2. Check it: `gh api "repos/JuanCastroDev/ParQueen/rulesets?includes_parents=true"`, then read the ruleset by id as
   an administrator and confirm `bypass_actors` is `[]`. Without administrator rights GitHub omits that field
   and the runner cannot see it.
3. Create a throwaway tag under the pattern, confirm that moving and deleting it are refused, and leave it.
   Name it for a head that does not exist (for example forty zeros).
4. Mirror link 0 for each head a deploy will rely on.
5. Enrol the standby key (below).

## Keys: standby, revocation and withdrawal

The merge guard accepts any key listed as `active` in the anchor on main. Two active keys, kept apart, are
therefore enough to recover without the affected key and without changing the guard. Production `execute`
refuses while fewer than two distinct keys are active.

**Enrol the standby (once).** Make a new encrypted Ed25519 key, never used for deploy decisions. Keep a copy of
the encrypted file in another place: on other media, or in cloud storage if its passphrase exists only
on paper. To sign with it, write an open copy outside every repository (`openssl pkey -in <file> -out <copy>`),
sign, and delete the copy at once. Then `node scripts/ci/provenance-key-recovery.mjs enroll <id> <public key file>` prints
the new anchor. Open a pull request with it, signed by the current key. Reviewer:
`node scripts/ci/provenance-key-recovery.mjs check <anchor file from main> <signing key id>`.

**A key is stolen or may be.** Production stays on hold. `… revoke <id>` prints the anchor; the **standby** signs
that pull request. From that merge on, every attestation and renewal the stolen key ever signed is refused,
including where another key renewed it. Enrol a new standby next. Work that must still be deployed goes through
a new reviewed source pull request signed by the remaining key. Its dates cannot be trusted, so nothing of the
stolen key is grandfathered.

**A key is lost, and certainly not stolen.** The standby can renew what the lost key signed. Revoke the lost key
only after the current rollout no longer depends on originals it signed, then enrol a new standby.

**Both keys are gone.** Nothing in this tooling recovers that. The anchor must be replaced by an administrator
outside the guard, with branch protection changed and restored. That is a deliberate, visible break-glass
action and needs independent review.

**Evidence is wrong, the key is fine.** Add the head or attestation id with a reason to
`scripts/ci/provenance-withdrawals.json` in a signed pull request. Entries are never removed.

## Limits

- An owner can delete the ruleset and the refs. The runner then refuses, and the journal still knows which
  link was used, but availability is lost until the commits are pushed again. Keep the signed files.
- Bypass actors are visible only to administrators, so step 2 above is a founder check.
- The tests use disposable repositories, keys made during the run and a fake GitHub and cloud. The ruleset
  pattern and the push options have not been tried on the real repository.
- The private suite is replaced by a stand-in in the tests; everything after it runs for real.

Tests: `functions-deploy-renewal.e2e.mjs` (document, history, procedure, key recovery through the real merge
guard), `functions-deploy-renewal-recovery.e2e.mjs` (expiry, interruption, recovery), `functions-single-deploy.renewal.e2e.mjs` (runner), `functions-single-deploy.rollout.e2e.mjs`
(sealed workspace and rollout).
