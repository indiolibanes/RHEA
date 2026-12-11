import { IrisError } from './public-network.mjs';
import { maxItems, readBytes } from './limits.mjs';
import { artistCredits, contentMetadata, imageContent, mergeContent } from './content.mjs';
import { structuredEvidence, robotDirectives } from './strategies.mjs';

const formats = /\.(?:avif|gif|jpe?g|jfif|png|webp)$/i;
const imageType = /^image\/(?:avif|gif|jpeg|png|webp)$/i;
const contentPath = /\/(?:albums?|artworks?|collections?|galler(?:y|ies)|illustrations?|media|photo(?:s)?|portfolio|posts?|projects?|works?)(?:\/|$)/i;
const excludedPath = /\/(?:api|account|auth|comments|contact|explore|followers|following|legal|likes|login|logout|privacy|register|search|settings|signup|terms|share|reposts|recommendations|notifications|messages)(?:\/|$)/i;
const decorative = /(?:^|[\s/._-])(?:avatar|profile[- ]?(?:picture|pic|photo)|user[- ]?icon|favicon|logo|sprite|placeholder|tracking|pixel|emoji|badge)(?:[\s/._-]|$)/i;
const attachments = /\.(?:css|js|pdf|zip|svg|ico|woff2?|mp4|webm|xml)$/i;

const pageBudget = 8;
const totalBudget = 64;
const maxDepth = 3;
const queueBudget = 60;
const cursorBudget = 3700;
const batchTime = 12_000;
const htmlBudget = 2 * 1024 ** 2;
const accept = 'text/html,application/xhtml+xml,image/avif,image/gif,image/jpeg,image/png,image/webp';

function filename(url) {
  const segment = url.pathname.split('/').filter(Boolean).at(-1) || 'imagem';
  try { return decodeURIComponent(segment).slice(-180); }
  catch { return segment.slice(-180); }
}

// The HTML srcset algorithm: a URL runs to the next whitespace, so commas inside it (CDN transformations such as
// "w_400,h_300") stay part of it; a comma right after a URL, or after its descriptors, ends the candidate.
export function pictureSources(value) {
  const text = typeof value === 'string' ? value : '';
  const candidates = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /[\s,]/.test(text[index])) index++;
    const start = index;
    while (index < text.length && !/\s/.test(text[index])) index++;
    let source = text.slice(start, index);
    let descriptor = '';
    if (source.endsWith(',')) source = source.replace(/,+$/, '');
    else {
      const from = index;
      let depth = 0;
      while (index < text.length && (text[index] !== ',' || depth)) {
        if (text[index] === '(') depth++;
        else if (text[index] === ')') depth = Math.max(0, depth - 1);
        index++;
      }
      descriptor = text.slice(from, index).trim();
    }
    if (!source) continue;
    const size = /^(\d+(?:\.\d+)?)([wx])$/.exec(descriptor.split(/\s+/).find(part => /[wx]$/.test(part)) ?? '');
    candidates.push({ source, width: Number(size?.[1] ?? 1) * (size?.[2] === 'x' ? 1024 : 1) });
  }
  return candidates.sort((a, b) => b.width - a.width).map(candidate => candidate.source);
}

function titleText(value) {
  return typeof value === 'string' ? value.trim().slice(0, 180) || null : null;
}

export function pageEvidence(rewriter, onImage, onLink) {
  const evidence = { artists: [], content: contentMetadata(), limited: false };
  let embedded = '';
  let strategy = '';
  rewriter
    .on('meta[name="author"], meta[property="article:author"]', { element(element) {
      const author = element.getAttribute('content');
      if (author && !/^https?:/i.test(author)) evidence.artists = artistCredits([...evidence.artists, author]);
    } })
    .on('meta[name="rating"], meta[name="content-rating"], meta[name="keywords"], meta[property="og:restrictions:age"]', { element(element) {
      const value = element.getAttribute('content');
      const metadata = element.getAttribute('name')?.toLowerCase() === 'keywords' ? { tags: value } : { rating: value };
      evidence.content = mergeContent(evidence.content, contentMetadata(metadata));
    } })
    .on('script[type="application/ld+json"], script[type="application/json"]', {
      element(element) {
        embedded = '';
        strategy = element.getAttribute('type') === 'application/ld+json' ? 'json-ld' : 'embedded-json';
      },
      text(chunk) {
        if (embedded.length <= 64 * 1024) embedded += chunk.text.slice(0, 64 * 1024 + 1);
        if (embedded.length > 64 * 1024) evidence.limited = true;
        else if (chunk.lastInTextNode) {
          const structured = structuredEvidence(embedded, strategy);
          evidence.limited ||= structured.limited;
          for (const candidate of structured.images) onImage(candidate);
          if (onLink) for (const value of structured.links) onLink(value);
        }
      },
    });
  return evidence;
}

