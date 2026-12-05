// The cloud page: folders (forum topics), files, and the two tabs, "Baixar" and "Enviar".
import { host } from '../host.mjs';
import { cloud, CloudError, cloudMessages } from './api.mjs';
import { mountCatalog } from './catalog-browser.mjs';
import { cloudFormatSize, cloudMaxBytes, cloudStandardMaxBytes } from './contract.mjs';
import { icon } from './icons.mjs';
import { canPickFolder, folderSink, memorySink, pickFolder, pickSink } from './sink.mjs';
import { createTransfers } from './transfer.mjs';
import { el, fileItem, folderItem, queueItem, skeleton, updateQueueItem } from './view.mjs';

const $ = id => document.getElementById(id);
const key = host.storage + '-cloud';
const saved = (() => { try { return JSON.parse(localStorage.getItem(key) ?? '{}') ?? {}; } catch { return {}; } })();
const remember = () => {
  try { localStorage.setItem(key, JSON.stringify({ folder: state.folder, view: state.view, tab: state.tab, sort: state.sort })); } catch { /* optional */ }
};

const state = {
  folders: [], folder: saved.folder ?? null, files: [], next: null, loading: false,
  q: '', scope: 'folder', kind: 'all', sort: saved.sort ?? 'recent', view: saved.view === 'grid' ? 'grid' : 'list',
  tab: saved.tab === 'up' ? 'up' : 'down', selected: new Set(), readOnly: false, viewOnly: false, uploadMaxBytes: cloudStandardMaxBytes,
};
const canWrite = () => !state.readOnly && !state.viewOnly;
const groups = [['all', 'Tudo'], ['image', 'Imagens'], ['video', 'Vídeos'], ['audio', 'Áudios'], ['docs', 'Documentos'], ['archive', 'Compactados'], ['other', 'Outros']];
const groupOf = kind => ['pdf', 'book', 'document', 'text', 'code'].includes(kind) ? 'docs' : ['image', 'video', 'audio', 'archive'].includes(kind) ? kind : 'other';
const folderTitle = id => state.folders.find(folder => folder.id === id)?.title ?? 'Pasta ' + id;
const currentFolder = () => state.folders.find(folder => folder.id === state.folder);
const searching = () => state.q.length > 0;

for (const slot of document.querySelectorAll('[data-icon]')) slot.replaceChildren(icon(slot.dataset.icon));

// ---- messages -------------------------------------------------------------------------------------------------
let toastTimer;
function toast(message, tone = 'info') {
  const node = $('tc-toast');
  node.textContent = message;
  node.dataset.tone = tone;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 6000);
}
const status = text => { $('tc-status').textContent = text; };
const fail = error => toast(error instanceof CloudError ? error.message : error?.message || cloudMessages.unavailable, 'error');

function ask({ title, text, ok, field }) {
  const dialog = $('tc-dialog');
  $('tc-dialog-title').textContent = title;
  $('tc-dialog-text').textContent = text ?? '';
  $('tc-dialog-ok').textContent = ok;
  const input = $('tc-dialog-input');
  $('tc-dialog-field').hidden = !field;
  if (field) { $('tc-dialog-label').textContent = field.label; input.value = field.value ?? ''; }
  return new Promise(resolve => {
    const done = () => { dialog.removeEventListener('close', done); input.removeEventListener('keydown', enter); resolve(dialog.returnValue === 'ok' ? (field ? input.value.trim() : true) : null); };
    const enter = event => { if (event.key === 'Enter') { event.preventDefault(); dialog.close('ok'); } };
    dialog.addEventListener('close', done);
    input.addEventListener('keydown', enter);
    dialog.returnValue = 'cancel';
    dialog.showModal();
    if (field) input.focus();
  });
}

// ---- transfers ------------------------------------------------------------------------------------------------
const transfers = createTransfers({ cloud });
const rows = new Map();
let refreshTimer;

function syncRing(item) {
  if (item.direction !== 'down') return;
  const row = $('tc-files').querySelector('[data-id="' + item.remoteId + '"]');
  const ring = row?.querySelector('.tc-ring');
  if (!ring) return;
  const active = ['queued', 'running', 'paused'].includes(item.state);
  ring.hidden = !active;
  row.dataset.busy = active ? 'true' : 'false';
  const percent = item.size ? Math.floor(item.done / item.size * 100) : 0;
  ring.style.setProperty('--p', String(percent));
  ring.setAttribute('aria-valuenow', String(percent));
  ring.textContent = percent + '%';
}

