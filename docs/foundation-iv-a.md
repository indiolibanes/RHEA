# Foundation IV-A — Semantic Recognition, Metadata Intelligence & Evidence-Based Candidate Generation

Status: **implemented in isolation, not activated.** No recognizer runs on real data, no route or MCP tool exposes it,
no queue or Cron schedules it, and nothing external is called. It depends on PR #179 (III-F) and PR #180 (III-G),
both drafts, and real use still depends on the Foundation III-E remote homologation.

| Status | What |
|---|---|
| **Implemented** | normalization, parsing, alias index, candidates, ranking, assertions, provenance, persistence (migration 0006), human decisions with compare-and-swap, generation-aware projection, III-G cursor integration, evaluation, benchmarks |
| **Prepared** | the review service contracts (`reviewQueue`, `explainAnnotation`, `fieldHistory`, `decide`) with no route; hierarchy keys; IV-B specification ([foundation-iv-b.md](foundation-iv-b.md)) |
| **Simulated** | everything is measured on synthetic data: the local D1 stand-in and Miniflare's workerd D1 in CI |
| **Planned** | review UI (Sol), identity resolution (IV-B), missing-episode detection, Íris/Curator reuse |
| **Blocked** | any remote measurement (III-E environment) |
| **Depends on homologation** | applying migration 0006 remotely, running on a real scope, exposing the provider to the Cloud |

## 1. Knowledge layers

Each layer has its own storage and is never collapsed into a text field.

| Layer | What | Where |
|---|---|---|
| Physical evidence | the occurrence as observed (name, size, album) | `occurrence`, `snapshot_item`, `delta_item` (unchanged), identified by an **evidence digest** |
| Extracted metadata | what the name declares (resolution, codec, ranges, …) | `occurrence_attribute` (one JSON row per occurrence and rules version) |
| Candidate | a possible work, ranked with its signals | `recognition_candidate` |
| Semantic assertion | a field value with evidence, confidence and provenance | `annotation` (`provisional` / `ambiguous` only) |
| Reviewed identity | a human decision | `annotation_decision` (`confirm` / `reject` / `correct`), `annotation_rejection` |
| Published annotation | an assertion eligible at the published generation | `project.mjs` (computed, never stored) |

The recognizer never produces `confirmed` or `rejected`. Those need a reviewer, as both the contract and the
schema enforce: `CHECK ((kind = 'recognizer') = (reviewer IS NULL))`.

## 2. Code organization

`apps/web/convergence/recognition/`:

| Module | Responsibility |
|---|---|
| `normalize.mjs` | versioned normalization (`norm-1`) and input limits |
| `parse.mjs` | attribute rules (`rules-1`), with spans and the rule behind each observation |
| `aliases.mjs` | scope-bound alias index |
| `candidates.mjs` | local candidate generation |
| `rank.mjs` | reproducible ranking (`rank-1`), signals and thresholds |
| `assertions.mjs` | interpretation into contract assertions, provenance, deterministic ids |
| `store.mjs` | persistence, budget, decisions (compare-and-swap), history |
| `recognize.mjs` | generation-pinned, incremental, authorized orchestration; catalogue storage |
| `project.mjs` | eligibility, display whitelist, hierarchy keys, Cloud provider, review contracts |
| `evaluate.mjs`, `gold/` | evaluation and the synthetic gold set |
| `bench.mjs` | benchmarks |

## 3. Normalization (`norm-1`)

**Representations.** The original text is returned unchanged. Alongside it the normalizer builds:

| Representation | What it is |
|---|---|
| `clean` | NFKC text without invisible, bidi or control characters; parser spans refer to it |
| `folded` | lower case, Latin diacritics removed, separators and brackets as spaces |
| `loose` | long-vowel romanization variants collapsed: similarity only, never equality |
| `numericKey` | a trailing Roman numeral written as a digit (`title ii` → `title 2`) |

**Scripts.** Kana and kanji keep their voicing marks, because diacritics are only stripped after Latin letters.
Half-width katakana becomes full-width. There is no kana-to-romaji transliteration: romanized titles are matched as
aliases.

**Adversarial input:**
- Input over 512 code units is refused (`too_long`), never truncated silently. Tokens are capped (48 × 64).
- Invisible, bidi and control characters are removed and flagged.
- A word that mixes Latin with Cyrillic or Greek letters (a confusable) is flagged. The recognizer refuses to match
  such a title (`refused: confusable`) rather than mapping homoglyphs: a spoof must never become an alias match.

## 4. Recognition rules (`rules-1`)

**Seasons and episodes:**

