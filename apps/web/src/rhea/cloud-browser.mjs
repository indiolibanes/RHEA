import { apiPath } from './host.mjs';
import { fileIcon, fileKind, glyph, kindLabel, shortDate } from './file-icons.mjs';
import { formatSize } from './library/sizes.mjs';

const byId = id => document.getElementById(id);
const panel = byId('cloud-browser');
const status = byId('cloud-status');
const explorer = byId('cloud-explorer');
const listing = byId('cloud-items');
const breadcrumbs = byId('cloud-trail');
const next = byId('cloud-next');
const connect = byId('cloud-connect');
const disconnect = byId('cloud-disconnect');
const retry = byId('cloud-retry');
const move = byId('cloud-move');
const cancel = byId('cloud-cancel');
const selection = byId('cloud-selection');
const bar = byId('cloud-bar');
const dialog = byId('cloud-dialog');
const folderType = 'application/vnd.google-apps.folder';
const shortcutType = 'application/vnd.google-apps.shortcut';
const root = { id: 'root', name: 'Meu Drive' };
let current;
let selected;
let generation = 0;
let writing = false;

function crumb(label, action) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'fx-crumb';
  element.textContent = label;
  element.addEventListener('click', action);
  return element;
}

// Icon-only command: the accessible name keeps the long wording ("Renomear X"), the sight gets the glyph.
function iconButton(label, icon, action) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'fx-btn';
  element.setAttribute('aria-label', label);
  element.title = label;
  element.append(glyph(icon));
  element.addEventListener('click', action);
  return element;
}

async function request(action, { query, body } = {}) {
  const url = apiPath('mobile-drive' + action) + (query ? '?' + new URLSearchParams(query) : '');
  const response = await fetch(url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!action && (data?.configured === false || (response.status === 404 && !data) || response.status === 405)) {
    return { configured: false, connected: false };
  }
  if (response.redirected || response.status === 401) {
    throw new Error('Sua sessão expirou. Entre novamente na RHEA e verifique a conexão.');
  }
  if (response.status === 403) throw new Error('Esta sessão não tem acesso ao Meu Drive.');
  if (!response.ok || !data) throw new Error(data?.error || 'Não foi possível consultar o Meu Drive.');
  return data;
}

// One dialog for both questions (new name, move confirmation). Resolves to the typed name, true, or null.
function ask({ title, note, name, confirm }) {
  const field = byId('cloud-dialog-field');
  const input = byId('cloud-dialog-name');
  byId('cloud-dialog-title').textContent = title;
  byId('cloud-dialog-note').textContent = note;
  byId('cloud-dialog-confirm').textContent = confirm;
  field.hidden = name === undefined;
  input.required = name !== undefined;
  input.value = name ?? '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'ok' ? (name === undefined ? true : input.value.trim()) : null);
    }, { once: true });
    dialog.returnValue = '';
    dialog.showModal();
    if (name !== undefined) { input.focus(); input.select(); }
  });
}

function markSelected() {
  for (const row of listing.querySelectorAll('[data-file-id]')) {
    const active = row.dataset.fileId === selected?.fileId;
    row.toggleAttribute('data-selected', active);
    row.querySelector('[data-pick]')?.setAttribute('aria-pressed', String(active));
  }
}

function renderSelection() {
  bar.hidden = selection.hidden = cancel.hidden = !selected;
  selection.textContent = selected ? 'Para mover: ' + selected.name : '';
  move.hidden = !selected || !current?.data.folder || current.data.folder.id === selected.folder;
  move.disabled = cancel.disabled = writing;
  markSelected();
}

async function write(action, body) {
  if (writing) return;
  const generationAtStart = generation;
  writing = true;
  renderSelection();
  try {
    await request(action, { body });
    if (action === '-move') selected = undefined;
    if (generationAtStart === generation) await load(current.trail, current.search, current.page);
  } catch (error) {
    if (generationAtStart === generation) status.textContent = error.message;
  } finally {
    writing = false;
    renderSelection();
  }
}

function skeleton() {
  const rows = [];
  for (let index = 0; index < 5; index += 1) {
    const row = document.createElement('li');
    row.className = 'fx-skeleton';
    row.setAttribute('aria-hidden', 'true');
    row.append(document.createElement('span'), document.createElement('span'));
    rows.push(row);
  }
  listing.replaceChildren(...rows);
}

function empty(search) {
  const row = document.createElement('li');
  row.className = 'fx-empty';
  const text = document.createElement('p');
  text.textContent = search ? 'Nenhum resultado para “' + search + '”.' : 'Esta pasta está vazia.';
  row.append(fileIcon(search ? 'other' : 'folder'), text);
  return row;
}

