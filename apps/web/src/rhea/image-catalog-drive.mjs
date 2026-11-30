import { DriveError, driveRequest, folderType, publicFile, requireName, validId } from './drive-files.mjs';
import { previewType, textLimit } from './preview-types.mjs';

const driveFiles = 'https://www.googleapis.com/drive/v3/files';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const readScope = 'https://www.googleapis.com/auth/drive.readonly';
const writeScope = 'https://www.googleapis.com/auth/drive';
const shortcutType = 'application/vnd.google-apps.shortcut';
const googleDoc = 'application/vnd.google-apps.document';
const rasterTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const fields = 'id,name,mimeType,parents,trashed,size,createdTime,modifiedTime,md5Checksum,imageMediaMetadata(width,height),hasThumbnail,capabilities(canDownload,canRename)';
const thumbnailLimit = 2 * 1024 ** 2;
const imageLimit = 12 * 1024 ** 2;
const imagePixelLimit = 24_000_000;
const encode = new TextEncoder();
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const getUrl = (path, params) => path + '?' + new URLSearchParams(params);
const missing = () => new DriveError(404, 'Item fora da pasta do catálogo ou indisponível.');
const raster = file => rasterTypes.has(file.mimeType);
const dimension = number => Number.isSafeInteger(number) && number > 0 ? number : null;

export function imageCatalogAccess(env, sub) {
  if (!sub || env.RHEA_IMAGE_CATALOG_OWNER_SUB !== sub || !env.RHEA_IMAGE_CATALOG_SERVICE_ACCOUNT) return null;
  if (env.RHEA_IMAGE_CATALOG_COLLECTIONS === undefined) {
    return validId(env.RHEA_IMAGE_CATALOG_FOLDER_ID) ?
      [{ key: 'default', folderId: env.RHEA_IMAGE_CATALOG_FOLDER_ID, name: 'Catálogo', mode: 'read' }] : null;
  }
  try {
    const list = JSON.parse(env.RHEA_IMAGE_CATALOG_COLLECTIONS);
    if (!Array.isArray(list) || !list.length || list.length > 20) return null;
    const keys = new Set();
    const roots = new Set();
    for (const item of list) {
      if (!item || typeof item.key !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(item.key) ||
          !validId(item.folderId) || typeof item.name !== 'string' || !item.name.trim() ||
          item.name.length > 100 || !['read', 'rw'].includes(item.mode) ||
          (item.mode === 'rw' && !env.RHEA_IMAGE_CATALOG_WRITE_SERVICE_ACCOUNT) ||
          keys.has(item.key) || roots.has(item.folderId)) return null;
      keys.add(item.key);
      roots.add(item.folderId);
    }
    return list;
  } catch {
    return null;
  }
}

async function issueToken(credential, scope, fetcher) {
  try {
    const { client_email: issuer, private_key: pem } = JSON.parse(credential);
    if (!/^[a-z0-9._%-]+@[a-z0-9.-]+\.gserviceaccount\.com$/i.test(issuer) ||
        typeof pem !== 'string' || pem.length > 5000) throw new Error();
    const keyBytes = Uint8Array.from(atob(pem.replace('-----BEGIN PRIVATE KEY-----', '')
      .replace('-----END PRIVATE KEY-----', '').replace(/\s/g, '')), char => char.charCodeAt(0));
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('pkcs8', keyBytes, algorithm, false, ['sign']);
    const iat = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claims = { iss: issuer, aud: tokenEndpoint, scope, iat, exp: iat + 300 };
    const input = [header, claims].map(value => base64url(encode.encode(JSON.stringify(value)))).join('.');
    const signature = await crypto.subtle.sign(algorithm, key, encode.encode(input));
    const response = await fetcher(tokenEndpoint, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: input + '.' + base64url(new Uint8Array(signature)) }),
    });
    if (!response.ok) throw new Error();
    const { access_token: token, expires_in: duration, token_type: type } = await response.json();
    if (typeof token !== 'string' || !token || !Number.isFinite(duration) || duration < 60 ||
        String(type).toLowerCase() !== 'bearer') throw new Error();
    return { token, until: Date.now() + (Math.min(duration, 3600) - 30) * 1000 };
  } catch {
    throw new DriveError(503, 'A credencial do catálogo está indisponível.');
  }
}

