import { PixivPause, parseAuthors, parseWorkTags, pixivId } from './pixiv.mjs';

const limit = 2 * 1024 ** 2;

async function boundedText(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new PixivPause('O Pixiv respondeu sem conteúdo.');
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new PixivPause('O Pixiv retornou metadados grandes demais.');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
}

function retryAfter(header, now) {
  const seconds = Number(String(header ?? '').trim());
  if (Number.isFinite(seconds) && seconds > 0) return now + Math.min(seconds, 86_400) * 1000;
  const date = Date.parse(header ?? '');
  return Number.isFinite(date) ? Math.max(date, now + 1000) : now + 60_000;
}

// One public lookup, by artwork id only. No cookies, no account, no redirects. The page spaces calls at least a second apart.
export async function lookupAuthors(work, wanted = [], fetcher = fetch, now = Date.now()) {
  if (!pixivId.test(work ?? '')) throw new PixivPause('ID de obra inválido.');
  const response = await fetcher('https://www.pixiv.net/ajax/illust/' + work, {
    redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(15_000),
    headers: { Accept: 'application/json', Referer: 'https://www.pixiv.net/artworks/' + work, 'User-Agent': 'RHEA-Drive-Browser/1.0' },
  });
  if (response.status === 404 || response.status === 410) return { authors: [], gone: true };
  if (response.status === 429 || response.status === 503) {
    throw new PixivPause('O Pixiv pediu uma pausa (HTTP ' + response.status + ').', retryAfter(response.headers.get('Retry-After'), now));
  }
  if (response.status !== 200) throw new PixivPause('A consulta ao Pixiv foi pausada (HTTP ' + response.status + ').');
  let payload;
  try { payload = JSON.parse(await boundedText(response)); }
  catch (error) { throw error instanceof PixivPause ? error : new PixivPause('O Pixiv retornou um formato inesperado.'); }
  const found = parseAuthors(payload, work, new Set(wanted.filter(id => pixivId.test(id))));
  return { authors: [...found].map(([id, author]) => ({ work: id, artist: author.id, name: author.name })), gone: found.size === 0,
    tags: parseWorkTags(payload) };
}