function renderBadges() {
  for (const [direction, id] of [['down', 'tc-badge-down'], ['up', 'tc-badge-up']]) {
    const count = transfers.items(direction).filter(item => ['queued', 'running'].includes(item.state)).length;
    $(id).hidden = count === 0;
    $(id).textContent = String(count);
  }
}

transfers.subscribe(({ type, item }) => {
  const list = $(item.direction === 'up' ? 'tc-list-up' : 'tc-list-down');
  let row = rows.get(item.id);
  if (item.removed) { row?.remove(); rows.delete(item.id); }
  else {
    if (!row) { row = queueItem(item); rows.set(item.id, row); list.append(row); }
    updateQueueItem(row, item);
    syncRing(item);
  }
  $('tc-queue-down').hidden = transfers.items('down').length === 0;
  $('tc-up-empty').hidden = transfers.items('up').length > 0;
  renderBadges();
  if (type === 'done') {
    if (item.direction === 'down') toast('“' + item.name + '” foi salvo.');
    else {
      toast('“' + item.name + '” está na nuvem.');
      if (item.folder === state.folder && !searching()) { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => loadFiles(false, true), 900); }
    }
  }
});
setInterval(() => {
  for (const item of transfers.items()) if (item.waitUntil && rows.has(item.id)) updateQueueItem(rows.get(item.id), item);
}, 1000);
addEventListener('beforeunload', event => { if (transfers.active()) { event.preventDefault(); event.returnValue = ''; } });

for (const direction of ['down', 'up']) {
  $('tc-list-' + direction).addEventListener('click', event => {
    const control = event.target.closest('button[data-action]');
    const item = transfers.items().find(entry => entry.id === control?.closest('li')?.dataset.id);
    if (!item) return;
    const action = control.dataset.action;
    if (action === 'pause') transfers.pause(item);
    else if (action === 'resume') transfers.resume(item);
    else if (action === 'cancel') void transfers.cancel(item);
    else if (action === 'dismiss') transfers.clear(entry => entry === item);
    else if (action === 'open') { state.folder = item.folder; selectTab('down'); renderFolders(); void loadFiles(false); }
  });
  $('tc-clear-' + direction).addEventListener('click', () => transfers.clear(item => item.direction === direction && ['done', 'cancelled'].includes(item.state)));
}

// ---- folders --------------------------------------------------------------------------------------------------
function renderFolders() {
  const list = $('tc-folder-list');
  list.replaceChildren(...state.folders.map(folder => folderItem(folder, { current: folder.id === state.folder })));
  $('tc-folder-empty').hidden = state.folders.length > 0;
  renderDestination();
  const source = state.readOnly ? 'Acervo · somente leitura' : state.viewOnly ? 'Nuvem · somente consulta' : 'Conectado';
  status(source + ' · ' + (state.folders.length ? state.folders.length + (state.folders.length === 1 ? ' pasta' : ' pastas') : 'nenhuma pasta disponível'));
}

function renderDestination() {
  const folder = currentFolder();
  const node = $('tc-dest');
  node.dataset.ready = folder ? 'true' : 'false';
  node.replaceChildren(...(folder ? [icon('folder'), document.createTextNode('Enviando para '), el('strong', undefined, folder.title)] :
    [icon('folder'), document.createTextNode('Escolha uma pasta na lista ao lado para enviar.')]));
  $('tc-pick').disabled = !folder;
  $('tc-drop').dataset.disabled = folder ? 'false' : 'true';
}

$('tc-folder-list').addEventListener('click', event => {
  const id = Number(event.target.closest('[data-folder]')?.dataset.folder);
  if (!id || id === state.folder) return;
  state.folder = id;
  state.selected.clear();
  renderFolders();
  void loadFiles(false);
  remember();
});

$('tc-new').addEventListener('click', async () => {
  if (!canWrite()) return;
  const name = await ask({ title: 'Nova pasta', text: 'Cria um tópico no grupo da nuvem. O nome aparece no Telegram.', ok: 'Criar pasta', field: { label: 'Nome da pasta' } });
  if (!name) return;
  try {
    const result = await cloud.newFolder(name);
    if (!state.folders.some(folder => folder.id === result.folder.id)) state.folders.push(result.folder);
    sortFolders();
    state.folder = result.folder.id;
    renderFolders();
    toast(result.existing ? 'Essa pasta já existia; abri para você.' : 'Pasta “' + result.folder.title + '” criada.');
    await loadFiles(false);
    remember();
  } catch (error) { fail(error); }
});

