import { DriveError } from './drive-files.mjs';
import { serveRaster } from './image-catalog-drive.mjs';
import { parseCharacterTraits } from './character-traits.mjs';

const jikan = 'https://api.jikan.moe/v4/characters';
const brave = 'https://api.search.brave.com/res/v1/web/search';
const agent = 'RHEA/1.0 (https://github.com/indiolibanes/RHEA)';
const wikiKey = /^[a-z0-9][a-z0-9-]{0,49}$/;
const origins = {
  mal: ['https://cdn.myanimelist.net', 'https://cdn.myanimelist.com'],
  fandom: ['https://static.wikia.nocookie.net', 'https://static.wikia.com'],
};
const label = (value, limit = 160) => typeof value === 'string' ?
  value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, limit) : '';
const quotes = value => '"' + value.replace(/["\\]/g, ' ') + '"';
const urls = (path, params) => path + '?' + new URLSearchParams(params);

function configuredWikis(env) {
  return [...new Set((env.RHEA_CHARACTER_FANDOM_WIKIS ?? '').split(',').map(value => value.trim())
    .filter(value => wikiKey.test(value)))].slice(0, 4);
}

export const canSearchByTraits = env => Boolean(env.RHEA_CHARACTER_SEARCH_KEY || configuredWikis(env).length);

function imageUrl(provider, value) {
  try {
    const url = new URL(typeof value === 'string' && value.startsWith('//') ? 'https:' + value : value);
    if (origins[provider]?.includes(url.origin) && !url.username && !url.password) return url.href;
  } catch { /* A result can have no usable reference image. */ }
  return null;
}

async function get(fetcher, url, headers = {}) {
  const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(8_000),
    headers: { 'User-Agent': agent, ...headers } });
  if (!response.ok) throw new Error('Public character source unavailable.');
  return response;
}

async function mal(fetcher, path) {
  return (await (await get(fetcher, path, { Accept: 'application/json' })).json()).data;
}

async function findMal(fetcher, search) {
  const data = await mal(fetcher, urls(jikan, { q: search, limit: '5' }));
  if (!Array.isArray(data)) throw new Error('Invalid character response.');
  return data.filter(row => Number.isSafeInteger(row?.mal_id) && row.mal_id > 0 && label(row.name)).map(row => ({
    provider: 'mal', id: row.mal_id, title: label(row.name), context: label(row.name_kanji),
    aliases: Array.isArray(row.nicknames) ? row.nicknames.map(value => label(value)).filter(Boolean).slice(0, 4) : [],
    url: 'https://myanimelist.net/character/' + row.mal_id, reference: Boolean(imageUrl('mal', row.images?.jpg?.image_url)),
  }));
}

async function fandom(fetcher, community, params) {
  const path = 'https://' + community + '.fandom.com/api.php';
  const result = await (await get(fetcher, urls(path, {
    action: 'query', format: 'json', formatversion: '2', prop: 'pageimages',
    piprop: 'thumbnail', pithumbsize: '420', ...params,
  }), { Accept: 'application/json' })).json();
  if (result.error) throw new Error('Invalid community response.');
  return result.query?.pages ?? [];
}

function fandomCandidate(community, article, { reference = true, title = article } = {}) {
  return { provider: 'fandom', community, id: article, title, context: community, aliases: [],
    url: 'https://' + community + '.fandom.com/wiki/' + encodeURIComponent(article.replaceAll(' ', '_')), reference };
}

async function findCommunity(fetcher, community, query) {
  const pages = await fandom(fetcher, community, { generator: 'search', gsrsearch: query, gsrnamespace: '0', gsrlimit: '4' });
  return pages.filter(row => label(row?.title)).sort((left, right) => left.index - right.index).map(row =>
    fandomCandidate(community, label(row.title), { reference: Boolean(imageUrl('fandom', row.thumbnail?.source)) }));
}

async function discoverCommunities(fetcher, key, phrase, traits) {
  const response = await get(fetcher, urls(brave, { q: phrase + ' site:fandom.com', count: '8', safesearch: 'strict' }),
    { 'X-Subscription-Token': key, Accept: 'application/json' });
  const { web } = await response.json();
  return (web?.results ?? []).flatMap(item => {
    try {
      const url = new URL(item.url);
      const host = /^([a-z0-9][a-z0-9-]{0,49})\.fandom\.com$/.exec(url.hostname);
      if (url.protocol !== 'https:' || url.port || url.username || url.password || !host ||
          !url.pathname.startsWith('/wiki/')) return [];
      const article = label(decodeURIComponent(url.pathname.slice(6)).replaceAll('_', ' '));
      if (!article || /^(?:category|template|file|help|user|talk|special|forum):/i.test(article)) return [];
      // The search engine supplies only a candidate title. Fetch the image via the wiki API.
      const excerpt = label(item.description, 500).replace(/<[^>]*>/g, '').toLowerCase();
      return [{ ...fandomCandidate(host[1], article), evidence: traits.filter(term => excerpt.includes(term)) }];
    } catch {
      return [];
    }
  });
}

