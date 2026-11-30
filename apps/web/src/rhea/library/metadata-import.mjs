import { importTitle, matchCatalogCandidate } from './catalog-import.mjs';
import { titleKey } from './catalog.mjs';

// Lookup outcomes that stop the whole import: nothing else can succeed until the operator fixes them.
export const fatalLookup = new Set(['credential_refused', 'provider_unconfigured', 'access_required', 'access_refused',
  'not_allowed', 'endpoint_missing']);
// Outcomes worth one more try for the same work, after a pause. MyAnimeList answers a burst with 403 or 5xx.
const transientLookup = new Set(['rate_limited', 'provider_refused', 'provider_timeout', 'provider_unreachable',
  'provider_unavailable', 'provider_error', 'unexpected_response', 'network']);

const tvFormats = new Set(['TV', 'TV_SHORT', 'ONA']);
const romans = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
// Letters and digits only: "K-On!!", "K-ON!" and "K On" compare equal; diacritics are folded.
export const looseTitle = value => titleKey(String(value ?? '')).replace(/['’`´]/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// "Tensaitachi" and "Tensai-tachi", "Kokurasetai꞉" and "Kokurasetai:": letters and digits only, no separators.
export const compactTitle = value => looseTitle(value).replace(/ /gu, '');
const editionKind = edition => /\b(?:movies?|films?|filmes?|gekijouban)\b/iu.test(edition) ? 'Movie' :
  /\bonas?\b/iu.test(edition) ? 'ONA' : /\b(?:specials?|especial|especiais)\b/iu.test(edition) ? 'Special' :
    /\bspin[ -]?off\b/iu.test(edition) ? '' : 'OVA';
const editionNumber = edition => Number(/\b(?:ovas?|oads?|specials?|especial|movies?)\s*(\d{1,2})\b/iu.exec(edition ?? '')?.[1]) || undefined;

// What to ask the provider: the title the Markdown gives after an em dash, then the work and its edition
// ("Kamisama Hajimemashita OVA"), then the work with its season.
export function metadataQuery(group) {
  const clean = value => value && value.length >= 2 && value.length <= 120 && !/[\p{Cc}]/u.test(value) ? value : '';
  if (group.referenceTitle) return clean(group.referenceTitle);
  if (group.film) return clean(group.referenceSeries ?? group.title);
  if (group.edition) {
    const kind = editionKind(group.edition);
    return clean(((group.referenceSeries ?? group.title) + (kind ? ' ' + kind : '')).trim());
  }
  return importTitle(group);
}
const ordinalSuffix = / (?:(\d{1,2}) ?(?:st|nd|rd|th) season|season (\d{1,2})|s(\d{1,2})|(\d{1,2})|(ii|iii|iv|v|vi))$/u;

function seasonOf(alias, base) {
  if (alias === base) return 1;
  if (!alias.startsWith(base + ' ')) return undefined;
  const match = ordinalSuffix.exec(alias.slice(base.length));
  if (!match || match.index !== 0) return undefined;
  const value = match[5] ? romans[match[5]] : Number(match.slice(1, 5).find(Boolean));
  return Number.isInteger(value) ? value : undefined;
}

function episodesFit(group, candidate) {
  // OVAs, specials and films are often split or numbered after the series; their count proves nothing.
  if (group.edition) return true;
  const numbers = group.posts.map(post => post.episode).filter(Number.isFinite);
  if (!candidate.episodes || !numbers.length) return true;
  if (Math.max(...numbers) <= candidate.episodes) return true;
  // Later seasons are often numbered from the first season (e.g. 25-48); the count must still fit.
  return group.season > 1 && new Set(numbers).size <= candidate.episodes &&
    Math.max(...numbers) - Math.min(...numbers) < candidate.episodes;
}

function formatFits(group, candidate) {
  if (!candidate.format) return true;
  if (group.edition) {
    const kind = editionKind(group.edition);
    if (kind === 'Movie') return candidate.format === 'MOVIE';
    if (!kind) return true;
    return !tvFormats.has(candidate.format) || candidate.format === 'ONA';
  }
  return group.season ? tvFormats.has(candidate.format) : true;
}

// Picks the provider entry for a work without a person in the loop. The exact rule of catalog-import comes first;
// then a punctuation-insensitive title, a season written in any common form, and finally an entry whose title is
// the work's title followed by a subtitle. A tie at the best level is left for review instead of guessed.
export function chooseCandidate(group, candidates = []) {
  // The title written in the Markdown section is the strongest evidence.
  if (group.referenceTitle) {
    const wanted = compactTitle(group.referenceTitle);
    const named = candidates.filter(candidate => candidate && formatFits(group, candidate) &&
      candidate.titles?.some(alias => typeof alias === 'string' && compactTitle(alias) === wanted));
    if (named.length === 1) return { ...named[0], match: 'exact' };
  }
  const exact = matchCatalogCandidate(group, candidates);
  if (exact) return { ...exact, match: 'exact' };
  const query = compactTitle(metadataQuery(group));
  if (query && !group.referenceTitle && (!group.edition || group.film)) {
    const equivalent = candidates.filter(candidate => candidate && formatFits(group, candidate) && episodesFit(group, candidate) &&
      candidate.titles?.some(alias => typeof alias === 'string' && compactTitle(alias) === query));
    if (equivalent.length === 1) return { ...equivalent[0], match: 'title' };
    if (equivalent.length > 1) return undefined;
  }
  const base = looseTitle(group.referenceSeries ?? group.title).replace(ordinalSuffix, '').trim() || looseTitle(group.title);
  const season = group.edition ? undefined : group.season ?? 1;
  const scored = [];
  const related = [];
  for (const candidate of candidates) {
    if (!candidate || !formatFits(group, candidate)) continue;
    const fits = episodesFit(group, candidate);
    let score = 0;
    for (const alias of candidate.titles ?? []) {
      if (typeof alias !== 'string') continue;
      const loose = looseTitle(alias);
      const found = seasonOf(loose, base);
      if (found !== undefined) {
        if (group.edition ? loose.startsWith(base) : found === season) score = Math.max(score, found === 1 && loose === base ? 90 : 85);
      } else if (loose.startsWith(base + ' ')) {
        score = Math.max(score, 60);
      }
    }
    if (score && fits) scored.push({ candidate, score });
    if (score && !group.edition && tvFormats.has(candidate.format)) related.push(candidate);
  }
  const best = scored.length ? Math.max(...scored.map(item => item.score)) : 0;
  let top = scored.filter(item => item.score === best && (best > 60 || (season ?? 1) === 1 || group.edition));
  // Same title with subtitles only (e.g. "Kaguya-sama wa Kokurasetai: …" and "…?"): prefer the series format
  // and the earliest release for a first season.
  if (top.length > 1 && best === 60 && !group.edition) {
    const tv = top.filter(item => tvFormats.has(item.candidate.format));
    if (tv.length) top = tv;
    const years = top.map(item => item.candidate.year).filter(Number.isInteger);
    if (years.length === top.length) {
      const first = Math.min(...years);
      top = top.filter(item => item.candidate.year === first);
    }
  }
  // "OVA 2", "Movie 1": the n-th entry of that kind for the work, by release year.
  const number = group.edition ? editionNumber(group.edition) : undefined;
  if (top.length > 1 && number && top.every(item => Number.isInteger(item.candidate.year))) {
    const ordered = [...top].sort((a, b) => a.candidate.year - b.candidate.year || a.candidate.id - b.candidate.id);
    if (ordered[number - 1]) return { ...ordered[number - 1].candidate, match: 'sequence' };
  }
  if (top.length > 1 && group.edition && top.every(item => Number.isInteger(item.candidate.year))) {
    const first = Math.min(...top.map(item => item.candidate.year));
    const earliest = top.filter(item => item.candidate.year === first);
    if (earliest.length === 1) return { ...earliest[0].candidate, match: 'subtitle' };
  }
  if (top.length === 1) return { ...top[0].candidate, match: best >= 85 ? 'title' : 'subtitle' };
  // A later season whose provider title has no number: the n-th series entry of that title, by release year.
  if (!top.length && season > 1 && related.length >= season && related.every(candidate => Number.isInteger(candidate.year))) {
    const ordered = [...new Map(related.map(candidate => [candidate.id, candidate])).values()]
      .sort((a, b) => a.year - b.year || a.id - b.id);
    const candidate = ordered[season - 1];
    if (candidate && episodesFit(group, candidate) && ordered.filter(item => item.year === candidate.year).length === 1) {
      return { ...candidate, match: 'sequence' };
    }
  }
  return undefined;
}

// Imports provider metadata for every work, one request at a time and paced, never stopping at the first
// failure: a work that cannot be resolved is listed for review and the import moves on. Only failures that no
// other work can escape (refused credential, missing configuration, expired session) end the run.
export async function importMetadata(groups, { lookup, sleep, cached, remember, onProgress, signal,
  spacingMs = 400, retries = 3 } = {}) {
  const imported = new Map();
  const unresolved = [];
  const queries = new Map();
  let requests = 0;
  let fatal;
  for (const [index, group] of groups.entries()) {
    if (signal?.aborted) break;
    onProgress?.({ index, total: groups.length, group, imported: imported.size });
    const query = metadataQuery(group);
    if (!query) {
      unresolved.push({ group, reason: 'title' });
      continue;
    }
    let candidates = queries.get(query) ?? cached?.(query);
    if (!candidates) {
      let result;
      for (let attempt = 0; ; attempt++) {
        if (requests) await sleep(spacingMs);
        if (signal?.aborted) break;
        requests++;
        result = await lookup(query);
        if (signal?.aborted || result.state === 'candidates' || fatalLookup.has(result.state) ||
            !transientLookup.has(result.state) || attempt >= retries) break;
        await sleep(result.retryAfter ? result.retryAfter * 1000 : 1500 * 2 ** attempt);
      }
      if (signal?.aborted) break;
      if (fatalLookup.has(result.state)) {
        fatal = result;
        break;
      }
      if (result.state !== 'candidates') {
        unresolved.push({ group, reason: result.state });
        continue;
      }
      candidates = result.candidates;
      queries.set(query, candidates);
    }
    let choice = chooseCandidate(group, candidates);
    // MAL truncates long searches, so a franchise name can hide a specific subtitled entry.
    // Search the distinctive subtitle as well, but still match against the full original title.
    const subtitle = query.length > 64 ? query.split(/[:꞉]\s*/u).slice(1).join(' ').replace(/\s*\([^)]*\)\s*$/u, '').trim() : '';
    if (!choice && subtitle.length >= 4 && subtitle.length <= 120) {
      await sleep(spacingMs);
      if (signal?.aborted) break;
      requests++;
      const alternate = await lookup(subtitle);
      if (signal?.aborted) break;
      if (fatalLookup.has(alternate.state)) { fatal = alternate; break; }
      if (alternate.state === 'candidates') {
        candidates = [...new Map([...candidates, ...alternate.candidates].map(item => [item.id, item])).values()];
        choice = chooseCandidate(group, candidates);
      }
    }
    if (choice) {
      imported.set(group.key, choice);
      remember?.(query, choice);
    } else unresolved.push({ group, reason: candidates.length ? 'ambiguous' : 'not_found' });
  }
  return { imported, unresolved, fatal, requests };
}
