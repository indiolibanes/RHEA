import { fileIcon, fileKind, glyph, kindLabel, shortDate } from '../file-icons.mjs';
import { formatSize } from '../library/sizes.mjs';
import { needsImageName } from '../iris/naming.mjs';
import { artworkId } from '../pixiv.mjs';
import { DriveApiError, driveClient } from './api.mjs';
import { createRecognizer, pixivFacts, ratingLabels } from './recognize.mjs';
import { applyPlan, planArtists, stateLabels } from './organize.mjs';
import { scanIllustrationDuplicates, trashIllustrationDuplicates } from './illustration-duplicates.mjs';

const byId = id => document.getElementById(id);
const folderType = 'application/vnd.google-apps.folder';
const root = { id: 'root', name: 'Meu Drive' };
const viewNames = { shared: 'Compartilhados comigo', drives: 'Drives compartilhados', starred: 'Favoritos', recent: 'Recentes', trash: 'Lixeira' };
const returnMessages = {
  connected: 'Drive conectado.', oauth_consent: 'A autorização foi recusada no Google.', oauth_state: 'A conexão expirou. Tente de novo.',
  oauth_code: 'O Google não devolveu a autorização. Tente de novo.', oauth_drive: 'O Google não confirmou a conta do Drive.',
  oauth_offline: 'O Google não concedeu acesso contínuo. Autorize de novo e aceite todas as permissões.',
  oauth_link_changed: 'A conta mudou durante a conexão. Tente de novo.',
};
const client = driveClient();
const recognizer = createRecognizer(client);

const state = {
  view: '', kind: '', order: 'name', direction: '', layout: 'list', search: '', lens: '',
  trail: [root], folder: root, items: [], next: '', selected: new Set(), detail: null, loading: 0, painted: new Set(),
};
let controller;
let task;
let dragging = null;
let previewUrl;
let similarity = new Map();

const isFolder = file => file.mimeType === folderType;
const find = id => state.items.find(file => file.id === id);
const inTrash = () => state.view === 'trash';

function remember(key, value) { try { localStorage.setItem('rhea-gdrive-' + key, value); } catch { /* optional */ } }
function recall(key) { try { return localStorage.getItem('rhea-gdrive-' + key); } catch { return null; } }

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, handler, className = 'gd-btn') {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}

// ── feedback ────────────────────────────────────────────────────────────────────────────────────────────────────
function toast(text, { undo, tone = 'blue', time = 8000 } = {}) {
  const node = element('div', 'gd-toast');
  node.dataset.tone = tone;
  node.append(element('span', '', text));
  const close = () => node.remove();
  if (undo) {
    node.append(button('Desfazer', async () => {
      close();
      try { await undo(); } catch (error) { toast(error.message, { tone: 'yellow' }); }
    }, ''));
  }
  byId('gd-toasts').append(node);
  setTimeout(close, time);
}

function failure(error) {
  if (error?.name === 'AbortError') return;
  if (error?.status === 401) {
    toast('Reconecte sua conta Google para continuar.', { tone: 'yellow' });
    showConsent('A sessão do Drive expirou. Autorize de novo.');
    return;
  }
  if (error?.status === 409 && /conta mudou/i.test(error.message)) {
    toast(error.message + ' Recarregando…', { tone: 'yellow' });
    setTimeout(() => location.reload(), 1200);
    return;
  }
  toast(error?.message || 'A operação não foi concluída.', { tone: 'yellow', time: 10_000 });
}

const setStatus = text => { byId('gd-status').textContent = text; };

// ── dialog: one promise-based dialog for names, confirmations, folder picking and plans ───────────────────────────────
function ask({ title, note = '', name, confirm = 'Confirmar', body, danger = false }) {
  const dialog = byId('gd-dialog');
  const field = byId('gd-dialog-field');
  const slot = byId('gd-dialog-body');
  const ok = byId('gd-dialog-confirm');
  byId('gd-dialog-title').textContent = title;
  byId('gd-dialog-note').textContent = note;
  byId('gd-dialog-note').hidden = !note;
  field.hidden = name === undefined;
  field.value = name ?? '';
  slot.replaceChildren(...(body ? [body] : []));
  ok.textContent = confirm;
  ok.classList.toggle('gd-yellow', danger);
  const opener = document.activeElement;
  return new Promise(resolve => {
    const finish = value => {
      dialog.removeEventListener('close', closed);
      byId('gd-dialog-cancel').removeEventListener('click', cancel);
      byId('gd-dialog-form').removeEventListener('submit', submit);
      if (dialog.open) dialog.close();
      opener?.focus?.();
      resolve(value);
    };
    const closed = () => finish(null);
    const cancel = () => finish(null);
    const submit = event => {
      event.preventDefault();
      const value = name === undefined ? true : field.value.trim();
      if (name !== undefined && !value) { field.focus(); return; }
      finish(value);
    };
    dialog.addEventListener('close', closed);
    byId('gd-dialog-cancel').addEventListener('click', cancel);
    byId('gd-dialog-form').addEventListener('submit', submit);
    dialog.showModal();
    if (name !== undefined) { field.focus(); field.select(); } else ok.focus();
  });
}

// A small folder navigator: pick where files go. Resolves to { id, name } or null.
async function pickFolder(title, hidden = new Set()) {
  const list = element('div', 'gd-picker');
  const here = element('p', 'meta');
  let location = { id: 'root', name: 'Meu Drive', parent: null };
  let chosen = location;
  const body = element('div');
  body.append(here, list);
  const render = async () => {
    list.replaceChildren(element('p', 'meta muted', 'Carregando pastas…'));
    try {
      const listing = await client.list({ folder: location.id, kind: 'folder' });
      location = { ...(listing.folder ?? location), name: listing.folder?.name ?? location.name };
      chosen = location;
      here.textContent = 'Destino: ' + location.name;
      list.replaceChildren();
      if (location.parent) list.append(button('↑ Subir um nível', async () => { location = { id: location.parent, name: '…' }; await render(); }, ''));
      for (const folder of listing.files.filter(item => isFolder(item) && !hidden.has(item.id))) {
        const row = button(folder.name, async () => { location = folder; await render(); }, '');
        row.prepend(fileIcon('folder'));
        list.append(row);
      }
      if (!list.children.length) list.append(element('p', 'meta muted', 'Nenhuma subpasta aqui.'));
    } catch (error) {
      list.replaceChildren(element('p', 'meta', error.message));
    }
  };
  const answer = ask({ title, note: 'Escolha a pasta e confirme.', confirm: 'Mover para cá', body });
  await render();
  return (await answer) ? chosen : null;
}

