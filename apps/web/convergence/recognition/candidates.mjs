// Local candidate generation (Foundation IV-A): exact keys, an inverted token index and bounded edit-distance
// similarity, over the scope-bound alias index only. No external model or service is consulted.
import { isStopword } from './aliases.mjs';

export const defaultCandidateLimits = Object.freeze({ maxCandidates: 12, minJaccard: 0.34, maxCompare: 96, maxTokenProbe: 24 });

// Levenshtein distance with an early exit; inputs are bounded by `maxCompare`.
export function editSimilarity(a, b, max = defaultCandidateLimits.maxCompare) {
  a = a.slice(0, max);
  b = b.slice(0, max);
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return 1 - previous[b.length] / Math.max(a.length, b.length);
}

// Returns { candidates: [{ workKey, alias, match, jaccard, similarity }], refused? }. Each work appears once, with
// its best-matching alias; the list is bounded and deterministic (sorted by match strength, then work key).
export function generateCandidates(parsed, index, limits = defaultCandidateLimits) {
  if (!parsed?.ok || !parsed.title?.folded) return { candidates: [], reason: 'no_title' };
  // A title containing a confusable word (Latin mixed with Cyrillic or Greek) is never matched.
  const title = parsed.title;
  if (parsed.flags.mixedScript.some(token => title.tokens.includes(token))) return { candidates: [], refused: 'confusable' };
  const found = new Map();
  const consider = (alias, match, jaccard, similarity) => {
    const strength = { exact: 3, numeric: 2.5, loose: 2, token: 1 }[match] + jaccard + similarity;
    const known = found.get(alias.workKey);
    if (!known || strength > known.strength || (strength === known.strength && alias.aliasId < known.alias.aliasId)) {
      found.set(alias.workKey, { workKey: alias.workKey, alias, match, jaccard, similarity, strength });
    }
  };
  for (const alias of index.exact.get(title.folded) ?? []) consider(alias, 'exact', 1, 1);
  for (const alias of index.numeric.get(title.numericKey) ?? []) consider(alias, 'numeric', 1, 1);
  for (const alias of index.loose.get(title.loose) ?? []) consider(alias, 'loose', 1, editSimilarity(title.folded, alias.folded, limits.maxCompare));
  const own = [...new Set(title.tokens)].filter(token => token.length > 1 && !isStopword(token)).slice(0, limits.maxTokenProbe);
  const shared = new Map();
  for (const token of own) {
    const postings = index.tokens.get(token) ?? [];
    // A token shared by too many aliases says nothing about identity; it is skipped (bounded work).
    if (postings.length > index.limits.maxPostings) continue;
    for (const alias of postings) shared.set(alias.aliasId, (shared.get(alias.aliasId) ?? 0) + 1);
  }
  for (const [aliasId, count] of shared) {
    const alias = index.aliases.get(aliasId);
    const theirs = new Set(alias.tokens.filter(token => token.length > 1 && !isStopword(token)));
    // A one-letter typo in a long word still counts as that word (both words of 5+ letters, similarity >= 0.8);
    // the alias must already share an exact word with the title to be reached at all.
    let fuzzy = 0;
    const unmatched = own.filter(token => !theirs.has(token));
    const spare = [...theirs].filter(token => !own.includes(token));
    for (const token of unmatched) {
      const index = spare.findIndex(other => token.length >= 5 && other.length >= 5 && editSimilarity(token, other, 32) >= 0.8);
      if (index >= 0) { fuzzy++; spare.splice(index, 1); }
    }
    const union = new Set([...own, ...theirs]).size - fuzzy;
    const jaccard = union ? (count + fuzzy) / union : 0;
    if (jaccard < limits.minJaccard) continue;
    consider(alias, 'token', jaccard, editSimilarity(title.loose, alias.loose, limits.maxCompare));
  }
  const candidates = [...found.values()].sort((a, b) => b.strength - a.strength || (a.workKey < b.workKey ? -1 : 1))
    .slice(0, limits.maxCandidates).map(({ strength, ...rest }) => rest);
  return { candidates };
}
