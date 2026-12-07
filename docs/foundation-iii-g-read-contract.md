# Foundation III-G — Organized Nuvem and Operations Center

Build a draft from the audited III-F revision using synthetic fixtures. Use the existing Nuvem design, English labels and organized-only mode. Keep production deployments, D1 migrations, Telegram reads, IAM and scheduling outside this work.

## Server boundary

The current scope-level backend is scopePage and its owner-authorized viewRequest. syncState, coverage, identity helpers, reader syncStatus and engine controls are internal. Global search, alphabetical traversal across scopes, facet totals, autocomplete, grouped pagination and multi-scope search snapshots need a reviewed server projection. Do not wire raw helpers to HTTP or MCP. Keep database names, operation cursors, Access assertions and connector details server-side.

1. Resolve Cloudflare Access identity on the host, check the configured owner, route middleware and existing relay guard. Enforce origin checks on actions. Validate action, scope, owner, approval and current forum membership before resolving titles, IDs, totals, topics, history, identity links, search suggestions or Telegram URLs. Fail closed on transient membership errors. Recheck every page, each displayed origin, and before mutation. Same denial for inaccessible and unknown private resources. Use private, no-store responses; never cache authorization in the client.
2. Pin every scope query to its published run and sequence. Return the exact token with the keyset cursor. Return 409 changed when the generation or retention invalidates it, then offer restart. A global search cursor must bind query, filters, sort and the authorized scope/token set (or a bounded server-side search snapshot); a single scope token cannot pin a global list. Abort or explicitly narrow results on authorization changes. Record counts only for the authorized result.
3. List data exclusively from the published projection. Read authoritative history/identity joins only for compatible pointers and after fresh authorization. While reconciliation is pending, show the published items and a pending state; hide joins requiring current history. Physical identity is origin/channel/topic/message. Preserve different releases and source occurrences. A is primary, B backup, C optional. Directory topic ID survives title changes.
4. Show the last complete traversal separately from incremental observation and publication. A recent row was absent from this FULL snapshot and introduced by a layer; revisions of base items do not earn that badge. No timestamp proves present availability. Full coverage, incremental freshness, availability, pending work, gap, stale source, quota and pause require separate labels. Use explicit unavailable/unknown when current access cannot be verified.
5. Design expanded series → season → episodes lists. Use only confirmed or explicitly labeled provisional metadata. Keep unknown season/episode, movies, OVAs, specials, alternate editions and unclassified items navigable. Physical duplicates must not imply confirmed logical identity. Open series/topic only when an authorized topic link exists. Open episode/movie/OVA/special via the authorized physical occurrence. Never synthesize a message ID or guess a season. Prefer A only when accessible and report the actual origin chosen.
6. Provide alphabetical and numeric navigation, explicit empty/error/partial states, keyboard-operated disclosure buttons with aria-expanded, retained focus on refresh/409, live status announcements, reduced motion and responsive layouts. Retain focus and scroll when expanding a season or returning from Telegram. A reader-only account sees only its supported controls. Scope pause controls index jobs; reader synchronization and FULL requests belong to the reader. Preserve job versions for action conflicts. No action may turn on Cron or enlarge scope.

## Acceptance fixtures

Exercise at least two origins with different access, expired membership between pages, a complete empty directory, missing identity, ambiguous versions, a new episode, a revised old episode, nine retained-chain events with one missing, a changed FULL between pages, a pending history pass, and two browser tabs with competing controls. Assert zero unauthorized titles, links, counts or suggestions. Test mobile and keyboard paths. Use a pinned cross-scope oracle before enabling global search. Keep raw maintenance endpoints private.

## Foundation IV dependencies

Opus can build offline candidate generation and evaluation from versioned synthetic or separately approved evidence. Preserve confirmed, provisional, ambiguous and rejected relationships with provenance, confidence, reviewer and decision history. Do not infer confirmed series identity from topic spelling, filenames or album IDs. Keep owner decisions across reimports and revocations. Sharing evidence with models or external catalogs, bulk identity writes and real-catalog materialization require separate review.

## Isolated implementation

See [Foundation III-G](foundation-iii-g.md) for the bounded `rhea-collection-v1` API, scope and cursor behavior, the isolated host adapter, test commands and the publication gates. The first implementation supports an operator-bounded set of scopes and does not publish faceted totals or autocomplete.

## III-G.2 audited behavior

Every publication must belong to the authorized physical scope. Reject an incomplete pinned layer set. After external membership revalidation, reread D1 approvals and generation and check the original five-minute deadline again. Publication history, availability and source membership changes require restart. Distributed checks cannot recall a delivered page or exclude a change immediately after the final observation.

A host without `host.publishedCollectionRoute` uses its existing catalog. Once a host opts into the route, only an explicit HTTP 404 carrying the supported contract and state `unsupported` permits initial compatibility fallback. Denied, concealed, malformed and temporary failures clear the projected view. A configured service requires migrations 0004 and 0005. Service errors fail closed. Free-text searches are memory-only after navigation. Filters and clearly marked partial windows remain available.
