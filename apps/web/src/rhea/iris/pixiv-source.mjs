import { artworkLink, artistLink, parseWorkTags, pixivId } from '../pixiv.mjs';
import { artistCredits, contentMetadata, visibleContent } from './content.mjs';
import { maxItems } from './limits.mjs';
import { IrisError, webUrl } from './public-network.mjs';

const origin = 'https://www.pixiv.net';
const hosts = new Set(['www.pixiv.net', 'pixiv.net']);
const worksPerScan = 5;
const searchPageSize = 60;

export function pixivSource(url) {
  if (url.hostname === 'i.pximg.net') {
    const id = /\/([1-9]\d{0,19})_p\d+\.[a-z]+$/i.exec(url.pathname)?.[1];
    return id && pixivOriginal(url.href, id) ? { work: id, original: url.href } : null;
  }
  if (!hosts.has(url.hostname)) return null;
  const path = url.pathname.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/i, '');
  const work = /^\/artworks\/(\d+)\/?$/.exec(path)?.[1] ??
    (path === '/member_illust.php' ? url.searchParams.get('illust_id') : null);
  if (pixivId.test(work ?? '')) return { work };
  const user = /^\/users\/(\d+)(?:\/(?:artworks|illustrations|manga))?\/?$/.exec(path)?.[1] ??
    (path === '/member.php' ? url.searchParams.get('id') : null);
  if (pixivId.test(user ?? '')) return { user };
  const search = /^\/tags\/([^/]+)\/(artworks|illustrations|manga)\/?$/.exec(path);
  try {
    const tag = search && decodeURIComponent(search[1]);
    return tag && tag.length <= 120 ? { tag, section: search[2] } : null;
  } catch { return null; }
}

export function pixivOriginal(value, work) {
  const url = webUrl(value);
  if (url?.origin !== 'https://i.pximg.net' || !pixivId.test(work ?? '') || url.search) return null;
  const path = /^\/img-original\/img\/(?:\d+\/){6}([1-9]\d{0,19})_p\d+\.(?:avif|gif|jpe?g|png|webp)$/i.exec(url.pathname);
  return path?.[1] === work ? url : null;
}

function body(payload) {
  if (payload?.error === true) throw new IrisError(404, 'O Pixiv não disponibilizou esta obra ou perfil.');
  if (payload?.error !== false || !payload.body || typeof payload.body !== 'object') {
    throw new IrisError(502, 'O Pixiv respondeu com metadados inválidos.');
  }
  return payload.body;
}

function workItems(record, work, filters) {
  const id = String(record.userId ?? '');
  if (String(record.id ?? record.illustId) !== work || !pixivId.test(id) || typeof record.userName !== 'string' || !record.userName.trim()) {
    throw new IrisError(502, 'O Pixiv respondeu sem autoria verificável.');
  }
  const rating = Number.isInteger(record.xRestrict) ? ['general', 'R18', 'R18G'][record.xRestrict] : null;
  const content = contentMetadata({
    rating, ai: record.aiType === 2 ? true : record.aiType === 1 ? false : null,
    tags: parseWorkTags({ body: record }).flatMap(({ tag, en }) => en ? [tag, en] : [tag]),
  });
  if (!visibleContent(content, filters)) return null;
  const artists = artistCredits({ name: record.userName, id });
  return {
    platform: 'pixiv', page: artworkLink(work), title: typeof record.title === 'string' ? record.title.slice(0, 180) : null,
    source: null, artists, credit: artists[0].name, size: null, preview: null, ...content,
  };
}

const byNewest = (a, b) => b.length - a.length || b.localeCompare(a);