const sortFolders = () => state.folders.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR', { numeric: true, sensitivity: 'base' }));

// ---- files ----------------------------------------------------------------------------------------------------
let controller;
let token = 0;

function visibleFiles() {
  const list = state.files.filter(file => state.kind === 'all' || groupOf(file.kind) === state.kind);
  const by = { recent: (a, b) => b.id - a.id, old: (a, b) => a.id - b.id, size: (a, b) => b.size - a.size,
    name: (a, b) => a.name.localeCompare(b.name, 'pt-BR', { numeric: true, sensitivity: 'base' }) };
  return list.sort(by[state.sort]);
}

function renderChips() {
  const present = new Set(state.files.map(file => groupOf(file.kind)));
  $('tc-chips').replaceChildren(...groups.filter(([id]) => id === 'all' || id === state.kind || present.has(id)).map(([id, label]) => {
    const chip = el('button', 'tc-chip', label, { type: 'button', 'aria-pressed': String(state.kind === id), 'data-kind': id });
    return chip;
  }));
}

function renderFiles() {
  const list = $('tc-files');
  const shown = visibleFiles();
  list.dataset.view = state.view;
  list.dataset.viewOnly = String(state.viewOnly);
  list.replaceChildren(...shown.map((file, index) => fileItem(file, { selected: state.selected.has(file.id), index, readOnly: state.readOnly, viewOnly: state.viewOnly,
    folderTitle: searching() && state.scope === 'all' ? folderTitle(file.folder) : undefined })));
  for (const item of transfers.items('down')) syncRing(item);
  renderChips();
  renderBulk();
  const empty = $('tc-empty');
  empty.replaceChildren();
  let message;
  if (!state.folders.length) message = state.readOnly ? ['Nenhum tópico organizado do acervo está disponível.'] :
    state.viewOnly ? ['Nenhuma pasta ainda. Crie o primeiro tópico no Telegram.'] :
      ['Sua nuvem ainda não tem pastas. Crie a primeira para começar.', 'Criar pasta', () => $('tc-new').click()];
  else if (!state.folder && !searching()) message = ['Escolha uma pasta para ver os arquivos.'];
  else if (!shown.length && state.loading) message = undefined;
  else if (!shown.length && searching()) message = ['Nenhum arquivo com “' + state.q + '”.'];
  else if (!shown.length && state.files.length) message = ['Nada neste filtro.', 'Mostrar tudo', () => { state.kind = 'all'; renderFiles(); }];
  else if (!shown.length) message = canWrite() ? ['Esta pasta está vazia.', 'Enviar arquivos', () => selectTab('up')] : ['Esta pasta está vazia.'];
  empty.hidden = !message;
  if (message) {
    empty.append(el('span', undefined, message[0]));
    if (message[1]) { const action = el('button', 'tc-btn', message[1], { type: 'button' }); action.addEventListener('click', message[2]); empty.append(action); }
  }
  $('tc-more').hidden = state.next === null || state.loading;
  $('tc-scope-wrap').hidden = state.readOnly || !searching();
  $('tc-search').placeholder = state.scope === 'all' ? 'Buscar em todas as pastas' : 'Buscar nesta pasta';
}

async function loadFiles(append, quiet = false) {
  if (!state.folder && (state.readOnly || !searching())) { state.files = []; state.next = null; renderFiles(); return; }
  const mine = ++token;
  controller?.abort();
  controller = new AbortController();
  state.loading = true;
  if (!append && !quiet) { $('tc-files').replaceChildren(...skeleton()); $('tc-empty').hidden = true; $('tc-more').hidden = true; }
  try {
    const result = await cloud.files({ folder: searching() && state.scope === 'all' ? undefined : state.folder,
      before: append ? state.next : undefined, q: state.q || undefined }, controller.signal);
    if (mine !== token) return;
    const known = new Set(append ? state.files.map(file => file.id) : []);
    state.files = [...(append ? state.files : []), ...result.files.filter(file => !known.has(file.id))];
    state.next = result.next;
    state.selected = new Set([...state.selected].filter(id => state.files.some(file => file.id === id)));
  } catch (error) {
    if (error?.name === 'AbortError' || mine !== token) return;
    if (error?.state === 'cloud_not_found') { await loadFolders(); return; }
    state.files = append ? state.files : [];
    fail(error);
  } finally {
    if (mine === token) { state.loading = false; renderFiles(); }
  }
}

