// The Telegram cloud: one private forum supergroup, one topic per folder, one document per file.
// The browser, the Pages Function and the MTProto connector all read this file, so none of them
// trusts a shape it did not validate here.

export const cloudPart = 512 * 1024;
// A browser request carries up to four upload parts (2 MiB) and returns up to 2 MiB of a download.
export const cloudPartsPerRequest = 4;
export const cloudChunk = 2 * 1024 * 1024;
// Telegram permits 4000 parts on standard accounts and 8000 on Premium accounts.
export const cloudStandardMaxBytes = 4000 * cloudPart;
export const cloudMaxBytes = 8000 * cloudPart;
const cloudDownloadMaxBytes = 4 * 1024 ** 3;
export const cloudPageSize = 40;
export const cloudBigFile = 10 * 1024 * 1024;
export const cloudResponseLimit = 256 * 1024;
export const catalogSources = Object.freeze(['archive', 'backup', 'hosting']);
export const catalogRoles = Object.freeze({ archive: ['original', 'requests', 'organized'], backup: ['backup'], hosting: ['hosting'] });
export const catalogTopicLimit = 120;

const GET = 'GET';
const POST = 'POST';
export const cloudOperations = Object.freeze({
  folders: GET, files: GET, newfolder: POST, remove: POST, download: GET,
  catalog: GET, entries: GET,
  uploadstart: POST, uploadpart: POST, uploadfinish: POST, uploadcancel: POST,
});

const statuses = {
  unconfigured: 200, disconnected: 200, cloud_folders: 200, cloud_files: 200, cloud_folder: 200,
  cloud_catalog: 200, cloud_entries: 200,
  cloud_upload: 200, cloud_uploaded: 200, cloud_removed: 200, cloud_cancelled: 200,
  access_required: 401, not_allowed: 403, cloud_not_found: 404, method_not_allowed: 405, invalid_request: 400,
  cloud_too_large: 413, cloud_disabled: 409, cloud_unavailable: 409, cloud_forbidden: 409, cloud_changed: 409,
  account_mismatch: 409, busy: 409, expired: 409, rate_limited: 429, unavailable: 503,
};
export const cloudStates = Object.freeze(Object.keys(statuses));

export const cloudId = value => Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
export const uploadToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value);
const integer = (value, max = Number.MAX_SAFE_INTEGER) => typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value) &&
  Number(value) <= max ? Number(value) : null;
const identifier = value => {
  const id = integer(value, 2_147_483_647);
  return id && id > 0 ? id : null;
};

// Names are display text and a filename attribute: no separators, no control or bidi characters.
const unsafe = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩\\/:*?"<>|]/g;
export function cloudName(value, limit = 120) {
  if (typeof value !== 'string') return '';
  const clean = value.normalize('NFC').replace(unsafe, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+/, '').trim();
  if (clean.length <= limit) return clean;
  const dot = clean.lastIndexOf('.');
  const extension = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : '';
  return clean.slice(0, limit - extension.length).trimEnd() + extension;
}

export function cloudMime(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,100}$/i.test(value)
    ? value.toLowerCase() : 'application/octet-stream';
}

const extensions = {
  image: 'avif bmp gif heic jpeg jpg png svg tif tiff webp',
  video: 'avi mkv mov mp4 mpeg mpg webm wmv',
  audio: 'aac flac m4a mp3 ogg opus wav',
  pdf: 'pdf', book: 'azw3 cbr cbz epub mobi',
  archive: '7z bz2 gz rar tar tgz xz zip zst',
  text: 'csv json log md txt xml yaml yml',
  document: 'doc docx ods odt ppt pptx rtf xls xlsx',
  code: 'astro css html js jsx mjs py sh ts tsx',
};
export const cloudKinds = Object.freeze(['image', 'video', 'audio', 'pdf', 'book', 'archive', 'text', 'document', 'code', 'other']);

export function cloudKind(name, mime) {
  const extension = typeof name === 'string' ? name.toLowerCase().split('.').pop() : '';
  for (const [kind, list] of Object.entries(extensions)) if (list.split(' ').includes(extension)) return kind;
  const type = typeof mime === 'string' ? mime.split('/')[0] : '';
  return ['image', 'video', 'audio'].includes(type) ? type : mime === 'application/pdf' ? 'pdf' : 'other';
}

