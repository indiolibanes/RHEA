// File-type glyphs for the Drive explorers: one outline family (24px grid, 1.6 stroke), tinted by kind in explorer.css.
// The glyphs are decorative; the visible name and the kind label carry the meaning.
const svgNamespace = 'http://www.w3.org/2000/svg';

const page = 'M7 3h7l5 5v13H7z M14 3v5h5';
const paths = {
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  image: 'M4 5h16v14H4z M8.5 10.5a1.5 1.5 0 1 0 0-.01 M4 17l5-5 4 4 3-3 4 4',
  video: 'M4 6h12v12H4z M16 10.5l5-3v9l-5-3',
  audio: 'M9 18V6l10-2v12 M9 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z M19 16a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z',
  pdf: page + ' M10 14h1.5a1.5 1.5 0 0 0 0-3H10v6 M15 17v-6h2 M15 14h1.5',
  doc: page + ' M10 13h6 M10 16h6 M10 19h3',
  sheet: page + ' M10 12h6v7h-6z M10 15.5h6 M13 12v7',
  slides: page + ' M10 12h6v5h-6z M13 17v2',
  archive: page + ' M12 3v8 M10.5 6h3 M10.5 9h3 M10.5 14h3v4h-3z',
  text: page + ' M10 13h6 M10 16h6',
  code: 'M9 8l-4 4 4 4 M15 8l4 4-4 4 M13 6l-2 12',
  shortcut: 'M5 5h8 M5 5v14h14v-8 M11 13l9-9 M14 4h6v6',
  other: page,
  // interface glyphs
  chevron: 'M9 6l6 6-6 6',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  rename: 'M4 20h4L19 9l-4-4L4 16z M13.5 6.5l4 4',
  move: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 13h6 M13 10l3 3-3 3',
  search: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z M20 20l-4.8-4.8',
  close: 'M6 6l12 12 M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  plus: 'M12 5v14 M5 12h14',
  shield: 'M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z M9 12l2 2 4-4',
};

export function glyph(name, className = 'fx-glyph') {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', className);
  const path = document.createElementNS(svgNamespace, 'path');
  path.setAttribute('d', paths[name] ?? paths.other);
  svg.append(path);
  return svg;
}

const labels = {
  folder: 'Pasta', image: 'Imagem', video: 'Vídeo', audio: 'Áudio', pdf: 'PDF', doc: 'Documento', sheet: 'Planilha',
  slides: 'Apresentação', archive: 'Arquivo compactado', text: 'Texto', code: 'Código', shortcut: 'Atalho', other: 'Arquivo',
};

const byExtension = {
  pdf: 'pdf', doc: 'doc', docx: 'doc', odt: 'doc', rtf: 'doc', xls: 'sheet', xlsx: 'sheet', ods: 'sheet', csv: 'sheet', tsv: 'sheet',
  ppt: 'slides', pptx: 'slides', odp: 'slides', zip: 'archive', rar: 'archive', '7z': 'archive', tar: 'archive', gz: 'archive',
  txt: 'text', md: 'text', json: 'code', js: 'code', mjs: 'code', ts: 'code', css: 'code', html: 'code', xml: 'code', yml: 'code',
  yaml: 'code', py: 'code', mkv: 'video', mp4: 'video', webm: 'video', mov: 'video', avi: 'video', mp3: 'audio', flac: 'audio',
  wav: 'audio', ogg: 'audio', m4a: 'audio', png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image',
  avif: 'image',
};

export function fileKind(file) {
  const mime = String(file?.mimeType ?? '').toLowerCase();
  if (mime === 'application/vnd.google-apps.folder') return 'folder';
  if (mime === 'application/vnd.google-apps.shortcut') return 'shortcut';
  if (mime === 'application/vnd.google-apps.document') return 'doc';
  if (mime === 'application/vnd.google-apps.spreadsheet') return 'sheet';
  if (mime === 'application/vnd.google-apps.presentation') return 'slides';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  if (/word|opendocument\.text|rtf/.test(mime)) return 'doc';
  if (/excel|spreadsheet|csv/.test(mime)) return 'sheet';
  if (/powerpoint|presentation/.test(mime)) return 'slides';
  if (/zip|rar|7z|tar|gzip/.test(mime)) return 'archive';
  if (/json|xml|javascript|typescript|html|css/.test(mime)) return 'code';
  if (mime.startsWith('text/')) return 'text';
  const extension = /\.([a-z0-9]{1,5})$/i.exec(String(file?.name ?? ''))?.[1]?.toLowerCase();
  return byExtension[extension] ?? 'other';
}

export const kindLabel = kind => labels[kind] ?? labels.other;

// A tinted tile (Spectrum-style) holding the outline glyph for the file's kind.
export function fileIcon(kind) {
  const tile = document.createElement('span');
  tile.className = 'fx-icon';
  tile.dataset.kind = kind;
  tile.setAttribute('aria-hidden', 'true');
  tile.append(glyph(kind));
  return tile;
}

const dateFormat = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'short', year: 'numeric' });
export function shortDate(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? dateFormat.format(date) : '';
}
