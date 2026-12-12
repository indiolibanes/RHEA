import { artistFolder } from '../pixiv.mjs';
import { artistCredits } from './content.mjs';

const reserved = /^(?:R18|AI|Pixiv|Para revisar|origens\.json|Artista não identificado|CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:$|\.)/i;

const encoder = new TextEncoder();

export function safeName(input, length = 135, byteLimit = 220) {
  const clean = String(input ?? '').normalize('NFC').replace(/\p{Cf}/gu, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/^[. ]+/, '');
  const characters = [...clean].slice(0, length);
  let bytes = 0;
  let end = 0;
  while (end < characters.length) {
    bytes += encoder.encode(characters[end]).byteLength;
    if (bytes > byteLimit) break;
    end++;
  }
  return characters.slice(0, end).join('').replace(/[. ]+$/, '') || 'imagem';
}

export function archiveFolders() {
  const folders = new Map();
  const names = new Set();
  return item => {
    const category = [item.fromDanbooru && 'Pixiv', item.sourceDeleted === true && 'Para revisar', item.adult === true && 'R18', item.ai === true && 'AI'].filter(Boolean);
    let folder = 'Artista não identificado';
    const artists = artistCredits(item.artists?.length ? item.artists : item.credit)
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR') || (a.id ?? '').localeCompare(b.id ?? ''));
    if (artists.length) {
      const key = JSON.stringify(artists.map(({ name, id }) => id ?? name));
      folder = folders.get(key);
      if (!folder) {
        const label = artists.map(({ name, id }) => item.platform === 'pixiv' && id
          ? artistFolder(safeName(name, 70, 160), id)
          : safeName(name, 70) + (id ? ' (' + id + ')' : '')).join(' & ');
        const base = (reserved.test(label) ? '_' : '') + safeName(label, 100);
        folder = base;
        for (let index = 2; names.has(folder.toLowerCase()); index++) folder = base + ' (' + index + ')';
        folders.set(key, folder);
        names.add(folder.toLowerCase());
      }
    }
    return [...category, folder].join('/');
  };
}

const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif' };

export function zipEntryName(folder, index, item, title, mime) {
  const original = item.name.replace(/\.[a-z0-9]+$/i, '');
  if (item.platform === 'pixiv') {
    const stem = title ? safeName(title, 110, item.fromDanbooru ? 155 : 182) + ' ' + original : original;
    const prefix = item.fromDanbooru ? 'danbooru-' + item.fromDanbooru + ' ' : '';
    return folder + '/' + prefix + stem + '.' + extensions[mime];
  }
  return folder + '/' + String(index).padStart(3, '0') + '-' + safeName(title || original) + '.' + extensions[mime];
}
