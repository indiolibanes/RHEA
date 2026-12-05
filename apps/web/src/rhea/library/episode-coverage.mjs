import { titleKey } from './catalog.mjs';
import { releaseFansub } from './forum-names.mjs';

const ordinaryFormats = new Set(['TV', 'TV_SHORT', 'ONA']);
const reliableMatches = new Set(['exact', 'title', 'infoanime', 'selected']);
const numbered = post => Number.isSafeInteger(post.episode) && post.episode > 0;
const auxiliaryFile = /\.(?:ass|idx|nfo|sfv|srt|ssa|sub|txt|vtt)$/iu;

function gaps(episodes, first, last) {
  const ranges = [];
  let next = first;
  for (const episode of episodes) {
    if (next < episode) ranges.push([next, episode - 1]);
    next = episode + 1;
  }
  if (next <= last) ranges.push([next, last]);
  return ranges;
}

function coverage(posts, { first: lower, last: upper } = {}) {
  const episodes = [...new Set(posts.filter(numbered).map(post => post.episode))].sort((a, b) => a - b);
  const first = episodes[0];
  const last = episodes.at(-1);
  const unnumbered = posts.filter(post => !Number.isFinite(post.episode)).length;
  return { count: episodes.length, first, last, unnumbered,
    gaps: episodes.length ? gaps(episodes, lower ?? first, upper ?? last) : lower != null && upper != null ? [[lower, upper]] : [] };
}

// The copy plan keeps original and incoming blocks separate. The inventory check combines matching seasons,
// while counting each release on its own so a second fansub cannot conceal an incomplete edition.
export function episodeCoverage(groups, { candidateFor = () => undefined, reference } = {}) {
  const seasons = new Map();
  for (const group of groups) {
    const candidate = candidateFor(group);
    if (!group.posts.length || group.film || group.edition || (candidate?.format && !ordinaryFormats.has(candidate.format))) continue;
    const title = group.referenceSeries ?? group.title;
    const season = group.season ?? 1;
    const key = JSON.stringify([titleKey(title, { foldDiacritics: false }), season]);
    if (!seasons.has(key)) seasons.set(key, { title, season, group, posts: [], candidates: [], releases: new Map() });
    const entry = seasons.get(key);
    if (candidate) entry.candidates.push(candidate);
    for (const post of group.posts) {
      if (auxiliaryFile.test(post.filename ?? post.referenceName) || (post.kind && post.kind !== 'episode' && post.kind !== 'document')) continue;
      entry.posts.push(post);
      const name = group.release ?? releaseFansub(post.referenceName ?? post.filename, reference) ?? '';
      const release = titleKey(name).replace(/[ ._-]+/gu, '');
      if (!entry.releases.has(release)) entry.releases.set(release, { name, posts: [] });
      entry.releases.get(release).posts.push(post);
    }
  }
  return [...seasons.values()].flatMap(({ title, season, group, posts, candidates, releases }) => {
    if (!posts.length || (!posts.some(numbered) && !candidates.some(entry => ordinaryFormats.has(entry.format)))) return [];
    // A catalog total is usable only for a finished season and compatible numbering. An airing show's total
    // can include unaired episodes, and absolute numbering can exceed the current season's own total.
    const [firstCandidate] = candidates;
    const candidate = candidates.every(c => c.id === firstCandidate?.id && c.provider === firstCandidate?.provider && c.episodes === firstCandidate?.episodes && c.format === firstCandidate?.format && c.status === firstCandidate?.status && reliableMatches.has(c.match)) ? firstCandidate : undefined;
    const total = season === 1 && candidate?.provider === 'mal' && candidate.status === 'finished_airing' &&
      ordinaryFormats.has(candidate.format) && reliableMatches.has(candidate.match) &&
      Number.isSafeInteger(candidate.episodes) && candidate.episodes > 0 &&
      candidates.every(entry => entry.id === candidate.id && entry.episodes === candidate.episodes) &&
      posts.every(post => !numbered(post) || post.episode <= candidate.episodes) ? candidate.episodes : undefined;
    const bounds = total ? { first: 1, last: total } : undefined;
    const overall = coverage(posts, bounds);
    return [{ title, season, group, total, overall, candidate, posts, numbering: group.numbering,
      releaseFiles: [...releases.values()].map(release => ({ ...release, uncertain: releases.has('') })),
      releases: [...releases.values()].filter(release => release.name).map(({ name, posts: files }) => ({
        name, ...coverage(files, bounds ?? overall), uncertain: releases.has(''),
      })) }];
  });
}

const number = value => String(value).padStart(2, '0');
const range = (first, last) => first === last ? number(first) : number(first) + '–' + number(last);

export function episodeCoverageLines({ total, overall, releases }) {
  const describe = ({ count, first, last, gaps, unnumbered, uncertain }) => {
    if (!count && !gaps.length) return 'Sem episódios numerados para conferir.';
    if (gaps.length) return (unnumbered || uncertain ? 'Possíveis episódios faltantes: ' : 'Episódios faltantes: ') +
      gaps.map(([start, end]) => range(start, end)).join(', ') + '.';
    return total ? count + ' de ' + total + ' episódios presentes.' :
      'Sem lacunas na numeração encontrada (' + range(first, last) + ').';
  };
  const notes = [total && 'Total do MyAnimeList: ' + total + '.',
    overall.unnumbered && 'Há arquivos sem número de episódio reconhecido.'].filter(Boolean);
  return [
    [describe(overall), ...notes].join(' '),
    ...(releases.length > 1 || releases[0]?.uncertain ? releases.map(release => release.name + ' · ' + describe(release)) : []),
  ];
}