// ── list and views ──────────────────────────────────────────────────────────────────────────────────────────────────
function query(extra = {}) {
  const base = { order: state.order, direction: state.direction, kind: state.kind, ...extra };
  if (state.search) return { ...base, search: state.search };
  if (state.view) return { ...base, view: state.view };
  return { ...base, folder: state.folder.id };
}

async function load({ append = false } = {}) {
  controller?.abort();
  const mine = controller = new AbortController();
  const busy = ++state.loading;
  byId('gd-files').setAttribute('aria-busy', 'true');
  if (!append) {
    state.selected.clear();
    skeleton();
  }
  try {
    const listing = await client.list(query(append ? { page: state.next } : {}), mine.signal);
    if (controller !== mine) return;
    if (!append && !state.view && !state.search && listing.folder) {
      state.folder = { id: listing.folder.id, name: listing.folder.name, can: listing.folder.can, parent: listing.folder.parent };
      if (state.trail.at(-1)?.id === state.folder.id) state.trail[state.trail.length - 1] = { ...state.trail.at(-1), name: state.trail.length === 1 ? root.name : state.folder.name };
    }
    state.items = append ? [...state.items, ...listing.files] : listing.files;
    state.next = listing.next || '';
    paint();
  } catch (error) {
    if (controller === mine) {
      state.items = append ? state.items : [];
      paint();
      setStatus(error.message);
    }
    failure(error);
  } finally {
    if (busy === state.loading) byId('gd-files').removeAttribute('aria-busy');
  }
}

function skeleton() {
  const rows = Array.from({ length: 6 }, () => element('li', 'gd-skeleton'));
  byId('gd-files').replaceChildren(...rows);
  byId('gd-folders-section').hidden = true;
  setStatus('Carregando…');
}

function trailLabel() {
  if (state.search) return [{ name: 'Resultados para “' + state.search + '”' }];
  if (state.view) return [{ name: viewNames[state.view] ?? 'Drive' }];
  return state.trail;
}

function paintTrail() {
  const trail = byId('gd-trail');
  const parts = trailLabel();
  trail.replaceChildren();
  parts.forEach((part, index) => {
    const last = index === parts.length - 1;
    const crumb = button(part.name, () => {
      if (!part.id || last) return;
      state.trail = state.trail.slice(0, index + 1);
      state.folder = state.trail.at(-1);
      load();
    }, '');
    if (last) crumb.setAttribute('aria-current', 'location');
    if (part.id && !last) wireDrop(crumb, part.id);
    if (index) trail.append(element('span', 'gd-sep', '›'));
    trail.append(crumb);
  });
}

const visible = file => {
  if (!state.lens) return true;
  const { facts } = recognizer.describe(file, parentName(file), similarity);
  return facts.some(fact => fact.lens === state.lens);
};

function parentName() { return state.view || state.search ? '' : state.folder.name; }

function paint() {
  paintTrail();
  const all = state.items;
  const folders = all.filter(isFolder);
  let files = all.filter(file => !isFolder(file) && visible(file));
  if (state.lens === 'similar') files = files.sort((a, b) => (similarity.get(b.id) ?? -1) - (similarity.get(a.id) ?? -1));
  const foldersList = byId('gd-folders');
  const filesList = byId('gd-files');
  const settled = new Set(state.painted);
  state.painted = new Set(all.map(file => file.id));
  foldersList.replaceChildren(...folders.map((file, index) => folderTile(file, index, settled)));
  filesList.replaceChildren(...files.map((file, index) => fileRow(file, index, settled)));
  filesList.dataset.layout = state.layout;
  byId('gd-folders-section').hidden = !folders.length;
  byId('gd-folders-count').textContent = folders.length ? String(folders.length) : '';
  byId('gd-files-count').textContent = files.length ? String(files.length) + (state.next ? '+' : '') : '';
  byId('gd-more').hidden = !state.next;
  if (!all.length) {
    filesList.replaceChildren(emptyState());
  } else if (!files.length && !folders.length) {
    filesList.replaceChildren(emptyState('Nenhum arquivo corresponde ao destaque escolhido.'));
  }
  setStatus('');
  byId('gd-new').disabled = state.view !== '' || Boolean(state.search) || state.folder.can?.addChildren === false;
  byId('gd-recognize').disabled = !all.some(file => file.image && file.preview);
  byId('gd-artists').disabled = state.view !== '' || Boolean(state.search);
  paintSelection();
  if (state.detail && !find(state.detail)) closeDetail();
}

function emptyState(text) {
  const box = element('li', 'gd-empty');
  box.append(fileIcon(inTrash() ? 'other' : 'folder'));
  box.append(element('strong', '', text ?? (inTrash() ? 'A lixeira está vazia.' : state.search ? 'Nada encontrado.' : 'Esta pasta está vazia.')));
  if (!text && !state.view && !state.search) box.append(element('span', '', 'Crie uma pasta ou arraste arquivos do Drive para cá.'));
  return box;
}

// ── rows ────────────────────────────────────────────────────────────────────────────────────────────────────────────
function checkbox(file) {
  const box = element('input', 'gd-check');
  box.type = 'checkbox';
  box.checked = state.selected.has(file.id);
  box.setAttribute('aria-label', 'Selecionar ' + file.name);
  box.addEventListener('change', () => {
    if (box.checked) state.selected.add(file.id); else state.selected.delete(file.id);
    box.closest('li').dataset.selected = String(box.checked);
    paintSelection();
  });
  return box;
}

function menuItem(label, run, disabled = false) { return { label, run, disabled }; }

