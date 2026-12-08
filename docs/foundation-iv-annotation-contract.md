# Foundation IV recognition and review contract

Status: executable specification for Opus. No live adapter or recognizer is installed. Run `node --test apps/web/tests/foundation-iv-contract.test.mjs`. The reference predicates are in `docs/contracts/foundation-iv-annotation.mjs`.

1. Read an authorized immutable publication (scope, run, sequence, message). Retain the original physical key and the original text locally. Parse normalized Unicode names, aliases, season and episode forms, absolute numbering, edition and release separately. Unknown attributes have no row. Keep specials and season zero explicit. Never assign season one as a default.
2. Generate local candidates with versioned parser rules and a scope-bound inverted alias index. Rerank with reproducible signals. Title similarity alone cannot confirm a match. Persist alternative candidates and conflicting evidence. An ambiguous candidate cannot merge otherwise unrelated works. Do not send source data to external models.
3. Persist each field assertion as an immutable row accepted by the reference validator. A physical publication may have many candidates. Explicit logical IDs and explicit release IDs are different namespaces. Cross-scope joins require authorization to each supporting source. An alias, decision or aggregate from a hidden forum cannot enrich a visible hit. The evidence reference must resolve to the same scope and generation before publication.
4. Commit the immutable decision and replace the per-field head with a compare-and-swap on its predecessor. Reject stale decisions with conflict. Preserve reviewer, timestamp, prior decision and rejected candidates. Never regenerate a rejected edge from the same evidence. A correction creates a new decision. A human confirms identity. Confidence describes evidence quality and never grants access.
5. Materialize fields at the published generation only after reconciliation. Apply the reference eligibility predicate on the server. Return a whitelist of display fields and status. Provisional and ambiguous values retain their labels. Keep raw evidence, reviewers and rejected edges in the review service. Cursor fingerprints must include the published annotation revision before enabling mutable review. Keep physical-only results when that revision is unavailable.
6. Evaluate on a frozen, licensed synthetic gold set split by work, including aliases, homonyms, unknown seasons, absolute numbering, OVAs, movies, specials, alternate cuts, A/B releases, removals and returns. Report per-field precision/recall, abstention, ambiguity and reviewer overrides. Gate release on zero unauthorized disclosures, zero unreviewed confirmations and deterministic replay. Agree accuracy targets using the labeled set before enabling recognition. Track failed, superseded and recovered projections independently.

## Foundation IV-A implementation notes (compatible extensions)

The reference module (`docs/contracts/foundation-iv-annotation.mjs`) is unchanged and remains the executable
specification. The implementation (`apps/web/convergence/recognition/`) uses it as is: every stored assertion passes
`validateAnnotation`, and the projection applies `eligibleField` on the server. The extensions below add to the model
without changing what the predicates accept.

1. **Generation binding by evidence.** A record keeps the `(run, seq)` at which it was made, and stored rows are
   immutable. Before `eligibleField` is applied, the record is re-bound to the current published `(run, seq)` **only
   if** the occurrence's evidence digest in the current view equals the digest it was made on. The digest is SHA-256
   of origin, channel, topic, message, kind, filename, size and album. So a delta layer or a new full run does not
   invalidate unchanged evidence, and a changed file never inherits interpretations or decisions made on its old
   name. The reconciliation conditions (`historyRun`, `historySeq`) still apply to the current generation.
2. **Provenance fields.** Besides `method`, `version` and `evidence` (`evidence:<digest>`), provenance records
   `rules`, `normalizer`, `ranking`, `physical`, `scope`, `run`, `seq`, `sourceField`, `source` (span), `rule`,
   `numbering`, `candidateWork`, `alias`, `signals` and `ambiguity` when relevant. Human decisions use method
   `human-review`, version `review-1`.
3. **Decisions.** `decision.previous` is the head the decision replaced. Recognizer decisions carry no reviewer and
   only produce `provisional` or `ambiguous`. `confirm`, `reject` and `correct` require a reviewer.
4. **Fields.** `alias` is accepted, for example in a reviewer correction. The recognizer does not write one per
   occurrence: the display title comes from the alias recorded in the work assertion's provenance, under the same
   authorization check. Ranges, multi-episode lists, fractional episodes, special numbers and other declared
   attributes are not contract fields. They are recorded in `occurrence_attribute`, so no integer field is ever
   forced.
5. **Identifiers.** `candidate` uses the `candidate:` namespace and work values use `work:`. Release values use
   `release:` (a digest of work, group, source, resolution and edition); they are never work identifiers.
