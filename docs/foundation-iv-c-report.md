# Foundation IV-C independent closeout

**Decision.** IV-C is closed. Sol may begin isolated IV-D human review development against review contract version 2 with synthetic fixtures. Readiness for that work is READY WITH CONDITIONS. Production and live writes are NOT READY.

## Execution evidence

Reviewed revision `3a0ed7d453babee001b044e684efc16215866352` on PR #182. The [Actions job](https://github.com/indiolibanes/RHEA/actions/runs/47722636822/job/146313585979) completed successfully. Its web suite reported 548 passed, zero failed and one skipped native HTMLRewriter smoke test. MTProto reported 260 passed. Build and both browser exercise steps succeeded. This closeout uses the recorded execution.

At 00:29:15 UTC the job emitted all ten result groups from `apps/web/convergence/testing/review-workerd.mjs`. The harness opens two bindings from separately named workers onto the same synthetic local D1 and drives the review services through those bindings. The SQLite matrix also completed on independent connections.

| Boundary | Observed in the workerd matrix |
|---|---|
| Idempotency | Identical concurrent deliveries, incompatible content, namespace overlap, superseded replay and lost response recovery passed. |
| Competing writes | Confirmation and correction raced on one head. In computed mode the correction paused before its batch, confirmation committed and the losing materialization rolled back. |
| Authorization | Revocation and reapproval across CAS, replay and the closing conflict read passed, including database-only revocation after a failed CAS. |
| Evidence | FULL preservation, rename, removal, reappearance, changed and preserved DELTA, and concurrent revocation passed. |
| Ordering and failure | A stale recognizer preserved a human rejection. A recognizer committing first fenced the stale reviewer. Final-statement failure and quota exhaustion rolled back. |

Foreign keys passed in both runtimes. SQLite passed the integrity check. Workerd denied the integrity pragma. Failed concurrent batches lacked complete statement row counts. Remote D1 concurrency, billing, CPU and deployed host authentication remain outside this evidence.

## Recognition and cost limits

The frozen audit-v3 rules-2 report contains 14 cases. Work had eight correct predictions, zero false positives and three misses among eleven eligible cases (27.27% abstention, above the proposed 25%). Episode recall was 2/4. Season had one positive example. Absolute episode and edition had zero positive examples. The sample recorded zero false merges, unauthorized disclosures and fabricated confirmations. These counts leave population precision and human acceptance open. Preserve the frozen corpus for comparison.

In this run the 500-occurrence computed initial pass wrote 1,052 D1 rows (2.104 per occurrence). Both computed page probes read 3,015 rows. The earlier warm-page figure of 610 does not describe this revision's run. These costs require remote measurement before activating the feature.

## Binding IV-D handoff

Sol shall use [the executable review contract](contracts/foundation-iv-b-review.mjs) for operation names, request allowlists, response validation, status mapping, pagination and limits. The following are acceptance conditions for the isolated interface:

- Derive reviewer, authorization, sources, time and budget on the host. Keep reads GET and mutations same-origin POST. Use synthetic data and leave live routes disabled.
- Render provisional, ambiguous, confirmed and rejected states separately. Show reevaluation as a suggestion. Preserve season zero, alternatives, provenance and causal history.
- Capture the displayed expected head or entity version. A retry after response loss retains its original key and payload. A superseded receipt belongs in history. On conflict or evidence change, reload the authorized item and require a fresh human choice.
- Clear protected detail on denial. Restart stale pagination within the current authorized scope. Honor deferrals and quota stops. For batches, show applied, conflicting, failed and unexecuted items individually using the contract validator.
- Demonstrate those states with the isolated host before requesting live integration. Remote pilot approval, host authentication, resource limits and operational recovery require separate evidence before production.