export async function inspectPage(html, page, network) {
  const pictures = new Map();
  const links = new Map();
  let anchor;
  let nofollow = false;
  let noimageindex = false;
  let extractionLimited = false;

  function image(value, title, rank, linked, strategy = 'html-img', artists = [], content = {}) {
    const file = network.url(value, page);
    if (!file || decorative.test((title ?? '') + ' ' + file.pathname)) return;
    const previous = pictures.get(file.href);
    if (previous && previous.rank >= rank) {
      previous.item.title ||= titleText(title);
      if (!previous.item.artists.length) previous.item.artists = artists;
      Object.assign(previous.item, mergeContent(previous.item, content));
      return;
    }
    if (!previous && pictures.size >= 250) { extractionLimited = true; return; }
    pictures.set(file.href, {
      item: { file: file.href, name: filename(file), title: titleText(title) || previous?.item.title || null, page: page.href,
        source: null, artists: artists.length ? artists : previous?.item.artists ?? [], preview: null, size: null,
        ...mergeContent(content, previous?.item), discovery: { strategy } },
      rank, linked,
    });
  }

  function link(value, priority) {
    const target = network.url(value, page);
    if (target?.origin !== page.origin || target.href === page.href || excludedPath.test(target.pathname) ||
      attachments.test(target.pathname) || formats.test(target.pathname)) return null;
    if (links.size < 250 || links.has(target.href)) {
      links.set(target.href, Math.max(priority, links.get(target.href) ?? 0));
      return target.href;
    }
    extractionLimited = true;
    return null;
  }

  function readImage(element, rank, linked = null) {
    if (['width', 'height'].some(name => /^(?:[01])(?:px)?$/.test(element.getAttribute(name) ?? ''))) return;
    const title = element.getAttribute('alt') || element.getAttribute('title');
    const choices = ['data-original', 'data-full', 'data-image', 'data-src']
      .map(attribute => element.getAttribute(attribute))
      .concat(...['data-srcset', 'srcset'].map(attribute => pictureSources(element.getAttribute(attribute))))
      .concat(element.getAttribute('src'));
    const source = choices.find(value => {
      const target = network.url(value, page);
      return target && !decorative.test(target.pathname);
    });
    const artists = artistCredits(element.getAttribute('data-artist'));
    const content = imageContent(element);
    image(source, title, rank, linked, 'html-img', artists, content);
    if (anchor?.original) image(anchor.original, title, 5, null, 'direct-link', artists, content);
  }

  function related(value) {
    const target = network.url(value, page);
    if (!target || target.origin !== page.origin) return false;
    const subpath = page.pathname.replace(/\/$/, '') + '/';
    return contentPath.test(target.pathname) ||
      (subpath !== '/' && target.pathname.startsWith(subpath));
  }

  const rewriter = new HTMLRewriter()
    .on('a[href]', { element(element) {
      const value = element.getAttribute('href');
      const target = network.url(value, page);
      const rel = element.getAttribute('rel')?.toLowerCase().split(/\s+/) ?? [];
      if (rel.includes('nofollow')) { anchor = null; return; }
      if (target && formats.test(target.pathname)) {
        image(value, element.getAttribute('title'), 5, null, 'direct-link',
          artistCredits(element.getAttribute('data-artist')), imageContent(element));
        anchor = { element, value, original: target.href };
        element.onEndTag(() => { if (anchor?.element === element) anchor = null; });
        return;
      }
      if (rel.includes('next')) link(value, 4);
      anchor = { element, value };
      element.onEndTag(() => { if (anchor?.element === element) anchor = null; });
    } })
    .on('main a[href], article a[href], [role="main"] a[href]', { element(element) {
      const value = element.getAttribute('href');
      const target = network.url(value, page);
      if (!target || /(?:^|\s)nofollow(?:\s|$)/i.test(element.getAttribute('rel') ?? '')) return;
      const pagination = target.pathname === page.pathname &&
        ['page', 'pagina', 'offset', 'cursor'].some(key => target.searchParams.has(key) &&
          target.searchParams.get(key) !== page.searchParams.get(key));
      if (pagination) link(value, 3);
      else if (related(value)) link(value, 2);
    } })
    .on('link[rel~="next"]', { element(element) {
      if (!/(?:^|\s)nofollow(?:\s|$)/i.test(element.getAttribute('rel') ?? '')) link(element.getAttribute('href'), 4);
    } })
    .on('img', { element(element) { readImage(element, 1); } })
    .on('main img, article img, [role="main"] img, figure img', { element(element) {
      const linked = anchor && related(anchor.value) ? link(anchor.value, 3) : null;
      readImage(element, 4, linked);
    } })
    .on('picture source[srcset]', { element(element) {
      image(pictureSources(element.getAttribute('srcset')).find(value => network.url(value, page)), null, 1, null, 'picture-srcset');
    } })
    .on('main picture source[srcset], article picture source[srcset], figure picture source[srcset], [role="main"] picture source[srcset]', { element(element) {
      image(pictureSources(element.getAttribute('srcset')).find(value => network.url(value, page)), null, 4,
        anchor && related(anchor.value) ? link(anchor.value, 3) : null, 'picture-srcset');
    } })
    .on('meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"]', {
      element: element => image(element.getAttribute('content'), null, 2, null, 'social-metadata'),
    })
    .on('meta[name="robots"], meta[name="rhea-iris"]', { element(element) {
      const policy = robotDirectives(element.getAttribute('content'));
      nofollow ||= policy.nofollow;
      noimageindex ||= policy.noimageindex;
    } });
  const evidence = pageEvidence(rewriter, (candidate) => {
    image(candidate.value, candidate.title, 4, null, candidate.strategy, candidate.artists, candidate);
  }, (value) => {
    if (related(value)) link(value, 2);
  });
  await rewriter.transform(new Response(html.stream(), { headers: { 'Content-Type': 'text/html; charset=UTF-8' } })).arrayBuffer();
  extractionLimited ||= evidence.limited;
  const prioritized = [...links].sort((a, b) => b[1] - a[1]).map(([href]) => href);
  const entries = [...pictures.values()];
  for (const { item } of entries) {
    if (!item.artists.length) item.artists = evidence.artists;
    item.credit = item.artists.map(artist => artist.name).join(', ');
    Object.assign(item, mergeContent(item, evidence.content));
  }
  return { pictures: noimageindex ? [] : entries, links: nofollow ? [] : prioritized,
    policy: { nofollow, noimageindex }, limited: extractionLimited };
}

