import { indexedQueue, uploadQueue } from './upload-queue.mjs';
import { formatUploadBytes, uploadSceneState } from './upload-scene.mjs';

const labels = {
  waiting: 'AGUARDANDO', uploading: 'ENVIANDO', confirming: 'CONFIRMANDO', synced: 'SINCRONIZADO',
  paused: 'PAUSADO', offline: 'SEM CONEXÃO', failed: 'FALHOU', login: 'REQUER LOGIN', cancelled: 'CANCELADO',
  conflict: 'CONFLITO DE NOME',
};
const size = new Intl.NumberFormat('pt-BR', { style: 'unit', unit: 'byte' });
const byId = id => document.getElementById(id);
function make(tag, text) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  return element;
}
function action(label, handler) {
  const button = make('button', label);
  button.type = 'button';
  button.className = 'editorial-action';
  button.addEventListener('click', handler);
  return button;
}

export function mountUploadPanel({ api, complete, openOnDrive }) {
  const batches = byId('upload-batches');
  const summary = byId('upload-summary');
  const rows = new Map();
  const groups = new Map();
  const panel = byId('upload-panel');
  let queue;
  function render(items) {
    const scene = uploadSceneState(items);
    const visual = byId('upload-scene');
    if (visual) {
      visual.dataset.phase = scene.phase;
      visual.style.setProperty('--abyss-growth', String(.25 + .75 * scene.percent / 100));
      byId('abyss-percent').firstChild.nodeValue = String(scene.percent);
      byId('abyss-headline').textContent = scene.headline;
      const active = items.find(item => item.state === 'uploading');
      byId('abyss-detail').textContent = active ? 'Arquivo atual: ' + active.name : scene.detail;
      byId('abyss-bytes').textContent = items.length ? formatUploadBytes(scene.bytes) + ' de ' + formatUploadBytes(scene.total) : '';
    }
    panel.hidden = !items.length;
    const byUploadId = new Map(items.map(item => [item.id, item]));
    const visible = new Set(byUploadId.keys());
    for (const [id, row] of rows) {
      if (!visible.has(id)) { row.node.remove(); rows.delete(id); }
    }
    const stats = new Map();
    for (const item of items) {
      let group = groups.get(item.batch);
      if (!group) {
        const info = make('p');
        const progress = make('progress');
        progress.max = 100;
        progress.setAttribute('aria-label', 'Progresso do lote');
        const list = make('ul');
        list.className = 'file-list';
        const node = make('section');
        info.className = 'meta';
        node.append(info, progress, list);
        batches.prepend(node);
        group = { node, list, info, progress };
        groups.set(item.batch, group);
      }
      const batch = stats.get(item.batch) ?? { total: 0, sent: 0, failed: 0, cancelled: 0, bytes: 0, confirmed: 0 };
      batch.total++;
      batch.sent += Number(item.state === 'synced');
      batch.failed += Number(['failed', 'conflict'].includes(item.state));
      batch.cancelled += Number(item.state === 'cancelled');
      batch.bytes += item.size;
      batch.confirmed += item.state === 'synced' ? item.size : item.offset;
      stats.set(item.batch, batch);
      let row = rows.get(item.id);
      if (!row) {
        const name = make('bdi', item.path ?? item.name);
        const status = make('p');
        const detail = make('p');
        const controls = make('div');
        const progress = make('progress');
        const node = make('li');
        node.className = 'rhea-upload-row';
        status.className = detail.className = 'meta';
        controls.className = 'rhea-controls';
        progress.max = 100;
        progress.setAttribute('aria-label', 'Progresso de ' + item.name);
        node.append(name, status, progress, detail, controls);
        group.list.append(node);
        row = { node, status, detail, controls, progress };
        rows.set(item.id, row);
      }
      const percent = item.state === 'synced' ? 100 : Math.min(99, Math.floor((item.offset || 0) / Math.max(1, item.size) * 100));
      row.progress.value = percent;
      row.status.textContent = (item.folder ? 'Pasta' : size.format(item.size)) + ' · ' + labels[item.state] + ' · ' + percent + '%';
      const parent = byUploadId.get(item.folderId);
      const waitingForFolder = item.state === 'waiting' && parent && parent.state !== 'synced';
      row.detail.textContent = item.error || (item.state === 'paused' ? 'Reconecte a conta Google que recebeu este lote.' :
        waitingForFolder ? 'Aguardando a pasta: ' + parent.path :
        item.data && !item.stored ? 'Abra esta aba até concluir. Os bytes não foram preservados.' : '');
      const removable = queue.canRemove(item);
      const stateKey = item.state + ':' + Boolean(item.data) + ':' + removable;
      if (row.stateKey === stateKey) continue;
      row.stateKey = stateKey;
      row.controls.replaceChildren();
      if (item.state === 'synced') row.controls.append(openOnDrive(item.remote));
      if (removable) {
        row.controls.append(action('Remover do histórico', () => {
          void queue.remove(item).catch(() => { row.detail.textContent = 'Não foi possível remover o registro. Tente novamente.'; });
        }));
      }
      if (item.state === 'conflict') {
        row.controls.append(action('Manter ambos', () => void queue.retry(item, true)), action('Ignorar', () => void queue.cancel(item)));
      }
      if (item.state === 'failed' && (item.data || item.folder)) row.controls.append(action('Tentar novamente', () => void queue.retry(item)));
      if (['waiting', 'login', 'offline', 'paused', 'failed'].includes(item.state)) {
        row.controls.append(action('Cancelar', () => void queue.cancel(item)));
      }
    }
    let pending = 0;
    let synced = 0;
    let failed = 0;
    for (const [id, group] of groups) {
      const count = stats.get(id);
      if (!count) { group.node.remove(); groups.delete(id); continue; }
      const remaining = count.total - count.sent - count.failed - count.cancelled;
      pending += remaining;
      synced += count.sent;
      failed += count.failed;
      const percent = count.sent === count.total ? 100 : Math.min(99, Math.floor(count.confirmed / Math.max(1, count.bytes) * 100));
      group.progress.value = percent;
      group.info.textContent = `${percent}% · ${count.sent} enviados · ${remaining} pendentes · ${count.failed} falhas · ${count.cancelled} cancelados`;
    }
    const text = `${synced} sincronizados · ${pending} pendentes · ${failed} falhas`;
    if (summary.textContent !== text) summary.textContent = text;
  }

  queue = uploadQueue({
    api, update: render, complete, store: indexedQueue(globalThis.indexedDB),
    online: () => navigator.onLine, locks: navigator.locks,
  });
  window.addEventListener('online', queue.resume);
  window.addEventListener('offline', queue.resume);
  return queue;
}
