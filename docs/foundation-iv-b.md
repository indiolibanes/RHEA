# Foundation IV-B — Identity Resolution & Human Decision Persistence (specification)

Status: **specification only.** It builds on IV-A (`docs/foundation-iv-a.md`). Implement it only after IV-A is
audited and the owner approves the mission.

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
