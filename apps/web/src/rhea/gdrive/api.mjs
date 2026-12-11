import { apiPath, headerName } from '../host.mjs';

export class DriveApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'DriveApiError';
    this.status = status;
    this.data = data;
  }
}

async function send(action, { query, body, headers, signal } = {}) {
  const url = apiPath('mobile-drive' + action) + (query ? '?' + new URLSearchParams(query) : '');
  let response;
  try {
    response = await fetch(url, {
      signal, redirect: 'manual', cache: 'no-store', headers: { Accept: 'application/json', ...headers },
      ...(body === undefined ? {} : { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new DriveApiError('Não foi possível alcançar a RHEA. Confira a conexão.', 0);
  }
  if (response.type === 'opaqueredirect') throw new DriveApiError('Entre novamente na RHEA.', 401);
  return response;
}

async function data(response, fallback) {
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) throw new DriveApiError(payload?.error || fallback, response.status, payload);
  return payload;
}

// One client per signed-in Drive account. Writes carry the account the page was showing, so a changed account is refused.
export function driveClient() {
  let account = null;
  const write = (action, body) => send(action, { body: { ...body, account } }).then(r => data(r, 'A alteração não foi concluída.'));
  const blob = async (action, query, signal) => {
    const response = await send(action, { query, signal, headers: { Accept: 'image/*' } });
    if (!response.ok) await data(response, 'A imagem não está disponível.');
    return response.blob();
  };
  return {
    get account() { return account; },
    // `configured: false` means the server has no full-Drive setup; `connected: false` means the owner has not authorized yet.
    async session() {
      const response = await send('', { query: { list: '', folder: 'root' } });
      const payload = await response.json().catch(() => null);
      if (!payload) throw new DriveApiError('A RHEA respondeu de forma inesperada.', response.status);
      if (!response.ok && payload.configured !== false) {
        throw new DriveApiError(payload.error || 'Não foi possível verificar a sessão do Drive.', response.status);
      }
      account = payload.connected === true ? payload.account ?? null : null;
      return { configured: payload.configured !== false, connected: payload.connected === true, account: payload.account, name: payload.name, error: payload.error, listing: payload.connected ? payload : null };
    },
    async list(query, signal) {
      const params = Object.fromEntries(Object.entries({ list: '1', ...query }).filter(([, value]) => value !== undefined && value !== ''));
      const response = await send('', { query: params, signal });
      return data(response, 'Não foi possível listar o Drive.');
    },
    info: id => send('-info', { query: { id } }).then(r => data(r, 'Não foi possível ler os detalhes.')),
    rename: (file, name) => write('-rename', { folder: file.parent ?? 'root', fileId: file.id, version: file.version, name }),
    move: (file, destination, folder = file.parent) => write('-move', { folder, fileId: file.id, version: file.version, destination }),
    trash: (file, trashed = true) => write('-trash', { fileId: file.id, version: file.version, trashed }),
    trashDuplicate: (file, keeper, rootId) => write('-trash', { fileId: file.id, version: file.version,
      duplicate: { rootId, parent: file.parent, keeperId: keeper.id, keeperVersion: keeper.version, keeperParent: keeper.parent } }),
    star: (file, starred) => write('-star', { fileId: file.id, starred }),
    copy: (file, name) => write('-copy', { fileId: file.id, version: file.version, ...(name && { name }) }),
    createFolder: (parent, name) => write('-folder', { parent, name }),
    organize: (folder, items) => write('-organize', { folder, items }),
    image: (id, analysis = false, signal) => blob('-image', { id, ...(analysis && { quality: 'analysis' }) }, signal),
    reference: ({ provider, id, community }, signal) => blob('-reference', { provider, id, ...(community && { community }) }, signal),
    characters: (q, mode = 'name', signal) => send('-characters', { query: { q, mode }, signal }).then(r => data(r, 'As fontes públicas estão indisponíveis.')),
    // One Pixiv lookup by artwork id; the server pauses on 429/503 and says when to retry.
    async pixiv(work, wanted, signal) {
      const response = await send('-pixiv', { query: { work, wanted: wanted.join(',') }, signal });
      const payload = await response.json().catch(() => null);
      if (response.status === 429) throw Object.assign(new DriveApiError(payload?.error || 'O Pixiv pediu uma pausa.', 429, payload), { retryAfter: payload?.retryAfter });
      if (!response.ok || !payload) throw new DriveApiError(payload?.error || 'A consulta ao Pixiv falhou.', response.status, payload);
      return payload;
    },
    async download(file) {
      const response = await send('-download', { query: { id: file.id }, headers: { [headerName('Account')]: account, Accept: '*/*' } });
      if (!response.ok) await data(response, 'O download não foi concluído.');
      return response.blob();
    },
    disconnect: () => send('-disconnect', { body: {} }).then(r => data(r, 'Não foi possível desconectar.')),
  };
}
