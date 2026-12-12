import { maxFileBytes, maxItems, readBytes } from './limits.mjs';
import { IrisError, publicNetwork, webUrl } from './public-network.mjs';
import { discoverPublic, pageEvidence } from './discovery.mjs';
import { danbooruTitle, identifyOnline, otherNames, tagList } from './identify.mjs';
import { artistCredits, contentMetadata, imageContent, mergeContent, visibleContent } from './content.mjs';
import { pixivOriginal, pixivSource, scanPixiv } from './pixiv-source.mjs';
import { pixivId } from '../pixiv.mjs';

const danbooru = 'https://danbooru.donmai.us';
const boorus = new Set([danbooru, 'https://safebooru.donmai.us']);
const booruMedia = 'https://cdn.donmai.us';
const squarespace = 'https://images.squarespace-cdn.com';
const deng = 'https://www.ddengart.com/illustration';
const dengHosts = new Set(['ddengart.com', 'www.ddengart.com']);
// Names the owner recognised in this portfolio, offered as starting points in the characters field.
const dengHints = ['Galbrena', 'Arknights', 'Ganyu', 'Raiden Shogun', 'Dungeon Meshi', 'Marcille', 'Dreamland', 'zzzero', 'Vivian'];
const galleryHints = value => (Array.isArray(value) ? value : []).filter(hint => typeof hint === 'string')
  .map(hint => hint.trim().slice(0, 60)).filter(Boolean).slice(0, 24);
