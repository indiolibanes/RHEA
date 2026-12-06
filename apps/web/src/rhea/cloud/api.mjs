// Browser side of the Telegram cloud: one function per operation, retries for the connector's single lane,
// and the chunked upload and download that keep every request small enough for a Pages Function.
import { apiPath } from '../host.mjs';
import { cloudChunk, cloudPart, cloudPartCount, cloudPartsPerRequest } from './contract.mjs';

export class CloudError extends Error {
  constructor(state, message, retryAfter) {
    super(message ?? state);
    this.state = state;
    if (retryAfter) this.retryAfter = retryAfter;
  }
}

export const cloudMessages = {
  unconfigured: 'A nuvem do Telegram ainda não foi configurada neste ambiente.',
  disconnected: 'O Telegram não está conectado. Conecte-o na página do Telegram.',
  cloud_disabled: 'O conector ainda não conhece o grupo da nuvem (RHEA_TELEGRAM_CLOUD_ID e RHEA_TELEGRAM_CLOUD_INVITE).',
  cloud_unavailable: 'O grupo da nuvem não está acessível: confira se é um supergrupo privado com tópicos e se esta conta é a dona.',
  cloud_forbidden: 'Esta conta não tem permissão de administrador para essa ação no grupo da nuvem.',
  cloud_not_found: 'Esse item não existe mais no Telegram.',
  cloud_changed: 'O envio foi interrompido no servidor e precisa recomeçar.',
  cloud_too_large: 'O arquivo ultrapassa o limite de envio da conta do Telegram.',
  account_mismatch: 'A conta do Telegram conectada não é a dona da nuvem.',
  access_required: 'Sua sessão de acesso expirou. Recarregue a página.',
  not_allowed: 'A requisição foi recusada por segurança. Recarregue a página.',
  invalid_request: 'A requisição não foi aceita. Confira o nome e o tamanho do arquivo.',
  busy: 'O Telegram está ocupado com outra operação. Vou tentar de novo.',
  rate_limited: 'O Telegram pediu uma pausa.',
  unavailable: 'Não foi possível falar com o Telegram agora.',
};

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Cancelado', 'AbortError')); }, { once: true });
});

// Every call from this tab goes through one gate: the connector serves one operation at a time anyway,
// and a listing should wait for the part in flight rather than be refused as "busy".
let tail = Promise.resolve();
const gated = task => {
  const run = tail.then(task, task);
  tail = run.catch(() => {});
  return run;
};

async function call(operation, { query = {}, method = 'GET', body, type, signal } = {}) {
  const params = new URLSearchParams({ op: operation });
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  let failures = 0;
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await gated(() => fetch(apiPath('telegram-cloud') + '?' + params, {
        method, signal, credentials: 'same-origin', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: type ? { 'Content-Type': type } : undefined, body,
      }));
    } catch (error) {
      if (error?.name === 'AbortError' || ++failures > 3) throw error?.name === 'AbortError' ? error : new CloudError('unavailable', cloudMessages.unavailable);
      await sleep(600 * failures, signal);
      continue;
    }
    if (response.ok && response.headers.get('Content-Type')?.startsWith('application/octet-stream')) return response;
    const payload = await response.json().catch(() => ({ state: 'unavailable' }));
    if (payload.state === 'busy' && attempt < 8) {
      await sleep(350 + Math.random() * 450, signal);
      continue;
    }
    if (payload.state === 'rate_limited') throw new CloudError('rate_limited', cloudMessages.rate_limited, payload.retryAfter ?? 5);
    if (!response.ok || typeof payload.state !== 'string' || !payload.state.startsWith('cloud_')) {
      throw new CloudError(payload.state ?? 'unavailable', cloudMessages[payload.state] ?? cloudMessages.unavailable);
    }
    return payload;
  }
}

const json = (value) => ({ method: 'POST', body: JSON.stringify(value), type: 'application/json' });

export const cloud = {
  catalog: signal => call('catalog', { signal }),
  catalogEntries: (query, signal) => call('entries', { query, signal }),
  organizedTopics: signal => call('catalog', { query: { role: 'organized' }, signal }),
  organizedEntries: (query, signal) => call('entries', { query: { ...query, source: 'archive', role: 'organized' }, signal }),
  folders: signal => call('folders', { signal }),
  files: (query, signal) => call('files', { query, signal }),
  newFolder: name => call('newfolder', json({ name })),
  remove: (id, folder) => call('remove', json({ id, folder, confirm: true })),

  // Reads a file in 2 MiB requests. `onChunk(bytes, offset, size)` receives them in order.
  async download({ id, size, offset = 0, signal, onChunk }) {
    let total = size;
    let position = offset;
    while (total === undefined || position < total) {
      const response = await call('download', { query: { id, offset: position, length: cloudChunk }, signal });
      total = Number(response.headers.get('X-Cloud-Size'));
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length) {
        if (position >= total) break;
        throw new CloudError('unavailable', 'O Telegram devolveu um trecho vazio.');
      }
      await onChunk(bytes, position, total);
      position += bytes.length;
    }
    return total;
  },

  // Sends a File in 512 KiB parts, up to four per request. `resume` lets a paused upload continue where it stopped.
  async upload({ file, folder, caption, signal, resume, onContext, onProgress }) {
    const parts = cloudPartCount(file.size);
    let session = resume;
    let restarts = 0;
    if (!session) {
      const started = await call('uploadstart', { ...json({ name: file.name, size: file.size, mime: file.type, folder }), signal });
      session = { id: started.upload.id, next: 0 };
      onContext?.(session);
    }
    while (session.next < parts) {
      const count = Math.min(cloudPartsPerRequest, parts - session.next);
      const from = session.next * cloudPart;
      const body = new Uint8Array(await file.slice(from, Math.min(file.size, from + count * cloudPart)).arrayBuffer());
      try {
        await call('uploadpart', { query: { id: session.id, index: session.next }, method: 'POST', body, type: 'application/octet-stream', signal });
      } catch (error) {
        // The connector restarted and forgot this upload: start it again once, from the first part.
        if (error?.state === 'cloud_changed' && restarts++ === 0) {
          const restarted = await call('uploadstart', { ...json({ name: file.name, size: file.size, mime: file.type, folder }), signal });
          session = { id: restarted.upload.id, next: 0 };
          onContext?.(session);
          onProgress?.(0);
          continue;
        }
        throw error;
      }
      session.next += count;
      onContext?.(session);
      onProgress?.(Math.min(file.size, session.next * cloudPart));
    }
    const done = await call('uploadfinish', { ...json({ id: session.id, caption }), signal });
    return done.file;
  },
  cancelUpload: id => call('uploadcancel', json({ id })).catch(() => {}),
};
