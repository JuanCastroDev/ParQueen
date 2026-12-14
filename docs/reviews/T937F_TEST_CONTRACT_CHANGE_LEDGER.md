# T937F — approved Architecture A test-contract changes

Founder approved independent request orchestration and revision only of sharing-specific expectations. Original candidate `faa018412972809aed7c2593a9f7a520c2595e52`, tree `8a7b1200c16ee5e534cef0d82027d856b93276f5`, and T937D staged snapshot `20e443161cd492dffb7b672ec0ab75e45dbf5165` remain unchanged. Historical result: 22 passed, five failed, zero skipped. The original ten new scenarios and their original assertions remain preserved there.

All changes below are in `functions/curbIntelligence/canonicalCurbOrchestrator.test.js`. No test was deleted, skipped, inverted or given a longer timeout. `requestDeadline.test.js` remains byte-identical.

| Original scenario/assertion | Approved expectation or fixture change | Reason |
|---|---|---|
| Concurrent identical requests: resolver once, rules once | Resolver twice, rules twice; both successful outcomes unchanged; title now says independent | Two requests each execute once; no retries |
| Completed work: registry size 1 during work | Size 0 during work; all existing post-settlement zero-size/zero-timer assertions retained | No pending work is registered |
| Completed work: resolver once after two requests, twice after third | Twice after two, three times after third | No implicit response cache; explicit completed cache remains separate |
| Failure recovery: one injected rejected worker served both requests; two calls after third | Inject same rejected promise on first AND second resolver invocation, then successful third; three calls total | Preserve BOTH coarse-error outcomes, no rule loading, successful recovery and zero timers under independent invocation |
| Cancellation in either request order: resolver once | Twice | Both original cancellation/other-request completion assertions remain unchanged |
| Unequal deadlines in either order: resolver once | Twice | Both original exact deadline/other-request completion assertions remain unchanged |
| Late completion: newer shared registry entry remains | Registry stays empty; late old completion cannot settle newer request or load rules; newer request still succeeds | Retain independent replacement lifecycle assertions without creating a registry solely for tests |
| Internal timer cleanup refers to shared work | Title says independent work; zero timers and zero registry entries unchanged | Original cleanup requirement preserved |
| T937D same-registry comparison expects resolver/rules/publication 1 each | Same registry fixture retained; expects 2 each | Injecting a shared map no longer enables sharing |
| T937D separate-registry comparison expects 2 each | Unchanged counts and both successful outcomes | Independent model remains the approved behavior |

The two historical comparison cases and their original 1-versus-2 results are retained in T937D's staged test file, `staged-candidate.patch`, `design-validation.json` and `evidence/performance-comparison.json`. Both same/separate registry case configurations remain executable in the new candidate. No production reference/legacy sharing switch is introduced.

Five added ordinary synthetic compatibility cases cover independent completion order, concurrent completed-cache hits plus legacy/extended response shaping, independent publication epochs/attribution/failure outcomes, cancellation during delayed mock publication with late-write refusal/listener cleanup, and ignoring obsolete injected registries. Existing actual persistence/account-fence/cache/budget/cost-guard tests are retained. Mock publication forwarding does not establish real Firestore commit-time atomicity or composed authorization assurance.

Unchanged assertions include lifecycle outcomes, coarse privacy-safe errors, authority/proof rejection, source failure behavior, no retry, eight-second deadline, no late source/publication work, cache proof and public response contracts, publication flags, token ownership, resource cleanup and all requestDeadline helper cases. No authorization policy, persistence implementation, cache schema, runtime limit, dependency, workflow, timeout or exclusion change is included.

Validation diagnostics are retained outside the candidate in T937F/evidence. The single general run reported 5198 passed, two failed, 50 skipped. All original 27 selected scenarios passed. One failure was in the new cache fixture: legacy DTOs intentionally omit cacheHit, and the private resolver memoizes tuples within an instance. The corrected NEW case asserts legacy field absence, extended cacheHit presence, and one official-proof mock call in each of two request-owned resolver instances, matching functions/index.js. Both cache reads remain required; rule loading/publication remain forbidden on hits. The initial failure and first targeted diagnostic remain preserved; the corrected case passed its final targeted run. No existing cache or response assertions were revised.

The other failure was the unchanged provenance-evidence.test.mjs cleanliness assertion at line 818: the general run preceded the local candidate commit, so git status reported the intended uncommitted files. That assertion, its allowlist and workflows remain untouched. It must be checked in the genuinely clean local candidate after committing. Only failed cases are rerun; no second full general or SI suite is represented as having passed. TypeScript and whitespace passed. Final receipts must distinguish full-run counts from combined evidence and record the clean-checkout guard outcome separately.