// Per isolate and credential. Concurrent thumbnail requests share a single refresh.
const cachedTokens = new Map();
async function accessToken(credential, scope, fetcher) {
  let current = cachedTokens.get(scope);
  if (!current || current.credential !== credential || current.fetcher !== fetcher || current.until <= Date.now()) {
    const entry = { credential, fetcher, until: Infinity };
    current = entry;
    cachedTokens.set(scope, entry);
    entry.pending = issueToken(credential, scope, fetcher).then(result => {
      entry.until = result.until;
      return result.token;
    }).catch(error => {
      if (cachedTokens.get(scope) === entry) cachedTokens.delete(scope);
      throw error;
    });
  }
  return current.pending;
}

function canReadOriginal(file) {
  const size = Number(file.size);
  const width = dimension(file.imageMediaMetadata?.width);
  const height = dimension(file.imageMediaMetadata?.height);
  return Number.isSafeInteger(size) && size > 0 && size <= imageLimit &&
    width !== null && height !== null && width * height <= imagePixelLimit;
}

function describe(file) {
  return { ...publicFile(file), image: raster(file), document: canReadText(file), width: dimension(file.imageMediaMetadata?.width),
    height: dimension(file.imageMediaMetadata?.height),
    preview: raster(file) && file.capabilities?.canDownload === true && (file.hasThumbnail === true || canReadOriginal(file)) };
}

function canReadText(file) {
  return file.capabilities?.canDownload === true &&
    (file.mimeType === googleDoc || previewType(publicFile(file))?.kind === 'text');
}

function thumbnailUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://lh3.googleusercontent.com' && !url.username && !url.password) return url.href;
  } catch { /* A missing thumbnail can fall back to a small original. */ }
  return null;
}

export function serveRaster(response, limit) {
  const type = response.headers.get('Content-Type')?.split(';')[0];
  const size = Number(response.headers.get('Content-Length'));
  if (!response.ok || !rasterTypes.has(type) || !response.body || size > limit) {
    void response.body?.cancel();
    return null;
  }
  let total = 0;
  const body = response.body.pipeThrough(new TransformStream({
    transform(chunk, stream) {
      total += chunk.byteLength;
      if (total > limit) return stream.error(new Error('Prévia acima do limite.'));
      stream.enqueue(chunk);
    },
  }));
  return new Response(body, { headers: {
    'Content-Type': type, 'Content-Disposition': 'attachment', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; sandbox",
  } });
}

