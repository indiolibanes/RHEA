# Foundation III-F — Autonomous Synchronization, Incremental Discovery & Continuous Reconciliation

Status: **implemented in isolation, not activated.** Nothing in this foundation reads Telegram, imports, or runs on
a schedule unless the owner explicitly enables it, and real activation still depends on the Foundation III-E
remote homologation (see [Activation conditions](#activation-conditions)). Synthetic data only.

Contents: [Specification](#specification) · [Implementation](#implementation) ·
[Local evidence](#local-evidence) · [Limitations](#limitations) · [Activation conditions](#activation-conditions)

## Specification

### The cycle

1. The reader discovers new topics and publications.
2. The reader reads only what changed (a **delta**) or the whole scope (a **full** traversal).
3. Both kinds of evidence are durable on the segmented store (Foundation II-E).
4. The Secure Evidence Gateway serves them read-only.
5. The Convergence engine imports them as jobs.
6. The index publishes a consistent view.
7. The registry reconciles.
8. The Cloud reads the published view.

The browser is never part of the cycle. The Operations Center observes and controls it.

### Two kinds of evidence

| | FULL (`rhea-inventory-evidence-v2`, unchanged) | DELTA (`rhea-inventory-delta-v1`, new) |
|---|---|---|
| What it is | a complete traversal of one scope | the posts observed after the frontier of one confirmed traversal |
| Coverage | `verified` / `empty`: proves what the scope contains | none: it says nothing about posts it did not observe |
| May add or update occurrences | yes | yes |
| May tombstone by absence | yes, after verification | **never** |
| Identity | watermark `(runId, generation, head)` | `deltaId`, `base` (a watermark), `prev`, `range` |

An empty delta means "nothing new in that interval". It never means the topic is empty. A delta never turns a
partial scope into a verified one, and it is never evidence of current complete coverage.

### Field semantics (delta contract)

| Field | Meaning |
|---|---|
| `scope` | owner's origin, channel and topic. Publications only: directories are full-only. |
| `base` | the watermark of the confirmed traversal the delta extends. `head` is the digest chain of that traversal's pages, **not** a message ID. |
| `deltaId` | identity of this delta (UUID). |
| `prev` | the delta before it on the same base (`null` for the first). Deltas apply strictly in this order. |
| `range.after` | the frontier when the read started: the highest message ID durably confirmed for this base. |
| `range.through` | the frontier this delta confirmed (≥ `after`). |
| `count`, `pages`, `page`, `next` | as in full evidence. |
| `added` | posts strictly above `after` (new). The others are bounded revisions (see below). |
| `occurrences` | the observed posts of this page, in the full-evidence shape. |
| `digest` | added by the gateway: SHA-256 of `occurrences`. |

Owner, operation and scope identity come from the gateway: the HMAC request, the approved scope list, the owner
tag header and the operation ID in the path. They are not repeated in the payload.

### Incremental discovery rules

- **Publications.** Telegram returns a topic's history newest first, paged by message ID, and `topicPageRows`
  refuses any page whose IDs are not strictly decreasing. A delta therefore stops at the first page that reaches
  a post at or below `after`: every newer post was on an earlier page. Message IDs grow with each new post but
  have gaps (deletions, other topics), so the frontier is a bound, never a count.
- **Order checks.** A page that breaks strict decrease across the whole read, a repeated cursor, an invalid
  cursor or `forum_changed` restarts the delta from the frontier, and nothing it read is kept. A third restart,
  or a gap larger than `deltaPages` (64), ends it with `reconciliation_required`: only a full traversal can
  continue.
- **Edits to older posts.** Up to `deltaOverlap` (20) posts at or below the frontier on the stopping page are
  re-read as revisions, which catches recent renames and size changes. Older edits, deletions and moves are
  **not** detectable incrementally: MTProto update events are not kept by this reader, and targeted re-reads
  would multiply RPCs. They need the periodic full traversal.
- **Directories (topics).** `GetForumTopics` orders topics by activity, not by ID, so a stop-at-known rule would
  be unsound. Directories are always read in full. That is cheap (a few pages), and it is how new topics,
  renames, availability and reordering are recognised. Identity is the topic ID, and a rename is a `retitled`
  history event. The #166 title forms are recorded for the owner (`letter`, `number`, `legacy`, `other`) and
  never used to rename or reorganise anything.

### Snapshot consistency (index side)

The Cloud and the existing interfaces read published snapshots. A delta must not make the permanent registry and
the published view disagree, mix generations in a page, or expose a half-applied delta. Upserting into the
registry and moving a `published_head` would do all three, so it was rejected.

**Chosen strategy: immutable delta layers over the published run.**

- A published view is `(published_run, published_seq)`: the run's snapshot plus its published layers with
  `seq ≤ published_seq`. For each item, the newest layer's version wins.
- A layer is staged invisibly, page by page, fenced by the lease. It is verified (pages, count, digests), access
  is re-checked, and it is published by one compare-and-swap `published_seq: seq-1 → seq` that also requires the
  run to still be the published one.
- Layers are immutable once published. A page token `run#seq` therefore always shows the same view: pagination
  never mixes versions, even while later layers publish. Only a new run answers `changed`.
- A new full run publishes as before and resets the view to `(new run, 0)`. Its traversal contains everything
  the old layers held.
- The registry is updated upsert-only, layer by layer, and only after the run's own reconciliation
  (`history_run = published_run`). Tombstones are decided by full runs alone, so a delta can never be undone by,
  or interfere with, a tombstone pass.

Trade-offs:

| Gain | Cost |
|---|---|
| A delta never copies the snapshot | each view page merges the run's snapshot with the layers (both sides bounded to one page before merging) |
| Pinned pagination stays stable | layer items stay stored until the next full run; `maxLayers` = 64 per run, after which the engine asks for a full traversal |

**Alternatives considered:**
- **A full new snapshot per delta:** write amplification proportional to the scope.
- **Versioned registry projections:** the registry has no snapshot semantics today.
- **Upserting into the snapshot in place:** breaks pinned pagination and atomic visibility.

### Concurrency and precedence

- **On the reader:**
  - A full traversal and a delta never run on the same operation at once.
  - A retry abandons a delta in progress. Completed deltas are retired when their base is replaced.
  - A delta is refused while a full traversal is in progress (`full_in_progress`).
- **In the engine:**
  - There is one active job per scope. A full job cancels pending deltas; a delta job is never created while
    any job of the scope is active.
  - Deltas are offered in chain order only. A gap (the reader no longer has an earlier delta) is never bridged.
- **In the importer:** every write is fenced by the lease epoch, the job version and runner, current approval
  and the UTC budget day. Publication is a compare-and-swap on `(published_run, published_seq)`. A delta whose
  base is not the published run is refused (`base_changed`) and its job is closed.

### Scheduling and owner control

- **Reader (`RHEA_INVENTORY_SYNC`):** `off` by default. When set to `every:<1-168>h`, it reads a completed
  publications scope incrementally once per interval and in full again weekly. This applies only to scopes the
  evidence gateway approves (`RHEA_EVIDENCE_SCOPES`). Full traversals and deltas share one queue and one
  connector lane, one page at a time, oldest first, so neither can starve the other. FloodWait, connector waits
  and cancellation behave as for full traversals.
- **Index (`RHEA_CONVERGENCE_SCHEDULE`):** stays `disabled` by default, and the example Worker has no Cron.
  When enabled, a unit runs only for an approved, unpaused scope of the configured owner, with live access, a
  budget reservation and the lease. Primary jobs run before backup, and backup before optional, so the optional
  origin can never hold back the primary one. Within an origin, jobs go by owner priority, then oldest first.
- **Owner controls:**

  | Action | Where |
  |---|---|
  | pause, resume, cancel, retry (job) | `engine.control` (existing, version-checked) |
  | pause, resume (scope) | `engine.scopeControl` |
  | synchronize | reader `maintenance.synchronize` |
  | request full reconciliation | reader retry |

  Query (`syncState`, `syncStatus`) and operation are separate functions. None is exposed to MCP or to a public
  route.

## Implementation

| Responsibility | Where |
|---|---|
| Delta reads, frontier, recovery, delta evidence, sync status, schedule policy | `apps/web/telegram-mtproto/inventory-operations.mjs` (`startSync`, `applySync`, `deltaEvidence`, `syncStatus`, `syncPolicy`) |
| Delta generations counted as held storage | `inventory-store-v2.mjs` (`heldGenerations`) |
| Approved-scope gate for autonomous reads | `control.mjs` |
| Gateway route `/v1/evidence/<operation>/delta/<delta>?page=N`, `delta-v1` capability | `evidence-gateway.mjs` |
| Client `delta()`, capability negotiation | `apps/web/convergence/gateway-client.mjs` |
| Schema: layers, delta pages and items (with `run_key` and an item-order index), published/history seq, job kind, scope pause | `convergence/migrations/0004_incremental.sql` |
| `applyDelta`, `reconcileLayers`, layer pruning, full publish resets the view | `convergence/importer.mjs` |
| Delta jobs, precedence, origin order, scope pause | `convergence/ingestion.mjs` |
| Layered pinned view, `syncState` (Operations Center / Cloud contract), #166 forms | `convergence/view.mjs`, `convergence/identity.mjs` |
| Benchmarks | `convergence/testing/delta-bench.mjs`, `miniflare-check.mjs` (CI) |

**Durability.**
- The delta's segments are written with the II-E page transaction. Its cursor, frontier and progress live in
  the same root, so the frontier never advances without the pages that prove it, and a page never commits
  without its cursor.
- After a crash or a restart, the delta continues from the last committed page. A page written but not
  committed is an orphan, read again and never counted twice.
- Storage errors (ENOSPC, EIO before a rename) end the delta, and the baseline and earlier deltas stay intact.
- Uncertain renames stop the writer, as in II-E.

### Cloud and Operations Center contract (for Sol)

`syncState(db, scope)` returns:

| Field | Meaning |
|---|---|
| `content` | `not_indexed`, `unavailable`, `reconciling`, `reconciliation_pending`, `confirmed`, `confirmed_with_recent` |
| `coverage` | the last full traversal's coverage |
| `fullAt`, `fullPublishedAt`, `reconciledAt` | the last full traversal and its publication and reconciliation |
| `syncedAt` | the last published delta. Recent ≠ complete. |
| `count`, `recent`, `layers` | items shown, items newly indexed by deltas, published layers |
| `stale` | no full traversal for 7 days |
| `pending`, `waiting`, `nextRunAt` | jobs not finished, the first waiting state, the next due unit |
| `paused`, `approved` | owner and approval state |
| `topics` | directories only: #166 title forms |

`scopePage` items carry `recent: true` when only a delta has observed them. The page shows
`incremental: { layers, added, observedAt, latest }`, `count` includes delta additions, and the `run` token is
`run#seq`. The reader's `syncStatus(id)` adds the reader-side view: whether a delta is running and its state,
the last result (`needsFull` when a full traversal is required), completed deltas, the policy and the next due
time. No titles, filenames or cursors appear in either.

## Local evidence

All evidence is local: in-process Node, the node:sqlite D1 stand-in, and synthetic data. **None of it is a
remote metric.**

| Suite | Result |
|---|---|
| `telegram-mtproto/inventory-delta.test.mjs` (reader) | 10/10 |
| `tests/convergence-delta.test.mjs` (end to end: reader → gateway → client → engine → importer → view) | 13/13 |
| `npm test` (web) | 487 tests, 0 failures, 1 skipped (pre-existing) |
| MTProto `npm test` on Node 22 here | 44 failures, the same 44 tests that fail on `main` in this environment (CI runs Node 24) |
| Miniflare (workerd D1, rows read and written by D1) | CI: pass (figures below) |

**What the reader tests cover:**
- the stop rule and chaining;
- bounded revisions, and deletions never reported;
- order and cursor faults (restart, then `reconciliation_required`);
- the page limit;
- FloodWait, busy and access denied;
- a crash between page write and commit (resume, each post once);
- ENOSPC;
- full precedence and delta retirement;
- directories being full-only;
- the schedule: off by default, and approval required.

**What the end-to-end tests cover:**
- layer publication with recent marks and unchanged earlier items;
- replay, a repeated page and a lost response (no extra history);
- deltas never tombstone (only the full traversal does);
- chain order and the `base_changed` refusal;
- FULL versus DELTA in both orders;
- a stale writer with an expired lease;
- pinned pagination across a publication;
- revocation, scope pause and budget;
- old-gateway compatibility and format confusion;
- every gateway check on the delta route;
- directory renames and reorders by topic ID.

The following original implementation measurements are historical. See the [independent audit](foundation-iii-f-audit.md) for corrected costs, safety findings, and the III-G contract.

### Benchmarks (local stand-in)

Command: `node convergence/testing/delta-bench.mjs`. Rows written are SQLite change counts; D1 also counts index
entries, so remote figures will be higher. Rows read are not available on the stand-in.

| Base (items) | Full import (rows written) | Δ 1 | Δ 20 | Δ 60 | Δ 300 | 20 revisions | Replay | View first page |
|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 500 | 1,549 | 18 | 75 | 195 | 927 | 55 | 2 | 4 queries, 0 writes |
| 5,000 | 15,318 | 18 | 75 | 195 | 927 | 55 | 2 | 4 queries, 0 writes |
| 20,000 | 61,216 | 18 | 75 | 195 | 927 | 55 | 2 | 4 queries, 0 writes |
| 50,000 | 153,016 | 18 | 75 | 195 | 927 | 55 | 2 | 4 queries, 0 writes |

- **Scaling:** a delta costs the same at every base size, about 3 rows per item (layer item, occurrence,
  history) plus about 15 rows of bookkeeping. A 20-item delta on 50,000 items writes 0.05% of what a full
  re-import writes.
- **Queries per delta:** 26–39.
- **Time per delta:** 20–70 ms.
- **Memory:** heap stayed flat (under 2 MB per operation); the process stayed at 83 MB RSS at 50,000 items.
- **Storage growth:** the layer rows only.
- **Write amplification (layer, then registry):** each delta item is written twice, plus its history row.
- **Read-side fixes:** the view's first page initially read the whole snapshot past the cursor (23 ms at 50,000).
  Bounding each side of the merge brought it to 3 ms.

### Benchmarks (Miniflare / workerd D1, in CI)

Measured by `miniflare-check.mjs` in CI, with D1's own `rows_read` and `rows_written`, on Cloudflare's local
runtime (Miniflare 4.20260730.0). These are local-runtime figures, not the remote, billed D1.

| Base (items) | Full import (read / written) | Δ 1 | Δ 20 | Δ 60 | Δ 300 | 20 revisions | Replay | Layered first page (read) |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 500 | 5,604 / 2,056 | 46 / 24 | 205 / 119 | 579 / 319 | 3,051 / 1,531 | 225 / 99 | 8 / 2 | 835 |
| 5,000 | 55,516 / 20,325 | 52 / 24 | 205 / 119 | 585 / 319 | 3,057 / 1,531 | 225 / 99 | 8 / 2 | 835 |

- **Cost per delta:** about 5 rows written and 10 rows read per item, the same at both base sizes. The ten-fold
  larger base changes neither.
- **Write amplification:** a delta item is written to its layer (with an index entry), the registry and its
  history: about 5 D1 rows. A full import writes about 4 rows per item.
- **Layered page reads, step by step:**

  | Step | Rows read for one page |
  |---|---:|
  | First version (per-row `NOT EXISTS` over a CTE) | 3,555 |
  | Window de-duplication | 1,637 (of which 1,213 in the window function) |
  | Final: two disjoint bounded index seeks, then one sort | 835 |

  The final 835 is about 8 rows per item shown, against about 1 for a page without layers. It depends on the
  page size, not on the scope, and a full traversal resets the run to a single snapshot. The diagnostic stays in
  `miniflare-check.mjs`, and a property test checks every layered page against a naive merge.

## Limitations

- **Edits, deletions and moves of older posts.** Deltas cannot see them beyond the bounded revisions; only the
  periodic full traversal does. Until then, the view may show a deleted post as present. It is labelled by its
  `fullAt` and `stale`, never as verified current.
- **Directory changes.** These need a directory full traversal. It is cheap, but it is not incremental.
- **Retired deltas.** The reader keeps 8 completed deltas per base. An index that falls further behind sees a
  chain gap and must wait for the next full traversal.
- **Index layer limit.** 64 layers per run, after which the engine reports `needs_full`.
- **MTProto update events.** Not used: the reader is not a persistent update consumer.
- **Remote evidence.** III-E is blocked by the environment, so nothing here has run on remote D1, Workers,
  Access or Railway.

## Activation conditions

Activation is **not authorized** by this foundation. It requires, in order:

1. **Foundation III-E remote homologation accepted:** pilot Worker, Access matrix, remote D1 costs, Time Travel
   and export.
2. **Migration 0004** applied to the pilot database and the remote delta costs measured there.
3. **Reader deployment** reviewed with `RHEA_INVENTORY_SYNC` still `off`. Then `every:<n>h` for one approved
   synthetic scope only.
4. **Owner's explicit decision** for any real scope, group A first. B and C stay out of scope until decided
   separately.
5. **`RHEA_CONVERGENCE_SCHEDULE=enabled`** only on the homologated Worker, with a Cron added by the owner. No
   merge enables it.
