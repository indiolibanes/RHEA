import { releaseFansub } from './forum-names.mjs';

// Second opinion from InfoAnime, after MyAnimeList, only where it is needed (see needsInfoAnime):
// - confirmed: InfoAnime links the same MyAnimeList entry and lists the release's fansub for the work;
// - same_entry: same entry, but the fansub is not listed there;
// - conflict: InfoAnime links another entry (kept for review; the MyAnimeList choice is not replaced);
// - filled: MyAnimeList search found nothing usable, InfoAnime named the entry and it was fetched by id;
// - not_found / unavailable.
const compact = value => String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/['’`´]/gu, '').replace(/[^\p{L}\p{N}]+/gu, '');

// The fansub is the tag at the start of the release name ("[Boteco] …", "[EmmidSubs & Ot4co] …").
export function fansubOf(group, reference) {
  if (group.release) return group.release;
  for (const post of group.posts ?? []) {
    const fansub = releaseFansub(post.referenceName ?? post.filename ?? '', reference);
    if (fansub) return fansub;
  }
  return '';
}

// "EmmidSubs & Ot4co" is listed by InfoAnime as "EmmidSubs" and "Ot4co"; any member counts.
export function fansubListed(fansub, listed = []) {
  const parts = fansub.split(/\s*(?:&|\+|,|_&_| e )\s*/u).map(compact).filter(part => part.length >= 2);
  const names = listed.map(compact);
  return parts.some(part => names.some(name => name === part || name.startsWith(part) || part.startsWith(name)));
}

// What the caption and the work list need from an entry. A film has no episode count to require.
const requiredFields = candidate => ['titles', 'format', 'year', 'studios', 'genres',
  ...(candidate.format === 'MOVIE' ? [] : ['episodes'])];
const missingFields = candidate => requiredFields(candidate).filter(field => {
  const value = candidate[field];
  return Array.isArray(value) ? !value.length : value === undefined || value === null || value === '';
});

// InfoAnime is asked only when MyAnimeList left something open: no entry, an entry without the required fields,
// a release whose fansub could not be read, or the same work kept in several fansubs (each release is confirmed
// against the work's fansub list, which also catches a release placed under the wrong work).
// InfoAnime writes the format in Portuguese ("Filme", "Série de TV", "OVA").
const formats = [[/filme|movie/iu, 'MOVIE'], [/\bova\b|\boad\b/iu, 'OVA'], [/\bona\b|web/iu, 'ONA'],
  [/especial|special/iu, 'SPECIAL'], [/s[ée]rie|\btv\b/iu, 'TV']];
// Fills what the same MyAnimeList entry left empty with what the InfoAnime page states (format, other titles).
function complete(candidate, page) {
  const added = {};
  const format = page.format && formats.find(([pattern]) => pattern.test(page.format))?.[1];
  if (!candidate.format && format) added.format = format;
  if (!candidate.titles?.length && page.title) added.titles = [page.title, ...(page.titles ?? [])].slice(0, 6);
  return Object.keys(added).length ? { ...candidate, ...added, completedBy: 'infoanime' } : undefined;
}

export function needsInfoAnime(group, chosen, reference) {
  if (!chosen) return 'missing_entry';
  if (group.releases > 1) return 'releases';
  if (!fansubOf(group, reference)) return 'unknown_fansub';
  if (missingFields(chosen).length) return 'incomplete_entry';
  return undefined;
}

export async function crossCheck(groups, imported, { search, work, lookupById, sleep = async () => {}, signal,
  onProgress, spacingMs = 300, reference, needs = needsInfoAnime } = {}) {
  const results = new Map();
  const details = new Map();
  const searches = new Map();
  let requests = 0;
  const paced = async call => {
    if (requests++) await sleep(spacingMs);
    return call();
  };
  const pending = groups.map(group => ({ group, reason: needs(group, imported.get(group.key), reference) }))
    .filter(item => item.reason);
  for (const [index, { group, reason }] of pending.entries()) {
    if (signal?.aborted) break;
    onProgress?.({ index, total: pending.length, group, reason });
    const chosen = imported.get(group.key);
    const queries = [...new Set([group.referenceTitle, chosen?.titles?.[0], group.referenceSeries ?? group.title]
      .filter(value => typeof value === 'string' && value.length >= 2 && value.length <= 160))];
    let works = [];
    let failed = false;
    for (const query of queries) {
      // Releases of one work ask the same question once.
      if (!searches.has(query)) searches.set(query, await paced(() => search(query)).catch(() => ({ state: 'unavailable' })));
      const found = searches.get(query);
      if (signal?.aborted) return { results, requests };
      if (found.state !== 'works') { failed = true; continue; }
      if (found.works.length) { works = found.works; break; }
    }
    if (!works.length) {
      results.set(group.key, { state: failed ? 'unavailable' : 'not_found' });
      continue;
    }
    const pages = [];
    for (const item of works.slice(0, 3)) {
      if (!details.has(item.id)) {
        const page = await paced(() => work(item.id)).catch(() => ({ state: 'unavailable' }));
        if (signal?.aborted) return { results, requests };
        details.set(item.id, page.state === 'work' ? page.work : null);
      }
      if (details.get(item.id)) pages.push(details.get(item.id));
    }
    const fansub = fansubOf(group, reference);
    if (chosen) {
      const same = pages.find(page => page.malId === chosen.id);
      // A release of a work kept in several fansubs whose fansub is listed only on another InfoAnime page with its
      // own entry was matched to the wrong work: that entry replaces the MyAnimeList guess.
      const elsewhere = fansub && group.releases > 1 && !(same && fansubListed(fansub, same.fansubs)) ?
        pages.filter(page => page.malId && page.malId !== chosen.id && fansubListed(fansub, page.fansubs)) : [];
      if (elsewhere.length === 1) {
        const entry = await paced(() => lookupById(elsewhere[0].malId)).catch(() => ({ state: 'network' }));
        if (signal?.aborted) break;
        const candidate = entry.state === 'candidates' ? entry.candidates.find(item => item.id === elsewhere[0].malId) : undefined;
        if (candidate) {
          results.set(group.key, { state: 'corrected', work: elsewhere[0], fansub, reason, candidate: { ...candidate, match: 'infoanime' } });
          continue;
        }
      }
      if (same) {
        const completed = complete(chosen, same);
        results.set(group.key, { state: !fansub || fansubListed(fansub, same.fansubs) ? 'confirmed' : 'same_entry', work: same, fansub, reason,
          ...(completed && { candidate: completed }) });
      } else {
        const other = pages.find(page => page.malId);
        results.set(group.key, other ? { state: 'conflict', work: other, fansub } : { state: 'not_found' });
      }
      continue;
    }
    // No MyAnimeList choice: trust InfoAnime only when one of its pages for this title lists the release's fansub,
    // or when exactly one page links an entry.
    const linked = pages.filter(page => page.malId);
    const byFansub = fansub ? linked.filter(page => fansubListed(fansub, page.fansubs)) : [];
    const page = byFansub.length === 1 ? byFansub[0] : linked.length === 1 ? linked[0] : undefined;
    if (!page) {
      results.set(group.key, { state: linked.length ? 'conflict' : 'not_found' });
      continue;
    }
    const entry = await paced(() => lookupById(page.malId)).catch(() => ({ state: 'network' }));
    if (signal?.aborted) break;
    const candidate = entry.state === 'candidates' ? entry.candidates.find(item => item.id === page.malId) : undefined;
    results.set(group.key, candidate ? { state: 'filled', work: page, fansub, reason, candidate: { ...candidate, match: 'infoanime' } } :
      { state: 'unavailable' });
  }
  return { results, requests, checked: pending.length };
}
