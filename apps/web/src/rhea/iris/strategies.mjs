import { artistCredits, contentMetadata, mergeContent } from './content.mjs';

// Data-only extraction. No execution of hydration scripts or inferred API calls.
const maxJsonBytes = 64 * 1024;
const maxNodes = 500;
const maxDepth = 12;
const imageExtension = /\.(?:avif|gif|jpe?g|jfif|png|webp)(?:[?#]|$)/i;
const imageMime = /^image\/(?:avif|gif|jpeg|png|webp)$/i;
const decorativeKey = /avatar|profile(?:picture|photo|image)|favicon|logo|icon|sprite|tracking|placeholder|badge|thumbnail|preview/i;
const imageKeys = /^(?:image|images|imageUrl|imageUrls|image_url|image_urls|photo|photos|picture|pictures|primaryImageOfPage|contentUrl|originalImage|original_image|fullImage|full_image)$/i;
const mediaKeys = /^(?:media|attachments|assets|associatedMedia)$/i;
const unsafeKeys = /^(?:__proto__|prototype|constructor|auth|session|cookies?|credentials|secrets?|tokens?|config|settings|analytics|user|users|viewer|account|comments?|recommendations?|suggestions?|navigation|ads?|advertisements?)$/i;
const safeUrlString = value => typeof value === 'string' && value.length <= 1500 &&
  (/^(?:https:\/\/|\/[^/]|\.\.?\/|\/\/)/i.test(value) ||
    (/^[a-z0-9_~.-][^:\s]*$/i.test(value) && imageExtension.test(value)));
const isImageExtension = value => typeof value === 'string' && imageExtension.test(value);
const matchesString = (pattern, value) => typeof value === 'string' && pattern.test(value);
const clean = value => typeof value === 'string' ? value.trim().slice(0, 180) : '';
const typeNames = value => (Array.isArray(value) ? value : [value]).filter(x => typeof x === 'string');

export function structuredEvidence(raw, strategy = 'json-ld') {
  if (typeof raw !== 'string' || raw.length > maxJsonBytes || new TextEncoder().encode(raw).length > maxJsonBytes) return { images: [], links: [], limited: true };
  let data;
  try { data = JSON.parse(raw); } catch { return { images: [], links: [], limited: false }; }
  const pending = [{ node: data, depth: 0, context: 'record', title: '', artists: [], content: contentMetadata() }];
  const found = [];
  const links = new Set();
  const seen = new Map();
  let limited = false;
  const add = (value, title, artists, content) => {
    if (!safeUrlString(value)) return;
    const previous = seen.get(value);
    if (previous) {
      previous.title ||= clean(title);
      if (!previous.artists.length && artists.length) {
        previous.artists = artists;
        previous.credit = artists.map(artist => artist.name).join(', ');
      }
      Object.assign(previous, mergeContent(previous, content));
      return;
    }
    if (found.length >= 250) { limited = true; return; }
    const candidate = { value, title: clean(title), artists, credit: artists.map(artist => artist.name).join(', '), strategy, ...content };
    seen.set(value, candidate);
    found.push(candidate);
  };
  let inspected = 0;
  while (pending.length && inspected++ < maxNodes && found.length < 250) {
    const { node, depth, context, title: inheritedTitle, artists: inheritedArtists, content: inheritedContent } = pending.shift();
    if (depth > maxDepth) { limited = true; continue; }
    if (typeof node === 'string') {
      if (context === 'image' || (context === 'media' && isImageExtension(node))) add(node, inheritedTitle, inheritedArtists, inheritedContent);
      continue;
    }
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      if (node.length > 120) limited = true;
      for (const value of node.slice(0, 120)) {
        if (pending.length >= maxNodes) { limited = true; break; }
        pending.push({ node: value, depth: depth + 1, context, title: inheritedTitle, artists: inheritedArtists, content: inheritedContent });
      }
      continue;
    }
    const title = clean(node.caption) || clean(node.headline) || clean(node.title) || clean(node.name) || inheritedTitle;
    const author = node.creator ?? node.author ?? node.artist;
    const explicitArtists = artistCredits(author ?? node.creditText);
    const artists = explicitArtists.length ? explicitArtists : inheritedArtists;
    const content = mergeContent(contentMetadata({
      rating: node.contentRating ?? node.rating, adult: node.isAdult ?? node.nsfw,
      ai: node.aiGenerated ?? node.isAiGenerated, familyFriendly: node.isFamilyFriendly,
      sourceType: node.digitalSourceType, tags: node.keywords ?? node.tags, characters: node.characters,
    }), inheritedContent);
    const typedImage = typeNames(node['@type']).some(type => /(?:^|[/#])ImageObject$/i.test(type)) ||
      matchesString(imageMime, node.mimeType ?? node.contentType ?? node.encodingFormat) ||
      matchesString(/^(?:image|photo|picture)$/i, node.type ?? node.mediaType);
    const typedNonImage = matchesString(/^(?:video|audio|application)\//i, node.mimeType ?? node.contentType) ||
      matchesString(/^(?:video|audio|document)$/i, node.type ?? node.mediaType);
    if (typedNonImage) continue;
    const entries = Object.entries(node);
    if (entries.length > 120) limited = true;
    const recordWithMedia = context === 'record' && !typedImage &&
      (entries.some(([key]) => imageKeys.test(key) || mediaKeys.test(key)) ||
        typeNames(node['@type']).some(type => /(?:^|[/#])(?:VisualArtwork|CreativeWork|ImageGallery|CollectionPage|ListItem)$/i.test(type)));
    if (recordWithMedia && links.size < 250) {
      for (const candidate of [node.permalink, node.url, node.item]) {
        if (safeUrlString(candidate) && !isImageExtension(candidate)) links.add(candidate);
      }
    }
    if (typedImage || context === 'image' || context === 'media') {
      const candidates = [node.originalUrl, node.original_url, node.fullUrl, node.full_url,
        node.contentUrl, node.imageUrl, node.image_url, node.url, node.src, node.href];
      const best = candidates.find(value => safeUrlString(value) &&
        (typedImage || context === 'image' || isImageExtension(value)));
      if (best) add(best, title, artists, content);
    }
    for (const [key, value] of entries.slice(0, 120)) {
      if (pending.length >= maxNodes) { limited = true; break; }
      if (unsafeKeys.test(key) || decorativeKey.test(key)) continue;
      // Only explicit image fields may contribute arbitrary URL strings. Other
      // data is traversed as records, never as arbitrary URL inventories.
      const nextContext = imageKeys.test(key) ? 'image' : mediaKeys.test(key) ? 'media' : 'record';
      if (nextContext === 'record' && (typeof value !== 'object' || !value)) continue;
      // A contentUrl is only media in an image context or a typed image record.
      if (key === 'contentUrl' && !typedImage && context !== 'image' && !isImageExtension(value)) continue;
      // Avoid collecting alternate resolutions of an already selected image object.
      if ((typedImage || context === 'image') && /^(?:contentUrl|imageUrl|image_url)$/i.test(key) &&
        [node.originalUrl, node.original_url, node.fullUrl, node.full_url, node.contentUrl, node.imageUrl, node.image_url, node.url, node.src, node.href]
          .some(candidate => safeUrlString(candidate))) continue;
      pending.push({ node: value, depth: depth + 1, context: nextContext, title, artists, content });
    }
  }
  return { images: found, links: [...links], limited: limited || pending.length > 0 };
}

export function robotDirectives(value) {
  const tokens = String(value ?? '').toLowerCase().split(/[\s,;:]+/);
  return { nofollow: tokens.includes('nofollow') || tokens.includes('none'), noimageindex: tokens.includes('noimageindex') };
}
