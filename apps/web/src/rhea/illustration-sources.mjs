import { artworkId, artworkLink, artistId } from './pixiv.mjs';

export const illustrationRootName = 'Illusts';
export const illustrationCollections = ['Portfolio', 'Pixiv', 'Shaft', 'Danbooru'];
export const normalizedFolderName = name => name.trim().toLowerCase();
export const illustrationCollection = name => illustrationCollections.find(collection =>
  normalizedFolderName(collection) === normalizedFolderName(name));

function sourceUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function descriptionSources(description = '') {
  if (typeof description !== 'string') return [];
  const urls = description.match(/https?:\/\/[^\s<>"'`{}]+/giu) ?? [];
  return [...new Set(urls.map(value => {
    let url = value.replace(/[.,;!?]+$/u, '');
    for (const [opening, closing] of [['(', ')'], ['[', ']']]) {
      while (url.endsWith(closing) && url.split(closing).length > url.split(opening).length) url = url.slice(0, -1);
    }
    return sourceUrl(url);
  }).filter(Boolean))];
}

export function manifestSources(manifest, path) {
  if (!Array.isArray(manifest?.arquivos) || manifest.arquivos.length > 500) {
    throw new Error('O manifesto de origens da Íris é inválido.');
  }
  return manifest.arquivos.filter(entry => typeof entry?.arquivo === 'string' && entry.arquivo.normalize('NFC') === path.normalize('NFC'))
    .flatMap(entry => [entry.pagina, entry.fonte, ...(Array.isArray(entry.outras_origens) ? entry.outras_origens.slice(0, 500) : [])]
      .map(sourceUrl).filter(Boolean));
}

export function filenameSource(name, collection, parentName) {
  if (collection === 'Pixiv' || (collection === 'Shaft' && (artistId(parentName) || /_p[0-9]+\.[^.]+$/i.test(name)))) {
    return artworkLink(artworkId(name));
  }
  const post = collection === 'Danbooru' && /(?:^|[ _-])danbooru-([1-9][0-9]{0,19})\.[a-z0-9]+$/i.exec(name);
  return post ? 'https://danbooru.donmai.us/posts/' + post[1] : null;
}

export function appendSourceLinks(description, links) {
  const existing = new Set(descriptionSources(description));
  const additions = [...new Set(links)].filter(url => !existing.has(url));
  if (!additions.length) return description;
  const heading = 'Origens da ilustração (RHEA)';
  const text = description.includes('\n\n' + heading + '\n') || description.startsWith(heading + '\n')
    ? description + '\n' : (description ? description + '\n\n' : '') + heading + '\n';
  return text + additions.join('\n');
}