| Form | Reads |
|---|---|
| `S01E01`, `S2 E05`, `02x07`, `Season 2 Episode 5`, `2nd Season`, `Second Season`, `第2期` | season and episode |
| `Episode 07`, `Ep 07`, `E07`, `第07話` | episode only; no season is assumed |
| `Title - 07`, `Title 07 [tags]` (a bare number) | episode with `numbering: unspecified`, confidence 0.70; it is not stated whether the count is per season or absolute |
| `S02E05 (30)`, `abs30`, `absolute 30` | absolute episode, kept separate from the season-relative one; neither is converted into the other |
| `S00E03` | season zero, explicit |
| `01-12`, `S01E01-E03`, `S01E01E02`, `12.5` | episode ranges, multi-episode lists and fractional episodes: recorded as attributes, never as one `episode` value and never rounded or split |
| Two rules that disagree (`S01E05 … Season 2`) | a conflict: neither value is asserted |

**Categories.** `movie`, `film`, `gekijouban`, `劇場版`, `OVA`/`OAD`, `Special`/`SP`/`SPn`, and special kinds (`recap`,
creditless `NCOP`/`NCED`, `bonus`, promotional). ONA is recorded as `format: ona`, not forced into a category. When
the name states no category, a resolved work's catalogue category is asserted with capped confidence (`work_reference`).
Otherwise there is no row: the projection shows `unclassified`.

**Releases.** The release group is the leading fansub bracket or the scene `-GROUP` suffix (hyphenated groups
allowed). The `release` field needs a resolved work: it is a digest of work, group, source, resolution and edition.
A work, an episode, a version (`v2`), a release and a physical occurrence are different things, so two files can
share a release and one episode can have several.

**Declared attributes.** Resolution, codec, bit depth, audio, channels, source, language, subtitles, dub, container,
extension, version, year, checksum and packaging (`Complete`/`Batch`). They are declared by the name, never verified,
and nothing is downloaded to fill a gap.

**Unknown is absent.** There is no default season 1 or episode 1, and no value is filled in to help grouping.

**Safety.** Every pattern is anchored and runs on one bounded token. Names are data: an instruction inside a name is
never obeyed (a test checks this). Parsing any adversarial input completes in under 50 ms.

## 5. Candidates and ranking (`rank-1`)

**Index.** Exact keys, a token-inverted index (very common tokens are skipped), bounded edit-distance similarity, and
one-letter typos in long words (at least 5 letters, similarity of 0.8 or more). The index is built **only** from the
works of source scopes the caller is currently authorized for. There is no global corpus: an alias from another
forum cannot produce, rank or confirm a candidate.

**Signals.** Each one is recorded with its contribution: exact title, numeric title, romanization variant,
abbreviation, token overlap, title similarity, known alias kind, category match or conflict, episodic-vs-movie, year
match or conflict, season beyond the known seasons, conflicting evidence.

**Score.** The sum of the signals, clamped to [0, 1], with ties broken by work key, so it is reproducible. It
describes evidence quality. It is **not** a calibrated probability (see the calibration table in §11), and it never
grants access.

**Outcomes:**

| Outcome | When |
|---|---|
| `resolved` | score ≥ 0.55 and a margin of at least 0.15 over the next candidate → `provisional` |
| `ambiguous` | close candidates, or a homonym (same matched title) → all alternatives stored as `ambiguous`, never one forced |
| `weak` | best candidate below 0.55: needs review, no work assertion |
| `none` | no candidate |
| `refused` | suspicious input |
| `invalid` | input refused by the limits |

Abstention is a result, not a failure. A weak single-word or abbreviation match is never asserted.

## 6. Assertions and provenance

Each assertion is an immutable `annotation` row that the reference validator (`validateAnnotation`) accepts.

**Provenance** records method and version, rules, normalizer, ranking version, the evidence reference
(`evidence:<digest>`), the physical key, scope, run, sequence, the source field and span, the rule, the candidate
work, the alias and the signals. `explainAnnotation` answers *why* from these, reproducibly.

**Confidence is per field.** An episode read by `SxxEyy` has 0.95, even when the work is only weakly supported.

**Identifier namespaces are separate:**

| Namespace | Identifies |
|---|---|
| `work:` | an explicit logical identity (never derived from a title) |
| `release:` | a release (a digest) |
| `candidate:` | a candidate |
| `ann:` | an annotation |
| `dec:` | a decision |
| `alias:` | an alias |
| `evidence:` | a physical observation |

**Deterministic ids.** The same interpretation of the same evidence by the same method and version is one row,
however many times it runs. A new interpretation is a new row, and the old one stays. A new physical observation is
a new evidence digest.