function renderRow(item, data, activeTrail) {
  const row = document.createElement('li');
  const directory = item.mimeType === folderType;
  const kind = fileKind(item);
  row.className = 'fx-row';
  row.dataset.kind = kind;
  row.dataset.fileId = item.id;
  const main = document.createElement('div');
  main.className = 'fx-main';
  const meta = document.createElement('p');
  meta.className = 'fx-meta';
  meta.textContent = [kindLabel(kind), item.size != null && !directory ? formatSize(item.size) : '', shortDate(item.modifiedAt)]
    .filter(Boolean).join(' · ');
  let name;
  if (directory) {
    const open = () => load([...activeTrail, item]);
    name = document.createElement('button');
    name.type = 'button';
    name.className = 'fx-name';
    name.setAttribute('aria-label', 'Abrir ' + item.name);
    name.addEventListener('click', open);
    const label = document.createElement('bdi');
    label.textContent = item.name;
    name.append(label);
    row.dataset.openable = '';
    // The whole row opens the folder; the command buttons keep their own click.
    row.addEventListener('click', event => { if (!event.target.closest('button, a')) open(); });
  } else {
    name = document.createElement('span');
    name.className = 'fx-name';
    const label = document.createElement('bdi');
    label.textContent = item.name;
    name.append(label);
  }
  main.append(name, meta);
  const actions = document.createElement('div');
  actions.className = 'fx-actions';
  if (data.folder && item.version) {
    const target = { account: data.account, folder: data.folder.id, fileId: item.id, version: item.version };
    actions.append(iconButton('Renomear ' + item.name, 'rename', async () => {
      if (writing) return;
      const name = await ask({ title: 'Renomear no Google Drive', note: kindLabel(kind) + ' · ' + item.name,
        name: item.name, confirm: 'Renomear' });
      if (name && name !== item.name) void write('-rename', { ...target, name });
    }));
    if (!directory && item.mimeType !== shortcutType) {
      const pick = iconButton('Selecionar ' + item.name + ' para mover', 'move', () => {
        if (writing) return;
        selected = selected?.fileId === item.id ? undefined : { ...target, name: item.name };
        renderSelection();
      });
      pick.dataset.pick = '';
      pick.setAttribute('aria-pressed', 'false');
      actions.append(pick);
    }
  }
  if (directory) actions.append(glyph('chevron', 'fx-glyph fx-chevron'));
  row.append(fileIcon(kind), main, actions);
  return row;
}

async function load(trail = [root], search = '', page = '') {
  const pending = ++generation;
  current = undefined;
  next.hidden = retry.hidden = true;
  skeleton();
  breadcrumbs.replaceChildren();
  renderSelection();
  status.textContent = 'Consultando o Meu Drive…';
  try {
    const data = await request('', { query: { list: '1', folder: trail.at(-1).id, search, page } });
    if (pending !== generation) return;
    connect.hidden = data.connected || data.configured === false;
    explorer.hidden = disconnect.hidden = !data.connected;
    listing.replaceChildren();
    if (!data.connected) {
      selected = undefined;
      renderSelection();
      retry.hidden = data.configured !== false;
      status.textContent = data.configured === false
        ? 'O Drive completo precisa ser configurado neste workspace. Use a pasta Horologiarius RHEA abaixo enquanto isso.'
        : 'Autorize o acesso ao Meu Drive para abrir pastas que já existem na conta.';
      return;
    }
    if (selected?.account !== data.account) selected = undefined;
    current = { data, trail, search, page };
    const activeTrail = search ? [root] : trail;
    for (const [index, item] of activeTrail.entries()) {
      const element = crumb(item.name, () => load(activeTrail.slice(0, index + 1)));
      if (!search && index === activeTrail.length - 1) element.setAttribute('aria-current', 'location');
      breadcrumbs.append(element);
    }
    status.textContent = (search ? 'Busca por “' + search + '”' : trail.at(-1).name) +
      (data.name ? ' · ' + data.name : '') + (data.files.length ? '' : ' · Nenhum item nesta página');
    for (const item of data.files) listing.append(renderRow(item, data, activeTrail));
    if (!data.files.length) listing.append(empty(search));
    next.hidden = !data.next;
    next.onclick = () => load(trail, search, data.next);
    renderSelection();
  } catch (error) {
    if (pending !== generation) return;
    listing.replaceChildren();
    explorer.hidden = connect.hidden = disconnect.hidden = true;
    retry.hidden = false;
    status.textContent = error.message;
  }
}

retry.addEventListener('click', () => void load());
panel.addEventListener('toggle', () => {
  if (!panel.open || current) return;
  if (!outcome || outcome === 'connected') void load();
  outcome = null;
});
byId('cloud-search').addEventListener('submit', event => {
  event.preventDefault();
  const search = new FormData(event.currentTarget).get('name').trim();
  if (search) void load([root], search);
});
disconnect.addEventListener('click', async () => {
  if (writing) return;
  writing = true;
  disconnect.disabled = true;
  try {
    await request('-disconnect', { body: {} });
    selected = undefined;
    await load();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    disconnect.disabled = writing = false;
    renderSelection();
  }
});
cancel.addEventListener('click', () => { selected = undefined; renderSelection(); });
move.addEventListener('click', async () => {
  if (!selected || !current?.data.folder || writing) return;
  const destination = current.data.folder;
  const source = selected;
  const confirmed = await ask({ title: 'Mover no Google Drive',
    note: 'Mover “' + source.name + '” para “' + destination.name + '”?', confirm: 'Mover para cá' });
  if (confirmed && selected === source && current?.data.folder?.id === destination.id) {
    void write('-move', { ...source, destination: destination.id });
  }
});
byId('cloud-dialog-cancel').addEventListener('click', () => dialog.close('cancel'));
// A click on the backdrop dismisses the dialog (the dialog box itself fills its own bounds).
dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close('cancel'); });
const url = new URL(location.href);
let outcome = url.searchParams.get('cloud-drive');
if (outcome) {
  url.searchParams.delete('cloud-drive');
  history.replaceState(history.state, '', url);
  panel.open = true;
  if (outcome !== 'connected') {
    connect.hidden = false;
    status.textContent = 'A autorização do Meu Drive não foi concluída. Tente novamente.';
  }
}