$('tc-more').addEventListener('click', () => loadFiles(true));
$('tc-refresh').addEventListener('click', () => { void loadFolders(); });
$('tc-chips').addEventListener('click', event => {
  const kind = event.target.closest('[data-kind]')?.dataset.kind;
  if (kind) { state.kind = kind; renderFiles(); }
});
$('tc-sort').value = state.sort;
$('tc-sort').addEventListener('change', event => { state.sort = event.target.value; remember(); renderFiles(); });
for (const [id, view] of [['tc-view-list', 'list'], ['tc-view-grid', 'grid']]) {
  $(id).setAttribute('aria-pressed', String(state.view === view));
  $(id).addEventListener('click', () => {
    state.view = view;
    for (const [other, name] of [['tc-view-list', 'list'], ['tc-view-grid', 'grid']]) $(other).setAttribute('aria-pressed', String(name === view));
    remember();
    renderFiles();
  });
}
let searchTimer;
$('tc-search').addEventListener('input', event => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.q = event.target.value.trim(); state.selected.clear(); void loadFiles(false); }, 350);
});
$('tc-scope').addEventListener('change', event => { state.scope = event.target.checked ? 'all' : 'folder'; void loadFiles(false); });

// ---- selection, download and delete --------------------------------------------------------------------------
function renderBulk() {
  const chosen = state.files.filter(file => state.selected.has(file.id));
  $('tc-bulk').hidden = state.viewOnly || chosen.length === 0;
  $('tc-bulk-text').textContent = chosen.length + (chosen.length === 1 ? ' arquivo' : ' arquivos') + ' · ' + cloudFormatSize(chosen.reduce((sum, file) => sum + file.size, 0));
}

$('tc-files').addEventListener('change', event => {
  const id = Number(event.target.closest('li')?.dataset.id);
  if (!id || !event.target.matches('.tc-check')) return;
  state.selected[event.target.checked ? 'add' : 'delete'](id);
  event.target.closest('li').dataset.selected = String(event.target.checked);
  renderBulk();
});
$('tc-bulk-all').addEventListener('click', () => { for (const file of visibleFiles()) state.selected.add(file.id); renderFiles(); });
$('tc-bulk-clear').addEventListener('click', () => { state.selected.clear(); renderFiles(); });

async function download(files) {
  if (state.viewOnly) return;
  try {
    if (files.length === 1) {
      const sink = await pickSink(files[0]);
      if (sink) transfers.addDownload(files[0], sink, folderTitle(files[0].folder));
      return;
    }
    const directory = canPickFolder() ? await pickFolder() : null;
    if (canPickFolder() && !directory) return;
    for (const file of files) transfers.addDownload(file, directory ? folderSink(directory, file) : memorySink(file), folderTitle(file.folder));
    toast(directory ? 'Salvando ' + files.length + ' arquivos na pasta escolhida.' : 'Baixando ' + files.length + ' arquivos, um de cada vez.');
  } catch (error) { fail(error); }
}

async function remove(files) {
  if (!canWrite() || !files.length) return;
  const many = files.length > 1;
  const confirmed = await ask({
    title: many ? 'Apagar ' + files.length + ' arquivos?' : 'Apagar este arquivo?',
    text: (many ? 'Os arquivos selecionados' : '“' + files[0].name + '”') + ' serão apagados do grupo no Telegram, para todos que têm acesso. Não dá para desfazer.',
    ok: 'Apagar',
  });
  if (!confirmed) return;
  let removed = 0;
  for (const file of files) {
    try {
      await cloud.remove(file.id, file.folder);
      removed++;
      state.files = state.files.filter(item => item.id !== file.id);
      state.selected.delete(file.id);
      const row = $('tc-files').querySelector('[data-id="' + file.id + '"]');
      row?.classList.add('is-leaving');
    } catch (error) { fail(error); break; }
  }
  if (removed) toast(removed === 1 ? 'Arquivo apagado.' : removed + ' arquivos apagados.');
  setTimeout(renderFiles, 220);
}

