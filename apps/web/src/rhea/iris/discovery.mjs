import { IrisError } from './public-network.mjs';
import { maxItems, readBytes } from './limits.mjs';

const formats = /\.(?:avif|gif|jpe?g|jfif|png|webp)$/i;
const imageType = /^image\/(?:avif|gif|jpeg|png|webp)$/i;
const contentPath = /\/(?:albums?|artworks?|collections?|galler(?:y|ies)|illustrations?|media|photo(?:s)?|portfolio|posts?|projects?|works?)(?:\/|$)/i;
const excludedPath = /\/(?:api|account|auth|comments|contact|explore|followers|following|legal|likes|login|logout|privacy|register|search|settings|signup|terms)(?:\/|$)/i;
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

function pictureSources(value) {
  // srcset descriptors separate candidates; preserve commas inside a URL.
  return [...(value ?? '').matchAll(/([^\s,][^\s]*?)(?:\s+(\d+(?:\.\d+)?)([wx]))?(?:\s*,\s*|\s*$)/g)]
    .map(([, source, amount, unit]) => ({ source, width: Number(amount || 1) * (unit === 'x' ? 1024 : 1) }))
    .sort((a, b) => b.width - a.width)
    .map(candidate => candidate.source);
}

function titleText(value) {
  return typeof value === 'string' ? value.trim().slice(0, 180) || null : null;
}

export async function inspectPage(html, page, network) {
  const pictures = new Map();
  const links = new Map();
  let embedded = '';
  let anchor;

  function image(value, title, rank, linked) {
    const file = network.url(value, page);
    if (!file || decorative.test((title ?? '') + ' ' + file.pathname)) return;
    const previous = pictures.get(file.href);
    if (previous && previous.rank >= rank) return;
    if (!previous && pictures.size >= 250) return;
    pictures.set(file.href, {
      item: { file: file.href, name: filename(file), title: titleText(title), page: page.href,
        source: null, credit: '', preview: null, size: null },
      rank, linked,
    });
  }

  function link(value, priority) {
    const target = network.url(value, page);
    if (target?.origin !== page.origin || target.href === page.href || excludedPath.test(target.pathname) ||
      attachments.test(target.pathname) || formats.test(target.pathname)) return null;
    if (links.size < 250 || links.has(target.href)) {
      links.set(target.href, Math.max(priority, links.get(target.href) ?? 0));
    }
    return target.href;
  }

  function readImage(element, rank, linked = null) {
    if (['width', 'height'].some(name => /^(?:[01])(?:px)?$/.test(element.getAttribute(name) ?? ''))) return;
    const title = element.getAttribute('alt') || element.getAttribute('title');
    const choices = ['data-original', 'data-full', 'data-image', 'data-src']
      .map(attribute => element.getAttribute(attribute))
      .concat(...['data-srcset', 'srcset'].map(attribute => pictureSources(element.getAttribute(attribute))))
      .concat(element.getAttribute('src'));
    const source = choices.find(value => network.url(value, page));
    image(source, title, rank, linked);
  }

  function structuredImages(raw) {
    let value;
    try { value = JSON.parse(raw.trim()); } catch { return; }
    const pending = [value];
    for (let inspected = 0; pending.length && inspected < 500; inspected++) {
      const node = pending.shift();
      if (Array.isArray(node)) { pending.push(...node.slice(0, 120)); continue; }
      if (!node || typeof node !== 'object') continue;
      const types = [node['@type']].flat();
      if (types.some(type => /(?:^|\/)ImageObject$/.test(type ?? ''))) {
        image(node.contentUrl || node.url, node.caption || node.name, 3, null);
      }
      for (const key of ['image', 'primaryImageOfPage']) {
        for (const result of [node[key]].flat().slice(0, 100)) {
          if (typeof result === 'string') image(result, node.headline || node.name, 3, null);
          else pending.push(result);
        }
      }
      for (const key of ['@graph', 'mainEntity', 'itemListElement', 'item', 'hasPart', 'associatedMedia']) {
        if (node[key]) pending.push(node[key]);
      }
    }
  }

  const rewriter = new HTMLRewriter()
    .on('a[href]', { element(element) {
      const value = element.getAttribute('href');
      const target = network.url(value, page);
      const rel = element.getAttribute('rel')?.split(/\s+/) ?? [];
      if (target && formats.test(target.pathname)) {
        image(value, element.getAttribute('title'), 5, null);
        return;
      }
      if (rel.includes('next')) link(value, 4);
      anchor = { element, value };
      element.onEndTag(() => { if (anchor?.element === element) anchor = null; });
    } })
    .on('main a[href], article a[href], [role="main"] a[href]', { element(element) {
      const value = element.getAttribute('href');
      const target = network.url(value, page);
      const subpath = page.pathname.replace(/\/$/, '') + '/';
      if (!target) return;
      const pagination = target.pathname === page.pathname &&
        ['page', 'pagina', 'offset', 'cursor'].some(key => target.searchParams.has(key) &&
          target.searchParams.get(key) !== page.searchParams.get(key));
      if (pagination) link(value, 3);
      else if (contentPath.test(target.pathname) || (subpath !== '/' && target.pathname.startsWith(subpath))) link(value, 2);
    } })
    .on('link[rel~="next"]', { element(element) { link(element.getAttribute('href'), 4); } })
    .on('img', { element(element) { readImage(element, 1, anchor ? link(anchor.value, 1) : null); } })
    .on('main img, article img, [role="main"] img, figure img', { element(element) {
      const linked = anchor ? link(anchor.value, 3) : null;
      readImage(element, 4, linked);
    } })
    .on('picture source[srcset]', { element(element) {
      image(pictureSources(element.getAttribute('srcset')).find(value => network.url(value, page)), null, 1,
        anchor ? link(anchor.value, 1) : null);
    } })
    .on('meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"]', {
      element: element => image(element.getAttribute('content'), null, 2, null),
    })
    .on('script[type="application/ld+json"]', {
      element() { embedded = ''; },
      text(chunk) {
        if (embedded.length <= 64 * 1024) embedded += chunk.text.slice(0, 64 * 1024 + 1);
        if (chunk.lastInTextNode && embedded.length <= 64 * 1024) structuredImages(embedded);
      },
    });

  await rewriter.transform(new Response(html.stream(), { headers: { 'Content-Type': 'text/html; charset=UTF-8' } })).arrayBuffer();
  const prioritized = [...links].sort((a, b) => b[1] - a[1]).map(([href]) => href);
  return { pictures: [...pictures.values()], links: prioritized };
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
  if (imageType.test(type)) {
    await response.body?.cancel();
    return { page, pictures: [{ rank: 5, linked: null, item: {
      file: page.href, name: filename(page), title: null, page: page.href, source: null, credit: '', preview: null, size: null,
    } }], links: [] };
  }
  if (!/^(?:text\/html|application\/xhtml\+xml)$/i.test(type)) {
    await response.body?.cancel();
    throw new IrisError(415, 'A fonte não retornou HTML ou uma imagem compatível.');
  }
  return { page, ...await parse(await readBytes(response, htmlBudget, signal), page, network) };
}

