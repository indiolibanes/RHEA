# Foundation III-F — Autonomous Synchronization & Incremental Telegram Discovery (specification)

Status: specification only. Do not implement before III-E is accepted and the owner approves.

## Goal

Keep the collection index current without manual permits. New Telegram publications are discovered incrementally, and
a full traversal is never required for ordinary updates.

## Principles

1. **Delta evidence never tombstones.** An incremental page (messages newer than the last head) can add or update
   occurrences only. Removals are decided only by a complete, verified traversal, the existing `verified`/`empty`
   coverage.
2. **Two evidence kinds.** `full` uses the current watermark (`runId`, `generation`, `head`). `delta` uses
   `(baseHead → newHead]` plus the base run it extends. The importer rejects a delta whose base is not the published run.
3. **Autonomy behind the same gates.** Approved scopes, owner binding, lease fencing and the UTC daily budget with its
   reserve all stay in force. A Cron trigger replaces the permit only after the owner enables
   `RHEA_CONVERGENCE_SCHEDULE=enabled` per environment.
4. **Bounded cost.** Each delta page is at most N rows. The cost estimate comes from measured remote D1 meters,
   including index writes (III-E measured about 1.5 rows written per staged row). Full traversals are scheduled
   at most weekly per scope, or on owner request.
5. **No real data before acceptance.** The pilot database and the synthetic gateway are used first. Group B and group C
   stay out of scope.

## Components

- Reader: a `delta` operation that lists messages after `head` and stops at the first known id. Its evidence carries `kind: 'delta'`.
- Gateway: the existing HMAC, Access and scope checks, plus a `since` parameter bound to the signed path.
- Engine: one job per scope and kind. A full job supersedes pending deltas, and a delta never supersedes a full job.
- Importer: `applyDelta` performs upserts into `occurrence` and `item_history` under the lease fence, and advances `published_head`
  with compare-and-swap.
- Observability: per-day ledger rows for delta and full, plus alerts on `waiting_quota` and `waiting_connector`.

## Acceptance

- Remote pilot only. A delta after state A adds the new items, and no existing occurrence changes.
- A full traversal is required before any tombstone appears.
- Concurrency: a delta that races a full traversal loses on the fence, and nothing is lost.
- Cost per delta page is measured remotely and stays within the budget.