## 7. Persistence (migration `0006_recognition.sql`)

The migration is additive; 0006 was verified to be the next free number on every branch. It adds:

- `recognition_work`, `recognition_alias`: aliases bound to their source scope;
- `recognition_run`, `recognition_input`: per-execution records and incremental bookkeeping;
- `recognition_candidate`, `occurrence_attribute`;
- `annotation`, `annotation_decision`, `annotation_head`, `annotation_rejection`, `annotation_revision`.

The existing `work`, `edition`, `release` and `occurrence_link` tables are left for IV-B's confirmed identities. They
have no scope binding, so they are not suitable for scope-bound aliases.

**Every write is fenced** by the scope's current approval (the `lease_fence` pattern). Writes are reserved in the
shared daily budget (`budget_day`).

**Batches.** At most 40 statements per batch, and one occurrence's statements are never split across batches.
Page-sized IN lists use a single JSON parameter, which keeps queries inside D1's 100-parameter limit (a limit the
local stand-in caught).

## 8. Human decisions

`decide()` commits an immutable decision. The field head moves with a compare-and-swap on the head the reviewer saw:
a stale tab or a second reviewer gets `conflict` and nothing changes. The client's `decisionId` is an idempotency
key, so retrying a lost response returns the stored outcome.

| Action | Effect |
|---|---|
| `confirm` | the target annotation's value, now confirmed by the reviewer |
| `reject` | the value is wrong for this evidence, and is never regenerated from it |
| `correct` | the reviewer supplies a value; the previous head value is rejected on this evidence |

**What a decision preserves:** reviewer, time, reason, the previous decision, the evidence digest and the full
history (`fieldHistory`).

**Recognizers never overwrite humans.** A recognizer only moves recognizer heads (`human = 0`), so new rules or
aliases never replace a human decision.

**Rejection policy:**
- The same evidence never regenerates a rejected value: the work is excluded from the ranking, and other fields are
  not asserted.
- **Genuinely new evidence** (a different digest) can bring a rejected work back, but only as an `ambiguous`
  alternative for review (`previously_rejected`), never as provisional.

**No exposure.** No write control is exposed anywhere. `decide` has no route; the review service (Sol) must call it
behind owner authentication.

## 9. Generation awareness

**Inputs.** Recognition reads the immutable published view, `scopePage` pinned to `run#seq`. It never reads
Telegram or the network.

**Eligibility.** An annotation is materialized only through the contract's `eligibleField`. That requires current
authorization, the same scope and message, `history_run`/`history_seq` equal to the published run and sequence
(fully reconciled), the head still on its decision, and a state other than rejected. An annotation that is not yet
reconciled never enriches the view, and the Cloud keeps showing physical results.

**Generation binding by evidence** (a compatible extension, see the contract document): annotations are immutable and
keep the `(run, seq)` they were made at. At read time a record is re-bound to the current generation **only if** the
occurrence's evidence digest in the current view equals the one it was made on. In practice:

| Event | Result |
|---|---|
| A FULL replaces the base, a DELTA is published, or a file reappears with the same name | the record carries over, decision included |
| A rename | old interpretations and decisions stay in history but are not shown on the new evidence |
| A topic is renamed | no effect: message evidence is unchanged |

Without this, every delta layer would invalidate every annotation in the scope.

**Incremental.**
- An occurrence is interpreted again only when its digest, the recognizer or rules version, or a reachable alias
  changes. An alias change marks the titles that share one of its words.
- Replays add nothing.
- Partial pages resume deterministically, because each batch is atomic and ids are deterministic.

**Versioning.** Each run records the recognizer, rules, contract, configuration digest and alias-set digest. A new
version re-derives new rows beside the old ones, and history is never erased. Re-evaluating the frozen gold set is
the gate for a new rules version.

## 10. Security and privacy

- **Scope isolation:**
  - aliases, candidates, counts, identities, decisions, evidence, history and aggregates are all scope-bound;
  - only the caller's currently authorized sources feed the index;
  - only currently authorized, non-retired alias sources supply display titles.
- **Revocation is tested at each point:**
  - before recognition (`denied`, nothing read or written);
  - during recognition and before persistence (the batch fence fails, nothing half-written);
  - before materialization (nothing shown);
  - during a query (the III-G fingerprint and membership checks);
  - on a decision (`denied`).
- **Whitelist only.** The projection returns a whitelist: identity label, work key (never for an ambiguous work), a
  title from an authorized alias, category, season, episode, absolute episode, edition and release key. Raw
  evidence, provenance, reviewers, candidates and rejected edges stay in the review store.
