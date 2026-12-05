// The two transfer queues (uploads and downloads). Each runs one item at a time; pause keeps what was already
// moved, a flood wait counts down and continues by itself, and a failure can be retried from where it stopped.
import { CloudError, cloudMessages } from './api.mjs';
import { cloudStandardMaxBytes } from './contract.mjs';

export const speedWindow = 6000;
let counter = 0;

export function createTransfers({ cloud, wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Cancelado', 'AbortError')); }, { once: true });
}), now = Date.now } = {}) {
  const items = [];
  const listeners = new Set();
  const running = { up: false, down: false };
  const emit = (type, item) => { for (const listener of listeners) listener({ type, item }); };

  function sample(item, bytes) {
    const at = now();
    item.done = bytes;
    item.samples = [...item.samples.filter(entry => at - entry.at <= speedWindow), { at, bytes }];
    const first = item.samples[0];
    const seconds = (at - first.at) / 1000;
    item.speed = seconds > 0.4 ? Math.max(0, (bytes - first.bytes) / seconds) : item.speed;
    item.eta = item.speed > 1 ? Math.ceil((item.size - bytes) / item.speed) : undefined;
    emit('change', item);
  }

  const settle = (item, state, error) => {
    item.state = state;
    item.speed = 0;
    item.eta = undefined;
    item.waitUntil = undefined;
    item.error = error;
    item.controller = undefined;
    emit(state === 'done' ? 'done' : 'change', item);
  };

  async function run(item) {
    item.state = 'running';
    item.error = undefined;
    item.samples = [{ at: now(), bytes: item.done }];
    item.controller = new AbortController();
    emit('change', item);
    for (;;) {
      const { signal } = item.controller;
      try {
        if (item.direction === 'up') {
          const file = await cloud.upload({ file: item.file, folder: item.folder, caption: item.caption, signal, resume: item.context,
            onContext: context => { item.context = context; }, onProgress: bytes => sample(item, bytes) });
          item.result = file;
          item.done = item.size;
        } else {
          const sink = await item.sink;
          await cloud.download({ id: item.remoteId, size: item.size || undefined, offset: item.done, signal,
            onChunk: async (bytes, offset, total) => {
              if (!item.size) item.size = total;
              await sink.write(bytes, offset);
              sample(item, offset + bytes.length);
            } });
          await sink.close();
          item.done = item.size;
        }
        return settle(item, 'done');
      } catch (error) {
        if (error?.name === 'AbortError') {
          if (item.intent === 'cancel') return settle(item, 'cancelled');
          return settle(item, 'paused');
        }
        if (error instanceof CloudError && error.state === 'rate_limited') {
          const seconds = Math.min(error.retryAfter ?? 5, 3600);
          item.waitUntil = now() + seconds * 1000;
          emit('change', item);
          try { await wait(seconds * 1000 + 250, signal); } catch { return settle(item, item.intent === 'cancel' ? 'cancelled' : 'paused'); }
          item.waitUntil = undefined;
          continue;
        }
        return settle(item, 'failed', error?.message || cloudMessages.unavailable);
      }
    }
  }

  async function pump(direction) {
    if (running[direction]) return;
    running[direction] = true;
    try {
      for (let item; (item = items.find(entry => entry.direction === direction && entry.state === 'queued'));) {
        await run(item);
        if (item.state === 'cancelled') await finishCancel(item);
      }
    } finally {
      running[direction] = false;
    }
  }

  async function finishCancel(item) {
    if (item.direction === 'up' && item.context?.id) await cloud.cancelUpload(item.context.id);
    if (item.direction === 'down') { const sink = await item.sink?.catch?.(() => null); await sink?.abort?.(); }
  }

  const make = fields => {
    const item = { id: 'T' + ++counter, state: 'queued', done: 0, speed: 0, samples: [], added: now(), ...fields };
    items.push(item);
    emit('change', item);
    return item;
  };

  return {
    items: direction => items.filter(item => !direction || item.direction === direction),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    addUploads(files, folder, caption = '', uploadMaxBytes = cloudStandardMaxBytes) {
      const added = [];
      for (const file of files) {
        const problem = file.size === 0 ? 'O Telegram não aceita arquivos vazios.' :
          file.size > uploadMaxBytes ? cloudMessages.cloud_too_large : undefined;
        added.push(make({ direction: 'up', name: file.name, size: file.size, file, folder: folder.id, folderTitle: folder.title, caption,
          ...(problem && { state: 'failed', error: problem }) }));
      }
      void pump('up');
      return added;
    },
    addDownload(file, sink, folderTitle) {
      const item = make({ direction: 'down', name: file.name, size: file.size, remoteId: file.id, folder: file.folder, folderTitle, sink: Promise.resolve(sink) });
      void pump('down');
      return item;
    },
    pause(item) { if (item.state === 'running') { item.intent = 'pause'; item.controller?.abort(); } else if (item.state === 'queued') settle(item, 'paused'); },
    resume(item) { if (['paused', 'failed'].includes(item.state)) { item.intent = undefined; item.state = 'queued'; item.error = undefined; emit('change', item); void pump(item.direction); } },
    async cancel(item) {
      item.intent = 'cancel';
      if (item.state === 'running') { item.controller?.abort(); return; }
      if (['queued', 'paused', 'failed'].includes(item.state)) { settle(item, 'cancelled'); await finishCancel(item); }
    },
    clear(predicate = item => ['done', 'cancelled'].includes(item.state)) {
      for (let index = items.length - 1; index >= 0; index--) if (predicate(items[index])) { const [item] = items.splice(index, 1); emit('change', { ...item, removed: true }); }
    },
    active: direction => items.some(item => (!direction || item.direction === direction) && ['queued', 'running'].includes(item.state)),
  };
}