function actionsFor(file) {
  const folder = isFolder(file);
  const can = file.can ?? {};
  if (inTrash()) return [menuItem('Restaurar', () => trashMany([file], false), !can.restore), menuItem('Abrir no Drive', () => openInDrive(file))];
  return [
    menuItem(folder ? 'Abrir pasta' : 'Ver detalhes', () => folder ? enter(file) : openDetail(file)),
    menuItem('Renomear', () => rename(file), !can.rename),
    menuItem('Mover para…', () => moveWithPicker([file]), !can.move),
    ...(folder ? [] : [menuItem('Fazer uma cópia', () => copy(file), !can.copy)]),
    menuItem(file.starred ? 'Remover dos favoritos' : 'Adicionar aos favoritos', () => star([file], !file.starred)),
    ...(folder ? [] : [menuItem('Baixar', () => download(file), !can.download)]),
    menuItem('Abrir no Drive', () => openInDrive(file)),
    menuItem('Enviar à lixeira', () => trashMany([file], true), !can.trash),
  ];
}

function menu(file) {
  const details = element('details', 'gd-menu');
  const summary = element('summary');
  summary.setAttribute('aria-label', 'Mais ações para ' + file.name);
  summary.append(glyph('more', ''));
  const list = element('div', 'gd-menu-list');
  for (const action of actionsFor(file)) {
    const item = button(action.label, () => { details.open = false; action.run(); }, '');
    item.disabled = action.disabled;
    list.append(item);
  }
  details.append(summary, list);
  details.addEventListener('toggle', () => {
    if (!details.open) return;
    for (const other of document.querySelectorAll('.gd-menu[open]')) if (other !== details) other.open = false;
  });
  return details;
}

function badges(file) {
  const holder = element('span', 'gd-badges');
  if (file.starred) holder.append(Object.assign(element('span', 'gd-star', '★'), { title: 'Favorito' }));
  if (file.shared) holder.append(Object.assign(element('span', 'gd-badge', 'Compartilhado'), { dataset: { tone: 'blue' } }));
  for (const fact of recognizer.describe(file, parentName(file), similarity).facts.slice(0, 3)) {
    const badge = element('span', 'gd-badge', fact.text);
    badge.dataset.tone = fact.tone;
    holder.append(badge);
  }
  return holder;
}

function baseItem(file, index, settled, className) {
  const row = element('li', className);
  row.dataset.fileId = file.id;
  row.dataset.kind = fileKind(file);
  row.dataset.selected = String(state.selected.has(file.id));
  row.dataset.trashed = String(file.trashed === true);
  if (settled.has(file.id)) row.dataset.settled = 'true';
  row.style.setProperty('--i', String(Math.min(index, 14)));
  if (!inTrash() && !state.view?.startsWith('drives')) {
    row.draggable = file.can?.move !== false;
    row.addEventListener('dragstart', event => {
      dragging = state.selected.has(file.id) ? state.items.filter(item => state.selected.has(item.id)) : [file];
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', dragging.map(item => item.name).join('\n'));
    });
    row.addEventListener('dragend', () => { dragging = null; clearDrops(); });
  }
  return row;
}

function folderTile(file, index, settled) {
  const tile = baseItem(file, index, settled, 'gd-folder');
  tile.append(checkbox(file), fileIcon('folder'));
  const open = element('button', 'gd-open', file.name);
  open.type = 'button';
  open.setAttribute('aria-label', 'Abrir ' + file.name);
  open.addEventListener('click', () => enter(file));
  tile.append(open, menu(file));
  // Order in the grid: [check] [icon] [name]  — the checkbox sits first for keyboard order.
  if (!inTrash()) wireDrop(tile, file.id);
  return tile;
}

function fileRow(file, index, settled) {
  const row = baseItem(file, index, settled, 'gd-row-item');
  const kind = fileKind(file);
  const thumb = element('span', 'gd-thumb');
  thumb.append(fileIcon(kind));
  const name = element('span', 'gd-name');
  const open = element('button', '', file.name);
  open.type = 'button';
  open.addEventListener('click', () => openDetail(file));
  const meta = [kindLabel(kind), file.width && file.height ? file.width + '×' + file.height : ''].filter(Boolean).join(' · ');
  name.append(open, element('small', '', meta));
  row.append(checkbox(file), fileIcon(kind), thumb, name, badges(file),
    element('span', 'gd-size', file.size == null ? '' : formatSize(file.size)), element('span', 'gd-date', shortDate(file.modifiedAt)), menu(file));
  if (file.image && file.preview) lazyThumb(thumb, file);
  return row;
}

// Thumbnails load when the card scrolls into view, through the signed-in session. No Google URL reaches the page.
const observer = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    entry.target.load?.();
  }
}, { rootMargin: '200px' }) : null;
const thumbs = new Map();

function lazyThumb(holder, file) {
  holder.load = async () => {
    if (state.layout !== 'grid') return;
    try {
      let url = thumbs.get(file.id);
      if (!url) {
        url = URL.createObjectURL(await client.image(file.id));
        thumbs.set(file.id, url);
      }
      const image = new Image();
      image.alt = '';
      image.decoding = 'async';
      image.src = url;
      holder.replaceChildren(image);
    } catch { /* The icon stays when a preview is not available. */ }
  };
  if (state.layout === 'grid') (observer ? observer.observe(holder) : holder.load());
}

// ── selection ─────────────────────────────────────────────────────────────────────────────────────────────────────────
function paintSelection() {
  const count = state.selected.size;
  const bar = byId('gd-selection');
  bar.hidden = !count;
  byId('gd-selection-count').textContent = count === 1 ? '1 item selecionado' : count + ' itens selecionados';
  byId('gd-bulk-trash').hidden = inTrash();
  byId('gd-bulk-move').hidden = inTrash();
  byId('gd-bulk-star').hidden = inTrash();
  byId('gd-bulk-restore').hidden = !inTrash();
  for (const node of document.querySelectorAll('[data-file-id]')) {
    node.dataset.selected = String(state.selected.has(node.dataset.fileId));
    const box = node.querySelector('.gd-check');
    if (box) box.checked = state.selected.has(node.dataset.fileId);
  }
}
const selectedItems = () => state.items.filter(file => state.selected.has(file.id));

// ── navigation ────────────────────────────────────────────────────────────────────────────────────────────────────────
function enter(file) {
  state.search = '';
  byId('gd-q').value = '';
  state.view = '';
  state.trail = [...(state.trail.some(part => part.id === file.id) ? state.trail.slice(0, state.trail.findIndex(part => part.id === file.id)) : state.trail), { id: file.id, name: file.name }];
  state.folder = { id: file.id, name: file.name };
  closeDetail();
  load();
}

