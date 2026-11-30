import { DriveError } from './drive-files.mjs';
import { serveRaster } from './image-catalog-drive.mjs';

const mediawiki = 'https://en.wikipedia.org/w/api.php';
const anilist = 'https://graphql.anilist.co';
const agent = 'RHEA/1.0 (https://github.com/indiolibanes/RHEA)';
const origins = {
  anilist: ['https://s4.anilist.co', 'https://s3.anilist.co'],
  wikipedia: ['https://upload.wikimedia.org'],
};
const positiveId = id => Number.isSafeInteger(id) && id > 0 && id <= 2_147_483_647;
const label = (value, limit = 160) => typeof value === 'string' ?
  value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, limit) : '';

function imageUrl(provider, value) {
  try {
    const url = new URL(typeof value === 'string' && value.startsWith('//') ? 'https:' + value : value);
    if (origins[provider]?.includes(url.origin) && !url.username && !url.password) return url.href;
  } catch { /* A result can have no usable reference image. */ }
  return null;
}

async function get(fetcher, url, options = {}) {
  const response = await fetcher(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(8_000),
    headers: { 'User-Agent': agent, ...options.headers } });
  if (!response.ok) throw new Error('Public character source unavailable.');
  return response;
}

async function anime(fetcher, query, variables) {
  const response = await get(fetcher, anilist, { method: 'POST', headers: {
    Accept: 'application/json', 'Content-Type': 'application/json',
  }, body: JSON.stringify({ query, variables }) });
  const { data, errors } = await response.json();
  if (errors?.length || !data) throw new Error('Invalid character response.');
  return data;
}

const wiki = async (fetcher, params) => (await get(fetcher, mediawiki + '?' + new URLSearchParams({
  action: 'query', format: 'json', formatversion: '2', prop: 'pageimages|description',
  piprop: 'thumbnail', pilicense: 'free', pithumbsize: '420', ...params,
}))).json();

async function findAnime(fetcher, search) {
  const data = await anime(fetcher, `query($search:String!){Page(perPage:4){characters(search:$search){
    id name{full alternative} image{large medium} media(perPage:1){nodes{title{romaji}}}
  }}}`, { search });
  return (data.Page?.characters ?? []).filter(row => positiveId(row?.id) && label(row.name?.full)).map(row => ({
    provider: 'anilist', id: row.id, title: label(row.name.full), context: label(row.media?.nodes?.[0]?.title?.romaji),
    aliases: Array.isArray(row.name.alternative) ? row.name.alternative.map(value => label(value)).filter(Boolean).slice(0, 4) : [],
    url: 'https://anilist.co/character/' + row.id, reference: Boolean(imageUrl('anilist', row.image?.large ?? row.image?.medium)),
  }));
}

async function findWiki(fetcher, search) {
  // Quoting uses MediaWiki's literal phrase search instead of its advanced query syntax.
  const q = '"' + search.replace(/["\\]/g, ' ') + '"';
  const { query, error } = await wiki(fetcher, { generator: 'search', gsrsearch: q, gsrnamespace: '0', gsrlimit: '4' });
  if (error) throw new Error('Invalid encyclopedia response.');
  return (query?.pages ?? []).filter(row => positiveId(row?.pageid) && label(row.title)).map(row => ({
    provider: 'wikipedia', id: row.pageid, title: label(row.title), context: label(row.description), aliases: [],
    url: 'https://en.wikipedia.org/?curid=' + row.pageid, reference: Boolean(imageUrl('wikipedia', row.thumbnail?.source)),
  }));
}

export async function findCharacterReferences(value, fetcher = fetch) {
  if (typeof value !== 'string' || value.length > 160) throw new DriveError(400, 'Informe o nome de um personagem.');
  const variants = [...new Set(value.split('|').map(part => label(part, 80)).filter(part => part.length >= 2))];
  if (!variants.length || variants.length > 3) throw new DriveError(400, 'Use até três nomes separados por |.');
  const batches = await Promise.allSettled(variants.flatMap(name => [findAnime(fetcher, name), findWiki(fetcher, name)]));
  if (batches.every(batch => batch.status === 'rejected')) throw new DriveError(503, 'As fontes públicas estão indisponíveis.');
  const results = new Map();
  for (const batch of batches) if (batch.status === 'fulfilled') {
    for (const candidate of batch.value) results.set(candidate.provider + ':' + candidate.id, candidate);
  }
  return { matches: [...results.values()].slice(0, 16), partial: batches.some(batch => batch.status === 'rejected') };
}

export async function loadCharacterReference(provider, id, fetcher = fetch) {
  const numeric = Number(id);
  if (!Object.hasOwn(origins, provider) || typeof id !== 'string' || !/^\d+$/.test(id) || !positiveId(numeric)) {
    throw new DriveError(400, 'Referência inválida.');
  }
  try {
    let image;
    if (provider === 'anilist') {
      const { Character: character } = await anime(fetcher, 'query($id:Int!){Character(id:$id){id image{large medium}}}', { id: numeric });
      if (character?.id === numeric) image = character.image?.large ?? character.image?.medium;
    } else {
      const { query } = await wiki(fetcher, { pageids: id });
      image = query?.pages?.find(row => row.pageid === numeric)?.thumbnail?.source;
    }
    const url = imageUrl(provider, image);
    if (url) {
      const response = serveRaster(await get(fetcher, url, { headers: { Accept: 'image/*' } }), 2 * 1024 ** 2);
      if (response) return response;
    }
  } catch { /* Public references can disappear between search and selection. */ }
  throw new DriveError(404, 'A fonte não disponibilizou uma imagem para comparar.');
}