export async function discoverPublic(root, cursor, network, signal, parse = inspectPage) {
  const initial = cursor ?? { queue: [[root.pathname + root.search, 0]], visited: [], origin: root.origin, limited: false };
  const queue = initial.queue;
  const visited = new Set(initial.visited);
  const items = new Map();
  let limited = initial.limited;
  let origin = initial.origin;
  let skipped = 0;
  const deadline = Date.now() + batchTime;

  // The next batch retains the frontier rather than making earlier requests again.
  for (let count = 0; queue.length && count < pageBudget && visited.size < totalBudget; count++) {
    signal.throwIfAborted();
    if (count > 0 && Date.now() >= deadline) break;
    const [path, depth] = queue.shift();
    const isFirst = !visited.size;
    const current = network.url(origin + path);
    if (!current || current.origin !== origin || visited.has(path)) continue;
    visited.add(path);
    let result;
    try { result = await readPage(current, network, signal, parse, root); }
    catch (error) {
      signal.throwIfAborted();
      if (isFirst || error.status === 429) throw error;
      skipped++;
      continue;
    }
    if (isFirst) origin = result.page.origin;
    visited.add(result.page.pathname + result.page.search);
    const scheduled = new Set();
    for (const href of result.links) {
      const url = network.url(href);
      if (!url || url.origin !== origin) continue;
      const candidate = url.pathname + url.search;
      if (url.href === result.page.href || visited.has(candidate)) continue;
      if (queue.some(([queued]) => queued === candidate)) {
        scheduled.add(href);
        continue;
      }
      if (depth >= maxDepth || queue.length >= queueBudget) { limited = true; continue; }
      const entry = [candidate, depth + 1];
      queue.push(entry);
      if (new TextEncoder().encode(JSON.stringify({ queue, visited: [...visited] })).length > cursorBudget) {
        queue.pop();
        limited = true;
        continue;
      }
      scheduled.add(href);
    }
    const available = result.pictures.filter(picture => !scheduled.has(picture.linked));
    const strongest = Math.max(0, ...available.map(picture => picture.rank));
    for (const { rank, item } of available) {
      if (strongest >= 4 ? rank < 3 : rank < strongest) continue;
      if (items.size >= maxItems && !items.has(item.file)) { limited = true; break; }
      items.set(item.file, item);
    }
    if (items.size >= maxItems) break;
  }
  const more = queue.length > 0 && visited.size < totalBudget;
  return {
    label: new URL(origin).hostname,
    items: [...items.values()],
    cursor: more ? { queue, visited: [...visited], origin, limited } : null,
    limited: limited || (queue.length > 0 && !more),
    skipped,
  };
}
