# Foundation IV-B — Report

Date: 2026-12-06. Branch `feat/foundation-iv-b-identity-resolution` (draft PR #182), stacked on
`feat/foundation-iv-a-semantic-recognition` (draft PR #181) at the reconstructed checkpoint `44f80d3`. Synthetic data
only. Nothing was merged, deployed, migrated remotely or run on real data.

Metric boundaries used throughout:

- **SQLite changes**: the node:sqlite stand-in's change counts. Index entries are not counted.
- **D1 rows_written / rows_read**: what local workerd (Miniflare 4) reports. Index entries are counted.
- **Logical rows**: application records.

These are never mixed. No figure here is a remote, billed D1 measurement.

## I — Checkpoint Recovery & Consolidation

- **ZIP and bundle.** I received `RHEA-IV-A-R3.1-Reconstructed-Transactional-Checkpoint.zip` (SHA-256 `476bdcbf…5fb2`).
  - Its manifest passed: 25/25 entries.
  - `git bundle verify` passed and `git fsck --full` was clean.
- **Identifiers.**
  - Base commit: `2c9b90d`.
  - Checkpoint commit: `44f80d3b9dabfe5a8fbfeb508dc4cd3ab8c324a6`.
  - Tree: `34731046c67f15c34e08d03359e2cd3960fb1844`.
  - Applying `reconstructed.patch` to the base reproduces this tree exactly.
- **Nature.** The checkpoint is a reconstruction, not a byte recovery of R2/R3. Those were not searched for again.
- **Branch update.** PR #181's branch was exactly at `2c9b90d`. It was fast-forwarded to `44f80d3` with no force push, and the PR description records the verification.

## II — Transactional Non-regression

| Check | Result |
|---|---|
| Baseline suite at `2c9b90d` | PASS: 521 pass, 1 skip |
| Checkpoint suite at `44f80d3` | PASS: 522 pass, 1 skip |
| Targeted IV / III-G / transaction tests | PASS: 29/29 |
| SQLite two-connection matrix, migration 0007 upgrade | PASS |
| CI on `44f80d3` (Miniflare check, MTProto, Astro build, browser tests) | PASS, run 47717472773 |
| Two-binding workerd matrix (`review-workerd.mjs`) | NOT RUN here: the npm registry was unreachable, and CI does not run this harness. Its prior evidence is in the ZIP. |

**IV-B suite.** The final suite has 542 pass, 1 skip and 0 fail. The transaction matrix, now also applying 0008 over legacy rows, still passes.

**Guarantees preserved.** The IV-B code paths keep all of these:

- receipts, authenticated identity, scope and grant generation;
- CAS and generation fencing;
- human precedence and causal history;
- rejections, budget reservation and revocation;
- rollback and lost-response recovery.

**How decisions on computed heads keep them.** A decision on a computed head adds fences, never removes them:

- a processing-gate fence and a catalog-revision fence;
- idempotent materialization, placed before the existing CAS.

## III — Semantic Storage Optimization

The computed mode persists only processing control, decisions, rejections, review state and history.

Initial recognition, same fixture:

| Occurrences | Mode | Statements | SQLite changes (per occurrence) | File size |
|---:|---|---:|---:|---:|
| 500 | IV-A persisted | 4,323 | 6,706 (13.41) | 5.1 MB |
| 500 | IV-B computed | 168 | 515 (1.03) | 1.4 MB |
| 5,000 | persisted / computed | 43,067 / 1,518 | 67,032 / 5,105 | 43.9 / 7.8 MB |
| 20,000 | persisted / computed | 172,217 / 6,018 | 268,107 / 20,405 | 173.8 / 29.2 MB |
| 50,000 | persisted / computed | 430,517 / 15,018 | 670,257 / 51,005 (1.02) | 434.2 / 72.3 MB |

On workerd (500 occurrences, CI run 47719940653), D1 rows_written for the initial recognition was:

- **persisted:** 17,367 (34.7 per occurrence), consistent with R3.1's 17,332;
- **computed:** 1,052 (2.10 per occurrence).

Rows read fell from 16,425 to 5,394.

**Target.** The target was at most 2 rows per occurrence.

- **Logical rows:** met, at 1.0 per occurrence.
- **SQLite changes:** met, at 1.02–1.03.
- **D1 rows_written:** at 2.10, just above the target. Of that:
  - 2.00 is the `recognition_input` row plus its pre-existing title index entry;
  - the rest is the partial queue-index entry for the about 7% of items that need review, plus per-page revision and budget updates and the run rows.

Removing the title index would meet 2.0, but would remove search and suggestion support, so it was not done.

**Equivalence.**

- The equivalence test shows identical published metadata in the two modes, with full and with empty alias sources.
- The migration test shows identical metadata before and after converting persisted rows, with no row removed.

## IV — Identity Resolution

`resolution/registry.mjs` (migration 0008) adds entities with stable ids, never titles. They change only through human decisions, each with a CAS on the version, a receipt, fences and a budget reservation:

- **promote:** only from a current human confirmation of that work key.
- **merge and restore:**
  - redirects are followed only when they were decided in authorized scopes;
  - cycles are refused at commit;
  - a restore is a new decision.
- **split:** creates a new entity and returns a per-occurrence plan for `decideBatch`.
- **correct:** known attributes only. Unknown ones are refused.
- **reject**, and **alias** (authorized sources only; an unauthorized alias is indistinguishable from a missing one).

Homonyms stay distinct, and no confirmation comes from similarity. Cloud grouping follows visible merges.

`orphanEntities()` reports works that no current occurrence supports. They are never deleted.

## V — Aliases, Seasons & Releases

- **Aliases** stay versioned by rules version and source scope in `recognition_alias`, and are bound to entities through `logical_alias`.
- **Numbering** uses confirmed intervals per scheme: absolute, production, broadcast and special.
  - Season 0 and fractions are supported.
  - Proposals are computed and flagged when inconsistent, and they never convert.
  - Conversion returns `numbering_unconfirmed` or `numbering_conflict` rather than a default.
- **Releases:**
  - `v2` is a version of the same release;
  - A and B copies are occurrences of one version;
  - distinct groups stay distinct;
  - release entities are created only by a confirmation bound to the evidence.

## VI — Cross-Origin Correspondence

- **Candidates are computed**, never stored:
  - same size and name gives `probable`;
  - same size only, or same identity with a different size, gives `possible`.
- **Confirmation** is a human decision. It needs both scope grants, which are fenced, and it binds both evidence digests.
- **Reads** hide unauthorized other sides and decisions on changed evidence.
- B never completes A: coverage is per origin, and B is reported as `availableElsewhere`.

## VII — Human Decisions & Review Queue

**Queue.** It is grouped by folded title with the largest groups first (in the fixture one homonym group holds three items that a single batch decision can settle). It honours deferrals and paginates by keyset.

**Review item.** It shows:

- heads with the ids the client must send back, and alternatives;
- values rejected on this evidence;
- `reevaluation_available`;
- learned suggestions, which never decide and exclude rejected values.

**Batch decisions.** Each item gets its own CAS and receipt. The outcomes are `complete`, `partial`, `stopped` and `none_applied`, with separate lists for applied, conflicting, failed and not-executed items. A quota stop is reported as `stopped`, never as success.

**Re-evaluation.**

- The marker is stored at recognition time in `recognition_input.reevaluation`, which costs no extra row, and is also computed live.
- The human head is never replaced.
- A computed proposal that equals a value rejected on this evidence is not raised again.

## VIII — Intelligent Reconciliation

The computed-mode test covers FULL, rename, removal, reappearance, DELTA and alias change.

- Decisions stay bound to evidence.
- A renamed file shows only its physical row until it is recognized again.
- A reappearance reuses its earlier interpretation without reprocessing.
- An entity whose only occurrence disappears is reported orphaned and stays active.
- An alias change that reaches a title makes a reviewer's earlier computation conflict.

## IX — Missing Episode Semantics

`resolution/coverage.mjs` keeps these states apart:

`not_observed`, `possibly_missing`, `numbering_unconfirmed`, `incomplete_season`, `partial_coverage` and `absent`, plus `universe_unknown` and `complete`.

- `absent` requires a proven universe, confirmed numbering and a complete verified traversal.
- An unknown season is never reported as incomplete.

`availability()` keeps identity, observation, access, traversal, freshness and coverage separate.

## X — Search & Cloud Contract

**`searchTitles()`** covers up to 200 authorized scopes:

- one bounded index range read per scope, in one batch;
- a k-way merge with a boundary-safe keyset cursor;
- the cursor is pinned to the generations, annotation revisions and catalog revisions;
- stale evidence is dropped.

Full-text and alias-expanded search (FTS5 or a token table) is specified in `docs/foundation-iv-b.md` §8 as the next step, because it adds writes per occurrence. III-G's eight-scope limit stays until a host adopts `searchTitles()`.

**Cloud.**

- Cursor fingerprints now include catalog revisions.
- `reevaluation` is added to the whitelist.
- Merges regroup results.
- Physical results remain when no eligible annotation exists.

**Sol.** The executable Sol contract is `docs/contracts/foundation-iv-b-review.mjs`. It covers operations, limits, states, the HTTP mapping, request validation that refuses client identity, and response validators.

## XI — Evaluation

- **gold-v1 frozen** is reproduced exactly, asserted against `frozen-results.json`. No rule was changed.
- **challenge-v2** has 51 items and 12 works, with new templates and labels taken from template parameters.
  - **Not independent:** it was labelled by the IV-B author after reading the rules, and auditor validation is requested.
  - It was evaluated once on `rules-1`:
    - **work:** P 1.000 / R 0.810 / F1 0.895, abstention 0.19;
    - **episode:** P 0.956 / R 0.956;
    - **season:** P 1.000 / R 0.818;
    - **candidate recall@1:** 1.0;
    - 4/4 homonyms ambiguous;
    - **absolute requirements met:** 0 false merges, 0 false splits, 0 unauthorized disclosures, 0 fabricated confirmations, deterministic replay.
  - Defects found:
    - `Gate 7.mkv` is read as episode 7;
    - `x264-1080p-final.mkv` yields a release group;
    - 8 resolvable names abstained (weak), among them typos, a dropped article, localized episode words and `#10`.
  - These are inputs for `rules-2` under a new version, not fixed here.

Activation precision targets must be proposed separately, on a set the auditor labels.

## XII — Performance & Resource Governance

These are node:sqlite figures. Workerd figures are in brackets.

- **Page of 100 items:**
  - persisted: about 10–15 ms [1,920 rows read];
  - computed, warm: 5–7 ms [610 rows read, 101 ms in CI];
  - computed, cold: 75–119 ms [3,015 rows read]. The first page after an isolate start or a catalog change pays for the alias index and for interpreting every item.
- **Review:**
  - queue: ≤ 13 ms at 50k;
  - review item: ≤ 18 ms;
  - search: ≤ 3 ms;
  - a human confirmation on a computed head costs 22 D1 rows (13 in persisted mode). The extra 9 are the lazy materialization.
- **Rules change** (re-recognition of everything, excluding the fixture's own forced UPDATE):
  - about 1 SQLite change per occurrence computed, against about 1.5 persisted;
  - D1 rows written: 1,617 against 1,867.
- **Alias change:** 21,017 against 125,057 changes at 50k.
- **Replay:** 4 changes in both modes.
- **Merge and restore:** 4 changes [7 rows] each.
- **Memory:** RSS at 50k was 543 MB computed against 536 MB persisted. The interpretation cache holds up to 20,000 entries.

**Residual risk.** On Workers the cold-page CPU cost and the per-isolate cache are unverified. They must be measured on the remote pilot, together with CPU limits, before activation.

## XIII — Security & Privacy

- **Authorization:**
  - every service proves the scope grant before reading and again before disclosing;
  - writes are fenced by grant generation;
  - correspondence needs both scopes;
  - merges are followed only from authorized scopes;
  - an alias from an unauthorized source cannot rank, bind or display.
- **Caches** are keyed by the exact authorized source set and catalog revisions, never shared across sets.
- **Disclosure fix:** a category taken from a reference work is now withheld when that work is not visible. IV-A leaked it.
- **No new exposure:** no route, no MCP tool and no external service. Request bodies cannot carry identity, which the contract validator enforces.

## XIV — Test Results

| Area | Status |
|---|---|
| Web suite (`npm test` equivalent, Node 22 here; Node 24 in CI) | PASS: 542, 1 skip |
| MTProto adapter | PASS (CI) |
| IV contract, recognition, gold-v1 | PASS |
| IV-B (`tests/foundation-iv-b.test.mjs`, 20 tests) | PASS |
| Migrations 0007 and 0008 over legacy data | PASS |
| SQLite concurrency matrix | PASS |
| Idempotency, CAS, revocation, rejections, merges, splits, batches, FULL/DELTA, search | PASS |
| Miniflare / workerd check, both modes | PASS (CI run 47719940653) |
| Benchmarks 500 to 50k, both modes | PASS (local) |
| Astro build, browser tests | PASS (CI) |
| Two-binding workerd transaction matrix | NOT RUN (registry unreachable here; not in CI) |
| Remote D1, replicas, billing | NOT RUN (out of scope) |

One CI failure was demonstrated and corrected. The Miniflare check runs both modes on one database, and the benchmark assumed entity version 1, so the CAS correctly refused the stale merge. The benchmark now reads current versions.

## XV — Repository & CI

- **#181:** fast-forwarded to `44f80d3`; its CI passes.
- **#182:** draft, base `feat/foundation-iv-a-semantic-recognition`; its CI passes.
- **Dependencies:** #179 (III-F, base main) ← #180 (III-G) ← #181 (IV-A, R3.1) ← #182 (IV-B). Merge in that order, after review.
- **Commits** on #182 are English and carry attribution. Nothing was merged or force-pushed.

## XVI — Recoverable Artifacts

`RHEA-IV-B-Identity-Resolution.zip` contains:

- the Git bundle (full history), the base commit and the patch;
- migrations, harnesses, tests and fixtures;
- evidence, a SHA-256 manifest, a README, this report and `reproduce.sh`.

Restoring it in a disposable directory was verified. All code is also on GitHub (#181 and #182).

## XVII — Implementation Readiness

**READY FOR REVIEW.** These are functional and tested in isolation:

- the storage model, registry and review services;
- numbering, releases, correspondence, coverage and search;
- the Cloud and Sol contracts.

Open items:

- independent labelling of challenge-v2 or a new set;
- `rules-2` for the observed parser defects;
- FTS5 or token search;
- running the two-binding workerd matrix in CI.

## XVIII — Production Readiness

**NOT READY.** The III-E remote homologation is pending. These are also still open:

- remote D1 cost and CPU, including the cold-page cost;
- live revocation;
- replica and mixed-version behaviour;
- activation precision targets on an independent set;
- a reviewed host route.

## XIX — Astra Handoff

Audit these first:

- `decide()`'s computed-head path: the gate and catalog fences come before the CAS, and materialization is idempotent;
- `logicalDecision()` fences: the merge target is active, the restore checks for cycles, and split creates two decisions;
- the re-evaluation marker semantics.

Then:

- relabel or validate challenge-v2, or produce an independent set;
- run `review-workerd.mjs` and add it to CI;
- propose activation targets.

## XX — Sol Handoff

Build the review UI on the services named in `docs/contracts/foundation-iv-b-review.mjs`. The host builds the context server-side, including `sources`, the authorized alias scopes. Reads use GET; writes use POST behind Access, same-origin, and stay unexposed until homologated.

For computed heads, send back `head.decision` as `expected` and the chosen `annotation`. Use `decideBatch` for title groups, `reviewQueueGroups` and `reviewGroupItems` for the queue, and `entityView` and `logicalDecision` for merge, split and restore.

No backend reconstruction is needed.

## XXI — Owner Decision

You need to decide:

1. Whether to approve the computed mode as the default. If yes, plan a migration of persisted scopes with a computed re-recognition; it is non-destructive.
2. Whether to accept 2.10 D1 rows per occurrence, or remove the title index, which reaches 2.0 but loses search and suggestions.
3. Who labels the independent evaluation set, and what the activation targets are.
4. Whether to schedule III-E homologation, which gates any production use.