function setView(view) {
  state.view = view;
  state.search = '';
  byId('gd-q').value = '';
  if (!view) { state.trail = [root]; state.folder = root; }
  for (const item of byId('gd-rail').querySelectorAll('[data-view]')) {
    if (item.dataset.view === view) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
  }
  closeDetail();
  load();
}

// ── writes ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
function patch(updated) {
  const index = state.items.findIndex(file => file.id === updated.id);
  if (index >= 0) state.items[index] = { ...state.items[index], ...updated };
  return state.items[index] ?? updated;
}
const drop = ids => { state.items = state.items.filter(file => !ids.has(file.id)); for (const id of ids) state.selected.delete(id); };

async function rename(file) {
  const name = await ask({ title: 'Renomear', note: 'Novo nome para “' + file.name + '”.', name: file.name, confirm: 'Renomear' });
  if (!name || name === file.name) return;
  try {
    const updated = patch(await client.rename({ ...file, parent: file.parent ?? state.folder.id }, name));
    paint();
    if (state.detail === file.id) openDetail(updated);
    toast('Renomeado para “' + updated.name + '”.', { tone: 'green', undo: async () => { await client.rename({ ...updated }, file.name); await load(); } });
  } catch (error) { failure(error); }
}

async function createFolder() {
  const name = await ask({ title: 'Nova pasta', note: 'Em “' + state.folder.name + '”.', name: '', confirm: 'Criar' });
  if (!name) return;
  try {
    const created = await client.createFolder(state.folder.id, name);
    state.items = [created, ...state.items];
    paint();
    byId('gd-folders').querySelector('[data-file-id="' + CSS.escape(created.id) + '"]')?.setAttribute('data-fresh', 'true');
    toast('Pasta “' + created.name + '” criada.', { tone: 'green', undo: async () => { await client.trash(created, true); await load(); } });
  } catch (error) { failure(error); }
}

async function moveMany(items, destination) {
  const origin = new Map(items.map(file => [file.id, file.parent ?? state.folder.id]));
  const moved = [];
  let problem = null;
  for (const file of items) {
    if (file.id === destination.id || origin.get(file.id) === destination.id) continue;
    try { moved.push(await client.move(file, destination.id, origin.get(file.id))); } catch (error) { problem = error; if (error.status === 401) break; }
  }
  if (moved.length) {
    drop(new Set(moved.map(file => file.id)));
    paint();
    toast(moved.length === 1 ? '“' + moved[0].name + '” movido para ' + destination.name + '.' : moved.length + ' itens movidos para ' + destination.name + '.', {
      tone: 'green', undo: async () => {
        for (const file of moved) await client.move(file, origin.get(file.id), file.parent);
        await load();
      },
    });
  }
  if (problem) failure(problem);
}

async function moveWithPicker(items) {
  const target = await pickFolder(items.length === 1 ? 'Mover “' + items[0].name + '”' : 'Mover ' + items.length + ' itens', new Set(items.map(file => file.id)));
  if (target) await moveMany(items, target);
}

async function trashMany(items, trashed) {
  const done = [];
  let problem = null;
  for (const file of items) {
    try { done.push(await client.trash(file, trashed)); } catch (error) { problem = error; if (error.status === 401) break; }
  }
  if (done.length) {
    drop(new Set(done.map(file => file.id)));
    paint();
    closeDetail();
    const label = done.length === 1 ? '“' + done[0].name + '”' : done.length + ' itens';
    toast(label + (trashed ? ' enviado à lixeira.' : ' restaurado.'), {
      tone: trashed ? 'yellow' : 'green', undo: async () => {
        for (const file of done) await client.trash(file, !trashed);
        await load();
      },
    });
  }
  if (problem) failure(problem);
}

async function star(items, starred) {
  const done = [];
  let problem = null;
  for (const file of items) {
    try { done.push(await client.star(file, starred)); } catch (error) { problem = error; }
  }
  if (done.length) {
    for (const file of done) patch(file);
    if (state.view === 'starred' && !starred) drop(new Set(done.map(file => file.id)));
    paint();
    if (state.detail && find(state.detail)) openDetail(find(state.detail));
    toast(starred ? 'Adicionado aos favoritos.' : 'Removido dos favoritos.', { tone: 'yellow', undo: async () => { for (const file of done) await client.star(file, !starred); await load(); } });
  }
  if (problem) failure(problem);
}

async function copy(file) {
  try {
    const copied = await client.copy({ ...file, parent: file.parent ?? state.folder.id });
    if (!state.view && !state.search) { state.items = [...state.items, copied]; paint(); }
    toast('Cópia criada: “' + copied.name + '”.', { tone: 'green', undo: async () => { await client.trash(copied, true); await load(); } });
  } catch (error) { failure(error); }
}

