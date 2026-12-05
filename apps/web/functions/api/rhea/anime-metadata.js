import { boundedTelegramJson } from '../../../src/rhea/library/telegram-contract.mjs';
import { validAniListId, validMalClientId } from '../../../src/rhea/library/anime-lookup.mjs';
import { validMalCover } from '../../../src/rhea/library/catalog-caption-contract.mjs';
import { fetchAiringSchedule } from '../../../src/rhea/library/airing-schedule.mjs';

const mediaFields = `id title { romaji english native } startDate { year }
  episodes duration format genres studios(isMain: true) { nodes { name } }
  coverImage { large }`;
const query = `query ($title: String!) {
  Page(page: 1, perPage: 6) {
    media(type: ANIME, search: $title, isAdult: false) {
      ${mediaFields}
    }
  }
}`;
const byIdQuery = `query ($id: Int!) { Media(id: $id, type: ANIME) { isAdult ${mediaFields} } }`;

const text = value => typeof value === 'string' ? value.trim().slice(0, 160) : '';
const number = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
const formats = new Set(['TV', 'TV_SHORT', 'MOVIE', 'SPECIAL', 'OVA', 'ONA', 'MUSIC']);
const names = values => Array.isArray(values) ? [...new Set(values.map(text).filter(Boolean))].slice(0, 12) : [];
const date = value => typeof value === 'string' && /^\d{4}(?:-\d{2}){0,2}$/.test(value) ? value : undefined;
const malFormats = { tv: 'TV', movie: 'MOVIE', special: 'SPECIAL', ova: 'OVA', ona: 'ONA', music: 'MUSIC',
  tv_special: 'SPECIAL' };

function candidate(entry) {
  const id = number(entry?.id);
  const titles = [entry?.title?.romaji, entry?.title?.english, entry?.title?.native].map(text).filter(Boolean);
  if (!id || !titles.length) return null;
  const cover = entry.coverImage?.large;
  return { id, titles: [...new Set(titles)], url: 'https://anilist.co/anime/' + id,
    cover: typeof cover === 'string' && cover.length <= 512 &&
      /^https:\/\/s4\.anilist\.co\/file\/anilistcdn\/media\/anime\/cover\/large\/[\w.-]+\.(?:png|jpe?g|webp)$/i.test(cover) ? cover : undefined,
    format: formats.has(entry.format) ? entry.format : undefined, year: number(entry.startDate?.year),
    episodes: number(entry.episodes), duration: number(entry.duration), genres: names(entry.genres),
    studios: Array.isArray(entry.studios?.nodes) ? names(entry.studios.nodes.map(studio => studio?.name)) : [] };
}

function malCandidate(entry) {
  const node = entry?.node;
  const id = number(node?.id);
  const synonyms = Array.isArray(node?.alternative_titles?.synonyms) ? node.alternative_titles.synonyms.slice(0, 4) : [];
  const titles = [node?.title, node?.alternative_titles?.en, node?.alternative_titles?.ja, ...synonyms].map(text).filter(Boolean);
  if (!id || !titles.length) return null;
  const cover = [node.main_picture?.large, node.main_picture?.medium].find(validMalCover);
  const startDate = date(node.start_date);
  const endDate = date(node.end_date);
  const score = typeof node.mean === 'number' && node.mean > 0 && node.mean <= 10 ? node.mean : undefined;
  const seasons = { winter: 'Inverno', spring: 'Primavera', summer: 'Verão', fall: 'Outono' };
  const season = Object.hasOwn(seasons, node.start_season?.season) ? seasons[node.start_season.season] : undefined;
  const days = { monday: 'Segunda-feira', tuesday: 'Terça-feira', wednesday: 'Quarta-feira', thursday: 'Quinta-feira',
    friday: 'Sexta-feira', saturday: 'Sábado', sunday: 'Domingo' };
  const day = Object.hasOwn(days, node.broadcast?.day_of_the_week) ? days[node.broadcast.day_of_the_week] : undefined;
  const time = typeof node.broadcast?.start_time === 'string' &&
    /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u.test(node.broadcast.start_time) ? node.broadcast.start_time : undefined;
  const details = { startDate, endDate, score, status: text(node.status) || undefined,
    rank: number(node.rank), popularity: number(node.popularity), scoringUsers: number(node.num_scoring_users),
    members: number(node.num_list_users), broadcast: day && (time ? day + ' às ' + time + ' (Japão)' : day),
    startSeason: season && number(node.start_season?.year) ? season + ' ' + node.start_season.year : undefined,
    source: text(node.source) || undefined, rating: text(node.rating) || undefined };
  const synopsis = typeof node.synopsis === 'string' ? node.synopsis.trim().slice(0, 1600) : '';
  const relations = Array.isArray(node.related_anime) ? node.related_anime.slice(0, 100).flatMap(item => {
    const id = number(item?.node?.id);
    const type = item?.relation_type;
    return id && ['prequel', 'sequel', 'side_story', 'spin_off', 'parent_story', 'full_story', 'alternative_setting',
      'alternative_version', 'summary', 'other', 'character', 'adaptation'].includes(type) ? [{ id, type }] : [];
  }) : undefined;
  return { id, titles: [...new Set(titles)], url: 'https://myanimelist.net/anime/' + id, provider: 'mal',
    cover,
    format: Object.hasOwn(malFormats, node.media_type) ? malFormats[node.media_type] : undefined,
    year: typeof node.start_date === 'string' && /^[0-9]{4}(?:-|$)/.test(node.start_date) ?
      number(Number(node.start_date.slice(0, 4))) : undefined,
    episodes: number(node.num_episodes), duration: number(Math.round(node.average_episode_duration / 60)),
    genres: names(Array.isArray(node.genres) ? node.genres.map(item => item?.name) : []),
    studios: names(Array.isArray(node.studios) ? node.studios.map(item => item?.name) : []),
    ...Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined)), ...(synopsis && { synopsis }),
    ...(relations && { relations }) };
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    ...(body.retryAfter ? { 'Retry-After': String(body.retryAfter) } : {}) } });
}