export async function findCharacterReferences(value, { mode = 'name', env = {}, fetcher = fetch } = {}) {
  if (typeof value !== 'string' || value.length > 160 || !['name', 'traits'].includes(mode)) {
    throw new DriveError(400, 'Consulta de personagem inválida.');
  }
  const byTraits = mode === 'traits';
  const terms = byTraits ? parseCharacterTraits(value) :
    [...new Set(value.split('|').map(part => label(part, 80)).filter(part => part.length >= 2))];
  if (!terms.length || (!byTraits && terms.length > 3)) {
    throw new DriveError(400, byTraits ? 'A busca precisa de dois a quatro traços reconhecidos.' : 'Use até três nomes separados por |.');
  }
  if (byTraits && !canSearchByTraits(env)) throw new DriveError(503, 'A busca por traços precisa de uma fonte Fandom configurada.');
  const imdbUrl = byTraits ? null : urls('https://www.imdb.com/find/', { q: terms[0], s: 'all' });
  const wikis = configuredWikis(env);
  const search = (searchTerms, includeMal) => {
    const phrase = byTraits ? searchTerms.map(quotes).join(' ') + ' character' : quotes(searchTerms[0]);
    const tasks = wikis.map(community => findCommunity(fetcher, community, phrase));
    if (includeMal) tasks.unshift(...searchTerms.map(name => findMal(fetcher, name)));
    if (env.RHEA_CHARACTER_SEARCH_KEY) tasks.push(discoverCommunities(fetcher, env.RHEA_CHARACTER_SEARCH_KEY, phrase,
      byTraits ? searchTerms : []));
    return Promise.allSettled(tasks);
  };
  const batches = await search(terms, !byTraits);
  if (byTraits && terms.length > 2 && batches.some(batch => batch.status === 'fulfilled') &&
      batches.every(batch => batch.status === 'rejected' || !batch.value.length)) {
    batches.push(...await search(terms.slice(0, 2), false));
  }
  if (byTraits && batches.every(batch => batch.status === 'rejected')) throw new DriveError(503, 'As fontes Fandom estão indisponíveis.');
  const results = new Map();
  for (const batch of batches) if (batch.status === 'fulfilled') {
    for (const candidate of batch.value) {
      const key = [candidate.provider, candidate.community, candidate.id].join(':');
      const previous = results.get(key);
      if (!previous?.reference) results.set(key, candidate);
      else if (candidate.evidence?.length) results.set(key, { ...previous, evidence: candidate.evidence });
    }
  }
  return { matches: [...results.values()].slice(0, 16), imdbUrl, partial: batches.some(batch => batch.status === 'rejected') };
}

export async function loadCharacterReference(provider, id, { community, env = {}, fetcher = fetch } = {}) {
  const validMal = provider === 'mal' && typeof id === 'string' && /^[1-9]\d{0,9}$/.test(id);
  const validFandom = provider === 'fandom' && typeof community === 'string' && wikiKey.test(community) &&
    (env.RHEA_CHARACTER_SEARCH_KEY || configuredWikis(env).includes(community)) && typeof id === 'string' &&
    label(id) === id && id.length > 0 && !id.includes('|');
  if (!validMal && !validFandom) throw new DriveError(400, 'Referência inválida.');
  try {
    let image;
    if (validMal) {
      const character = await mal(fetcher, jikan + '/' + id);
      if (character?.mal_id === Number(id)) image = character.images?.jpg?.image_url;
    } else {
      const pages = await fandom(fetcher, community, { titles: id });
      image = pages.find(page => !page.missing && !page.invalid)?.thumbnail?.source;
    }
    const url = imageUrl(provider, image);
    if (url) {
      const result = serveRaster(await get(fetcher, url, { Accept: 'image/*' }), 2 * 1024 ** 2);
      if (result) return result;
    }
  } catch { /* Public references can disappear between search and selection. */ }
  throw new DriveError(404, 'A fonte não disponibilizou uma imagem para comparar.');
}