function body(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key)) ? value : null;
}

// Validates the query string (GET) or the JSON body (POST) of one operation. Returns the clean input or null.
export function cloudInput(operation, query, value) {
  const params = query instanceof URLSearchParams ? query : new URLSearchParams(query ?? '');
  const keys = [...params.keys()];
  const only = allowed => keys.every(key => allowed.includes(key)) && new Set(keys).size === keys.length;
  switch (operation) {
    case 'folders': return keys.length === 0 ? {} : null;
    case 'catalog': return keys.length === 0 ? {} :
      only(['role']) && params.get('role') === 'organized' ? { role: 'organized' } : null;
    case 'entries': {
      if (!only(['source', 'folder', 'before', 'q', 'role'])) return null;
      const source = params.get('source');
      const role = params.get('role');
      if (role !== null && (role !== 'organized' || source !== 'archive')) return null;
      const folder = params.has('folder') ? identifier(params.get('folder')) : null;
      const before = params.has('before') ? integer(params.get('before'), 2_147_483_647) : 0;
      const q = cloudName(params.get('q') ?? '', 80);
      return catalogSources.includes(source) && (!params.has('folder') || folder) && before !== null && (folder || q) ?
        { source, ...(role && { role }), ...(folder && { folder }), before, ...(q && { q }) } : null;
    }
    case 'files': {
      if (!only(['folder', 'before', 'q'])) return null;
      const folder = params.has('folder') ? identifier(params.get('folder')) : null;
      const before = params.has('before') ? integer(params.get('before'), 2_147_483_647) : 0;
      const q = cloudName(params.get('q') ?? '', 80);
      if ((params.has('folder') && (!folder || folder < 2)) || before === null || (!folder && !q)) return null;
      return { ...(folder && { folder }), before, ...(q && { q }) };
    }
    case 'download': {
      if (!only(['id', 'offset', 'length'])) return null;
      const id = identifier(params.get('id'));
      const offset = integer(params.get('offset') ?? '', cloudDownloadMaxBytes);
      const length = integer(params.get('length') ?? '', cloudChunk);
      return id && offset !== null && length && offset % 4096 === 0 && length % 4096 === 0 ? { id, offset, length } : null;
    }
    case 'uploadpart': {
      if (!only(['id', 'index'])) return null;
      const index = integer(params.get('index') ?? '', Math.ceil(cloudMaxBytes / cloudPart));
      return uploadToken(params.get('id')) && index !== null ? { id: params.get('id'), index } : null;
    }
    case 'newfolder': {
      if (keys.length || !body(value, ['name'])) return null;
      const name = cloudName(value.name, 100);
      return name ? { name } : null;
    }
    case 'remove': {
      if (keys.length || !body(value, ['id', 'folder', 'confirm']) || value.confirm !== true) return null;
      return cloudId(value.id) && cloudId(value.folder) && value.folder > 1 ? { id: value.id, folder: value.folder, confirm: true } : null;
    }
    case 'uploadstart': {
      if (keys.length || !body(value, ['name', 'size', 'mime', 'folder'])) return null;
      const name = cloudName(value.name, 180);
      const valid = name && Number.isSafeInteger(value.size) && value.size > 0 && cloudId(value.folder) && value.folder > 1;
      if (!valid || value.size > cloudMaxBytes) return null;
      return { name, size: value.size, mime: cloudMime(value.mime), folder: value.folder };
    }
    case 'uploadfinish': {
      if (keys.length || !body(value, ['id', 'caption']) || !uploadToken(value.id)) return null;
      const caption = value.caption === undefined ? '' : cloudName(value.caption, 400);
      return { id: value.id, ...(caption && { caption }) };
    }
    case 'uploadcancel':
      return !keys.length && body(value, ['id']) && uploadToken(value.id) ? { id: value.id } : null;
    default: return null;
  }
}

export const cloudPartCount = size => Math.ceil(size / cloudPart);

