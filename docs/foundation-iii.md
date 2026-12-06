# Foundation III — Convergence prototype

Status: an isolated prototype on branch `feat/foundation-convergence-index` (PR #178). Foundation III-C added the
Secure Evidence Gateway, the remote adapter, the ingestion engine, write budgeting and lease fencing on the same
branch: see `convergence-transport.md`. Nothing is provisioned, imported, migrated or deployed. Production needs the owner's decision (see the end of this document). The design rules
are in `convergence-index-design.md`; this document records what was built, how it behaves and what it costs.

## What is here

| Path | Purpose |
| --- | --- |
| `apps/web/convergence/migrations/0001_collection_index.sql` | Scopes, import runs, staged pages, snapshot rows, the permanent registry of physical publications and directory topics, item history, import outcomes |
| `apps/web/convergence/migrations/0002_logical_identity.sql` | Works, editions, release versions, topic identity, occurrence links, identity history |
| `apps/web/convergence/importer.mjs` | Resumable import of one scope from reader evidence; publication; registry reconciliation; snapshot retention |
| `apps/web/convergence/view.mjs` | Read path: one scope's published page, coverage by origin, an authorized view handler (not wired to a route) |
| `apps/web/convergence/identity.mjs` | Topic identity through title changes, provider-confirmed and provisional title matches, links to release versions |
| `apps/web/convergence/testing/local-d1.mjs` | Local D1 stand-in on SQLite (`node:sqlite`) with D1's per-query limits, batch transactions, a per-invocation query budget, crash injection and a read-only binding |
| `apps/web/convergence/testing/capacity.mjs`, `scenarios.mjs` | Capacity and per-scenario write measurements |
| `apps/web/convergence/migrations/0003_ingestion.sql` | Lease epoch and fence, approved scopes, ingestion jobs, daily budget, live-item indexes |
| `apps/web/convergence/gateway-client.mjs`, `ingestion.mjs`, `worker/` | Remote adapter, job engine and budget, the importer Worker (template, not deployed) |
| `apps/web/telegram-mtproto/evidence-gateway.mjs` | The reader's Secure Evidence Gateway |
| `apps/web/convergence/testing/miniflare-check.mjs` | Checks on Cloudflare's local D1 runtime (run in CI) |
| `apps/web/tests/convergence-index.test.mjs`, `convergence-reader.test.mjs` | Fixtures and an integration test against the published reader's `maintenance.evidence` |

The code lives outside `src/rhea/` on purpose: it is not part of the interface mirrored to the Private.

## Model

- **Scopes** have a non-null `scope_key` and an explicit `kind`: `directory:<origin>:<channel>` (topic discovery)
  or `publications:<origin>:<channel>:<topic>` (the publications of one topic). A CHECK constraint ties the key
  to its columns; the directory topic ID must be null and a publication topic ID positive. Uniqueness never
  depends on a nullable column.
- **Physical publications** are keyed `(origin, channel_id, topic_id, message_id)`. Only identical keys are the
  same occurrence: the same message ID in another topic, channel or origin is another occurrence.
- **Directory topics** are keyed `(origin, channel_id, topic_id)`. A title change is a `retitled` event, not a new
  topic (#166).
- **Logical identity** (0002) is separate from physical facts. A provider ID confirms a work. A normalized title
  match is provisional; several candidates make it ambiguous and keep all of them for review. A confirmed
  identity is never replaced by a weaker method, which is recorded as history instead. Several release links
  per occurrence are kept; unconfirmed competing links are all marked ambiguous.
- **Origins**: `primary` (A) is required for completeness, `backup` (B) is reported separately and never stands in
  for A, and `optional` (C) is shown and never required. A complete directory proves discovery only. An origin's
  publications are complete when every topic in its published directory has a published, available
  publications scope.

## Import

For one scope, `importScope({ operationId, scope })`:

1. **Writer lease and fence.** The scope row is leased (`writer`, `writer_until`), renewed page by page. A
   competing import or a restarted worker waits for the lease to expire. Since III-C, every mutation is fenced by
   the lease epoch, so a writer whose lease was taken changes nothing.
2. **Access.** The live membership check runs before any evidence is read and again before publication. Losing
   access abandons the run (`denied`) and marks the scope unavailable. The published run and the history do not
   change, and readers get nothing from that scope until access returns.
3. **Evidence.** Page 0 pins the watermark `(runId, generation, head)`. Every page must have format
   `rhea-inventory-evidence-v2`, the same origin, channel, kind and topic, coverage `verified` or `empty`, the
   pinned watermark, the expected page index, page count and total count, and occurrences of that scope only.
   Anything else abandons the run (`failed` or `stale`). A newer watermark supersedes a run still staging.
4. **Staging.** Each page is one D1 batch (one transaction): its digest, its rows (11 rows per statement, which
   is 99 bound parameters), and the run's page cursor. The cursor advances only from the page before. A worker
   that dies mid-batch leaves nothing; a restart resumes at the cursor. A page staged again with other content
   fails the run. Staged rows are invisible.
5. **Verification and publication.** The importer checks that every page is present and that the staged rows
   equal the evidence count, then checks access again. Publication is one batch: a compare-and-swap of
   `scope.published_run` from the run that was published when this one started, guarded by the lease. If the
   pointer moved, nothing changes (`stale`). Until the swap, readers see the previous run.
6. **Reconciliation.** This step brings the permanent registry to the published run in bounded, resumable steps
   of 400 items:
   - `appeared`, `reappeared` and `retitled` events, with a registry row written only when the item is new, came
     back or changed. Since III-C, `last_run` is the last run that added, changed or restored the item; that an
     item is still present is shown by its being in the published snapshot.
   - then tombstones: the scope's live items are walked in ID order with a cursor, and those absent from this
     complete traversal's snapshot are marked `removed`, with the run and the time they were found absent.

   Partial, stale, denied, unauthorized and cross-scope evidence never reaches this step, so it never creates
   tombstones. `scope.history_run` shows how far the registry has caught up.
7. **Outcomes** (`import_event`): started, resumed, replayed, stale, denied, failed, superseded, competing,
   published, reconciled, unavailable, available. They carry the scope key and a reason, never names, cursors or
   credentials.

**Retention.** These are kept: runs, staged page digests, outcomes, the registry, tombstones and history. Snapshot
rows of superseded and abandoned runs are removed in bounded steps (`pruneSnapshots`), and only after the
current published run is reconciled. The previous published snapshot stays readable until then.

## Read path

`scopePage` reads only the published run's rows, by item ID (keyset pagination), optionally pinned to the run
the reader started from (`changed` otherwise). Results carry metadata and Telegram links only. `viewRequest`
admits the configured owner only and checks live access on every request. The view works through a binding
that refuses writes (tested). Wiring it to a Pages route, and the transport between the reader and D1, need
their own design and review: the evidence call stays internal to the reader.

## Acceptance fixtures (all passing)

| Requirement | Test |
| --- | --- |
| Duplicate submission, replay | Re-importing a published watermark is `replayed` with no new rows; each page staged once |
| Process restart | A simulated crash mid-batch rolls back; a new process waits for the lease, resumes at the cursor |
| Competing imports | Lease refusal; compare-and-swap refusal when the published pointer moved |
| Changed watermark between pages | Older staging run superseded; stale page answer abandons the run; published view unchanged |
| Lost access before commit | `denied`; scope unavailable; no tombstones; view refuses |
| Partial traversal then completion | No evidence while partial; published only when complete |
| Empty verified scope | Published with no items; earlier items tombstoned (a complete traversal found none) |
| Identical physical records reappearing | One registry row; history appeared → removed → reappeared |
| Ambiguous logical versions | Ambiguous title candidates kept; competing release links kept and marked ambiguous |
| Multiple scopes per origin, directory vs publications, optional C | Coverage roll-up per origin |
| No tombstones from partial, unauthorized, stale or cross-scope evidence | Tested for each |
| Crash before commit keeps the previous watermark | Tested at the staging batch and at the publication swap |
| Query plans | No full scans of `snapshot_item`, `occurrence` or `scope`; tombstone query uses `occurrence_scope` |
| Per-invocation budget | 600 occurrences at 60 per page: one page per invocation within the Free limit of 50 queries |
| Least-privilege reads | View through a write-refusing binding |
| Rebuild in isolation | An empty database rebuilt from the same confirmed evidence shows identical views and coverage |
| Real reader | Evidence from the published II-E engine imports page by page and matches the reader's pages; a retry with fewer publications tombstones exactly the missing ones |

## Capacity (measured)

SQLite on local disk through the emulator, publications with 90-byte filenames, 500 per scope, 60 per page
(`node convergence/testing/capacity.mjs <n> 500 90`):

| Occurrences | First fill size | Per occurrence | Re-ingested (two snapshots) | After pruning | SQLite changes, first fill / re-ingestion | Estimated D1 rows written* |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 000 | 9.9 MiB | 1 043 B | 12.5 MiB | 9.3 MiB | 30 860 / 20 860 | 40 860 / 30 860 |
| 50 000 | 49.2 MiB | 1 033 B | 61.5 MiB | 46.2 MiB | 154 300 / 104 300 | 204 300 / 154 300 |
| 200 000 | 198.1 MiB | 1 039 B | 248.6 MiB | 185.6 MiB | 617 200 / 417 200 | 817 200 / 617 200 |

\* SQLite changes plus one secondary-index entry per registry write. D1 also counts index entries; actual D1
figures are not measured here.

- **Size.** One occurrence costs about 1 KB with its snapshot row, registry row, first history row and indexes:
  about twice the design's 300–600 B estimate, which left these out. A re-ingestion holds two snapshots until
  pruning, about +25 %.
- **Writes.** About 4.1 D1 rows per occurrence on a first fill and 3.1 on a re-ingestion.
- **Queries.** 56 per scope of 500 publications (9 pages), about 6 per page.

What this means:

| Plan limit (D1 docs, 2026-12) | Consequence |
| --- | --- |
| Free: 500 MB per database | Roughly 400 000 occurrences before re-ingestion overlap; plan for under 300 000 |
| Free: 100 000 rows written per day | About 24 000 occurrences first-filled per day, or about 32 000 re-ingested |
| Free: 50 queries per invocation | One evidence page per invocation (about 6 queries) |
| Paid: 10 GB per database, 1 000 queries per invocation | Size is not the constraint; writes are billed |
| 100 bound parameters, 100 KB per statement, 2 MB per row, 30 s per batch | Respected by construction (11 rows of 9 columns per statement, a page per batch) |

The Workers plan of the account and its remaining daily quota were **not** established (no read-only access to
billing in this environment). Use the Free limits until they are confirmed. A first fill of the full collection
on Free needs a durable job cursor across days, and a backoff before the daily write limit.

A possible reduction, not implemented: keep only item IDs in snapshots and read metadata from the registry once
it is reconciled, at the cost of a view that lags metadata changes during reconciliation.

## Not done, and why

- No database was created, no migration applied, no import run, no route deployed: owner decision.
- No transport between the reader (Railway, where evidence lives) and D1 (Cloudflare): it needs a design that
  keeps `maintenance.evidence` internal, for example the reader writing through a narrowly scoped D1 API token,
  or pushing staged pages to a Worker that owns the binding. Either needs review, credentials and authorization.
- Point-in-time recovery was not exercised against D1 (Time Travel); rebuilding from authorized evidence was
  tested in isolation.
- Foundation I remains partially accepted: no naturally concurrent inventory and reconstruction has been observed.

## Decisions for the owner

1. Create `rhea-collection-index` with binding `RHEA_COLLECTION_INDEX_DB`, and apply migrations 0001 and 0002.
2. Choose and authorize the transport and its credentials.
3. Confirm the Workers plan and quotas, or accept the Free-limit schedule above.
4. Authorize the first import scopes, after their inventories are complete and their access is revalidated.
