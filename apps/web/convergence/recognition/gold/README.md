# Recognition gold set (Foundation IV-A)

Version **gold-v1**. Synthetic and original: every title, alias and release group was invented for this project
(`generate.mjs`); nothing comes from the owner's collection or any real catalogue. The data and the generator are
dedicated to the public domain under **CC0-1.0**.

`node generate.mjs` regenerates `v1/*.json` deterministically (seeded). `node ../evaluate.mjs dev calibration frozen`
evaluates locally (no database, no network).

## Composition

- 45 reference works plus 3 decoys in a scope the evaluated caller is not authorized for (an unauthorized source that
  must never influence a result).
- Covered: series with several seasons, movies, OVAs, specials, aliases (romanized, Japanese, abbreviations),
  homonyms (same title, different years), a movie sharing a series title, absolute numbering, season zero, unknown
  seasons (bare numbers), fractional episodes, ranges, multi-episode files, conflicting labels, distinct releases,
  occurrences in A (primary) and B (backup), incomplete names, adversarial names (confusable letters, bidi controls,
  oversized input, instruction text in a name), and noisy variants (typos, extra words, episode titles, lower case,
  Japanese brackets, romanization variants, scene names).
- Removals and reappearances are lifecycle events, not names: they are tested against the store
  (`tests/recognition.test.mjs`), not here.

## Splits (by work)

| Split | Items | Use |
|---|---:|---|
| dev | 215 | rule development |
| calibration | 165 | thresholds and confidence table |
| frozen | 260 | evaluated once per recorded version |

A work, its aliases and all its files belong to exactly one split. Adversarial names are spread over the three.

## Labels

A label states what a careful reader can assert **from the name alone**: `outcome` is `resolved`, `ambiguous`
(the name cannot tell homonyms apart) or `none` (no work is supported), and absent fields are absent (no default
season or episode).

## Change log of v1 before the frozen evaluation

- dev: release groups were missing from the B-release and OVA labels (label bug) → fixed. Rules: hyphenated scene
  groups, packaging words, scene years and one-letter typos in long words → rules-1 (on dev only).
- calibration: two adversarial labels were wrong. `[NebulaFS] - 07` does state episode 7 and a group. The
  instruction-text name does state Synthetic Skies, episode 1, with the trailing text ignored as data. Both labels
  were corrected; no rule changed.
- frozen: evaluated once, with the files at the digests below. Results: `v1/frozen-results.json`.

## Frozen evaluation record

```
e42e055f60d92dcb697d67148bd77886ff94555e53fc9f998e893d8510c64e14  normalize.mjs
3f182eb7828a91e292bbb437587181e49e4e78b23e9ab8f1c9a6ae9ecb525c9a  parse.mjs
c61239c7f95cd9879fa24fc07b5b8c113beea2b48293cf037b3dc231355e0a2a  aliases.mjs
43f9112e521c0c2a4774ee5522ca0822517a19cc417cb01c98e271bd96afb171  candidates.mjs
3cff0c108e8a1a19b243a46272eece754879021807526aba1bd8b937c55c88f7  rank.mjs
4745817377c536a0195d182cede67914d08173a1fbadd7750bdc2c14e1ce4ffc  assertions.mjs
66f8db951c1255d5fcfc3f4e066fcaca8d203e1d547e4918993b28b5fc3514cb  gold/generate.mjs
5df368755c6629675e9461ff4accd397d61ee6a499dd59e3170bb49d44322abe  gold/v1/calibration.json
80505e97b92ea55ed4377f2282a28341cf487ad01d7eacc30c0f1ef7420f5083  gold/v1/catalog.json
a1e464dc817b3d37dab88342d6512a00c055f42d703a293d6aa1e471a7319dfa  gold/v1/dev.json
00cc6df1f2a038d6a2fcf309e89cd0f11137ca4fefdb97b58ca3b02d34b21cf6  gold/v1/frozen.json
```

**After the frozen evaluation.** `assertions.mjs` changed twice:

1. Release assertions now record the alias they rest on in their provenance, so the projection can withhold them
   when that alias's source is not authorized.
2. The recognizer no longer writes a separate `alias` assertion per occurrence. The display title is read from the
   alias in the work assertion's provenance; this was a write-amplification reduction.

The evaluator does not score `alias`. Re-running the frozen split after each change gave results identical to
`v1/frozen-results.json`: this was checked, not assumed. The rules (`normalize`, `parse`, `aliases`, `candidates`, `rank`) are unchanged since the record.

**Limitations.** The items are produced by templates written by the same author as the rules, so these figures are
optimistic and do not estimate accuracy on real names. They show that the rules behave as designed and that the
structural guarantees hold. Targets for activation must be agreed on an independently labelled set (see
`docs/foundation-iv-a.md`).
