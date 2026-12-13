# Shared asynchronous work contract — T937C

Baseline main:0c6ad76cccc5c88abcd9c45d7204cffa8bd50fa6, treee7e48070326a70c5ad0834f6f682ad15dad187ff. Test-only/design candidate; no production implementation change or release approval.

## Existing guarantees versus requested target

Existing evidence proves same-context source fan-out deduplication, one operation-wide end-to-end deadline, token-helper ownership checks, public DTO boundaries, local owner/session cleanup and coarse error mapping. It does not prove independent request lifecycles or composed caller authorization after shared-work reuse. Those are target requirements here, not retrospective claims about previously promised behavior.

| Principle | Contract |
|---|---|
| Independent authorization | Authenticate and authorize every request using trusted server context before reusing computation. A shared result is never authorization. Existing token/helper evidence remains separate; this candidate does not test accounts, proof reuse or authorization bypass |
| Request-owned information | Keep identity, authorization outcome, accounting, cancellation, deadline, telemetry attribution and any caller-specific publication state outside reusable public computation |
| Reusable work | Share only computation whose input/output is appropriate for all consumers under the same public source/configuration/version contract. A stable hash alone is not evidence of equivalent authority. Public computation sharing should retain one source fan-out for eligible concurrent work |
| Independent lifecycles | Each request can finish, cancel or reach its own deadline without changing another live consumer's outcome. Joining must not extend a request's budget or import another request's expired budget |
| Worker lifetime | A shared worker needs its own bounded lifetime and explicit consumer ownership. Detaching one consumer must not cancel remaining consumers. Cancellation when no consumers remain is a design choice to review; no unbounded detached work |
| Consistent completion | Success/failure removes only that worker's registry entry; old completion cannot remove a replacement. Completed work is not an implicit response cache. A later request may start fresh work |
| Resource cleanup | Every request-owned timer/listener is released on settlement or detachment, including the request that joins existing work. Release ownership is explicit and cleanup idempotent |
| Privacy | Synthetic worker failures return the established coarse public error; do not attach private diagnostics, identity or raw payloads. Existing redaction/DTO tests are reused, not replaced |
| State minimization | Prefer request-scoped execution when safe reuse cannot be established. Avoid adding process-wide caches, durable replay/schema changes or a new general-purpose coordinator without need |

## Focused coverage added

- `requestDeadline.test.js`: separate request epochs/cancellation; exact deadline boundary; per-instance/idempotent timer/listener disposal.
- `canonicalCurbOrchestrator.test.js`, T937C group: completed-entry removal and fresh generation; failure cleanup/coarse response; cancellation and deadline independence in both join orders; all internally allocated timers released; late cancelled work cannot remove a replacement.
- Existing same-context deduplication and operation timeout tests remain unchanged and selected. No duplicate ownership/token tests are added. Synthetic public request data and mocked workers/transports only; no accounts, credentials, candidate tokens, production data or external service calls.
- Target-contract failures stay ordinary failing assertions. They are not skipped, inverted, or converted into passing tests of undesirable behavior. Fixture teardown releases deferred workers/timers only after assertions; it does not substitute for cleanup assertions.

## Defensive design recommendation — not implemented

The smallest safe first alternative is request-scoped orchestration, retaining already validated public-data caches. This may increase concurrent source work; quantify that tradeoff before choosing it.

If in-flight sharing is required, share a narrowly defined public computation rather than the whole request pipeline. Preserve per-request authorization/response shaping/accounting outside it; give each consumer its own completion wrapper, signal, deadline and cleanup. A small ownership-aware worker record can hold its own bounded controller, generation and live consumers. Only the owning generation removes the registry entry. Review source/configuration/version compatibility before permitting reuse; no new durable state is assumed.

Neither an identity-key addition alone nor a different Promise.race alone establishes the whole contract. Any implementation must preserve no-retry policy, total budget caps, publication fences, public DTO and cache/legacy compatibility. PR #385's proposed Play Integrity token consumption is a separate layer and is not imported here; #371 remains the existing assurance/rollout tracker. No production configuration or gate activation is implied.

Readiness is determined by retained test outcomes, not this design description. A lifecycle contract mismatch is not a confirmed authorization vulnerability. Backend deployment HOLD remains; independent review is required before any push or PR.