- **No external processing:** no model, embedding, external catalogue or paid service is used.
- **Correctness, confirmation and confidence grant nothing.** None of them grants access.

## 11. Gold set and evaluation

The gold set is `recognition/gold/` (gold-v1, CC0-1.0, original synthetic titles; details in its README):

- 45 works and 3 unauthorized decoys;
- 640 names, split by work: 215 dev, 165 calibration, 260 frozen.

Rules were developed on dev and checked on calibration. Frozen was evaluated **once**, with the file digests
recorded.

**Frozen split, gold-v1, local:**

| Field | Precision | Recall | F1 | Abstention |
|---|---:|---:|---:|---:|
| work | 1.000 | 0.996 | 0.998 | 0.004 |
| category | 1.000 | 0.996 | 0.998 | 0.004 |
| season | 1.000 | 1.000 | 1.000 | 0 |
| episode | 1.000 | 1.000 | 1.000 | 0 |
| absoluteEpisode | 1.000 | 1.000 | 1.000 | 0 |
| edition | 1.000 | 1.000 | 1.000 | 0 |
| releaseGroup | 1.000 | 1.000 | 1.000 | 0 |

- **Candidates:** recall@1 0.969 and recall@3 0.996.
- **Ambiguity:** rate 0.05, with 13 of 13 homonym items correctly ambiguous.
- **Merges and overrides:** 0 false merges, 0 false splits, and 13 simulated reviewer overrides (the ambiguous
  items).
- **Structural checks:** 0 unauthorized disclosures, 0 fabricated confirmations, deterministic replay.
- **Calibration:** every confidence bucket from 0.55 to 1.0 had observed accuracy 1.0. So the scores are *not*
  shown to be calibrated; they are only ordered.

**Error matrix (frozen).**

| Input | Expected | Observed | Field | Type | Cause | Severity | Possible correction |
|---|---|---|---|---|---|---|---|
| `Rver Atlas - 17 [1080p].mkv` | `work:river-atlas` | — | work, category | unnecessary abstention | typo in a 4-letter word, below the typo floor | low | a short-word typo rule only with a second exact word, evaluated as a new rules version |

On dev and calibration, the errors found were label bugs (fixed), a hyphenated-group rule gap, packaging words, scene
years and typos, all fixed on dev. One calibration typo remains (`Tdal Atlas`, the same short-word case).

**Reading these numbers.** The names are template-generated by the same author as the rules. The figures show that
the rules behave as designed and that the structural guarantees hold. **They do not estimate accuracy on real names.**

**Proposed targets for activation,** to be agreed on an independently labelled synthetic set before any activation:

| Field | Target |
|---|---|
| work | precision ≥ 0.98 with abstention ≤ 0.25 |
| season and episode | precision ≥ 0.99 |
| false merges | 0 |
| absolute requirements | zero unauthorized disclosures, zero fabricated confirmations, deterministic replay, rejections and history preserved, no confirmed merge from similarity alone |

## 12. Performance (local; not remote D1)

Command: `node convergence/recognition/bench.mjs`. Synthetic names, 600-work catalogue, node:sqlite stand-in. Rows
written are SQLite changes; index entries are not counted.

| Occurrences | Pipeline: normalize / parse / candidates / rank | Initial recognition | Initial rows written | Storage | Re-run (unchanged) | 1 new | 20 new | Correction |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 500 | 11 / 39 / 94 / 4 ms | 1.3 s | 6,559 | 4.7 MB total | 2 rows | 19 rows | 273 rows | 4 rows |
| 5,000 | 35 / 127 / 384 / 10 ms | 13 s | 65,580 | 41 MB | 2 rows | 19 rows | 254 rows | 4 rows |
| 20,000 | 153 / 565 / 1,575 / 32 ms | 49 s | 262,305 | 162 MB | 2 rows | 19 rows | 254 rows | 4 rows |
| 50,000 | 517 / 1,127 / 3,824 / 172 ms | 126 s | 655,755 | 405 MB | 2 rows | 19 rows | 254 rows | 4 rows |

Other operations, at 50,000 occurrences:
- An alias change re-interpreted only the reachable titles: 20% of the names, because the benchmark alias shares two
  common words with them.
- A rule change re-interprets everything (by design) and writes only what changed.
- A replay writes 2 rows.