const long = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
export function cloudFile(value) {
  if (!value || !cloudId(value.id) || !cloudId(value.folder)) return null;
  const name = cloudName(value.name, 180) || 'arquivo';
  const mime = cloudMime(value.mime);
  const size = long(value.size);
  if (size === undefined) return null;
  return { id: value.id, folder: value.folder, name, size, mime, kind: cloudKind(name, mime),
    ...(long(value.date) !== undefined && { date: value.date }),
    ...(typeof value.caption === 'string' && value.caption && { caption: value.caption.slice(0, 400) }) };
}

export function cloudFolder(value) {
  if (!value || !cloudId(value.id) || value.id < 2 || typeof value.title !== 'string') return null;
  return { id: value.id, title: cloudName(value.title, 128) || 'Pasta ' + value.id,
    ...(value.closed === true && { closed: true }) };
}

const catalogStatus = value => ['ready', 'partial', 'unavailable', 'blocked'].includes(value);
const catalogLink = (value, id) => typeof value === 'string' &&
  new RegExp('^https://t\\.me/c/[1-9][0-9]{1,18}/' + id + '$').test(value) ? value : undefined;
function catalogTopic(value, source) {
  if (!value || !cloudId(value.id) || !catalogRoles[source]?.includes(value.role) ||
      (value.id === 1 && value.role !== 'requests')) return null;
  const title = cloudName(value.title, 128);
  const link = catalogLink(value.link, value.id);
  return title && link ? { id: value.id, title, link, role: value.role, ...(value.closed === true && { closed: true }) } : null;
}

function catalogFile(value, source) {
  const file = cloudFile(value);
  if (!file || !catalogRoles[source]?.includes(value.role) ||
      (file.folder === 1 && value.role !== 'requests')) return null;
  const media = uploadToken(value.media) ? value.media : undefined;
  const link = catalogLink(value.link, file.id);
  const topic = cloudName(value.topic, 128);
  if (!media || !link || !topic) return null;
  const title = cloudName(value.title, 120);
  const fansub = cloudName(value.fansub, 80);
  const edition = cloudName(value.edition, 120);
  const entryType = ['episode', 'film', 'ova', 'special'].includes(value.entryType) ? value.entryType : undefined;
  const season = Number.isInteger(value.season) && value.season >= 0 && value.season <= 999 ? value.season : undefined;
  const episode = Number.isSafeInteger(value.episode) && value.episode >= 0 && value.episode <= 99999 ? value.episode : undefined;
  const part = Number.isInteger(value.part) && value.part > 0 && value.part <= 9999 ? value.part : undefined;
  return { ...file, source, media, link, topic, role: value.role, ...(title && { title }), ...(fansub && { fansub }),
    ...(entryType && { entryType }), ...(edition && { edition }), ...(part !== undefined && { part }),
    ...(uploadToken(value.album) && { album: value.album }),
    ...(season !== undefined && { season }), ...(episode !== undefined && { episode }) };
}

// The only response bodies the browser ever sees. `operation` pins each state to the route that may produce it.
const allowed = {
  folders: ['cloud_folders'], files: ['cloud_files'], newfolder: ['cloud_folder'], remove: ['cloud_removed'],
  catalog: ['cloud_catalog'], entries: ['cloud_entries'],
  uploadstart: ['cloud_upload'], uploadpart: ['cloud_upload'], uploadfinish: ['cloud_uploaded'], uploadcancel: ['cloud_cancelled'],
  download: [],
};
const everywhere = ['unconfigured', 'disconnected', 'access_required', 'not_allowed', 'method_not_allowed', 'invalid_request',
  'cloud_disabled', 'cloud_unavailable', 'cloud_forbidden', 'cloud_changed', 'cloud_not_found', 'cloud_too_large',
  'account_mismatch', 'busy', 'expired', 'rate_limited', 'unavailable'];