export function imageCatalogDrive(env, collection, collections, fetcher = fetch) {
  const root = collection.folderId;
  const otherRoots = new Set(collections.filter(item => item.folderId !== root).map(item => item.folderId));
  const call = async (url, options, write = false) => {
    if (write && collection.mode !== 'rw') throw new DriveError(403, 'Esta coleção é somente leitura.');
    const secret = write ? env.RHEA_IMAGE_CATALOG_WRITE_SERVICE_ACCOUNT : env.RHEA_IMAGE_CATALOG_SERVICE_ACCOUNT;
    const token = await accessToken(secret, write ? writeScope : readScope, fetcher);
    return driveRequest(url, token, options, fetcher);
  };
  const read = async (path, params, write = false) => {
    const response = await call(getUrl(path, { supportsAllDrives: 'true', ...params }), undefined, write);
    if (!response.ok) throw new DriveError(502, 'Resposta inesperada do Google Drive.');
    return response.json();
  };

  async function ancestry(id, folder, { withThumbnail = false, write = false } = {}) {
    const chain = [];
    const seen = new Set();
    for (let depth = 0; depth < 16; depth++) {
      if (!validId(id) || seen.has(id) || otherRoots.has(id)) throw missing();
      seen.add(id);
      const node = await read(driveFiles + '/' + id, { fields: withThumbnail && depth === 0 ?
        fields + ',thumbnailLink' : fields }, write);
      const validType = depth === 0 && !folder && id !== root ?
        typeof node.mimeType === 'string' && node.mimeType !== shortcutType : node.mimeType === folderType;
      if (node.id !== id || node.trashed !== false || !validType) throw missing();
      chain.unshift(node);
      if (id === root) return chain;
      if (node.parents?.length !== 1) throw missing();
      [id] = node.parents;
    }
    throw missing();
  }

  async function listing(id, page) {
    if (!validId(id) || typeof page !== 'string' || page.length > 2048) throw new DriveError(400, 'Pasta ou página inválida.');
    const chain = await ancestry(id, true);
    const result = await read(driveFiles, {
      q: "'" + id + "' in parents and trashed = false and mimeType != '" + shortcutType + "'",
      fields: 'nextPageToken,incompleteSearch,files(' + fields + ')', spaces: 'drive',
      includeItemsFromAllDrives: 'true', pageSize: '36', orderBy: 'name_natural',
      ...(page && { pageToken: page }),
    });
    if (result.incompleteSearch) throw new DriveError(503, 'O Google Drive retornou uma lista incompleta.');
    const checked = (await ancestry(id, true)).map(node => node.id);
    if (checked.length !== chain.length || chain.some((node, index) => node.id !== checked[index])) throw missing();
    const items = (result.files ?? []).filter(item => validId(item.id) && item.trashed === false &&
      item.parents?.length === 1 && item.parents[0] === id && item.id !== root && !otherRoots.has(item.id) &&
      typeof item.mimeType === 'string' && item.mimeType !== shortcutType);
    return { breadcrumbs: chain.map(({ id, name }) => ({ id, name: String(name ?? '').slice(0, 512) })),
      files: items.map(describe), page: result.nextPageToken ?? '' };
  }

  async function preview(id, preferOriginal = false) {
    const file = (await ancestry(id, false, { withThumbnail: true })).at(-1);
    if (file.id === root || !raster(file) || file.capabilities?.canDownload !== true) throw missing();
    async function thumbnail() {
      const url = thumbnailUrl(file.thumbnailLink);
      if (!url) return null;
      return call(url).then(response => serveRaster(response, thumbnailLimit)).catch(error => {
        if (!(error instanceof DriveError)) throw error;
        return null;
      });
    }
    async function original() {
      if (!canReadOriginal(file)) return null;
      const url = getUrl(driveFiles + '/' + id, { supportsAllDrives: 'true', alt: 'media' });
      return serveRaster(await call(url), imageLimit);
    }
    const image = preferOriginal ? await original() ?? await thumbnail() : await thumbnail() ?? await original();
    if (image) return image;
    throw new DriveError(415, 'Prévia indisponível para esta imagem.');
  }

  async function document(id) {
    const file = (await ancestry(id, false)).at(-1);
    if (!canReadText(file)) throw new DriveError(415, 'Prévia de texto indisponível para este arquivo.');
    const path = driveFiles + '/' + id;
    const response = file.mimeType === googleDoc ?
      await call(getUrl(path + '/export', { mimeType: 'text/plain' })) :
      await call(getUrl(path, { supportsAllDrives: 'true', alt: 'media' }), {
        headers: { Range: 'bytes=0-' + textLimit },
      });
    if (!response.ok || !response.body) throw new DriveError(502, 'O Drive não devolveu o texto.');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return { text: text + decoder.decode(), truncated: false };
        const room = textLimit - size;
        text += decoder.decode(value.subarray(0, room), { stream: true });
        if (value.length > room) return { text, truncated: true };
        size += value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  async function rename({ id, name, previousName } = {}) {
    if (collection.mode !== 'rw' || id === root) throw new DriveError(403, 'Esta coleção ou pasta não pode ser renomeada.');
    requireName(name);
    const file = (await ancestry(id, false, { write: true })).at(-1);
    if (file.capabilities?.canRename !== true) throw new DriveError(403, 'A conta autorizada não pode renomear este arquivo.');
    if (file.name === name) return describe(file);
    if (file.name !== previousName) throw new DriveError(409, 'O nome mudou no Drive. Recarregue a pasta.');
    const updated = await call(getUrl(driveFiles + '/' + id, { supportsAllDrives: 'true', fields: 'id' }), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    }, true);
    if (!updated.ok) throw new DriveError(502, 'O Drive não confirmou o novo nome.');
    const confirmed = (await ancestry(id, false, { write: true })).at(-1);
    if (confirmed.name !== name) throw new DriveError(409, 'O Drive não confirmou o novo nome.');
    return describe(confirmed);
  }

  return { listing: (id, page = '') => listing(id ?? root, page), preview, document, rename };
}
