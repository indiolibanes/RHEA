// Scope-bound alias index (Foundation IV-A). Reference titles (original, romanized, English, localized, aliases,
// abbreviations, alternates, spelling variants) come from a source scope and are only usable when the caller is
// currently authorized for that source scope. There is no global corpus: `buildAliasIndex` receives the
// authorized set and drops every other source before anything is indexed, so an alias from a forum the caller
// cannot see can never produce, rank or confirm a candidate.
//
// Equal normalized titles never make two works equivalent: the index maps a key to every work that uses it.
import { foldText, looseKey, normalize, numericKey } from './normalize.mjs';

export const aliasKinds = ['original', 'romanized', 'english', 'localized', 'alias', 'abbreviation', 'alternate', 'variant'];
const categories = new Set(['series', 'movie', 'ova', 'special', 'unclassified']);
const stopwords = new Set(['the', 'a', 'an', 'no', 'of', 'to', 'wa', 'ga', 'de', 'la', 'le', 'el', 'and', 'to', 'o']);
export const workKeyPattern = /^work:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const defaultIndexLimits = Object.freeze({ maxAliasesPerWork: 32, maxWorks: 100_000, maxPostings: 400 });

async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].slice(0, 12).map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// A reference work as supplied by an owner catalog or a fixture: { workKey, sourceScope, category?, year?,
// seasons?, provenance, titles: [{ text, kind }] }. Invalid entries are dropped, never repaired.
export function validWork(work) {
  return Boolean(work && workKeyPattern.test(work.workKey ?? '') && typeof work.sourceScope === 'string' && work.sourceScope.length <= 240 &&
    (work.category === undefined || categories.has(work.category)) &&
    (work.year === undefined || (Number.isSafeInteger(work.year) && work.year >= 1900 && work.year <= 2100)) &&
    (work.seasons === undefined || (Number.isSafeInteger(work.seasons) && work.seasons >= 0 && work.seasons <= 99)) &&
    typeof work.provenance === 'string' && work.provenance.length > 0 && work.provenance.length <= 120 &&
    Array.isArray(work.titles) && work.titles.length > 0 && work.titles.length <= defaultIndexLimits.maxAliasesPerWork &&
    work.titles.every(title => typeof title?.text === 'string' && title.text.trim() && title.text.length <= 240 && aliasKinds.includes(title.kind)));
}

export async function aliasRows(work, rulesVersion) {
  const rows = [];
  for (const title of work.titles) {
    const normalized = normalize(title.text);
    if (!normalized.ok || !normalized.folded || normalized.suspicious) continue;
    rows.push({ aliasId: 'alias:' + await digest([work.workKey, work.sourceScope, title.kind, normalized.folded, rulesVersion]),
      workKey: work.workKey, sourceScope: work.sourceScope, kind: title.kind, text: title.text, folded: normalized.folded,
      loose: looseKey(normalized.folded), numericKey: numericKey(normalized.folded), tokens: normalized.tokens });
  }
  return rows;
}

// Builds an in-memory index over the works of authorized source scopes only.
export async function buildAliasIndex(works, { authorized, rulesVersion = 'rules-1', limits = defaultIndexLimits } = {}) {
  if (!(authorized instanceof Set)) throw new TypeError('authorized source scopes are required');
  const index = { works: new Map(), exact: new Map(), numeric: new Map(), loose: new Map(), tokens: new Map(), aliases: new Map(),
    sources: new Set(), rulesVersion, limits, dropped: 0 };
  const add = (map, key, alias) => {
    if (!key) return;
    const list = map.get(key) ?? [];
    list.push(alias);
    map.set(key, list);
  };
  for (const work of works) {
    if (!authorized.has(work?.sourceScope)) continue;
    if (!validWork(work)) { index.dropped++; continue; }
    if (index.works.size >= limits.maxWorks) break;
    // One work key may be vouched for by several authorized sources; its reference data merges, sources kept.
    const known = index.works.get(work.workKey);
    index.works.set(work.workKey, known ? { ...known, sources: [...known.sources, work.sourceScope] } :
      { workKey: work.workKey, category: work.category, year: work.year, seasons: work.seasons, sources: [work.sourceScope] });
    index.sources.add(work.sourceScope);
    for (const alias of await aliasRows(work, rulesVersion)) {
      if (index.aliases.has(alias.aliasId)) continue;
      index.aliases.set(alias.aliasId, alias);
      add(index.exact, alias.folded, alias);
      add(index.numeric, alias.numericKey, alias);
      add(index.loose, alias.loose, alias);
      for (const token of new Set(alias.tokens)) if (token.length > 1 && !stopwords.has(token)) add(index.tokens, token, alias);
    }
  }
  return index;
}

export const isStopword = token => stopwords.has(token);
export { foldText };