export function cloudResult(state, extra = {}, operation) {
  const status = Object.hasOwn(statuses, state) ? statuses[state] : null;
  if (!status) return cloudResult('unavailable');
  if (operation && !everywhere.includes(state) && !(allowed[operation] ?? []).includes(state)) return cloudResult('unavailable');
  const out = { state };
  if (state === 'cloud_catalog') {
    if (!Array.isArray(extra.sources) || extra.sources.length > catalogSources.length || !long(extra.checkedAt)) return cloudResult('unavailable');
    out.checkedAt = extra.checkedAt;
    out.sources = [];
    for (const source of extra.sources) {
      if (!source || !catalogSources.includes(source.key) || !catalogStatus(source.status) ||
          !Array.isArray(source.topics) || source.topics.length > catalogTopicLimit || out.sources.some(row => row.key === source.key)) return cloudResult('unavailable');
      const topics = source.topics.map(topic => catalogTopic(topic, source.key));
      if (topics.includes(null) || new Set(topics.map(topic => topic.id)).size !== topics.length) return cloudResult('unavailable');
      out.sources.push({ key: source.key, status: source.status, topics });
    }
  }
  if (state === 'cloud_entries') {
    const { source, status: coverage, next } = extra;
    if (!catalogSources.includes(source) || !catalogStatus(coverage) || !long(extra.checkedAt) ||
        !(next === null || cloudId(next)) || !Array.isArray(extra.files) || extra.files.length > cloudPageSize) return cloudResult('unavailable');
    const files = extra.files.map(file => catalogFile(file, source));
    if (files.includes(null) || new Set(files.map(file => file.id)).size !== files.length) return cloudResult('unavailable');
    Object.assign(out, { source, status: coverage, next, files, checkedAt: extra.checkedAt });
  }
  if (state === 'cloud_folders') {
    const folders = Array.isArray(extra.folders) ? extra.folders.map(cloudFolder) : null;
    if (!folders || folders.length > 500 || folders.includes(null) || new Set(folders.map(item => item.id)).size !== folders.length) return cloudResult('unavailable');
    out.folders = folders;
    if (extra.readOnly === true) out.readOnly = true;
    if (extra.viewOnly === true) out.viewOnly = true;
    if (!out.readOnly && !out.viewOnly && (extra.uploadMaxBytes === cloudStandardMaxBytes || extra.uploadMaxBytes === cloudMaxBytes)) {
      out.uploadMaxBytes = extra.uploadMaxBytes;
    }
  }
  if (state === 'cloud_files') {
    const files = Array.isArray(extra.files) ? extra.files.map(cloudFile) : null;
    const next = extra.next === null || cloudId(extra.next) ? extra.next : undefined;
    if (!files || files.length > cloudPageSize || files.includes(null) || next === undefined ||
        new Set(files.map(item => item.id)).size !== files.length) return cloudResult('unavailable');
    out.files = files;
    out.next = next;
  }
  if (state === 'cloud_folder') {
    const folder = cloudFolder(extra.folder);
    if (!folder) return cloudResult('unavailable');
    out.folder = folder;
    if (extra.existing === true) out.existing = true;
  }
  if (state === 'cloud_upload') {
    const upload = extra.upload;
    if (!upload || !uploadToken(upload.id) || !Number.isInteger(upload.parts) || upload.parts < 1 ||
        upload.parts > cloudPartCount(cloudMaxBytes) || !Number.isInteger(upload.received) ||
        upload.received < 0 || upload.received > upload.parts) return cloudResult('unavailable');
    out.upload = { id: upload.id, parts: upload.parts, received: upload.received, part: cloudPart, perRequest: cloudPartsPerRequest };
  }
  if (state === 'cloud_uploaded') {
    const file = cloudFile(extra.file);
    if (!file) return cloudResult('unavailable');
    out.file = file;
  }
  if (state === 'cloud_removed' && cloudId(extra.id)) out.id = extra.id;
  if (state === 'rate_limited') {
    const wait = Number.isInteger(extra.retryAfter) && extra.retryAfter > 0 && extra.retryAfter <= 86_400 ? extra.retryAfter : undefined;
    if (wait) out.retryAfter = wait;
  }
  return Response.json(out, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      ...(out.retryAfter ? { 'Retry-After': String(out.retryAfter) } : {}) },
  });
}

// Reads at most `limit` bytes of a request or response body.
export async function boundedBytes(source, limit) {
  const reader = source.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Body too large.');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  return bytes;
}

export const cloudFormatSize = bytes => {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return (unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)).toString().replace('.', ',') + ' ' + units[unit];
};
