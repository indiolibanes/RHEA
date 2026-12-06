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
one candidate. The index reads only confirmed generations whose traversal completed, through
an internal call of the reader (`maintenance.evidence(id)`, not exposed over HTTP):

| Field | Meaning |
| --- | --- |
| `format` | `rhea-inventory-evidence-v1` |
| `scope` | `origin`, `channelId`, and `topicId` with `kind: publications`, or `kind: directory` |
| `watermark` | `runId` of the completed traversal, `generation`, `head` (digest of its last manifest node), `completedAt` |
| `coverage` | `verified` or `empty` |
| `occurrences` | Directory: `topicId`, `title`. Publications: `topicId`, `messageId`, `kind`, `filename`, `sizeBytes`, `albumId`, `replyToId` when present |

Rules for the importer:

- Evidence exists only for a completed traversal. A candidate, a partial or blocked run, and a
  consolidated baseline (confirmed pages merged with an unfinished run during a retry) return
  nothing; the index keeps what it last applied for that scope.
- Idempotent import: the per-scope watermark is the `runId` (with `generation` and `head`).
  Re-applying the same watermark changes nothing. Applying a newer one reconciles that scope:
  upsert every occurrence by `(origin, channel_id, topic_id, message_id)`, and mark occurrences
  of the same scope that are absent from it as tombstones (`removed`, with the watermark that
  observed the absence). Tombstones are never derived from partial evidence.
- The evidence of one scope says nothing about another scope or origin; coverage roll-ups stay
  as described below.
- A retry keeps the earlier evidence until its own traversal completes (tested in
  `inventory-v2.test.mjs`).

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
