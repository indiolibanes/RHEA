# challenge-v2 (Foundation IV-B)

A second synthetic evaluation set for the recognizer. Every title, alias and release group is invented. CC0-1.0.

- `generate.mjs` writes `catalog.json` (12 works: 10 visible, 1 in the authorized backup source, 1 in a hidden source)
  and `items.json` (51 names). It is deterministic and uses no randomness.
- `results-rules-1.json` holds the single recorded evaluation of `rules-1` / `rhea-recognizer/1`. The rules were not
  changed after seeing it.

**Not independent.** The templates were written from naming conventions (group suffixes, underscores, Japanese
brackets, localized episode words, ordinal and spelled seasons, numbers inside titles, homonyms with and without
years, a movie and a series sharing a title, articles, apostrophes, ampersands, subtitles, typos, reversed order,
decoy numbers, hidden sources), and labels come from the template parameters, not from recognizer output. However, the
same session that implemented IV-B wrote them, after reading the rules. An auditor must review or relabel this set
before any activation target is set on it.

Known label judgement calls: `Lumen Harbor OVA 2.mkv` has no episode label (the number is an OVA number);
`Gate 7.mkv` has no episode label (7 is part of the title).