**Workerd D1 (Miniflare 4.20260730.0 in CI, D1's own counts, which include index entries), 500 occurrences:**

| Operation | Rows read | Rows written |
|---|---:|---:|
| initial | 14,162 | 13,809 |
| re-run (unchanged) | 3,828 | 4 |
| 1 new | 3,864 | 38 |
| 20 new | 4,352 | 575 |
| alias change (104 reached) | 7,514 | 2,636 |
| rule change (all) | 20,630 | 1,678 |
| human correction | 12 | 8 |
| replay | 3,919 | 4 |

D1 counts about **27.6 rows written per occurrence** on the initial recognition, about twice the stand-in's change
count, because index entries count too. A re-run with nothing to do still reads about 7.7 rows per occurrence,
because it scans the whole published view to find what changed.

**Findings:**

1. **Small changes are cheap:**
   - a new occurrence, a replay or a correction writes a constant amount;
   - but finding what changed still reads the whole published view (2,500 statements at 50,000 occurrences). Later
     work: restrict to new delta layers.
2. **The initial recognition is expensive and blocks activation on large scopes:**
   - about 13 rows written per occurrence on the stand-in and about 27.6 as workerd's D1 counts them (annotation,
     decision and head for each of about 4 fields, plus candidates, attributes, input and their index entries);
   - about 6 KB stored per occurrence;
   - 50,000 occurrences would be about 1.4 million D1 rows, roughly 14 days of the Free plan's daily write quota,
     and about 400 MB, near the 500 MB per-database limit of the Free plan;
   - this was reduced once already (no per-occurrence alias assertion, one attribute row per occurrence): about 17.6
     → 13 rows;
   - **recommended for IV-B:** persist only human decisions, rejections and review items, and compute provisional
     assertions at read time from evidence, versioned rules and aliases, which is possible because the recognizer
     is deterministic and reproducible.
3. **Pipeline CPU** is about 0.1 ms per name.

## 13. Cloud and Library contract

- **Collection.** `annotationProvider(db, { sources })` plugs into III-G's `collectionRequest` (option
  `annotations`). The scopes' annotation revisions join the cursor fingerprint, so a search started before a
  correction ends with `changed`. Without the provider, the Cloud is physical-only (tested).
- **Display.** `displayMeta` maps eligible fields to the III-G occurrence fields. An ambiguous work is labelled but
  never used as a grouping key. Season 0 is dropped by III-G's `ordinal()`, a III-G limitation recorded for Sol.
- **Hierarchy keys** (`hierarchyKeys`) are built only from explicit identities:
  - series: work → season → episode → release → occurrence;
  - movie, OVA and special: work → edition → release → occurrence.

  A level whose identity is unknown has no key.
- **Future search** (specification only): an index over `annotation_head` joined to eligible annotations by `(field,
  value)`, per scope, for title (via alias text), category, season, episode and release. It would page by
  `(scope, value, message)` with the annotation revision in the cursor, and only for authorized scopes. Nothing is
  implemented here.
- **MCP (prepared, not published):** `reviewQueue`, `explainAnnotation` and `fieldHistory` are the read shapes an
  authorized MCP tool could expose later. No tool was added and no permission changed.

## 14. Limitations

- The gold set is author-generated, so its accuracy figures are optimistic, and the scores are not calibrated.
- Typos in short words are not recognized. Kana is not transliterated.
- Episode titles and season names ("Winter Arc") are not mapped to seasons.
- Absolute-to-season mapping tables are not implemented (prepared for IV-B).
- Alias-change reach uses a word match: broad for common words.
- The initial write amplification and storage (§12) block activation on large scopes.
- Nothing has run on remote D1, Workers or real data.

## 15. Reproduction

```
node convergence/recognition/gold/generate.mjs          # regenerate gold-v1 (deterministic)
node convergence/recognition/evaluate.mjs dev calibration frozen
node convergence/recognition/bench.mjs 500 5000 20000 50000
node --test tests/recognition.test.mjs tests/foundation-iv-contract.test.mjs
```

## 16. Missing episodes, Íris and Curator (planned)

**Missing episodes.** The model must keep these distinctions:

| State | What it means |
|---|---|
| not observed | the number was never seen |
| possibly missing | a gap between recognized numbers of the same work and season |
| unconfirmed numbering | bare numbers (`numbering: unspecified`) |
| incomplete season | a known total is not reached |
| partial coverage | the scope's coverage is partial or delta-only |
| proven absence | only a complete, verified traversal plus confirmed numbering |

A gap between two candidates is never absence. The existing `episode-evidence.mjs` (Library) already refuses to guess
offsets; definitive detection is later work.

**Íris and Curator** may reuse normalization, the alias index and the decision model under the same rules:
scope-bound sources, provenance on every assertion, human confirmation only, and no mixing of module data without an
explicit authorization and provenance policy. Visual or face recognition is out of scope.
