# Foundation IV-B — Identity Resolution & Human Decision Persistence (specification)

Status: **implemented in isolation, not activated** (draft PR #182, stacked on #181). It builds on IV-A
(`docs/foundation-iv-a.md`) and on the reconstructed IV-A.R3.1 transactional checkpoint (`44f80d3`). The original
specification follows; what was built, how it maps to each point and what remains are in
[Implementation](#implementation) below and in `docs/foundation-iv-b-report.md`.

## Goal

IV-B turns the per-occurrence assertions of IV-A into resolved identities a person can trust and review:

- works and their aliases;
- seasons and absolute numbering;
- equivalent releases;
- correspondences between origins;
- the review workflow that confirms, rejects and corrects them.

All of it must keep IV-A's guarantees: evidence-bound, scope-isolated, immutable history, and human confirmation
only.

## Scope

1. **Storage model: compute provisional assertions, persist decisions.**
   - **Problem:** IV-A measured about 13 rows written per occurrence on the first recognition (§12 of IV-A).
   - **Change:** provisional and ambiguous assertions become a *read-time* function of the evidence digest, the
     versioned rules and the alias-set digest. The recognizer is deterministic, so they need not be stored.
   - **What stays persisted:** human decisions, rejections, the review queue, and per-occurrence bookkeeping
     (digest, versions, outcome).
   - **Acceptance:** an initial recognition writes at most 2 rows per occurrence, and the frozen gold results are
     unchanged.
2. **Work registry.**
   - **Promotion:** a confirmed work assertion becomes a `work` row (existing table) linked to its scope-bound
     aliases. Promotion is only a human decision; title equality never promotes.
   - **Merges and splits:** both are explicit decisions, with history and an undo path (a new decision; nothing is
     deleted).
   - **Homonyms:** two works with equal titles stay distinct unless a reviewer merges them.
3. **Seasons and absolute numbering.** Correspondence tables per work:
   - absolute number → (season, episode);
   - production order versus broadcast order;
   - special numbering.

   Each entry carries its evidence and confirmation state. Absolute numbers convert only through a confirmed table.
4. **Releases.**
   - **Equivalence:** same work, edition, episode and group.
   - **Same release, different occurrence:** A and B copies of one file stay one release with two occurrences.
   - **Versions:** a `v2` is a new version of the same release, linked to it.
   - **Promotion:** all of these use the existing `edition`, `release` and `occurrence_link` tables, and only from
     confirmed assertions.
5. **Cross-origin correspondence.**
   - **What:** an occurrence in A and its copy in B are linked when their physical evidence matches (size, album,
     name).
   - **Authorization:** this needs authorization for *both* scopes at link time and at read time. A link never
     makes B visible to a caller who sees only A.
6. **Decisions and conflicts.**
   - **Review queue:** ambiguous, weak, refused or invalid items, plus conflicts from IV-A.
   - **Batch decisions:** one decision may apply to many occurrences. Each occurrence still gets its own CAS on its
     own head, and the batch reports partial conflicts.
   - **Re-evaluation:** when a rules version changes an interpretation under a human decision, the decision stays and
     a `reevaluation_available` marker is shown.
   - **Rejections:** they persist per evidence; genuinely new evidence reopens a rejected value only as an
     alternative (the IV-A policy).
7. **Reconciliation of identities.**
   - **FULL runs:** when one removes or re-adds occurrences, linked identities are kept (history), and orphaned
     identities are reported, never deleted.
   - **Topic renames:** they never change identities.
8. **Review interface contract (with Sol).**
   - **Reads:** the queue, an explanation per field (`explainAnnotation`) and the decision history.
   - **Writes:** `confirm`, `reject` and `correct`, with the head the reviewer saw (`expected`) and an idempotency
     key.
   - **Access:** routes only behind owner authentication; no MCP write tool.
9. **Missing episodes.**
   - **Prerequisites:** confirmed numbering and a complete verified traversal.
   - **States:** `not_observed`, `possibly_missing`, `numbering_unconfirmed`, `incomplete_season`,
     `partial_coverage` and `absent` (proven).
   - **Rule:** a gap between candidates is never absence.

## Acceptance

- **Evaluation:** on an independently labelled synthetic set, whose author is not the rules' author, against the
  targets the owner approves, with per-field metrics and false merges and splits.
- **Absolute requirements:** zero unauthorized disclosures, zero fabricated confirmations, deterministic replay,
  rejections and history preserved, and no merge confirmed from similarity alone.
- **Concurrency:** two reviewers, stale tabs, batch partial conflicts and lost responses.
- **Generations:** FULL, DELTA, reappearance and rename, across every resolved identity.
- **Cost:** measured on Miniflare D1 and, after III-E, on the remote pilot database.

## Not in scope

- Visual or face recognition.
- External catalogues or models applied to private data.
- Production activation, Cron, and new MCP tools.

## Implementation

Everything below is library code under `apps/web/convergence/`. No route, MCP tool, queue, Cron or remote migration
exists. Migration `0008_identity_resolution.sql` is additive: no table, row or meaning from 0001–0007 is removed or
rewritten.

### 1. Storage model (`recognition/computed.mjs`, `recognize.mjs`, `project.mjs`)

- **Modes.** `recognizeScope({ mode })` accepts `'computed'` (default) or `'persisted'` (IV-A, kept for compatibility
  and equivalence tests). A row's mode is recorded in `recognition_input.mode`; rows written before 0008 default to
  `'persisted'` and are projected exactly as IV-A projected them.
- **What computed recognition writes:** one upserted `recognition_input` row per occurrence (evidence digest,
  recognizer, rules, alias staleness, title key, outcome, re-evaluation marker), plus per page one revision bump and
  one budget update, plus run start/finish. Nothing per assertion, candidate or attribute.
- **What is computed at read time:** `interpretOccurrence()` runs the IV-A pipeline (parse, candidates, rank,
  `interpret()`, `annotationId()`, recognizer decision id) on the stored evidence with the reader's authorized alias
  index and the stored rejections. The ids are exactly those IV-A would have persisted.
- **Processing gate:** a computed field is visible or decidable only when the occurrence's `recognition_input` is
  `computed`, on this evidence digest, with the current recognizer and rules and no alias staleness.
- **Human decisions on computed heads:** `decide()` recomputes the head from storage and the reviewer's
  `context.sources`; it must equal `expected`. The recognizer annotation(s), recognizer decision and head are
  inserted idempotently in the decision's own batch, after the gate fence and a catalog-revision fence and before
  the CAS. History therefore reads `recognizer -> confirm` with causal sequence numbers (0007 triggers).
- **Migration of IV-A rows:** a computed re-recognition of a `persisted` input withdraws its recognizer heads
  (`human = 0`) first; annotations and decisions stay as history and the withdrawal is a causal transition. Human
  heads are never touched. The equivalence test shows the published view is identical before and after.
- **Reuse:** the alias index is cached per exact authorized source set and catalog revisions (8 entries); computed
  interpretations per index instance, scope, generation, evidence and rejections (20,000 entries). Both are
  per-isolate memory and invalidate by key, never by time.
- **Cursor fingerprints** include the catalog revisions of the reader's authorized alias sources, so an alias change
  ends a Cloud search started before it (`changed`).
- **Deliberate difference from IV-A:** with computed fields an unauthorized alias cannot even take part in ranking,
  and a category taken from a reference work is shown only when that work is visible. The persisted projection was
  fixed to withhold such categories too.

### 2. Logical registry (`resolution/registry.mjs`)

Entities keep stable ids (`work:`, `release:`, `edition:`, `season:`, `episode:`), never titles. `logicalDecision()`
performs `promote` (only from a current human confirmation of that work key), `merge`, `split`, `correct` (known
attributes only), `reject`, `restore` (undo as a new decision), `alias` (authorized alias versions only),
`numbering` and `release`. Each is a CAS on `logical_head.version` with an idempotency receipt, a grant fence and a
budget reservation in one batch. Merges are followed only when decided in a scope the reader is authorized for;
cycles are refused (a merge target must be active at commit). A split creates the new entity and returns a plan of
per-occurrence corrections to run through `decideBatch()`. `orphanEntities()` reports works no current occurrence
supports; nothing is deleted.

### 3. Numbering (`resolution/numbering.mjs`)

Entries map an interval of a scheme (`absolute`, `production`, `broadcast`, `special`) to a season (0 allowed) and
the first episode; fractions keep their fraction. `numberingProposals()` derives proposals from names that state both
forms and flags inconsistent offsets; proposals are never stored or used for conversion. `toSeasonEpisode()` uses
current confirmed entries only and returns `numbering_unconfirmed` or `numbering_conflict` otherwise.

### 4. Releases (`resolution/releases.mjs`)

The release key is IV-A's (`work, group, source, resolution, edition`). `declaredVersion()` reads `v2` as version 2 of
the same release; conflicting declarations are reported. `groupReleases()` keeps several legitimate releases apart
and groups A/B copies as occurrences of one version. `confirmReleaseVersion()` creates the release entity on first
confirmation and binds the evidence digest.

### 5. Cross-origin correspondence (`resolution/correspondence.mjs`)

Candidates are computed: same size and name -> `probable`; same size only, or same identity with a different size ->
`possible`. Only a human decision (`same_file`, `same_release`, `different`) is stored, with both evidence digests,
after both scope grants are proven and fenced. Reads drop decisions whose other side is unauthorized or whose
evidence changed. Nothing is copied or moved.

### 6. Review services (`recognition/review.mjs`)

`reviewQueueGroups()` (grouped by folded title, largest first, deferrals honoured, keyset pages), `reviewGroupItems()`,
`reviewItem()` (heads, alternatives, rejected values, `reevaluation_available`, learned suggestions),
`deferItem()`, `decideBatch()` (≤ 100 items; each item is an ordinary `decide()` with its own CAS, receipt, fences and
budget; denial or quota stops the rest; outcomes `complete`, `partial`, `stopped`, `none_applied`). Suggestions come
from human confirmations of the same title in authorized scopes, exclude values rejected on this evidence, and never
change a head. The contract for Sol is `docs/contracts/foundation-iv-b-review.mjs`.

### 7. Missing episodes and availability (`resolution/coverage.mjs`)

Pure functions. Without confirmed numbering: `numbering_unconfirmed`. Without a proven universe: interior gaps are
`possibly_missing`, the season is `universe_unknown` or `partial_coverage`, never `incomplete_season`. `absent` needs a
proven universe, confirmed numbering and a complete verified traversal. Coverage is per origin; B is reported as
`availableElsewhere`, never as completing A. `availability()` keeps identity, observation, access, traversal,
freshness and coverage separate.

### 8. Search core (`recognition/search.mjs`) and next step

`searchTitles()` searches up to 200 authorized scopes by title prefix: one bounded index range read per scope in one
batch, k-way merge, a keyset cursor pinned to every scope's generation and annotation revision and to the catalog
revisions. Stale evidence is dropped. **Next step (executable spec for Sol/Astra):** token and alias-expanded search
needs an inverted index; on D1 that is FTS5 per scope (`CREATE VIRTUAL TABLE title_fts USING fts5(title, content='',
tokenize='unicode61 remove_diacritics 2')`) written only for occurrences that enter the queue or are confirmed, or a
per-scope token table written at recognition time. Either adds writes per occurrence and must be measured against
the cost targets above before it is enabled. The III-G eight-scope projection limit stays until a host route uses
`searchTitles()` with the same authorization checks.

### Compatibility and limits

- `mode: 'persisted'` remains available; IV-A tests run in it. A host can migrate a scope by running a computed
  recognition; no data is removed.
- Interpretation reuse is per isolate. A cold page costs CPU for every item it shows (measured locally; Workers CPU
  limits must be checked on the remote pilot before activation).
- Telemetry limits of IV-A.R3.1 still apply: no per-index/trigger write breakdown and no complete accounting of
  aborted batches on local workerd.