function pageFailure(status) {
  if (status === 429) return new IrisError(429, 'A fonte pediu uma pausa. Aguarde antes de tentar novamente.');
  if ([401, 403].includes(status)) return new IrisError(403, 'A fonte recusou o acesso a este conteúdo.');
  if (status === 404) return new IrisError(404, 'A fonte não encontrou esta página.');
  return new IrisError(502, 'A fonte não disponibilizou o conteúdo solicitado.');
}

async function readPage(url, network, signal, parse, root) {
  const { response, url: page } = await network.read(url, accept, signal,
    destination => destination.hostname.replace(/^www\./, '') === root.hostname.replace(/^www\./, ''));
  if (!response.ok) {
    await response.body?.cancel();
    throw pageFailure(response.status);
  }
  const type = response.headers.get('Content-Type')?.split(';')[0].trim() ?? '';
  const headerPolicy = robotDirectives(response.headers.get('X-Robots-Tag'));
  if (imageType.test(type)) {
    await response.body?.cancel();
    return { page, pictures: headerPolicy.noimageindex ? [] : [{ rank: 5, linked: null, item: {
      file: page.href, name: filename(page), title: null, page: page.href, source: null, credit: '', preview: null, size: null,
      discovery: { strategy: 'direct-image' },
    } }], links: [], policy: headerPolicy };
  }
  if (!/^(?:text\/html|application\/xhtml\+xml)$/i.test(type)) {
    await response.body?.cancel();
    throw new IrisError(415, 'A fonte não retornou HTML ou uma imagem compatível.');
  }
  const result = await parse(await readBytes(response, htmlBudget, signal), page, network);
  return { page, ...result, pictures: headerPolicy.noimageindex || result.policy?.noimageindex ? [] : result.pictures,
    links: headerPolicy.nofollow || result.policy?.nofollow ? [] : result.links, policy: {
      nofollow: headerPolicy.nofollow || result.policy?.nofollow || false,
      noimageindex: headerPolicy.noimageindex || result.policy?.noimageindex || false,
    } };
}