// MyAnimeList refuses very long search terms; the full title is still used to choose the entry locally.
const malQuery = title => title.length <= 64 ? title : (title.slice(0, 65).replace(/\s+\S*$/u, '') || title.slice(0, 64));
const malSearch = (rawTitle, limit = '6', fields = 'id,title,alternative_titles,start_date,num_episodes,average_episode_duration,media_type,genres,studios,main_picture,end_date,status,mean,source,rating,synopsis,rank,popularity,num_scoring_users,num_list_users,start_season,broadcast') => {
  const url = new URL('https://api.myanimelist.net/v2/anime');
  url.search = new URLSearchParams({ q: malQuery(rawTitle), limit, nsfw: 'false', fields });
  return url.href;
};
const malEntry = id => {
  const url = new URL('https://api.myanimelist.net/v2/anime/' + id);
  url.search = new URLSearchParams({ nsfw: 'false', fields: new URL(malSearch('x')).searchParams.get('fields') + ',related_anime' });
  return url.href;
};
const malRequest = clientId => ({ headers: { 'X-MAL-Client-ID': clientId, Accept: 'application/json' } });

// Presence of the binding is not proof that MyAnimeList accepts it. One real, minimal lookup tells "working" from
// "refused"; a definitive answer is kept for ten minutes per isolate. Only the outcome is returned or logged.
let probe;
const probeTtl = 10 * 60_000;
async function malStatus(clientId, fetcher, now = Date.now()) {
  if (probe?.clientId === clientId && now - probe.at < probeTtl) return probe.state;
  let state = 'unavailable';
  try {
    const response = await fetcher(malSearch('Cowboy Bebop', '1', 'id'), { ...malRequest(clientId), redirect: 'manual',
      signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    state = response.ok ? 'working' : response.status === 401 || response.status === 403 ? 'refused' :
      response.status === 429 ? 'rate_limited' : 'unavailable';
  } catch { /* Network failures leave the state undecided. */ }
  if (state === 'working' || state === 'refused') probe = { clientId, state, at: now };
  else console.warn('[rhea-anime-metadata] probe_failed', { provider: 'mal', state });
  return state;
}

export async function animeMetadata({ request, data, env }, fetcher = fetch) {
  const origin = new URL(request.url).origin;
  if (!data.cloudflareAccess?.JWT?.payload?.sub) return json({ state: 'access_required' }, 401);
  const binding = env?.RHEA_MAL_CLIENT_ID;
  const configured = typeof binding === 'string' && validMalClientId(binding.trim()) ? binding.trim() : undefined;
  if (request.method === 'GET') {
    return json({ malConfigured: Boolean(configured), mal: configured ? await malStatus(configured, fetcher) : 'missing' });
  }
  const suppliedOrigin = request.headers.get('Origin');
  // The workspace uses no-referrer, which can suppress Origin even for same-origin POSTs.
  const sameOrigin = suppliedOrigin === origin ||
    ((!suppliedOrigin || suppliedOrigin === 'null') && request.headers.get('Sec-Fetch-Site') === 'same-origin');
  if (request.method !== 'POST' || !sameOrigin) return json({ state: 'not_allowed' }, 403);
  if (!/^application\/json(?:[; ]|$)/i.test(request.headers.get('Content-Type') ?? '')) return json({ state: 'invalid_title' }, 400);
  let title;
  let aniListId;
  let malId;
  let provider = 'anilist';
  let sessionClientId;
  try {
    const input = await boundedTelegramJson(request, 1024);
    const keys = Object.keys(input ?? {});
    if (keys.length === 1 && Object.hasOwn(input, 'airing')) {
      const request = input.airing;
      if (!request || Object.keys(request).length !== 2 || !['mal', 'anilist'].includes(request.provider) || !validAniListId(request.id)) {
        return json({ state: 'invalid_title' }, 400);
      }
      try {
        const schedule = await fetchAiringSchedule(request, { fetcher, readJson: response => boundedTelegramJson(response, 65536) });
        return json({ state: 'airing_schedule', schedule });
      } catch { return json({ state: 'provider_unavailable' }, 503); }
    }
    if (keys.length === 1 && validAniListId(input?.aniListId)) aniListId = input.aniListId;
    // A MyAnimeList id read from a second source (InfoAnime) is fetched directly.
    else if (keys.length === 1 && validAniListId(input?.malId)) {
      malId = input.malId;
      provider = 'mal';
    }
    else if (typeof input?.title === 'string' && keys.every(key => ['title', 'provider', 'malClientId'].includes(key)) &&
        (!Object.hasOwn(input, 'malClientId') || (input.provider === 'mal' && validMalClientId(input.malClientId))) &&
        (input.provider === undefined || ['anilist', 'mal'].includes(input.provider))) {
      title = input.title.trim().normalize('NFC');
      provider = input.provider ?? provider;
      sessionClientId = input.malClientId;
    }
  } catch { /* Reject unreadable or oversized input. */ }
  if (!aniListId && !malId && (!title || title.length < 2 || title.length > 120 || /[\p{Cc}]/u.test(title))) {
    return json({ state: 'invalid_title' }, 400);
  }
  const useMal = provider === 'mal';
  let endpoint = 'https://graphql.anilist.co';
  let options = { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(aniListId ? { query: byIdQuery, variables: { id: aniListId } } : { query, variables: { title } }) };
  if (useMal) {
    const clientId = configured ?? sessionClientId;
    if (!clientId) return json({ state: 'provider_unconfigured' }, 503);
    endpoint = malId ? malEntry(malId) : malSearch(title);
    options = malRequest(clientId);
  }
  // Fixed categories only: no title, upstream body, header or session value reaches the log.
  const failed = (stage, state, status, extra = {}) => {
    console.warn('[rhea-anime-metadata] lookup_failed', { provider, stage, ...extra });
    return json({ state }, status);
  };
  let response;
  try {
    // Cloudflare Workers reject redirect: 'error' before any network I/O, so redirects are refused manually.
    response = await fetcher(endpoint, { ...options, redirect: 'manual', signal: AbortSignal.timeout(6000) });
    // The server credential stays first. If MyAnimeList refuses it and the operator supplied a session ID, that ID
    // is tried once for this request only; the binding is never replaced from the browser.
    if (useMal && response.status === 401 && configured && sessionClientId && sessionClientId !== configured) {
      await response.body?.cancel();
      probe = { clientId: configured, state: 'refused', at: Date.now() };
      response = await fetcher(endpoint, { ...malRequest(sessionClientId), redirect: 'manual', signal: AbortSignal.timeout(6000) });
    }
  } catch (error) {
    return error?.name === 'TimeoutError' || error?.name === 'AbortError' ?
      failed('timeout', 'provider_timeout', 504) : failed('transport', 'provider_unreachable', 503);
  }
  try {
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('Retry-After'));
      console.warn('[rhea-anime-metadata] lookup_failed', { provider, stage: 'rate_limit', status: 429 });
      return json({ state: 'rate_limited',
        ...(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 3600 ? { retryAfter } : {}) }, 429);
    }
    if (useMal && response.status === 401) {
      return failed('refused', 'credential_refused', 503, { status: 401 });
    }
    if (response.status === 403) {
      return failed('refused', 'provider_refused', 503,
        { status: response.status, html: /text\/html/i.test(response.headers.get('Content-Type') ?? '') });
    }
    if (response.status >= 300 && response.status < 400) return failed('redirect', 'provider_unavailable', 503, { status: response.status });
    if (response.status >= 500) return failed('upstream_status', 'provider_unavailable', 503, { status: response.status });
    if ((aniListId || malId) && response.status === 404) return json({ state: 'candidates', candidates: [] });
    if (!response.ok) return failed('upstream_status', 'provider_error', 502, { status: response.status });
    if (!/^application\/json(?:[; ]|$)/i.test(response.headers.get('Content-Type') ?? '')) {
      return failed('content_type', 'provider_error', 502, { status: response.status });
    }
    const payload = await boundedTelegramJson(response, 65_536);
    if (aniListId && payload?.errors?.length && payload.errors.every(error => error?.status === 404)) {
      return json({ state: 'candidates', candidates: [] });
    }
    if (aniListId && payload?.data?.Media && payload.data.Media.id !== aniListId) return failed('shape', 'provider_error', 502);
    const entries = malId ? (payload?.id === malId ? [{ node: payload }] : undefined) : useMal ? payload?.data : aniListId ?
      (Object.hasOwn(payload?.data ?? {}, 'Media') ? [payload.data.Media].filter(entry => !entry?.isAdult) : undefined) :
      payload?.data?.Page?.media;
    if (payload?.errors?.length) return failed('graphql_errors', 'provider_error', 502, { status: response.status });
    if (!Array.isArray(entries) || entries.length > 6) return failed('shape', 'provider_error', 502, { status: response.status });
    return json({ state: 'candidates', candidates: entries.map(useMal ? malCandidate : candidate).filter(Boolean) });
  } catch {
    return failed('body', 'provider_unavailable', 503);
  }
}

export function onRequest(context) {
  return animeMetadata(context);
}
