// Reproducible candidate ranking (Foundation IV-A).
//
// A score is the sum of named signal contributions, clamped to [0, 1] and rounded. It describes the quality of the
// evidence for a candidate; it is NOT a calibrated probability (see the calibration table in the evaluation
// report), and it never grants access or confirms anything. Ties are broken by work key, so the same input,
// index and rules always give the same ranking.
export const rankingVersion = 'rank-1';

export const weights = Object.freeze({
  exact: 0.7, numeric: 0.65, loose: 0.58, abbreviation: 0.5, tokenJaccard: 0.42, tokenSimilarity: 0.28,
  aliasKind: 0.03, categoryMatch: 0.1, categoryConflict: -0.3, categorySoftConflict: -0.05,
  yearMatch: 0.15, yearConflict: -0.35, seasonBeyond: -0.15, conflictingEvidence: -0.1, episodicVsMovie: -0.3,
});
export const thresholds = Object.freeze({ resolve: 0.55, margin: 0.15, consider: 0.35, alternatives: 5 });

const round = value => Math.round(value * 10_000) / 10_000;
const parsedValue = (parsed, field) => {
  const values = parsed.observations.filter(item => item.field === field).map(item => item.value);
  return new Set(values.map(value => JSON.stringify(value))).size === 1 ? values[0] : undefined;
};

export function signalsFor(candidate, parsed, work) {
  const signals = [];
  const add = (name, value) => signals.push({ name, value: round(value) });
  const { alias, match } = candidate;
  if (alias.kind === 'abbreviation' && match !== 'token') add('abbreviation', weights.abbreviation);
  else if (match === 'exact') add('exact_title', weights.exact);
  else if (match === 'numeric') add('numeric_title', weights.numeric);
  else if (match === 'loose') add('romanization_variant', weights.loose);
  else {
    add('token_overlap', weights.tokenJaccard * candidate.jaccard);
    add('title_similarity', weights.tokenSimilarity * candidate.similarity);
  }
  if (['original', 'romanized', 'english'].includes(alias.kind)) add('known_alias_kind', weights.aliasKind);
  const category = parsedValue(parsed, 'category');
  if (category && work?.category) {
    if (category === work.category) add('category_match', weights.categoryMatch);
    else if (category === 'movie' || work.category === 'movie') add('category_conflict', weights.categoryConflict);
    else add('category_soft_conflict', weights.categorySoftConflict);
  }
  // Season or episode numbering is evidence of episodic content: it argues against a movie work.
  const episodic = parsed.observations.some(item => ['season', 'episode', 'episodeRange', 'episodeList', 'episodeFraction'].includes(item.field));
  if (episodic && work?.category === 'movie' && !category) add('episodic_vs_movie', weights.episodicVsMovie);
  const year = parsedValue(parsed, 'year');
  if (year !== undefined && work?.year !== undefined) add(year === work.year ? 'year_match' : 'year_conflict', year === work.year ? weights.yearMatch : weights.yearConflict);
  const season = parsedValue(parsed, 'season');
  if (season !== undefined && work?.seasons !== undefined && season > work.seasons) add('season_beyond_known', weights.seasonBeyond);
  if (parsed.conflicts.length) add('conflicting_evidence', weights.conflictingEvidence);
  return signals;
}

// Returns { outcome, ranked: [{ workKey, aliasId, aliasText, aliasKind, score, signals }], reason? }.
// Outcomes: 'resolved' (one clear candidate), 'ambiguous' (competing candidates), 'weak' (a candidate below the
// resolve threshold: needs review), 'none' (no candidate worth considering), 'refused' (suspicious input).
export function rankCandidates(generated, parsed, index, { rejected = new Set() } = {}) {
  if (generated.refused) return { outcome: 'refused', reason: generated.refused, ranked: [] };
  const ranked = generated.candidates.map(candidate => {
    const signals = signalsFor(candidate, parsed, index.works.get(candidate.workKey));
    const score = round(Math.min(1, Math.max(0, signals.reduce((sum, signal) => sum + signal.value, 0))));
    return { workKey: candidate.workKey, aliasId: candidate.alias.aliasId, aliasText: candidate.alias.text, aliasKind: candidate.alias.kind,
      aliasFolded: candidate.alias.folded, score, signals };
  }).filter(item => item.score >= thresholds.consider && !rejected.has(item.workKey))
    .sort((a, b) => b.score - a.score || (a.workKey < b.workKey ? -1 : 1)).slice(0, thresholds.alternatives);
  if (!ranked.length) return { outcome: 'none', reason: generated.candidates.length ? 'below_threshold' : 'no_candidate', ranked };
  const [top, second] = ranked;
  // Different works sharing the same matched title with no disambiguating evidence are a homonym: never resolved.
  const homonym = second && second.aliasFolded === top.aliasFolded && top.score - second.score < thresholds.margin;
  if (homonym || (second && top.score - second.score < thresholds.margin && second.score >= thresholds.consider)) {
    return { outcome: 'ambiguous', reason: homonym ? 'homonym' : 'close_candidates', ranked };
  }
  if (top.score < thresholds.resolve) return { outcome: 'weak', reason: 'below_resolve', ranked };
  return { outcome: 'resolved', ranked };
}
