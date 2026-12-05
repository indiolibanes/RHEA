// DOM builders for the cloud page. Everything the Telegram side supplies (names, titles, captions) enters through
// textContent, never markup.
import { cloudFormatSize } from './contract.mjs';
import { icon } from './icons.mjs';

const dates = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium' });
export const formatDate = seconds => Number.isFinite(seconds) ? dates.format(new Date(seconds * 1000)) : '';
export const formatEta = seconds => {
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return seconds + ' s';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' min ' + String(seconds % 60).padStart(2, '0') + ' s';
  return Math.floor(seconds / 3600) + ' h ' + String(Math.floor(seconds % 3600 / 60)).padStart(2, '0') + ' min';
};
const kindLabels = { image: 'Imagem', video: 'Vídeo', audio: 'Áudio', pdf: 'PDF', book: 'Livro', archive: 'Compactado',
  text: 'Texto', document: 'Documento', code: 'Código', other: 'Arquivo' };
export const kindLabel = kind => kindLabels[kind] ?? kindLabels.other;

export function el(tag, className, text, attributes = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

export function button(label, glyph, className = 'tc-icon-btn', attributes = {}) {
  const node = el('button', className, undefined, { type: 'button', 'aria-label': label, title: label, ...attributes });
  node.append(icon(glyph));
  return node;
}

export function folderItem(folder, { current, count }) {
  const item = el('li');
  const link = el('button', 'tc-folder', undefined, { type: 'button', 'data-folder': String(folder.id) });
  if (current) link.setAttribute('aria-current', 'true');
  link.append(icon('folder'), el('span', 'tc-folder-name', folder.title));
  if (count !== undefined) link.append(el('span', 'tc-folder-count', String(count)));
  if (folder.closed) link.append(el('span', 'tc-folder-note', 'fechada'));
  item.append(link);
  return item;
}

export function fileItem(file, { selected, folderTitle, index, readOnly = false, viewOnly = false }) {
  const item = el('li', 'tc-file', undefined, { 'data-id': String(file.id), 'data-kind': file.kind });
  item.style.setProperty('--i', String(Math.min(index, 14)));
  const tile = el('span', 'tc-tile');
  tile.append(icon(file.kind));
  const text = el('div', 'tc-file-text');
  text.append(el('strong', 'tc-file-name', file.name));
  const meta = [kindLabel(file.kind), cloudFormatSize(file.size), formatDate(file.date)];
  if (folderTitle) meta.push(folderTitle);
  text.append(el('span', 'tc-meta', meta.filter(Boolean).join(' · ')));
  if (file.caption) text.append(el('span', 'tc-caption', file.caption));
  if (viewOnly) {
    item.append(tile, text);
    return item;
  }
  const check = el('input', 'tc-check', undefined, { type: 'checkbox', 'aria-label': 'Selecionar ' + file.name });
  check.checked = selected;
  const actions = el('div', 'tc-actions');
  const download = button('Baixar ' + file.name, 'download', 'tc-icon-btn tc-accent', { 'data-action': 'download' });
  actions.append(download);
  if (!readOnly) actions.append(button('Apagar ' + file.name, 'trash', 'tc-icon-btn tc-danger', { 'data-action': 'remove' }));
  const ring = el('span', 'tc-ring', undefined, { hidden: '', role: 'progressbar', 'aria-label': 'Progresso de ' + file.name, 'aria-valuemin': '0', 'aria-valuemax': '100' });
  item.append(check, tile, text, ring, actions);
  return item;
}

export function skeleton(count = 6) {
  return Array.from({ length: count }, (_, index) => {
    const item = el('li', 'tc-file tc-skeleton', undefined, { 'aria-hidden': 'true' });
    item.style.setProperty('--i', String(index));
    item.append(el('span', 'tc-tile'), el('div', 'tc-file-text'));
    return item;
  });
}

const stateLabels = { queued: 'Na fila', running: '', paused: 'Pausado', done: 'Concluído', failed: 'Falhou', cancelled: 'Cancelado' };

export function queueItem(item) {
  const row = el('li', 'tc-transfer', undefined, { 'data-id': item.id });
  const tile = el('span', 'tc-tile');
  tile.append(icon(item.direction === 'up' ? 'upload' : 'download'));
  const text = el('div', 'tc-file-text');
  const bar = el('span', 'tc-bar', undefined, { role: 'progressbar', 'aria-label': 'Progresso de ' + item.name, 'aria-valuemin': '0', 'aria-valuemax': '100' });
  bar.append(el('i'));
  text.append(el('strong', 'tc-file-name', item.name), bar, el('span', 'tc-meta', ''));
  const actions = el('div', 'tc-actions');
  row.append(tile, text, actions);
  return row;
}

// Brings an existing row up to date without rebuilding it (the bar animates because the node stays).
export function updateQueueItem(row, item, now = Date.now()) {
  row.dataset.state = item.state;
  const percent = item.size ? Math.min(100, Math.floor(item.done / item.size * 100)) : 0;
  const bar = row.querySelector('.tc-bar');
  bar.firstElementChild.style.setProperty('--p', String(percent / 100));
  bar.setAttribute('aria-valuenow', String(percent));
  const meta = row.querySelector('.tc-meta');
  const parts = [];
  if (item.state === 'running' && item.waitUntil) parts.push('O Telegram pediu uma pausa: ' + Math.max(1, Math.ceil((item.waitUntil - now) / 1000)) + ' s');
  else if (item.state === 'running') {
    parts.push(percent + '%', cloudFormatSize(item.done) + ' de ' + cloudFormatSize(item.size));
    if (item.speed > 0) parts.push(cloudFormatSize(item.speed) + '/s');
    if (item.eta !== undefined) parts.push('faltam ' + formatEta(item.eta));
  } else if (item.state === 'done') parts.push(cloudFormatSize(item.size), item.folderTitle ?? '');
  else if (item.state === 'failed') parts.push(item.error ?? stateLabels.failed);
  else parts.push(stateLabels[item.state], cloudFormatSize(item.size));
  meta.textContent = parts.filter(Boolean).join(' · ');
  const actions = row.querySelector('.tc-actions');
  const wanted = item.state === 'running' || item.state === 'queued' ? [['pause', 'Pausar', 'pause']] :
    item.state === 'paused' ? [['resume', 'Continuar', 'play']] :
    item.state === 'failed' ? [['resume', 'Tentar de novo', 'retry']] : [];
  if (['queued', 'running', 'paused', 'failed'].includes(item.state)) wanted.push(['cancel', 'Cancelar', 'close']);
  else wanted.push(['dismiss', 'Remover da lista', 'close']);
  if (item.state === 'done' && item.direction === 'up') wanted.unshift(['open', 'Ver na pasta', 'open']);
  if (actions.dataset.shape !== wanted.map(entry => entry[0]).join()) {
    actions.dataset.shape = wanted.map(entry => entry[0]).join();
    actions.replaceChildren(...wanted.map(([action, label, glyph]) => button(label + ' ' + item.name, glyph, 'tc-icon-btn', { 'data-action': action })));
  }
}