async function download(file) {
  toast('Preparando “' + file.name + '”…', { time: 3000 });
  try {
    const url = URL.createObjectURL(await client.download(file));
    const link = Object.assign(document.createElement('a'), { href: url, download: file.name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (error) { failure(error); }
}

function openInDrive(file) {
  window.open('https://drive.google.com/open?id=' + encodeURIComponent(file.id), '_blank', 'noopener,noreferrer');
}

// ── drag and drop ───────────────────────────────────────────────────────────────────────────────────────────────────────
function clearDrops() { for (const node of document.querySelectorAll('[data-drop]')) node.removeAttribute('data-drop'); }
function wireDrop(node, id) {
  node.addEventListener('dragover', event => {
    if (!dragging || dragging.some(file => file.id === id)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    node.dataset.drop = 'true';
  });
  node.addEventListener('dragleave', () => node.removeAttribute('data-drop'));
  node.addEventListener('drop', event => {
    event.preventDefault();
    node.removeAttribute('data-drop');
    const items = dragging;
    dragging = null;
    if (items?.length) moveMany(items, { id, name: node.textContent.trim() || 'a pasta' });
  });
}

// ── detail panel ────────────────────────────────────────────────────────────────────────────────────────────────────────
function closeDetail() {
  state.detail = null;
  byId('gd-detail').hidden = true;
  byId('gd-app').removeAttribute('data-detail');
  if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
}

function fact(list, label, value) {
  if (value === undefined || value === null || value === '') return;
  list.append(element('dt', '', label));
  const cell = element('dd');
  if (value instanceof Node) cell.append(value); else cell.textContent = value;
  list.append(cell);
}

function link(text, href) {
  const anchor = element('a', '', text);
  anchor.href = href;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return anchor;
}

function suggestedName(file, suggestion) {
  const extension = /\.[^.]{1,5}$/.exec(file.name)?.[0] ?? '';
  const stem = extension ? file.name.slice(0, -extension.length) : file.name;
  const fresh = needsImageName(file.name) && !artworkId(file.name);
  return (fresh ? suggestion.name + extension : suggestion.name + ' - ' + stem + extension).slice(0, 200);
}

function paintInsight(file) {
  const box = byId('gd-insight');
  const { value, facts } = recognizer.describe(file, parentName(file), similarity);
  box.replaceChildren();
  if (!value.analysis && !value.sample && !facts.length) { box.hidden = true; return; }
  box.hidden = false;
  box.append(element('h3', '', 'O que a RHEA reconheceu'));
  const list = element('ul');
  const { analysis } = value;
  if (analysis?.characters?.length) list.append(element('li', '', 'Personagens: ' + analysis.characters.slice(0, 5).map(item => item.name.replaceAll('_', ' ') + ' (' + Math.round(item.score * 100) + '%)').join(', ')));
  if (analysis?.works?.length) list.append(element('li', '', 'Obras: ' + analysis.works.slice(0, 3).map(item => item.name.replaceAll('_', ' ')).join(', ')));
  if (analysis?.traits?.length) list.append(element('li', '', 'Traços: ' + analysis.traits.slice(0, 8).map(item => item.name ?? item).join(', ')));
  if (analysis?.rating) list.append(element('li', '', 'Conteúdo: ' + ratingLabels[analysis.rating]));
  if (similarity.has(file.id)) list.append(element('li', '', 'Semelhança com ' + recognizer.referenceLabel + ': ' + Math.round(similarity.get(file.id) * 100) + '%'));
  for (const item of facts.filter(item => ['duplicate', 'quality'].includes(item.lens))) list.append(element('li', '', item.text));
  if (value.sample) list.append(element('li', '', 'Impressão visual calculada no navegador.'));
  box.append(list);
  const suggestion = analysis?.suggestion;
  if (suggestion) {
    const proposed = suggestedName(file, suggestion);
    box.append(element('p', 'meta', 'Nome sugerido (' + suggestion.kind + ', ' + Math.round(suggestion.score * 100) + '%): ' + proposed));
    box.append(button('Aplicar nome sugerido', async () => {
      try {
        const updated = patch(await client.rename({ ...file, parent: file.parent ?? state.folder.id }, proposed));
        paint();
        openDetail(updated);
        toast('Renomeado para “' + updated.name + '”.', { tone: 'green', undo: async () => { await client.rename(updated, file.name); await load(); } });
      } catch (error) { failure(error); }
    }, 'gd-btn gd-green'));
  }
}

async function openDetail(file) {
  state.detail = file.id;
  const panel = byId('gd-detail');
  panel.hidden = false;
  byId('gd-app').dataset.detail = 'open';
  byId('gd-detail-name').textContent = file.name;
  const kind = fileKind(file);
  const facts = byId('gd-facts');
  facts.replaceChildren();
  fact(facts, 'Tipo', kindLabel(kind));
  fact(facts, 'Tamanho', file.size == null ? '' : formatSize(file.size, { exact: true }));
  fact(facts, 'Dimensões', file.width && file.height ? file.width + ' × ' + file.height + ' px' : '');
  fact(facts, 'Modificado', shortDate(file.modifiedAt));
  fact(facts, 'Criado', shortDate(file.createdAt));
  const pixiv = pixivFacts(file, parentName(file));
  if (pixiv?.workUrl) fact(facts, 'Obra no Pixiv', link('#' + pixiv.work + ' ↗', pixiv.workUrl));
  if (pixiv?.artistUrl) fact(facts, 'Artista no Pixiv', link(pixiv.folder + ' ↗', pixiv.artistUrl));
  paintInsight(file);

  const actions = byId('gd-actions');
  actions.replaceChildren();
  for (const action of actionsFor(file).filter(item => !['Ver detalhes', 'Abrir pasta'].includes(item.label))) {
    const node = button(action.label, action.run);
    node.disabled = action.disabled;
    actions.append(node);
  }
  if (file.image && file.preview && !inTrash()) {
    actions.prepend(button(recognizer.result(file.id)?.sample ? 'Reconhecer de novo' : 'Reconhecer esta imagem', () => recognizeOne(file), 'gd-btn gd-yellow'));
  }

  const figure = byId('gd-preview');
  figure.hidden = true;
  if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
  if (file.image && file.preview) {
    figure.hidden = false;
    figure.querySelector('figcaption').textContent = 'Carregando prévia…';
    figure.querySelector('img').removeAttribute('src');
    try {
      const blob = await client.image(file.id);
      if (state.detail !== file.id) return;
      previewUrl = URL.createObjectURL(blob);
      const image = figure.querySelector('img');
      image.src = previewUrl;
      image.alt = 'Prévia de ' + file.name;
      figure.querySelector('figcaption').textContent = 'Prévia gerada pelo Drive.';
    } catch {
      if (state.detail === file.id) figure.querySelector('figcaption').textContent = 'Prévia indisponível.';
    }
  }
  if (!isFolder(file)) {
    try {
      const more = await client.info(file.id);
      if (state.detail === file.id) {
        fact(facts, 'Proprietário', more.owner);
        fact(facts, 'Última edição por', more.modifiedBy);
        fact(facts, 'Descrição', more.description);
        if (more.originLinks?.length) {
          const origins = element('ul', '');
          for (const url of more.originLinks) {
            const item = element('li', '');
            item.append(link(url, url));
            origins.append(item);
          }
          fact(facts, 'Links de origem', origins);
        }
      }
    } catch { /* Optional details. */ }
  }
  byId('gd-detail-name').focus({ preventScroll: true });
}

// ── recognition ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const recogStatus = text => { byId('gd-recog-status').textContent = text; };
function refreshBadges() {
  recognizer.refresh(state.items);
  similarity = recognizer.hasReference ? recognizer.scores(state.items) : new Map();
  paint();
  if (state.detail && find(state.detail)) paintInsight(find(state.detail));
  byId('gd-lens').hidden = false;
}

async function recognize(images) {
  if (task) return;
  const mine = task = new AbortController();
  byId('gd-recognize').disabled = true;
  byId('gd-recognize-stop').hidden = false;
  const progress = byId('gd-progress');
  progress.hidden = false;
  try {
    const verdict = await recognizer.run(images, {
      signal: mine.signal,
      onProgress: (done, total) => { progress.max = Math.max(total, 1); progress.value = done; recogStatus('Analisando ' + Math.min(done + 1, total) + ' de ' + total + '…'); },
      onItem: () => {},
    });
    refreshBadges();
    recogStatus(verdict.analyzed + ' imagens analisadas' + (verdict.failed ? ', ' + verdict.failed + ' com falha' : '') + (verdict.skipped ? ', ' + verdict.skipped + ' sem prévia' : '') + '.');
  } catch (error) {
    recogStatus(error.name === 'AbortError' ? 'Análise cancelada.' : (error.message || 'A análise foi interrompida.'));
    refreshBadges();
  } finally {
    task = null;
    progress.hidden = true;
    byId('gd-recognize-stop').hidden = true;
    byId('gd-recognize').disabled = !state.items.some(file => file.image && file.preview);
  }
}

const recognizeOne = file => recognize([file]);

async function useModel() {
  const model = byId('gd-model').files[0];
  const tags = byId('gd-tags').files[0];
  const note = byId('gd-model-note');
  if (!model || !tags) { note.textContent = 'Escolha o modelo e o CSV da mesma versão.'; return; }
  note.textContent = 'Carregando o modelo local…';
  try {
    await recognizer.useModel(model, tags);
    await recognizer.rememberModel(model, tags);
    note.textContent = 'Modelo pronto e guardado neste navegador.';
    byId('gd-model-forget').hidden = false;
  } catch (error) { note.textContent = error.message; }
}

async function findCharacters() {
  const text = byId('gd-character').value.trim();
  const list = byId('gd-candidates');
  recognizer.character = text;
  if (text.length < 2) return;
  list.replaceChildren(element('li', 'meta muted', 'Consultando fontes públicas…'));
  try {
    const found = await client.characters(text);
    list.replaceChildren();
    for (const candidate of found.matches.slice(0, 8)) {
      const row = element('li');
      const choose = element('button', '', candidate.title + (candidate.context ? ' · ' + candidate.context : ''));
      choose.type = 'button';
      choose.setAttribute('aria-pressed', 'false');
      choose.disabled = !candidate.reference;
      choose.title = candidate.reference ? 'Usar como referência visual' : 'Sem imagem de referência pública';
      choose.addEventListener('click', async () => {
        recogStatus('Preparando a referência…');
        try {
          await recognizer.setReference(await client.reference(candidate), candidate.title);
          for (const other of list.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === choose));
          recogStatus('Referência: ' + candidate.title + '. Compare as imagens da pasta.');
          await recognize(state.items.filter(file => file.image && file.preview));
        } catch (error) { recogStatus(error.message || 'Não foi possível usar esta referência.'); }
      });
      row.append(choose);
      list.append(row);
    }
    if (!list.children.length) list.append(element('li', 'meta muted', 'Nenhuma referência encontrada.'));
  } catch (error) { list.replaceChildren(element('li', 'meta', error.message)); }
}

async function useReferenceFile() {
  const file = byId('gd-reference').files[0];
  if (!file) return;
  if (file.size > 12 * 1024 ** 2) { recogStatus('Escolha uma imagem de até 12 MiB.'); return; }
  try {
    await recognizer.setReference(file, file.name);
    recogStatus('Referência: ' + file.name + '.');
    await recognize(state.items.filter(item => item.image && item.preview));
  } catch (error) { recogStatus(error.message || 'Não foi possível ler esta imagem.'); }
}

// Pixiv: plan first, move only after the person confirms the list.
async function organizeByArtist() {
  if (task) return;
  const mine = task = new AbortController();
  const progress = byId('gd-progress');
  progress.removeAttribute('value');
  progress.hidden = false;
  byId('gd-recognize-stop').hidden = false;
  byId('gd-artists').disabled = true;
  let plan;
  try {
    plan = await planArtists(client, state.folder.id, { signal: mine.signal, onStep: recogStatus });
  } catch (error) {
    recogStatus(error.name === 'AbortError' ? 'Consulta cancelada.' : error.message);
    return;
  } finally {
    task = null;
    progress.hidden = true;
    byId('gd-recognize-stop').hidden = true;
    byId('gd-artists').disabled = false;
  }
  const counts = {};
  for (const row of plan.rows) counts[row.state] = (counts[row.state] ?? 0) + 1;
  const body = element('div');
  body.append(element('p', 'meta', Object.entries(counts).map(([key, value]) => value + ' · ' + stateLabels[key]).join('  |  ') || 'Nenhuma imagem com ID do Pixiv nesta pasta.'));
  if (plan.paused) body.append(element('p', 'meta', plan.paused + ' As autorias já confirmadas ficam guardadas.'));
  const ready = plan.rows.filter(row => row.state === 'ready' && row.destination);
  const list = element('ol', 'gd-plan');
  for (const row of ready.slice(0, 40)) list.append(element('li', '', row.file.name + ' → ' + row.destination));
  if (ready.length > 40) list.append(element('li', '', '… e mais ' + (ready.length - 40) + '.'));
  body.append(list);
  recogStatus(ready.length ? ready.length + ' imagens prontas para mover.' : 'Nada para mover agora.');
  if (!ready.length) { await ask({ title: 'Organizar por artista', body, confirm: 'Entendi' }); return; }
  const ok = await ask({
    title: 'Mover ' + ready.length + ' imagens para pastas de artistas?', body, confirm: 'Mover ' + ready.length, danger: true,
    note: 'Cada imagem fica na pasta “Nome (ID)” do artista, dentro de “' + state.folder.name + '”, com o nome original. Não há desfazer automático.',
  });
  if (!ok) return;
  const run = task = new AbortController();
  try {
    const outcome = await applyPlan(client, state.folder.id, plan.rows, { signal: run.signal, onStep: recogStatus });
    recogStatus(outcome.moved + ' movidas' + (outcome.already ? ', ' + outcome.already + ' já estavam no lugar' : '') + (outcome.skipped.length ? ', ' + outcome.skipped.length + ' ficaram' : '') + (outcome.retry ? '. Reconecte e repita para o restante.' : '.'));
    toast(outcome.moved + ' imagens organizadas por artista.', { tone: 'green' });
    await load();
  } catch (error) { recogStatus(error.message); failure(error); } finally { task = null; }
}

function duplicateFileLine(file) {
  const row = element('li', '');
  row.append(link(file.name, 'https://drive.google.com/open?id=' + encodeURIComponent(file.id)));
  const size = file.width && file.height ? ' · ' + file.width + ' × ' + file.height : '';
  row.append(element('div', 'meta muted', file.path + size + ' · ' + file.mimeType));
  return row;
}

async function reviewIllustrationDuplicates() {
  if (task) return;
  const job = task = new AbortController();
  const progress = byId('gd-progress');
  const stop = byId('gd-recognize-stop');
  const trigger = byId('gd-illustration-duplicates');
  const trashed = [];
  const errors = [];
  const setRunning = running => { progress.hidden = !running; stop.hidden = !running; };
  progress.removeAttribute('value');
  trigger.disabled = true;
  setRunning(true);
  try {
    const callbacks = { signal: job.signal, onStep: recogStatus };
    const plan = await scanIllustrationDuplicates(client, callbacks);
    setRunning(false);
    if (plan.missingRoot) {
      recogStatus('Coloque as coleções Shaft, Danbooru e Portfolio dentro de uma pasta Illusts.');
      return;
    }
    const coverage = plan.total + ' imagens encontradas em Illusts.' +
      (plan.missing.length ? ' Sem ilustrações em ' + plan.missing.join(', ') + '.' : '') +
      (plan.skipped ? ' ' + plan.skipped + ' sem comparação visual, verificadas por checksum quando disponível.' : '');
    if (!plan.rows.length) {
      recogStatus(coverage + ' Nenhuma duplicata encontrada entre as coleções.');
      return;
    }

    const body = element('div');
    body.append(element('p', 'meta', coverage));
    const list = element('ol', 'gd-duplicate-plan');
    const choices = new Map();
    for (const row of plan.rows) {
      const entry = element('li', '');
      const label = element('label', 'gd-row');
      const check = element('input', '');
      check.type = 'checkbox';
      check.setAttribute('aria-label', 'Selecionar cópias do grupo de ' + row.keeper.name);
      const copies = row.copies.filter(file => file.can?.trash && file.version && row.keeper.version);
      check.disabled = !copies.length;
      check.checked = row.exact && !check.disabled;
      choices.set(check, { ...row, copies });
      label.append(check, document.createTextNode((row.exact ? 'Cópia exata' : 'Possível cópia visual') + ' · ' + row.reason));
      const keepList = element('ul', '');
      keepList.append(duplicateFileLine(row.keeper));
      const discardList = element('ul', '');
      discardList.append(...row.copies.map(duplicateFileLine));
      entry.append(label, element('p', 'meta', 'Manter'), keepList,
        element('p', 'meta', 'Cópias para revisar'), discardList);
      if (copies.length !== row.copies.length) entry.append(element('p', 'meta', 'Alguns arquivos não podem ser movidos com a autorização atual.'));
      list.append(entry);
    }
    body.append(list);
    recogStatus(plan.rows.length + ' grupos encontrados.');
    const confirmed = await ask({ title: 'Duplicatas em Illusts', body, confirm: 'Enviar cópias selecionadas à lixeira', danger: true,
      note: 'Os links de origem ficam na descrição da cópia mantida. Confira os pares visuais antes de selecionar. O Drive permite restaurar as cópias enviadas à lixeira.' });
    if (!confirmed) return;
    const chosen = [...choices].filter(([check]) => check.checked && !check.disabled).map(([, row]) => row);
    if (!chosen.length) { recogStatus('Nenhuma cópia selecionada.'); return; }
    setRunning(true);
    const apply = () => trashIllustrationDuplicates(client, plan.rootId, chosen, { ...callbacks, onResult: ({ file, error }) => {
      if (error) errors.push(error);
      else trashed.push(file);
    } });
    if (navigator.locks) await navigator.locks.request('rhea-illusts-' + plan.rootId, { signal: job.signal }, apply);
    else await apply();
    recogStatus(trashed.length + ' cópias enviadas à lixeira.' +
      (errors.length ? ' ' + errors.length + ' falhas: ' + errors[0].message : ''));
    if (errors.some(error => error.status === 401)) failure(errors.find(error => error.status === 401));
  } catch (error) {
    recogStatus(error.name === 'AbortError' ? 'Comparação interrompida. ' + trashed.length + ' cópias enviadas à lixeira.' : error.message);
    if (error.status === 401) failure(error);
  } finally {
    task = null;
    trigger.disabled = false;
    setRunning(false);
    if (trashed.length) {
      toast(trashed.length + ' cópias enviadas à lixeira.', { tone: 'yellow', undo: async () => {
        let problem;
        for (const file of trashed) {
          try { await client.trash(file, false); } catch (error) { problem ??= error; }
        }
        await load();
        if (problem) throw problem;
      } });
      await load();
    }
  }
}

// ── connection ──────────────────────────────────────────────────────────────────────────────────────────────────────────
function showConsent(message, retry = false) {
  byId('gd-app').hidden = true;
  byId('gd-consent').hidden = false;
  byId('gd-setup').textContent = message;
  byId('gd-connect').hidden = retry;
  byId('gd-retry').hidden = !retry;
}

function showApp(session) {
  byId('gd-consent').hidden = true;
  byId('gd-app').hidden = false;
  byId('gd-account').textContent = session.name || 'Conta do Google';
}

function bind() {
  byId('gd-retry').addEventListener('click', () => void checkConnection());
  byId('gd-rail').addEventListener('click', event => {
    const target = event.target.closest('[data-view]');
    if (target) setView(target.dataset.view);
  });
  byId('gd-disconnect').addEventListener('click', async () => {
    const ok = await ask({ title: 'Desconectar o Drive?', note: 'A RHEA esquece o acesso completo. Seus arquivos não são alterados.', confirm: 'Desconectar', danger: true });
    if (!ok) return;
    try { await client.disconnect(); state.items = []; showConsent('Acesso removido. Autorize de novo quando quiser.'); } catch (error) { failure(error); }
  });
  byId('gd-search').addEventListener('submit', event => {
    event.preventDefault();
    state.search = byId('gd-q').value.trim();
    closeDetail();
    load();
  });
  byId('gd-q').addEventListener('input', event => { if (!event.target.value && state.search) { state.search = ''; load(); } });
  byId('gd-kinds').addEventListener('click', event => {
    const target = event.target.closest('[data-kind]');
    if (!target) return;
    state.kind = target.dataset.kind;
    for (const chip of byId('gd-kinds').children) chip.setAttribute('aria-pressed', String(chip === target));
    load();
  });
  byId('gd-order').addEventListener('change', event => { state.order = event.target.value; remember('order', state.order); load(); });
  byId('gd-direction').addEventListener('click', event => {
    const descending = (state.direction || (state.order === 'name' ? 'asc' : 'desc')) === 'desc';
    state.direction = descending ? 'asc' : 'desc';
    event.currentTarget.setAttribute('aria-pressed', String(state.direction === 'desc'));
    load();
  });
  for (const id of ['gd-layout-list', 'gd-layout-grid']) {
    byId(id).addEventListener('click', event => {
      state.layout = event.currentTarget.dataset.layout;
      remember('layout', state.layout);
      layoutButtons();
      state.painted.clear();
      paint();
    });
  }
  byId('gd-refresh').addEventListener('click', () => load());
  byId('gd-new').addEventListener('click', createFolder);
  byId('gd-more').addEventListener('click', () => load({ append: true }));
  byId('gd-detail-close').addEventListener('click', closeDetail);
  byId('gd-bulk-clear').addEventListener('click', () => { state.selected.clear(); paintSelection(); });
  byId('gd-bulk-move').addEventListener('click', () => moveWithPicker(selectedItems()));
  byId('gd-bulk-star').addEventListener('click', () => star(selectedItems(), true));
  byId('gd-bulk-trash').addEventListener('click', () => trashMany(selectedItems(), true));
  byId('gd-bulk-restore').addEventListener('click', () => trashMany(selectedItems(), false));
  byId('gd-model').addEventListener('change', useModel);
  byId('gd-tags').addEventListener('change', useModel);
  byId('gd-model-forget').addEventListener('click', async () => {
    await recognizer.forgetModel();
    byId('gd-model-forget').hidden = true;
    byId('gd-model-note').textContent = 'Modelo esquecido neste navegador.';
    refreshBadges();
  });
  byId('gd-character-find').addEventListener('click', findCharacters);
  byId('gd-character').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); findCharacters(); } });
  byId('gd-character').addEventListener('input', event => { recognizer.character = event.target.value; });
  byId('gd-reference').addEventListener('change', useReferenceFile);
  byId('gd-recognize').addEventListener('click', () => recognize(state.items.filter(file => file.image && file.preview)));
  byId('gd-recognize-stop').addEventListener('click', () => task?.abort());
  byId('gd-artists').addEventListener('click', organizeByArtist);
  byId('gd-illustration-duplicates').addEventListener('click', reviewIllustrationDuplicates);
  byId('gd-lens').addEventListener('click', event => {
    const target = event.target.closest('[data-lens]');
    if (!target) return;
    state.lens = target.dataset.lens;
    for (const chip of byId('gd-lens').children) chip.setAttribute('aria-pressed', String(chip === target));
    paint();
  });
  document.addEventListener('keydown', event => {
    if (byId('gd-dialog').open || /^(input|textarea|select)$/i.test(event.target.tagName)) return;
    if (event.key === 'Escape') {
      const open = document.querySelector('.gd-menu[open]');
      if (open) { open.open = false; open.querySelector('summary').focus(); } else if (state.selected.size) { state.selected.clear(); paintSelection(); } else if (state.detail) closeDetail();
    } else if (event.key === 'Delete' && state.selected.size && !inTrash()) trashMany(selectedItems(), true);
    else if (event.key === '/') { event.preventDefault(); byId('gd-q').focus(); }
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('.gd-menu')) for (const open of document.querySelectorAll('.gd-menu[open]')) open.open = false;
  });
}

