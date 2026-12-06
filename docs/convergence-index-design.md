# Convergence: federated collection index (proposal)

Status: design only (#167). The index is not implemented. Foundation II-E adds the internal
evidence contract it would read (below); everything else here builds on the guarantees that
Foundations II and II-E demonstrated, and only on those.

## What Foundation II provides, and what it does not

Provides, per scope (one topic directory or one topic's publications in one origin):

- A traversal record whose pages, observed IDs and cursor commit together.
- `verified` or `empty` only after a completed traversal of that scope.
- Partial, blocked and unavailable results that never remove anything.
- A completed replacement traversal that supersedes the earlier result of the same scope.

Does not provide:

- A snapshot. A completed traversal reflects the scope during the traversal, not at one
  instant.
- Coverage across scopes or origins.
- Logical identity: series, season or episode.
- A durable index. Inventory checkpoints are operational state with their own limits; the
  index must not be built from them, only from the evidence of completed traversals.

## Consuming inventory evidence (Foundation II-E)

The segmented store keeps, per operation, a confirmed generation (the baseline) and at most
one candidate. The index reads only confirmed generations whose traversal completed,
through an internal call of the reader, `maintenance.evidence(id, { page, watermark })`
(not exposed over HTTP or MCP), one stored page per call:

| Field | Meaning |
| --- | --- |
| `format` | `rhea-inventory-evidence-v2` |
| `scope` | `origin`, `channelId`, and `topicId` with `kind: publications`, or `kind: directory` |
| `watermark` | `runId` of the completed traversal, `generation`, `head` (digest of its last manifest node), `completedAt` |
| `coverage` | `verified` or `empty` |
| `count`, `pages`, `page`, `next` | Rows in the generation, stored pages, this page, the next page or `null` |
| `occurrences` | Directory: `topicId`, `title`. Publications: `topicId`, `messageId`, `kind`, `filename`, `sizeBytes`, `albumId`, `replyToId` when present |

A page requested with a watermark that is no longer the confirmed one answers
`{ stale: true, watermark }`: the importer restarts that scope from page 0 instead of mixing
two traversals. Memory per call is one stored page (at most 1 MiB sealed).

Rules for the importer:

- Evidence exists only for a completed traversal. A candidate, a partial or blocked run, and a
  consolidated baseline (confirmed pages merged with an unfinished run during a retry) return
  nothing; the index keeps what it last applied for that scope. Positive observations from a
  partial run may be shown as such elsewhere, but never produce tombstones.
- Idempotent import: the per-scope watermark is `(runId, generation, head)`. Re-applying the
  same watermark changes nothing. A newer one reconciles that scope after all its pages were
  read: upsert every occurrence by `(origin, channel_id, topic_id, message_id)`, then mark
  occurrences of the same scope absent from it as tombstones (`removed`, with the watermark
  that observed the absence). An occurrence never seen in any completed traversal is
  "historically unavailable", not removed.
- Access: before using evidence, the importer checks the scope's current access
  (`forumaccess`, as the reader does before serving a page). Losing access stops the import
  for that scope and creates no tombstones.
- The evidence of one scope says nothing about another scope or origin.
- A retry keeps the earlier evidence until its own traversal completes, except while a
  consolidated baseline is shown (then there is no evidence and the index keeps its last).

## Foundation III implementation contract

The isolated prototype is in `foundation-iii.md`, and the transport and ingestion engine are in
`convergence-transport.md` (both on branch `feat/foundation-convergence-index`). It refines the
schema below: non-null scope keys with an explicit kind, per-run snapshots published by a pointer swap, a
permanent registry with history, and a separate logical-identity migration. Where the two differ, the prototype
and its tests are authoritative.

Database: a dedicated D1 database (for example `rhea-collection-index`), separate from
`rhea-gateway`, `horologiarius-relay-gateway` and `praxis-*` (audited read-only on
2026-12-06: those four exist, none holds an index), bound only to the importer and to the
read path of the Nuvem/Library pages. Creating it is an owner decision. Cloudflare limits
that shape the design (docs, 2026-12): 10 GB per database on Workers Paid, 100 bound
parameters per query, 100 KB per statement, 2 MB per row, 50 MB per result, 30 s per query
or batch, 1 000 queries per Worker invocation (a batch counts as one), single-threaded per
database. An occurrence row is about 300 to 600 bytes; 200 000 occurrences fit in well under
200 MB.

Schema (migration `0001_collection_index.sql`):

```sql
CREATE TABLE scope_watermark (
  origin TEXT NOT NULL, channel_id TEXT NOT NULL, topic_id INTEGER, kind TEXT NOT NULL,
  run_id TEXT NOT NULL, generation INTEGER NOT NULL, head TEXT NOT NULL,
  completed_at INTEGER NOT NULL, applied_at INTEGER NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (origin, channel_id, topic_id)
);
CREATE TABLE occurrence (
  origin TEXT NOT NULL, channel_id TEXT NOT NULL, topic_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
  kind TEXT, filename TEXT, size_bytes INTEGER, album_id TEXT, reply_to_id INTEGER,
  first_run TEXT NOT NULL, last_run TEXT NOT NULL, removed_run TEXT,
  PRIMARY KEY (origin, channel_id, topic_id, message_id)
);
CREATE INDEX occurrence_scope_live ON occurrence (origin, channel_id, topic_id, removed_run);
CREATE TABLE import_page (
  origin TEXT NOT NULL, channel_id TEXT NOT NULL, topic_id INTEGER, run_id TEXT NOT NULL,
  page INTEGER NOT NULL, PRIMARY KEY (origin, channel_id, topic_id, run_id, page)
);
```

Import of one scope (one Worker invocation per evidence page, idempotent at every step):

1. Read `scope_watermark`. If equal to the evidence watermark, stop (already applied).
2. For each evidence page: one `db.batch()` of upserts (at most 9 bound columns per row,
   so up to 11 rows per statement, about 6 statements for a 60-row page), setting
   `last_run` and clearing `removed_run`, plus the `import_page` row. A repeated page is a
   no-op beyond rewriting the same values.
3. On `stale`: delete that run's `import_page` rows and restart at page 0.
4. When every page of the run is recorded: in one batch, mark `removed_run = run_id` on
   live occurrences of the scope whose `last_run` is not this run, write the new
   `scope_watermark`, and delete the run's `import_page` rows.

Tests required before publication: replaying every page twice; a stale watermark in the
middle; access lost in the middle; a partial run producing no tombstones; two scopes and
both origins; group A as primary, group B as backup, group C optional and never required for
completeness; Telegram remains the physical store and Nuvem the organized interface.

## Two layers

**Physical occurrence**: one file or post that exists in Telegram.

| Field | Meaning |
| --- | --- |
| `origin` | `A` primary archive, `B` backup, `C` optional location |
| `channel_id`, `topic_id`, `message_id` | Durable Telegram identity; the only key of an occurrence |
| `album_id`, `reply_to_id` | Telegram structure, when present |
| `file` | filename, size in bytes, kind; no binary, no file reference |
| `observed_run`, `observed_at` | the inventory run and time that last saw it |
| `availability` | `present` (seen by the latest completed traversal of its scope), `unconfirmed` (its scope's latest traversal is partial or blocked), `removed` (absent from a later completed traversal), `unknown` (scope never completed) |

**Logical record**: what an occurrence is.

| Field | Meaning |
| --- | --- |
| `work` | normalized series identity (MyAnimeList ID when known, else a normalized title key) |
| `kind` | `episode`, `film`, `ova`, `special`, `extra` |
| `season`, `episode`, `absolute` | numbering, both relative and absolute when both are known |
| `version` | fansub, resolution, source, release hash |
| `letter` | catalogue letter from #166 rules (`A`–`Z`, `#`, Greek `β` alias), recorded and never used to rename topics |
| `identity` | `matched`, `ambiguous` (candidate list kept for review) or `unmatched` |

An occurrence links to at most one logical record. One logical record links to any number of
occurrences: the same episode in A and B, two fansub versions, a re-upload. Each occurrence
is stored once, and nothing is copied. "Open in Telegram" uses
`https://t.me/c/<channel_id>/<topic_id>/<message_id>`, only for occurrences with all three IDs
observed.

## Evidence by origin

Completeness is reported per scope and rolled up, never assumed:

- **Directory coverage:** an origin's topic list was completed.
- **Topic coverage:** a topic's publications were completed.
- **Origin coverage:** the directory and every topic in it are completed.
- **Federated completeness:** A and B have origin coverage. C counts only when it is
  configured and authorized; when it is empty or unavailable, the index states that and
  nothing depends on it.

The interface shows "Not found in A" only with topic coverage for the topic where it would
be. Otherwise it shows "Not verified".

## Updates

- Each completed traversal of a scope reconciles the occurrences of that scope only.
  - Seen occurrences are upserted by `(origin, channel_id, topic_id, message_id)`.
  - Unseen occurrences of that same scope become `removed`, with the run that observed the
    absence.
  - A partial run only upserts.
- Logical matching runs after the upsert. It is deterministic (filename rules, MAL IDs, the
  #164 evidence states) and may use a model only to rank candidates of an ambiguous match.
  Ambiguous results wait for review and never auto-merge.
- Storage: D1, as #167 proposes. The index is written by one job that reads completed
  inventory results, with idempotent upserts keyed by the occurrence identity and a per-scope
  watermark (the run UUID that was applied).
  - Re-applying the same run changes nothing.
  - A newer run of a scope replaces the reconciliation of the older one.

## Open decisions for the owner

1. Whether C is ever queried, and with what authorization.
2. The retention of `removed` occurrences: keep them as history or compact them after a
   period.
3. Inventory records are segmented (Foundation II-E, pending review): about 56 000
   publications per scope and 64 MiB in total on the 128 MB volume. Whether the full A+B
   collection fits those limits is measured scope by scope, not assumed.
