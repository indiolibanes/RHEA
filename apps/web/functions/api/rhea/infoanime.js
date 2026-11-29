// Read-only bridge to InfoAnime (infoanime.com.br), the Brazilian index of works and fansub groups. It is a second,
// independent source: it confirms that the MyAnimeList entry chosen for a work is the one InfoAnime links to and
// that the release's fansub worked on it. Only fixed public pages are read; nothing is written or logged.
const origin = 'https://infoanime.com.br';
const pageLimit = 1024 * 1024;
const listLimit = 8 * 1024 * 1024;
const listTtl = 24 * 60 * 60;

const json = (body, status = 200) => Response.json(body, { status,
  headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export const htmlText = value => value.replace(/<[^>]*>/gu, ' ')
  .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/giu, (all, code) => {
    if (code[0] === '#') {
      const point = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isInteger(point) && point > 31 && point <= 0x10ffff ? String.fromCodePoint(point) : ' ';
    }
    return entities[code.toLowerCase()] ?? all;
  }).replace(/\s+/gu, ' ').trim();
export const compact = value => String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/['’`´]/gu, '').replace(/[^\p{L}\p{N}]+/gu, '');

const workLink = /<a\b[^>]*\bhref="(?:https?:\/\/(?:www\.)?infoanime\.com\.br)?\/?dados\?obra=(\d{1,7})"[^>]*>([\s\S]{1,400}?)<\/a>/giu;
const fansubLink = /<a\b[^>]*\bhref="(?:https?:\/\/(?:www\.)?infoanime\.com\.br)?\/?fansub\?(?:fansub=([^"&#]{1,160})|sub=(\d{1,7}))"[^>]*>([\s\S]{1,300}?)<\/a>/giu;

export function parseWorkList(html) {
  const works = new Map();
  for (const [, id, label] of html.matchAll(workLink)) {
    const title = htmlText(label);
    if (title && title.length <= 200 && !works.has(Number(id))) works.set(Number(id), title);
  }
  return [...works].map(([id, title]) => ({ id, title }));
}

export function parseFansubs(html) {
  const names = new Set();
  for (const [, param, , label] of html.matchAll(fansubLink)) {
    let name = htmlText(label);
    if (!name && param) {
      try { name = decodeURIComponent(param.replace(/\+/gu, ' ')); } catch { name = ''; }
    }
    if (name && name.length <= 80) names.add(name);
  }
  return [...names];
}

export function parseWork(html, id) {
  const title = htmlText(/<title>([\s\S]{1,300}?)<\/title>/iu.exec(html)?.[1] ?? '').replace(/\s*[-–|]\s*Info\s*Anime\s*$/iu, '');
  const others = htmlText(/Outros\s+T[íi]tulos\s*:?\s*([\s\S]{1,800}?)(?:<\/(?:p|div|li|td|span)>|<br)/iu.exec(html)?.[1] ?? '')
    .split(/\s*[,;\/|]\s*/u).filter(value => value && value.length <= 200).slice(0, 12);
  const malIds = [...new Set([...html.matchAll(/myanimelist\.net\/anime\/(\d{1,9})/giu)].map(match => Number(match[1])))];
  const format = htmlText(/Formato\s*:?\s*([\s\S]{1,80}?)(?:<\/(?:p|div|li|td|span)>|<br)/iu.exec(html)?.[1] ?? '').slice(0, 40);
  return { id, title: title.slice(0, 200), titles: others, ...(malIds.length === 1 && { malId: malIds[0] }),
    ...(format && { format }), fansubs: parseFansubs(html).slice(0, 60) };
}

async function readPage(path, fetcher, limit) {
  const response = await fetcher(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { Accept: 'text/html', 'User-Agent': 'RHEA catalog check (private, read-only)' } });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Object.assign(new Error('upstream'), { status: response.status });
  }
  const charset = /charset=([\w-]+)/iu.exec(response.headers.get('Content-Type') ?? '')?.[1] ?? 'utf-8';
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('too large');
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  return new TextDecoder(/^(?:iso-8859-1|latin1|windows-1252)$/iu.test(charset) ? 'windows-1252' : 'utf-8').decode(bytes);
}

// The whole-site lists change slowly; the edge cache keeps one copy a day so a letter costs one upstream read.
async function cachedList(path, parse, fetcher, cache) {
  const key = new Request(origin + path);
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) return hit.json();
  const value = parse(await readPage(path, fetcher, listLimit));
  await cache?.put(key, Response.json(value, { headers: { 'Cache-Control': 'public, max-age=' + listTtl } })).catch(() => {});
  return value;
}

export async function infoAnime({ request, data }, fetcher = fetch, cache = globalThis.caches?.default) {
  if (!data.cloudflareAccess?.JWT?.payload?.sub) return json({ state: 'access_required' }, 401);
  const url = new URL(request.url);
  const supplied = request.headers.get('Origin');
  const sameOrigin = !supplied || supplied === 'null' ? request.headers.get('Sec-Fetch-Site') !== 'cross-site' : supplied === url.origin;
  if (request.method !== 'GET' || !sameOrigin) return json({ state: 'not_allowed' }, 403);
  const op = url.searchParams.get('op');
  try {
    if (op === 'search') {
      const title = url.searchParams.get('title') ?? '';
      const wanted = compact(title);
      if (wanted.length < 2 || title.length > 160 || [...url.searchParams.keys()].length !== 2) return json({ state: 'invalid_request' }, 400);
      const works = await cachedList('/listageral?t=a', parseWorkList, fetcher, cache);
      const exact = works.filter(work => compact(work.title) === wanted);
      const prefix = exact.length ? [] : works.filter(work => compact(work.title).startsWith(wanted));
      return json({ state: 'works', works: [...exact, ...prefix].slice(0, 8) });
    }
    if (op === 'work') {
      const id = Number(url.searchParams.get('id'));
      if (!Number.isInteger(id) || id < 1 || id > 9_999_999 || [...url.searchParams.keys()].length !== 2) return json({ state: 'invalid_request' }, 400);
      return json({ state: 'work', work: parseWork(await readPage('/dados?obra=' + id, fetcher, pageLimit), id) });
    }
    if (op === 'fansubs') {
      if ([...url.searchParams.keys()].length !== 1) return json({ state: 'invalid_request' }, 400);
      const fansubs = await cachedList('/listafansubs', parseFansubs, fetcher, cache);
      return json({ state: 'fansubs', fansubs: fansubs.slice(0, 5000) });
    }
    return json({ state: 'invalid_request' }, 400);
  } catch (error) {
    // Outcome category only: no title, page or fansub reaches the log.
    console.warn('[rhea-infoanime] read_failed', { op, status: error?.status ?? 0, timeout: error?.name === 'TimeoutError' });
    return json({ state: 'unavailable' }, 503);
  }
}

export function onRequest(context) {
  return infoAnime(context);
}