const dengPath = '/content/v1/62e72fae5e757b324a5d1805/';
const imageExt = /\.(?:avif|gif|jpe?g|jfif|png|webp)$/i;
const imageType = /^image\/(?:avif|gif|jpeg|png|webp)$/i;
const validId = value => Number.isSafeInteger(value) && value > 0;
const tagPattern = /^(?:user:)?[\p{L}\p{N}_.()'-]{1,120}$/u;
const headers = {
  'Cache-Control': 'private, no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const json = (body, status = 200) => Response.json(body, { status, headers });

// Additional galleries are exact, administrator-approved URLs with explicitly named CDNs.
function galleryFor(url, rawConfig) {
  // The artist's site answers on both names; the bare domain used to fall into the heavier general crawler.
  if (dengHosts.has(url.hostname) && /^\/illustration\/?$/.test(url.pathname)) {
    return { url: new URL(deng), credit: 'Daniel Deng', origins: [squarespace], selector: 'img[data-image]', hints: dengHints };
  }
  let configured;
  try { configured = JSON.parse(rawConfig ?? '[]'); } catch { return null; }
  if (!Array.isArray(configured)) return null;
  const entry = configured.slice(0, 40).find(item => webUrl(item?.url)?.href === url.href);
  if (!entry) return null;
  const extra = Array.isArray(entry.mediaOrigins) ? entry.mediaOrigins.slice(0, 8) : [];
  return {
    url, credit: typeof entry.credit === 'string' ? entry.credit.trim().slice(0, 180) : '',
    origins: [url.origin, ...extra.map(value => webUrl(value)?.origin).filter(Boolean)],
    selector: 'main img, article img, img[data-image], img[data-src]', hints: galleryHints(entry.hints),
  };
}

function mediaUrl(value, gallery, base) {
  const url = webUrl(value, base);
  if (!url || !imageExt.test(url.pathname)) return null;
  if (gallery) {
    if (!gallery.origins.includes(url.origin)) return null;
    if (gallery.url.href === deng && !url.pathname.startsWith(dengPath)) return null;
  } else if (url.origin !== booruMedia || url.search ||
    !/^\/(?:original|sample|180x180|360x360|720x720)\/[a-z0-9/_.-]+$/i.test(url.pathname)) return null;
  return url;
}

// The deadline also covers the body, so image downloads get more time than pages.
const fileTimeout = 60_000;

const providerAgent = 'RHEA-Iris/1.0 (+https://github.com/indiolibanes/RHEA)';
const danbooruAgent = accountId => /^[1-9]\d{0,15}$/.test(accountId)
  ? providerAgent + ' (user #' + accountId + ')' : providerAgent;

// Name the source and the kind of refusal so a blocked request is not mistaken for a code fault.
function refusal(response, url, requestHeaders) {
  const source = new URL(url);
  const host = source.hostname.replace(/^www\./, '');
  const challenge = response.headers.get('cf-mitigated') === 'challenge';
  let action = '';
  if (source.origin === danbooru) {
    if (!requestHeaders?.Authorization) {
      action = ' Configure uma chave de API do Danbooru nesta instalação da Íris e tente novamente.';
    } else if (challenge) {
      action = ' O desafio impediu a Íris de confirmar a autenticação.';
    } else if (response.status === 401) {
      action = ' O Danbooru recusou a autenticação. Confira o nome de usuário e se a chave de API está ativa.';
    } else {
      action = ' Confira as permissões da chave de API e o acesso da conta ao conteúdo.';
    }
  }
  const error = new IrisError(403, 'A fonte recusou o acesso a este conteúdo. (' + host + ', HTTP ' + response.status +
    (challenge ? ', desafio de acesso confirmado pela fonte' : ', pode exigir login ou permissão') + '.)' + action);
  if (source.origin === booruMedia && challenge) error.code = 'danbooru_media_challenge';
  return error;
}

async function upstream(url, accept, signal, limit = 18_000, init = {}) {
  const timeout = AbortSignal.timeout(limit);
  let response;
  try {
    response = await fetch(url, {
      redirect: 'manual', credentials: 'omit', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      // Danbooru and other indexes behind Cloudflare refuse requests without a User-Agent.
      cf: { cacheTtl: 0 }, ...init, headers: { Accept: accept, 'User-Agent': providerAgent, ...init.headers },
    });
  } catch {
    throw new IrisError(502, 'A fonte está indisponível no momento.');
  }
  if (response.ok) return response;
  await response.body?.cancel();
  if (response.status === 429) throw new IrisError(429, 'A fonte pediu uma pausa. Aguarde antes de tentar novamente.');
  if ([401, 403].includes(response.status)) throw refusal(response, url, init.headers);
  if (response.status === 404) throw new IrisError(404, 'A fonte não encontrou esta página ou arquivo.');
  throw new IrisError(502, 'A fonte não disponibilizou o conteúdo solicitado.');
}

async function providerText(url, signal, form) {
  const response = await upstream(url, 'text/html', signal, form ? 30_000 : 18_000, form && { method: 'POST', body: form });
  return (await readBytes(response, 512 * 1024, signal)).text();
}

async function providerJson(url, signal, form, headers) {
  const response = await upstream(url, 'application/json', signal, form ? 30_000 : 18_000, {
    ...(form ? { method: 'POST', body: form } : {}),
    headers,
  });
  const blob = await readBytes(response, 3 * 1024 ** 2, signal);
  try { return JSON.parse(await blob.text()); }
  catch { throw new IrisError(502, 'A fonte retornou uma resposta inesperada.'); }
}

function booruTitle(post) {
  for (const value of [post.tag_string_character, post.tag_string_copyright]) {
    if (typeof value !== 'string' || value.length > 1000) continue;
    const tags = value.trim().split(/\s+/).filter(tag => tag && !/^(?:original|unknown|unidentified)$/i.test(tag));
    if (tags.length === 1 && /^\p{L}/u.test(tags[0])) {
      return tags[0].replace(/_\([^)]*\)$/, '').replaceAll('_', ' ').slice(0, 100);
    }
  }
  return null;
}

async function scanBooru(url, before, signal, filters, account, accountId, after = null) {
  const headers = url.origin === danbooru && account ? danbooruAuth(account) : undefined;
  if (headers) headers['User-Agent'] = danbooruAgent(accountId);
  const read = path => providerJson(url.origin + path, signal, undefined, headers);
  const postId = /^\/posts\/(\d+)\/?$/.exec(url.pathname)?.[1];
  const artistId = /^\/artists\/(\d+)\/?$/.exec(url.pathname)?.[1];
  const userId = /^\/users\/(\d+)\/?$/.exec(url.pathname)?.[1];
  const query = (url.searchParams.get('tags') ?? '').trim().split(/\s+/).filter(Boolean);
  const generalOnly = query.includes('rating:g') || (filters.hideAdult && after !== null);
  const search = query.filter(tag => tag !== 'rating:g');
  if (after !== null && (postId || artistId || userId)) throw new IrisError(400, 'Use uma busca salva do Danbooru.');
  let tag = search[0];
  let posts;
  if (postId) {
    posts = [await read('/posts/' + postId + '.json')];
  } else {
    if (artistId || userId) {
      const profile = await read((artistId ? '/artists/' + artistId : '/users/' + userId) + '.json');
      const name = profile?.name;
      if (typeof name !== 'string' || !tagPattern.test(name) || name.includes(':')) {
        throw new IrisError(422, 'Não foi possível identificar a conta ou artista.');
      }
      tag = userId ? 'user:' + name : name;
      // The API recommends approximately one read per second for sustained use.
      await new Promise(resolve => setTimeout(resolve, 1000));
    } else if (!/^\/(?:posts\/?)?$/.test(url.pathname) || search.length !== 1) {
      throw new IrisError(400, 'Cole um post, perfil de artista, perfil de usuário ou uma busca com uma etiqueta do Danbooru.');
    }
    if (!tagPattern.test(tag)) throw new IrisError(400, 'Use uma etiqueta ou nome de usuário válido do Danbooru.');
    const params = new URLSearchParams({ tags: tag + (generalOnly ? ' rating:g' : ''), limit: String(maxItems) });
    if (after !== null) params.set('page', 'a' + after);
    else if (validId(before)) params.set('page', 'b' + before);
    posts = await read('/posts.json?' + params);
  }

  if (!Array.isArray(posts)) throw new IrisError(502, 'O Danbooru retornou uma lista inválida.');
  const pagePosts = posts.slice(0, maxItems).filter(post => validId(post?.id) && (after === null || post.id > after));
  const latestId = Math.max(after ?? 0, ...pagePosts.map(post => post.id));
  const items = [];
  const omissions = [];
  for (const post of pagePosts) {
    const page = url.origin + '/posts/' + post.id;
    const omit = reason => omissions.push({ postId: post.id, page, reason });
    if (post.is_banned) {
      omit('restricted');
      continue;
    }
    const file = mediaUrl(post.file_url);
    const sourceDeleted = post.is_deleted === true;
    if (sourceDeleted) {
      // A moderation flag and the visibility of the original are independent. Only use an original returned to this account.
      const hasOriginal = file?.pathname.startsWith('/original/');
      if (!hasOriginal || !filters.includeDeleted || after !== null) {
        omit(hasOriginal ? 'deleted_available' : 'deleted');
        continue;
      }
    }
    if (!['g', 's', 'q', 'e'].includes(post.rating)) {
      omit('unknown_rating');
      continue;
    }
    const tags = typeof post.tag_string === 'string' ? post.tag_string.trim().split(/\s+/).filter(Boolean).slice(0, 1000) : [];
    const meta = contentMetadata({ tags: tagList(post.tag_string_meta) });
    const content = mergeContent(contentMetadata({
      rating: post.rating, adult: post.rating !== 'g', tags, characters: tagList(post.tag_string_character),
    }), meta);
    const mediaKey = 'danbooru:' + post.id;
    if (!file) {
      const unavailable = !post.file_url ? 'missing_original'
        : imageExt.test(webUrl(post.file_url)?.pathname ?? '') ? 'invalid_original' : 'unsupported_format';
      items.push({ postId: post.id, page, mediaKey, unavailable, ...content });
      continue;
    }
    const artists = artistCredits(tagList(post.tag_string_artist).filter(tag => !/^(?:unknown|unknown_artist|anonymous)$/i.test(tag)));
    items.push({
      file: file.href, name: 'danbooru-' + post.id + '.' + file.pathname.split('.').pop(),
      title: danbooruTitle(post) || booruTitle(post),
      platform: 'danbooru', mediaKey, artists, ...content, ...(sourceDeleted ? { sourceDeleted } : {}),
      postId: post.id, postedAt: Date.parse(post.created_at) || null,
      page,
      source: webUrl(post.source)?.href ?? null,
      credit: artists.map(artist => artist.name).join(', '),
      preview: mediaUrl(post.preview_file_url)?.href ?? null,
      size: validId(post.file_size) ? post.file_size : null,
      width: validId(post.image_width) ? post.image_width : null,
      height: validId(post.image_height) ? post.image_height : null,
      parentId: validId(post.parent_id) ? post.parent_id : null,
    });
  }
  const lastId = posts[maxItems - 1]?.id;
  return {
    label: tag ? 'Danbooru · ' + tag : 'Danbooru · #' + postId,
    platform: 'danbooru',
    follow: !postId ? { tag, url: url.origin + '/posts?' + new URLSearchParams({ tags: tag }), latestId } : null,
    items, omissions, next: after === null && !postId && posts.length === maxItems && validId(lastId) ? lastId : null,
  };
}

async function scanGallery(gallery, before, signal) {
  const response = await upstream(gallery.url.href, 'text/html', signal);
  const html = await readBytes(response, 2 * 1024 ** 2, signal);
  const items = [];
  const seen = new Set();
  const offset = validId(before) ? before : 0;
  const rewriter = new HTMLRewriter();
  const annotations = new Map();
  const evidence = pageEvidence(rewriter, candidate => {
    const file = mediaUrl(candidate.value, gallery, gallery.url.href);
    if (file && annotations.size < 500) {
      const previous = annotations.get(file.href);
      annotations.set(file.href, { artists: previous?.artists.length ? previous.artists : candidate.artists,
        ...mergeContent(previous, candidate) });
    }
  });
  rewriter.on(gallery.selector, {
    element(element) {
      const file = ['data-image', 'data-src', 'src']
        .map(name => mediaUrl(element.getAttribute(name), gallery, gallery.url.href)).find(Boolean);
      if (!file || seen.has(file.href) || items.length > maxItems) return;
      seen.add(file.href);
      if (seen.size <= offset) return;
      const segment = file.pathname.split('/').pop();
      let filename = segment;
      try { filename = decodeURIComponent(segment); } catch { /* A malformed filename can still be fetched. */ }
      const name = element.getAttribute('alt')?.trim() || filename;
      const preview = gallery.url.href === deng ? new URL(file.href) : null;
      if (preview) preview.searchParams.set('format', '300w');
      items.push({
        file: file.href, name: filename.slice(-180), title: name.slice(0, 180),
        page: gallery.url.href, source: null, artists: artistCredits(element.getAttribute('data-artist')),
        preview: preview?.href ?? null, size: null, ...imageContent(element),
      });
    },
  });
  await rewriter.transform(new Response(html.stream(), { headers: { 'Content-Type': 'text/html; charset=UTF-8' } })).arrayBuffer();
  const more = items.length > maxItems;
  for (const item of items) {
    const annotation = annotations.get(item.file);
    const artists = [item.artists, annotation?.artists, artistCredits(gallery.credit), evidence.artists]
      .find(credits => credits?.length) ?? [];
    item.artists = artists;
    item.credit = artists.map(artist => artist.name).join(', ');
    Object.assign(item, mergeContent(mergeContent(item, annotation), evidence.content));
  }
  return { label: gallery.credit || gallery.url.hostname, items: items.slice(0, maxItems), next: more ? offset + maxItems : null,
    hints: galleryHints(gallery.hints), limited: evidence.limited };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
const signingKey = secret => crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const lifetime = 60 * 60 * 1000;
const archiveLifetime = 7 * 24 * lifetime;
const binding = (sub, token, purpose) => encoder.encode(JSON.stringify([purpose, sub, token]));

async function sign(key, sub, data, purpose = 'rhea-iris') {
  const token = encode(encoder.encode(JSON.stringify({ ...data, exp: Date.now() + lifetime })));
  const signature = await crypto.subtle.sign('HMAC', key, binding(sub, token, purpose));
  return token + '.' + encode(new Uint8Array(signature));
}

async function verify(key, sub, value, purpose = 'rhea-iris', allowArchive = false) {
  if (typeof value !== 'string' || value.length > 6500 || !/^[\w-]+\.[\w-]{43}$/.test(value)) return null;
  const [token, signature] = value.split('.');
  try {
    if (!await crypto.subtle.verify('HMAC', key, decode(signature), binding(sub, token, purpose))) return null;
    const item = JSON.parse(decoder.decode(decode(token)));
    return item.exp > Date.now() || (allowArchive && item.archiveUntil > Date.now()) ? item : null;
  } catch {
    return null;
  }
}

function matchesImageType(bytes, type) {
  const text = String.fromCharCode(...bytes);
  if (type === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === 'image/png') return text.startsWith(String.fromCharCode(137) + 'PNG\r\n' + String.fromCharCode(26, 10));
  if (type === 'image/gif') return /^GIF8[79]a/.test(text);
  if (type === 'image/webp') return text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP';
  return text.slice(4, 8) === 'ftyp' && /avi[fs]/.test(text.slice(8));
}

async function downloadFile(file, signal, network, { referer, userAgent } = {}) {
  const accept = 'image/avif,image/gif,image/jpeg,image/png,image/webp';
  const requestHeaders = {};
  if (referer) requestHeaders.Referer = referer;
  if (userAgent) requestHeaders['User-Agent'] = userAgent;
  const upstreamResponse = network ? (await network.read(file, accept, signal, undefined, fileTimeout)).response
    : await upstream(file.href, accept, signal, fileTimeout, { headers: requestHeaders });
  if (!upstreamResponse.ok) {
    await upstreamResponse.body?.cancel();
    if (upstreamResponse.status === 429) throw new IrisError(429, 'A fonte pediu uma pausa. Aguarde antes de tentar novamente.');
    throw new IrisError(502, 'A fonte não disponibilizou esta imagem.');
  }
  const type = upstreamResponse.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (!imageType.test(type ?? '')) {
    await upstreamResponse.body?.cancel();
    throw new IrisError(415, 'A fonte retornou um formato de imagem não suportado.');
  }
  const { body, length } = await streamImage(upstreamResponse, signal, (network || referer) ? head => matchesImageType(head, type) : null);
  return new Response(body, {
    headers: {
      ...headers, 'Content-Type': type, ...(length ? { 'Content-Length': String(length) } : {}),
      'Content-Disposition': 'attachment', 'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
}

// Images pass through instead of being held in the Worker: buffering large files one after another
// exhausted its CPU and memory, and the platform then answered every later request with an error page.
// Only the first bytes are read here, to check the format before anything is sent.
async function streamImage(response, signal, check) {
  const declared = Number(response.headers.get('Content-Length'));
  const known = Number.isSafeInteger(declared) && declared > 0;
  if (!response.body || declared > maxFileBytes) {
    await response.body?.cancel();
    throw new RangeError('Response exceeds the allowed size or has no body.');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let done = false;
  try {
    while (size < 64 && !done) {
      signal?.throwIfAborted();
      const part = await reader.read();
      done = part.done;
      if (part.value?.byteLength) { chunks.push(part.value); size += part.value.byteLength; }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const head = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { head.set(chunk, offset); offset += chunk.byteLength; }
  if (!size || size > maxFileBytes || (check && !check(head))) {
    await reader.cancel().catch(() => {});
    if (!size) throw new IrisError(502, 'A fonte retornou um arquivo vazio.');
    if (size > maxFileBytes) throw new RangeError('Response exceeds the allowed size.');
    throw new IrisError(415, 'A fonte não retornou uma imagem válida.');
  }
  // With a declared length, the runtime's own pipe moves the rest without running script per chunk.
  if (known && !done && typeof FixedLengthStream === 'function') {
    reader.releaseLock();
    const { readable, writable } = new FixedLengthStream(declared);
    const writer = writable.getWriter();
    writer.write(head).then(() => { writer.releaseLock(); return response.body.pipeTo(writable); }).catch(() => {});
    return { body: readable, length: declared };
  }
  let total = size;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(head);
      if (done) controller.close();
    },
    async pull(controller) {
      const part = await reader.read();
      if (part.done) { controller.close(); return; }
      total += part.value.byteLength;
      if (total > maxFileBytes) {
        await reader.cancel().catch(() => {});
        controller.error(new RangeError('Response exceeds the allowed size.'));
        return;
      }
      controller.enqueue(part.value);
    },
    cancel: reason => reader.cancel(reason),
  });
  return { body, length: known ? declared : null };
}

function lookup(target, signal, sauceKey) {
  return identifyOnline(target, {
    readJson: url => providerJson(url, signal), readText: url => providerText(url, signal),
    sendJson: (url, form) => providerJson(url, signal, form), sendText: (url, form) => providerText(url, signal, form),
    sauceKey: typeof sauceKey === 'string' && /^[a-f0-9]{40}$/i.test(sauceKey) ? sauceKey : '',
  });
}

function danbooruAccount(config, sub) {
  if (typeof config !== 'string') return null;
  try {
    const account = JSON.parse(config);
    if (account.sub === sub && /^[a-z0-9_.-]{1,100}$/i.test(account.username ?? '') &&
        /^[a-z0-9_-]{16,128}$/i.test(account.apiKey ?? '')) return account;
  } catch { /* Invalid bindings leave the provider account disconnected. */ }
  return null;
}

const danbooruAuth = account => ({ Authorization: 'Basic ' + btoa(account.username + ':' + account.apiKey) });

async function saveBooruFavorite(account, postId, signal) {
  const response = await upstream(danbooru + '/favorites.json', 'application/json', signal, 15_000, {
    method: 'POST', body: new URLSearchParams({ post_id: postId }),
    headers: danbooruAuth(account),
  });
  const result = await readBytes(response, 2 * 1024 ** 2, signal);
  const favorite = JSON.parse(await result.text());
  if (String(favorite?.id) !== postId) throw new IrisError(502, 'O Danbooru não confirmou o favorito.');
}

// Hosts supply a verified Access subject and their existing private cookie key.
const pixivWork = href => {
  const url = webUrl(href);
  const source = url && pixivSource(url);
  return source?.work ? source : null;
};

async function lookupPixiv(item, { filters, search, signal, account, accountId, sauceKey }) {
  let source = pixivWork(item.source);
  let proof = source?.original ? 'original_link' : 'work_link';
  if (!source && item.parentId) {
    try {
      const headers = account ? { ...danbooruAuth(account), 'User-Agent': danbooruAgent(accountId) } : undefined;
      const parent = await providerJson(danbooru + '/posts/' + item.parentId + '.json', signal, undefined, headers);
      const commonArtist = tagList(parent?.tag_string_artist).some(artist => item.artistTags?.includes(artist));
      if (parent?.id === item.parentId && !parent.is_banned && commonArtist) source = pixivWork(parent.source);
      proof = 'related_post';
    } catch (error) {
      signal.throwIfAborted();
      if (error.status === 429) throw error;
    }
  }
  if (!source && search && sauceKey) {
    const args = new URLSearchParams({ output_type: '2', api_key: sauceKey, db: '5', numres: '3', url: item.file });
    const response = await providerJson('https://saucenao.com/search.php?' + args, signal);
    if (Number(response?.header?.status) < 0) {
      throw new IrisError(429, 'A busca reversa no Pixiv pediu uma pausa.');
    }
    const candidates = new Set((response?.results ?? []).filter(result => Number(result.header?.similarity) >= 90)
      .map(result => String(result.data?.pixiv_id ?? '')).filter(id => pixivId.test(id)));
    if (candidates.size === 1) source = { work: [...candidates][0] };
    proof = 'reverse_search';
  }
  if (!source) return { candidates: [], reason: 'sem_obra_pixiv' };
  const result = await scanPixiv(source, null, filters,
    (path, referer) => providerJson('https://www.pixiv.net' + path, signal, undefined, { Referer: referer }));
  if (result.cursor || result.items.length > 8 || result.skipped) return { candidates: [], reason: 'paginas_sem_confirmacao' };
  return { candidates: result.items, proof, reason: result.filtered ? 'filtro_pixiv' : 'sem_original_pixiv' };
}

function accountKey(sub, kind, id) {
  return crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify([sub, kind, id])))
    .then(bytes => encode(new Uint8Array(bytes)));
}

async function pixivItem(sub, item) {
  const work = pixivWork(item.page)?.work;
  return { work, page: item.page, key: await accountKey(sub, 'pixiv-curation', work) };
}

export async function irisRequest(request, {
  sub, secret, galleries, protectedDomains = '', sauceKey = '', danbooruRead, danbooruUserId = '', danbooruFavorites,
} = {}) {
  if (!sub) return json({ error: 'Entre na RHEA para usar a Íris.' }, 401);
  if (request.method !== 'POST') return json({ error: 'Método não permitido.' }, 405);
  if (request.headers.get('Origin') !== new URL(request.url).origin) {
    return json({ error: 'Abra a Íris no domínio da RHEA.' }, 403);
  }
  if (typeof secret !== 'string' || secret.length < 32) {
    return json({ error: 'A chave privada da RHEA precisa estar configurada para usar a Íris.' }, 503);
  }
  const thumbnail = request.headers.get('Content-Type')?.split(';')[0] === 'image/jpeg';
  if (!thumbnail && request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    return json({ error: 'Envie os dados em JSON.' }, 415);
  }
  try {
    if (thumbnail) {
      // Gallery thumbnails carry their signed item; Drive catalog thumbnails come from the owner's own files and need
      // none. Either way only the owner reaches this route, and the image itself is what is searched.
      const token = request.headers.get('X-Iris-Token');
      if (token && !(await verify(await signingKey(secret), sub, token))?.file) {
        throw new IrisError(403, 'A seleção expirou. Analise o endereço novamente.');
      }
      const blob = await readBytes(new Response(request.body, { headers: request.headers }), 768 * 1024, request.signal);
      const head = new Uint8Array(await blob.slice(0, 3).arrayBuffer());
      if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) throw new IrisError(415, 'A miniatura não é uma imagem JPEG.');
      return json(await lookup({ blob }, request.signal, sauceKey));
    }
    const body = await readBytes(new Response(request.body, { headers: request.headers }), 10 * 1024, request.signal);
    let data;
    try { data = JSON.parse(await body.text()); }
    catch { throw new IrisError(400, 'Dados da operação inválidos.'); }
    const key = await signingKey(secret);
    const account = danbooruAccount(danbooruFavorites, sub);
    if (data?.mode === 'favorite') {
      const item = await verify(key, sub, data.token);
      const page = webUrl(item?.page);
      const post = page?.origin === danbooru && /^\/posts\/([1-9]\d*)$/.exec(page.pathname);
      if (!account || !item?.file || item.public || item.sourceDeleted || !post || !mediaUrl(item.file)) {
        throw new IrisError(403, 'Favorito na origem indisponível para esta seleção.');
      }
      await saveBooruFavorite(account, post[1], request.signal);
      return json({ saved: true });
    }
    if (data?.mode === 'pixiv-candidates') {
      const item = await verify(key, sub, data.token, 'rhea-iris', true);
      const page = webUrl(item?.page);
      if (!item?.danbooru || !page || !boorus.has(page.origin) || !mediaUrl(item.file)) {
        throw new IrisError(403, 'A seleção do Danbooru expirou.');
      }
      const result = await lookupPixiv(item, {
        filters: { hideAdult: item.hideAdult, hideAi: item.hideAi }, search: data.search === true,
        signal: request.signal, account: danbooruAccount(danbooruRead, sub), accountId: danbooruUserId, sauceKey,
      });
      const candidates = await Promise.all(result.candidates.map(async ({ file, mediaKey, ...metadata }) => ({
        ...metadata, mediaKey, pixiv: await pixivItem(sub, metadata),
        token: await sign(key, sub, { file, page: metadata.page, pixiv: true, archiveUntil: Date.now() + archiveLifetime }),
      })));
      return json({ ...result, candidates });
    }
    if (data?.mode === 'archive-check') {
      const item = await verify(key, sub, data.token, 'rhea-iris', true);
      if (!item?.file || !(item.archiveUntil > Date.now())) {
        throw new IrisError(403, 'O ZIP guardado expirou ou pertence a outra conta.');
      }
      return json({ ready: true });
    }
    if (data?.mode === 'file') {
      const item = await verify(key, sub, data.token, 'rhea-iris', data.resume === true);
      if (item?.public === true) {
        const network = publicNetwork(new URL(request.url).hostname, fetch, protectedDomains);
        const file = network.url(item.file);
        if (!file) throw new IrisError(403, 'A seleção expirou. Analise o endereço novamente.');
        return await downloadFile(file, request.signal, network);
      }
      const page = webUrl(item?.page);
      if (item?.pixiv) {
        const work = page && pixivSource(page)?.work;
        const file = pixivOriginal(item.file, work);
        if (!file) throw new IrisError(403, 'A seleção expirou. Analise o endereço novamente.');
        return await downloadFile(file, request.signal, null, { referer: page.href });
      }
      const gallery = page && galleryFor(page, galleries);
      const file = page && (gallery || boorus.has(page.origin)) && mediaUrl(item.file, gallery);
      if (!file) throw new IrisError(403, 'A seleção expirou. Analise o endereço novamente.');
      // The CDN gets the same truthful client identification as the API, with no API credentials.
      const userAgent = !gallery && page.origin === danbooru && file.origin === booruMedia && danbooruAccount(danbooruRead, sub)
        ? danbooruAgent(danbooruUserId) : undefined;
      return await downloadFile(file, request.signal, null, { userAgent });
    }
    if (data?.mode === 'identify') {
      const item = await verify(key, sub, data.token);
      const file = webUrl(item?.file);
      if (!file) throw new IrisError(403, 'A seleção expirou. Analise o endereço novamente.');
      return json(await lookup({ url: file.href }, request.signal, sauceKey));
    }
    if (data?.mode === 'names') {
      if (typeof data.term !== 'string') throw new IrisError(400, 'Digite um nome.');
      return json({ term: data.term, matches: await otherNames(data.term, { readJson: url => providerJson(url, request.signal) }) });
    }
    if (data?.mode !== 'scan') throw new IrisError(400, 'Operação inválida.');
    const page = webUrl(data.url);
    if (!page) throw new IrisError(400, 'Cole um endereço HTTPS válido.');
    const gallery = galleryFor(page, galleries);
    const pixiv = !gallery && pixivSource(page);
    const general = !pixiv && !gallery && !boorus.has(page.origin);
    const after = data.after ?? null;
    if (after !== null && (gallery || !boorus.has(page.origin) || data.before != null ||
        !Number.isSafeInteger(after) || after < 0)) throw new IrisError(400, 'Marcador de novidades inválido.');
    const filters = { hideAdult: data.hideAdult !== false, hideAi: data.hideAi === true };
    let result;
    if (pixiv) {
      const purpose = JSON.stringify(['rhea-iris-pixiv-cursor', page.href, filters]);
      const state = data.before ? await verify(key, sub, data.before, purpose) : null;
      if (data.before && !state?.cursor) throw new IrisError(403, 'A busca anterior expirou. Analise o endereço novamente.');
      const { cursor, ...collection } = await scanPixiv(pixiv, state?.cursor, filters, (path, referer) =>
        providerJson('https://www.pixiv.net' + path, request.signal, undefined, { Referer: referer }));
      result = { ...collection, next: cursor ? await sign(key, sub, { cursor }, purpose) : null };
    } else if (general) {
      const network = publicNetwork(new URL(request.url).hostname, fetch, protectedDomains);
      if (!network.url(page.href)) throw new IrisError(422, 'A Íris só consulta endereços públicos HTTPS.');
      const purpose = JSON.stringify(['rhea-iris-cursor', page.href]);
      const state = data.before ? await verify(key, sub, data.before, purpose) : null;
      if (data.before && !state?.cursor) {
        throw new IrisError(403, 'A busca anterior expirou. Analise o endereço novamente.');
      }
      const { cursor, ...collection } = await discoverPublic(page, state?.cursor, network, request.signal);
      const next = cursor ? await sign(key, sub, { cursor }, purpose) : null;
      result = { ...collection, next };
    } else {
      result = gallery ? await scanGallery(gallery, data.before, request.signal)
        : await scanBooru(page, data.before, request.signal, { ...filters, includeDeleted: data.includeDeleted === true },
          danbooruAccount(danbooruRead, sub), danbooruUserId, after);
    }
    const entries = await Promise.all(result.items.map(async item => {
      const { file, mediaKey, unavailable, ...metadata } = item;
      const historyKey = encode(new Uint8Array(await crypto.subtle.digest('SHA-256',
        encoder.encode(JSON.stringify([sub, mediaKey ?? file])))));
      if (!visibleContent(item, filters)) {
        const omission = boorus.has(page.origin) && !gallery
          ? { postId: item.postId, page: item.page, reason: filters.hideAdult && item.adult === true ? 'adult_filter' : 'ai_filter' }
          : null;
        return { historyKey, hidden: true, omission };
      }
      if (unavailable) return { omission: { postId: item.postId, page: item.page, reason: unavailable } };
      if (after !== null) {
        const { postId, postedAt, page, title, rating, adult, ai, preview } = metadata;
        return { historyKey, postId, postedAt, page, title, rating, adult, ai, preview };
      }
      const token = item.size > maxFileBytes ? null : await sign(key, sub, {
        file, page: item.page, ...(item.platform === 'danbooru' ? { danbooru: true, source: item.source,
          parentId: item.parentId, artistTags: item.artists.slice(0, 6).map(artist => artist.name), ...filters } : {}),
        archiveUntil: Date.now() + archiveLifetime,
        ...(item.sourceDeleted ? { sourceDeleted: true } : {}), ...(general ? { public: true } : {}), ...(pixiv ? { pixiv: true } : {}),
      });
      return { adult: null, ai: null, ...metadata, token, historyKey,
        ...(pixiv ? { pixiv: await pixivItem(sub, metadata) } : {}) };
    }));
    const items = entries.filter(item => !item.hidden && !item.omission);
    const hiddenKeys = entries.filter(item => item.hidden).map(item => item.historyKey);
    const omissions = after === null && result.omissions
      ? [...result.omissions, ...entries.flatMap(item => item.omission ? [item.omission] : [])]
      : undefined;
    return json({ ...result, items, omissions, hiddenKeys, filtered: (result.filtered ?? 0) + hiddenKeys.length,
      canFavoriteAtSource: Boolean(account && page.origin === danbooru && !gallery) });
  } catch (error) {
    if (error instanceof IrisError) return json({ error: error.message, code: error.code }, error.status);
    if (error instanceof RangeError) return json({ error: 'O conteúdo ultrapassou o limite de tamanho da Íris.' }, 413);
    return json({ error: 'A Íris não conseguiu concluir a leitura da fonte.' }, 502);
  }
}