$('tc-files').addEventListener('click', event => {
  const control = event.target.closest('button[data-action]');
  const file = state.files.find(item => item.id === Number(control?.closest('li')?.dataset.id));
  if (!file) return;
  if (control.dataset.action === 'download') void download([file]);
  else void remove([file]);
});
$('tc-bulk-download').addEventListener('click', () => { void download(state.files.filter(file => state.selected.has(file.id))); });
$('tc-bulk-remove').addEventListener('click', () => { void remove(state.files.filter(file => state.selected.has(file.id))); });

// ---- upload ---------------------------------------------------------------------------------------------------
function enqueue(files) {
  if (!canWrite()) return;
  const folder = currentFolder();
  if (!folder) { toast('Escolha uma pasta antes de enviar.', 'error'); return; }
  if (!files.length) return;
  transfers.addUploads(files, folder, $('tc-caption').value.trim(), state.uploadMaxBytes);
  toast(files.length === 1 ? 'Enviando “' + files[0].name + '” para ' + folder.title + '.' : 'Enviando ' + files.length + ' arquivos para ' + folder.title + '.');
}
$('tc-pick').addEventListener('change', event => { enqueue([...event.target.files]); event.target.value = ''; });
const panel = $('tc-panel-up');
let depth = 0;
panel.addEventListener('dragenter', event => { event.preventDefault(); depth++; $('tc-drop').classList.add('is-over'); });
panel.addEventListener('dragover', event => { event.preventDefault(); event.dataTransfer.dropEffect = currentFolder() ? 'copy' : 'none'; });
panel.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; $('tc-drop').classList.remove('is-over'); } });
panel.addEventListener('drop', event => {
  event.preventDefault();
  depth = 0;
  $('tc-drop').classList.remove('is-over');
  const items = [...(event.dataTransfer.items ?? [])];
  if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory)) toast('Pastas não são enviadas; só os arquivos soltos. Cada pasta da nuvem é um tópico do grupo.');
  enqueue([...event.dataTransfer.files].filter((file, index) => !items[index]?.webkitGetAsEntry?.()?.isDirectory));
});

