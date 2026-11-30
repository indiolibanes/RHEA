import { DriveError, driveRequest, folderType, publicFile, validId } from './drive-files.mjs';

const driveFiles = 'https://www.googleapis.com/drive/v3/files';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const scope = 'https://www.googleapis.com/auth/drive.readonly';
const rasterTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const fields = 'id,name,mimeType,parents,trashed,size,md5Checksum,imageMediaMetadata(width,height),hasThumbnail,capabilities(canDownload)';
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
  return typeof sub === 'string' && sub.length > 0 && env.RHEA_IMAGE_CATALOG_OWNER_SUB === sub &&
    validId(env.RHEA_IMAGE_CATALOG_FOLDER_ID) && Boolean(env.RHEA_IMAGE_CATALOG_SERVICE_ACCOUNT);
}

async function issueToken(credential, fetcher) {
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
    throw new DriveError(503, 'A credencial de leitura do catálogo de imagens está indisponível.');
  }
}

// Per isolate and credential. Concurrent thumbnail requests share a single refresh.
let cachedToken;
async function accessToken(credential, fetcher) {
  if (cachedToken?.credential !== credential || cachedToken.fetcher !== fetcher ||
      cachedToken.until <= Date.now()) {
    const entry = { credential, fetcher, until: Infinity };
    cachedToken = entry;
    entry.pending = issueToken(credential, fetcher).then(result => {
      entry.until = result.until;
      return result.token;
    }).catch(error => {
      if (cachedToken === entry) cachedToken = undefined;
      throw error;
    });
  }
  return cachedToken.pending;
}

function canReadOriginal(file) {
  const size = Number(file.size);
  const width = dimension(file.imageMediaMetadata?.width);
  const height = dimension(file.imageMediaMetadata?.height);
  return Number.isSafeInteger(size) && size > 0 && size <= imageLimit &&
    width !== null && height !== null && width * height <= imagePixelLimit;
}

function describe(file) {
  return { ...publicFile(file), width: dimension(file.imageMediaMetadata?.width),
    height: dimension(file.imageMediaMetadata?.height),
    preview: raster(file) && file.capabilities?.canDownload === true && (file.hasThumbnail === true || canReadOriginal(file)) };
}

function thumbnailUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://lh3.googleusercontent.com' && !url.username && !url.password) return url.href;
  } catch { /* A missing thumbnail can fall back to a small original. */ }
  return null;
}

function serveRaster(response, limit) {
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

export function imageCatalogDrive(env, fetcher = fetch) {
  const root = env.RHEA_IMAGE_CATALOG_FOLDER_ID;
  const call = async url => driveRequest(url, await accessToken(env.RHEA_IMAGE_CATALOG_SERVICE_ACCOUNT, fetcher), {}, fetcher);
  const read = async (path, params) => {
    const response = await call(getUrl(path, { supportsAllDrives: 'true', ...params }));
    if (!response.ok) throw new DriveError(502, 'Resposta inesperada do Google Drive.');
    return response.json();
  };

  async function ancestry(id, folder, withThumbnail = false) {
    const chain = [];
    const seen = new Set();
    for (let depth = 0; depth < 16; depth++) {
      if (!validId(id) || seen.has(id)) throw missing();
      seen.add(id);
      const node = await read(driveFiles + '/' + id, { fields: withThumbnail && depth === 0 ?
        fields + ',thumbnailLink' : fields });
      const validType = depth === 0 && !folder && id !== root ? raster(node) : node.mimeType === folderType;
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
      q: "'" + id + "' in parents and trashed = false and (mimeType = '" + folderType + "' or mimeType contains 'image/')",
      fields: 'nextPageToken,incompleteSearch,files(' + fields + ')', spaces: 'drive',
      includeItemsFromAllDrives: 'true', pageSize: '36', orderBy: 'name_natural',
      ...(page && { pageToken: page }),
    });
    if (result.incompleteSearch) throw new DriveError(503, 'O Google Drive retornou uma lista incompleta.');
    const checked = (await ancestry(id, true)).map(node => node.id);
    if (checked.length !== chain.length || chain.some((node, index) => node.id !== checked[index])) throw missing();
    const items = (result.files ?? []).filter(item => validId(item.id) && item.trashed === false &&
      item.parents?.length === 1 && item.parents[0] === id && item.id !== root &&
      (item.mimeType === folderType || raster(item)));
    return { breadcrumbs: chain.map(({ id, name }) => ({ id, name: String(name ?? '').slice(0, 512) })),
      files: items.map(describe), page: result.nextPageToken ?? '' };
  }

  async function preview(id, preferOriginal = false) {
    const file = (await ancestry(id, false, true)).at(-1);
    if (file.id === root || file.capabilities?.canDownload !== true) throw missing();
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

  return { listing: (id, page = '') => listing(id ?? root, page), preview };
}