export async function scanPixiv(source, cursor, filters, read) {
  let ids = source.work ? [source.work] : [];
  let nextBatch = null;
  let label = 'Pixiv';
  const batch = cursor?.batch ?? 1;
  if (source.user) {
    const profile = body(await read('/ajax/user/' + source.user + '/profile/all', artistLink(source.user)));
    ids = [...new Set([...Object.keys(profile.illusts ?? {}), ...Object.keys(profile.manga ?? {})])]
      .filter(id => pixivId.test(id)).sort(byNewest);
    label += ' · ' + source.user;
  }
  if (source.tag) {
    const tag = encodeURIComponent(source.tag);
    const section = source.section;
    const types = { artworks: 'all', illustrations: 'illust_and_ugoira', manga: 'manga' };
    const groups = { artworks: 'illustManga', illustrations: 'illust', manga: 'manga' };
    const params = new URLSearchParams({ word: source.tag, type: types[section], order: 'date_d',
      mode: 'all', s_mode: 's_tag_full', p: String(batch) });
    const query = body(await read('/ajax/search/' + section + '/' + tag + '?' + params, origin + '/tags/' + tag + '/' + section));
    const results = query[groups[section]];
    if (!Array.isArray(results?.data)) throw new IrisError(502, 'O Pixiv retornou uma busca inválida.');
    ids = [...new Set(results.data.map(entry => String(entry?.id ?? '')).filter(id => pixivId.test(id)))];
    const lastPage = results.lastPage ?? Math.ceil(results.total / searchPageSize);
    if (results.data.length && Number.isSafeInteger(lastPage) && batch < lastPage) nextBatch = batch + 1;
    label += ' · ' + source.tag;
  }
  const resumed = cursor?.work ? ids.indexOf(cursor.work) : 0;
  if (resumed < 0) throw new IrisError(409, 'A lista de obras do Pixiv mudou. Analise o endereço novamente.');
  const items = [];
  let skipped = 0;
  let filtered = 0;
  let nextState = nextBatch ? { batch: nextBatch } : null;
  for (const [index, work] of ids.slice(resumed).entries()) {
    if (index >= worksPerScan || items.length === maxItems) {
      nextState = { work, batch };
      break;
    }
    const page = artworkLink(work);
    let record;
    try { record = body(await read('/ajax/illust/' + work, page)); }
    catch (error) {
      if (source.work || ![403, 404].includes(error.status)) throw error;
      skipped++;
      continue;
    }
    const metadata = workItems(record, work, filters);
    if (!metadata) {
      filtered += !source.original && Number.isSafeInteger(record.pageCount) && record.pageCount > 0 ? record.pageCount : 1;
      continue;
    }
    if (source.work || source.user) label = 'Pixiv · ' + metadata.credit;
    // Ugoira uses a separate archive/animation format; ordinary pages come from the original image endpoints.
    if (record.illustType === 2) { skipped++; continue; }
    let pages = [{ urls: record.urls }];
    if (record.pageCount > 1) {
      try { pages = body(await read('/ajax/illust/' + work + '/pages', page)); }
      catch (error) {
        if (source.work || ![403, 404].includes(error.status)) throw error;
        skipped++;
        continue;
      }
      if (!Array.isArray(pages)) throw new IrisError(502, 'O Pixiv retornou uma lista de imagens inválida.');
    }
    const offset = cursor?.work === work ? cursor.offset ?? 0 : 0;
    for (const [i, entry] of pages.slice(offset).entries()) {
      if (items.length === maxItems) {
        nextState = { work, batch, offset: offset + i };
        return { label, items, skipped, filtered, cursor: nextState };
      }
      const file = pixivOriginal(entry?.urls?.original, work);
      if (!file) { skipped++; continue; }
      if (source.original && file.href !== source.original) continue;
      const name = file.pathname.split('/').at(-1);
      const width = entry.width ?? record.width;
      const height = entry.height ?? record.height;
      items.push({ ...metadata, mediaKey: 'pixiv:' + name.replace(/\.[a-z]+$/i, ''), file: file.href, name,
        width: Number.isSafeInteger(width) && width > 0 ? width : null,
        height: Number.isSafeInteger(height) && height > 0 ? height : null });
    }
  }
  return { label, items, skipped, filtered, cursor: nextState };
}