// ---- tabs -----------------------------------------------------------------------------------------------------
function placeInk() {
  const active = document.querySelector('.tc-tab[aria-selected="true"]');
  const ink = document.querySelector('.tc-tab-ink');
  if (!active || !ink) return;
  ink.style.setProperty('--ink-x', active.offsetLeft + 'px');
  ink.style.setProperty('--ink-w', active.offsetWidth + 'px');
}
function selectTab(name) {
  if (!canWrite()) name = 'down';
  state.tab = name;
  for (const tab of ['down', 'up']) {
    const selected = tab === name;
    $('tc-tab-' + tab).setAttribute('aria-selected', String(selected));
    $('tc-tab-' + tab).tabIndex = selected ? 0 : -1;
    $('tc-panel-' + tab).hidden = !selected;
  }
  placeInk();
  remember();
}
$('tc-tabs').addEventListener('click', event => { const tab = event.target.closest('[role="tab"]'); if (tab) selectTab(tab.id === 'tc-tab-up' ? 'up' : 'down'); });
$('tc-tabs').addEventListener('keydown', event => {
  if (!canWrite() || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 'down' : event.key === 'End' ? 'up' : state.tab === 'down' ? 'up' : 'down';
  selectTab(next);
  $('tc-tab-' + next).focus();
});
addEventListener('resize', placeInk);
document.fonts?.ready.then(placeInk);

// ---- startup --------------------------------------------------------------------------------------------------
const setups = {
  unconfigured: ['A função da página não encontrou o conector do Telegram.', ['Publique o conector MTProto (pasta telegram-mtproto) e configure RHEA_TELEGRAM_MTPROTO_ORIGIN e RHEA_TELEGRAM_MTPROTO_KEY no Pages.', 'Configure o serviço Access (RHEA_TELEGRAM_CF_CLIENT_ID e RHEA_TELEGRAM_CF_CLIENT_SECRET).']],
  disconnected: ['O Telegram ainda não está conectado a esta conta.', ['Abra a página do Telegram e conclua o login com o código que chega no aplicativo.', 'Volte aqui e toque em “Tentar de novo”.']],
  cloud_disabled: ['A Nuvem precisa de um acervo conectado ou de um grupo dedicado no Railway.', ['Use um supergrupo privado com Tópicos e com a conta conectada da RHEA como membro.', 'Para habilitar envios, configure RHEA_TELEGRAM_CLOUD_ID e RHEA_TELEGRAM_CLOUD_INVITE no leitor do Railway.']],
  cloud_unavailable: ['O grupo configurado não está acessível à conta conectada.', ['Confira se o grupo está privado, tem Tópicos e se a conta ainda faz parte dele.', 'Confira no Railway se o ID e o convite correspondem ao mesmo grupo.']],
  account_mismatch: ['A conta do Telegram conectada não é a dona da nuvem.', ['Desconecte e entre com a conta correta na página do Telegram.']],
};

function showSetup(error) {
  const [text, steps] = setups[error.state] ?? [error.message, ['Tente de novo em instantes.']];
  $('tc-setup').hidden = false;
  $('tc-app').hidden = true;
  $('tc-setup-title').textContent = error.state === 'disconnected' ? 'Conecte o Telegram' : 'Nuvem indisponível';
  $('tc-setup-text').textContent = text;
  $('tc-setup-steps').replaceChildren(...steps.map(step => el('li', undefined, step)));
  status(error.state === 'disconnected' ? 'Telegram desconectado' : 'Nuvem indisponível');
}

async function loadFolders() {
  try {
    const result = await cloud.folders();
    state.folders = result.folders;
    state.readOnly = result.readOnly === true;
    state.viewOnly = result.viewOnly === true;
    const premium = result.uploadMaxBytes === cloudMaxBytes;
    state.uploadMaxBytes = premium ? cloudMaxBytes : cloudStandardMaxBytes;
    $('tc-upload-hint').textContent = 'ou toque para escolher. Até ' + (premium ? '4 GB' : '2 GB') + ' por arquivo, enviado como documento.';
    if (state.readOnly) {
      state.scope = 'folder';
      $('tc-scope').checked = false;
    }
    for (const id of ['tc-tab-up', 'tc-new', 'tc-bulk-remove']) $(id).hidden = !canWrite();
    $('tc-tab-down-icon').hidden = state.viewOnly;
    $('tc-tab-down-label').textContent = state.viewOnly ? 'Consultar' : 'Baixar';
    $('tc-tabs').setAttribute('aria-label', state.viewOnly ? 'Consulta da Nuvem' : 'Baixar ou enviar arquivos');
    $('tc-intro').textContent = state.viewOnly ? 'Consulte pastas, nomes e legendas. Faça as transferências no Telegram.' : state.readOnly ?
      'Consulte as pastas organizadas do acervo e baixe os arquivos disponíveis. O envio de arquivos usa um grupo dedicado.' :
      'Navegue pelas pastas do seu grupo privado no Telegram, baixe e envie arquivos.';
    sortFolders();
    if (!state.folders.some(folder => folder.id === state.folder)) state.folder = state.folders[0]?.id ?? null;
    $('tc-setup').hidden = true;
    $('tc-app').hidden = false;
    renderFolders();
    selectTab(state.tab);
    await loadFiles(false);
  } catch (error) {
    if (error?.name === 'AbortError') return;
    if (error instanceof CloudError && !$('tc-app').hidden && error.state !== 'disconnected') { fail(error); return; }
    showSetup(error instanceof CloudError ? error : new CloudError('unavailable', cloudMessages.unavailable));
  }
}
$('tc-retry').addEventListener('click', () => { status('Conectando ao Telegram…'); void start(); });

async function start() {
  try {
    const inventory = await cloud.catalog();
    if (inventory.state !== 'cloud_catalog') return loadFolders();
    const root = $('tc-catalog');
    $('tc-setup').hidden = true;
    $('tc-intro').textContent = 'Consulte acervo, backup e hospedagem. Abra os arquivos no Telegram.';
    status('Nuvem · somente consulta');
    mountCatalog(root, inventory, { initialQuery: new URLSearchParams(location.hash.slice(1)).get('consulta') });
    root.hidden = false;
  } catch (error) {
    if (['cloud_forbidden', 'method_not_allowed', 'invalid_request'].includes(error.state)) return loadFolders();
    showSetup(error instanceof CloudError ? error : new CloudError('unavailable', cloudMessages.unavailable));
  }
}
void start();
