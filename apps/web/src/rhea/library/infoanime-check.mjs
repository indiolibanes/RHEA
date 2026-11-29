// Second opinion from InfoAnime for every work of a letter, after MyAnimeList:
// - confirmed: InfoAnime links the same MyAnimeList entry and lists the release's fansub for the work;
// - same_entry: same entry, but the fansub is not listed there;
// - conflict: InfoAnime links another entry (kept for review; the MyAnimeList choice is not replaced);
// - filled: MyAnimeList search found nothing usable, InfoAnime named the entry and it was fetched by id;
// - not_found / unavailable.
const compact = value => String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/['’`´]/gu, '').replace(/[^\p{L}\p{N}]+/gu, '');

// The fansub is the tag at the start of the release name ("[Boteco] …", "[EmmidSubs & Ot4co] …").
export function fansubOf(group) {
  for (const post of group.posts ?? []) {
    const tag = /^\[([^\[\]]{1,80})\]/u.exec(post.referenceName ?? post.filename ?? '')?.[1];
    if (tag) return tag.replace(/^#/u, '').trim();
  }
  return '';
}

// "EmmidSubs & Ot4co" is listed by InfoAnime as "EmmidSubs" and "Ot4co"; any member counts.
export function fansubListed(fansub, listed = []) {
  const parts = fansub.split(/\s*(?:&|\+|,|_&_| e )\s*/u).map(compact).filter(part => part.length >= 2);
  const names = listed.map(compact);
  return parts.some(part => names.some(name => name === part || name.startsWith(part) || part.startsWith(name)));
}

export async function crossCheck(groups, imported, { search, work, lookupById, sleep = async () => {}, signal,
  onProgress, spacingMs = 300 } = {}) {
  const results = new Map();
  const details = new Map();
  let requests = 0;
  const paced = async call => {
    if (requests++) await sleep(spacingMs);
    return call();
  };
  for (const [index, group] of groups.entries()) {
    if (signal?.aborted) break;
    onProgress?.({ index, total: groups.length, group });
    const chosen = imported.get(group.key);
    const queries = [...new Set([group.referenceTitle, chosen?.titles?.[0], group.referenceSeries ?? group.title]
      .filter(value => typeof value === 'string' && value.length >= 2 && value.length <= 160))];
    let works = [];
    let failed = false;
    for (const query of queries) {
      const found = await paced(() => search(query)).catch(() => ({ state: 'unavailable' }));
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
    const fansub = fansubOf(group);
    if (chosen) {
      const same = pages.find(page => page.malId === chosen.id);
      if (same) {
        results.set(group.key, { state: !fansub || fansubListed(fansub, same.fansubs) ? 'confirmed' : 'same_entry', work: same, fansub });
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
    results.set(group.key, candidate ? { state: 'filled', work: page, fansub, candidate: { ...candidate, match: 'infoanime' } } :
      { state: 'unavailable' });
  }
  return { results, requests };
}