export async function discoverPublic(root, cursor, network, signal, parse = inspectPage) {
  const initial = cursor ?? { queue: [[root.pathname + root.search, 0]], visited: [], origin: root.origin, limited: false };
  const queue = initial.queue.map(entry => [...entry]);
  const visited = new Set(initial.visited);
  const items = new Map();
  const reasons = new Set(initial.reasons ?? []);
  let limited = initial.limited;
  let origin = initial.origin;
  let skipped = 0;
  let scanned = 0;
  let reads = initial.reads ?? visited.size;
  let policyRestricted = 0;
  const deadline = Date.now() + batchTime;
  const markLimit = reason => { limited = true; reasons.add(reason); };
  const state = () => ({ queue, visited: [...visited], origin, limited, reads, reasons: [...reasons] });
  const stateBytes = () => new TextEncoder().encode(JSON.stringify(state())).length;

  // Retain the frontier. A partially consumed page is read again with an
  // offset; the extra read counts against the same global exploration budget.
  for (let count = 0; queue.length && count < pageBudget && reads < totalBudget; count++) {
    signal.throwIfAborted();
    if (count > 0 && Date.now() >= deadline) break;
    const [path, depth, offset = 0] = queue.shift();
    const isFirst = !reads;
    const current = network.url(origin + path);
    if (!current || current.origin !== origin || (visited.has(path) && !offset)) continue;
    visited.add(path);
    reads++;
    let result;
    try { result = await readPage(current, network, signal, parse, root); }
    catch (error) {
      signal.throwIfAborted();
      if (isFirst || error.status === 429) throw error;
      skipped++;
      if (error.status === 403) policyRestricted++;
      if (offset) markLimit('resume-unavailable');
      continue;
    }
    scanned++;
    if (isFirst) origin = result.page.origin;
    const finalPath = result.page.pathname + result.page.search;
    if (!offset && finalPath !== path && visited.has(finalPath)) continue;
    visited.add(finalPath);
    if (result.limited) markLimit('extraction');
    if (result.policy?.nofollow || result.policy?.noimageindex) policyRestricted++;
    if (!offset) for (const href of result.links) {
      const url = network.url(href);
      if (!url || url.origin !== origin) continue;
      const candidate = url.pathname + url.search;
      if (url.href === result.page.href || visited.has(candidate) || queue.some(([queued]) => queued === candidate)) continue;
      if (depth >= maxDepth) { markLimit('depth'); continue; }
      if (queue.length >= queueBudget) { markLimit('queue'); continue; }
      queue.push([candidate, depth + 1]);
      if (stateBytes() > cursorBudget) { queue.pop(); markLimit('cursor'); }
    }
    // Keep thumbnail evidence if the linked detail page is unavailable.
    // Rank strong content above weak/social fallback without dropping all
    // other media just because an image has a direct original link.
    const available = [...result.pictures].sort((a, b) => b.rank - a.rank);
    const strongest = Math.max(0, ...available.map(picture => picture.rank));
    const eligible = strongest >= 3 ? available.filter(picture => picture.rank >= 3) : available;
    for (let index = offset; index < eligible.length; index++) {
      const { item } = eligible[index];
      if (items.size >= maxItems && !items.has(item.file)) {
        // Resume the same final page, ahead of the remaining frontier.
        if (queue.length >= queueBudget) { queue.pop(); markLimit('queue'); }
        queue.unshift([finalPath, depth, index]);
        if (stateBytes() > cursorBudget) { queue.shift(); markLimit('cursor'); }
        break;
      }
      const previous = items.get(item.file);
      if (previous) {
        Object.assign(previous, mergeContent(previous, item));
        if (!previous.credit && item.credit) {
          previous.artists = item.artists;
          previous.credit = item.credit;
        }
      } else {
        items.set(item.file, { ...item, discovery: { strategy: item.discovery?.strategy ?? 'html-img', depth } });
      }
    }
    if (items.size >= maxItems) break;
  }
  if (queue.length && reads >= totalBudget) markLimit('total-pages');
  // Never emit a signed cursor beyond its payload budget, even after a redirect.
  while (queue.length && stateBytes() > cursorBudget) { queue.pop(); markLimit('cursor'); }
  const more = queue.length > 0 && reads < totalBudget;
  const strategies = {};
  for (const item of items.values()) strategies[item.discovery.strategy] = (strategies[item.discovery.strategy] ?? 0) + 1;
  return {
    label: new URL(origin).hostname,
    items: [...items.values()],
    cursor: more ? state() : null,
    limited, skipped,
    discovery: { mode: 'public', scanned, totalReads: reads, queued: more ? queue.length : 0,
      policyRestricted, limitReasons: [...reasons], strategies,
      status: items.size ? 'found' : more ? 'continue' : limited ? 'limited' : policyRestricted ? 'policy-restricted' : 'no-public-image-evidence' },
  };
}
