import { groupTopicDocuments } from './anime-enrichment.mjs';
import { titleKey } from './catalog.mjs';
import { animeProviders, validAniListId } from './anime-lookup.mjs';

const identity = title => titleKey(title, { foldDiacritics: false });
const tvFormats = ['TV', 'TV_SHORT', 'ONA'];
const specialFormat = edition => {
  if (/\b(?:movies?|films?|filmes?)\b/iu.test(edition)) return ['MOVIE'];
  if (/\bovas?\b/iu.test(edition)) return ['OVA'];
  if (/\bonas?\b/iu.test(edition)) return ['ONA'];
  return ['SPECIAL', 'OVA', 'ONA'];
};

export const coverWorkKey = title => JSON.stringify([identity(title), 'cover']);

export function catalogWorks(posts, reference) {
  const { groups, sections } = groupTopicDocuments(posts, reference);
  const detected = new Set(groups.map(group => identity(group.title)));
  for (const { title } of sections) {
    if (detected.has(identity(title))) continue;
    groups.push({ title, key: coverWorkKey(title), posts: [] });
    detected.add(identity(title));
  }
  return { groups, sections };
}

function seasonTitle(title) {
  const suffix = /\s+(?:s0*(\d{1,3})|season\s+0*(\d{1,3})|0*(\d{1,3})(?:st|nd|rd|th)\s+season|0*(\d{1,3}))$/iu.exec(title);
  return suffix && { title: title.slice(0, suffix.index), season: Number(suffix.slice(1).find(Boolean)) };
}

export function importTitle(group) {
  if (group.title.length < 2 || group.title.length > 120 || /[\p{Cc}]/u.test(group.title)) return '';
  if (group.edition && identity(group.title) === identity(group.referenceSeries ?? group.title)) return '';
  if (!(group.season > 1) || group.edition || seasonTitle(group.title)?.season === group.season) return group.title;
  const query = group.title + ' Season ' + group.season;
  return query.length <= 120 ? query : '';
}

function matchesTitle(alias, title, group) {
  if (identity(alias) === identity(title)) return true;
  if (!(group.season > 1) || group.edition) return false;
  const expected = seasonTitle(title);
  const candidate = seasonTitle(alias);
  return expected && candidate && expected.season === group.season && candidate.season === group.season &&
    identity(candidate.title) === identity(expected.title);
}

export function matchCatalogCandidate(group, candidates) {
  const title = importTitle(group);
  if (!title) return undefined;
  const formats = group.edition ? specialFormat(group.edition) : group.season ? tvFormats : null;
  const matches = candidates.filter(candidate => candidate.titles?.some(alias => typeof alias === 'string' && matchesTitle(alias, title, group)) &&
    (!formats || formats.includes(candidate.format)));
  if (matches.length !== 1) return undefined;
  const [candidate] = matches;
  return candidate.episodes && group.posts.some(post => post.episode > candidate.episodes) ? undefined : candidate;
}

export function catalogMetadataLink(candidate) {
  const provider = candidate?.provider ?? 'anilist';
  if (!Object.hasOwn(animeProviders, provider) || !validAniListId(candidate?.id)) return undefined;
  return (provider === 'mal' ? 'https://myanimelist.net/anime/' : 'https://anilist.co/anime/') + candidate.id;
}