function layoutButtons() {
  byId('gd-layout-list').setAttribute('aria-pressed', String(state.layout === 'list'));
  byId('gd-layout-grid').setAttribute('aria-pressed', String(state.layout === 'grid'));
}

function decorate() {
  for (const [id, icon] of [['gd-direction', 'sort'], ['gd-layout-list', 'list'], ['gd-layout-grid', 'grid'], ['gd-refresh', 'refresh'], ['gd-detail-close', 'close']]) {
    byId(id).replaceChildren(glyph(icon, ''));
  }
}

async function start() {
  decorate();
  state.layout = recall('layout') === 'grid' ? 'grid' : 'list';
  state.order = ['name', 'modified', 'created', 'size'].includes(recall('order')) ? recall('order') : 'name';
  byId('gd-order').value = state.order;
  layoutButtons();
  bind();
  if (location.hash === '#gd-illustration-duplicates') byId('gd-recog').open = true;
  const params = new URLSearchParams(location.search);
  const returned = params.get('cloud-drive');
  if (returned) {
    history.replaceState(null, '', location.pathname + location.hash);
    setTimeout(() => toast(returnMessages[returned] ?? 'A conexão ao Drive não foi concluída.', { tone: returned === 'connected' ? 'green' : 'yellow' }), 200);
  }
  await checkConnection();
}

async function checkConnection() {
  const retry = byId('gd-retry');
  retry.disabled = true;
  let session;
  try {
    session = await client.session();
  } catch (error) {
    const expired = error.status === 401;
    showConsent(expired ? 'A sessão da RHEA expirou. Entre novamente para acessar o Meu Drive.' : error.message, true);
    return;
  } finally {
    retry.disabled = false;
  }
  if (!session.configured) {
    showConsent('O acesso completo ao Drive precisa ser configurado neste workspace.', true);
    return;
  }
  if (!session.connected) { showConsent(''); return; }
  showApp(session);
  state.items = session.listing?.files ?? [];
  state.next = session.listing?.next || '';
  if (session.listing?.folder) state.folder = { id: session.listing.folder.id, name: root.name, can: session.listing.folder.can };
  state.trail = [{ id: state.folder.id, name: root.name }];
  if (state.order !== 'name') await load(); else paint();
  recognizer.restoreModel().then(restored => {
    if (!restored) return;
    byId('gd-model-note').textContent = 'Modelo local pronto (guardado neste navegador).';
    byId('gd-model-forget').hidden = false;
  });
}

start();
