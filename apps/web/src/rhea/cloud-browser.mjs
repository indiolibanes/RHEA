import { apiPath } from './host.mjs';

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
const folderType = 'application/vnd.google-apps.folder';
const root = { id: 'root', name: 'Meu Drive' };
let current;
let selected;
let generation = 0;
let writing = false;

function button(label, action) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'editorial-action';
  element.textContent = label;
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

function renderSelection() {
  selection.hidden = cancel.hidden = !selected;
  selection.textContent = selected ? 'Para mover: ' + selected.name : '';
  move.hidden = !selected || !current?.data.folder || current.data.folder.id === selected.folder;
  move.disabled = cancel.disabled = writing;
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

async function load(trail = [root], search = '', page = '') {
  const pending = ++generation;
  current = undefined;
  next.hidden = retry.hidden = true;
  listing.replaceChildren();
  breadcrumbs.replaceChildren();
  renderSelection();
  status.textContent = 'Consultando o Meu Drive…';
  try {
    const data = await request('', { query: { list: '1', folder: trail.at(-1).id, search, page } });
    if (pending !== generation) return;
    connect.hidden = data.connected || data.configured === false;
    explorer.hidden = disconnect.hidden = !data.connected;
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
      const crumb = button(item.name, () => load(activeTrail.slice(0, index + 1)));
      if (!search && index === activeTrail.length - 1) crumb.setAttribute('aria-current', 'location');
      breadcrumbs.append(crumb);
    }
    status.textContent = (search ? 'Busca por “' + search + '”' : trail.at(-1).name) +
      (data.name ? ' · ' + data.name : '') + (data.files.length ? '' : ' · Nenhum item nesta página');
    for (const item of data.files) {
      const row = document.createElement('li');
      const directory = item.mimeType === folderType;
      const name = document.createElement('span');
      name.textContent = item.name;
      const actions = document.createElement('div');
      actions.className = 'rhea-controls';
      if (directory) actions.append(button('Abrir ' + item.name, () => load([...activeTrail, item])));
      if (data.folder && item.version) {
        const target = { account: data.account, folder: data.folder.id, fileId: item.id, version: item.version };
        actions.append(button('Renomear ' + item.name, () => {
          if (writing) return;
          const name = window.prompt('Novo nome no Google Drive', item.name)?.trim();
          if (name && name !== item.name) void write('-rename', { ...target, name });
        }));
        if (!directory && item.mimeType !== 'application/vnd.google-apps.shortcut') {
          actions.append(button('Selecionar ' + item.name + ' para mover', () => {
            if (writing) return;
            selected = { ...target, name: item.name };
            renderSelection();
          }));
        }
      }
      row.append(name, actions);
      listing.append(row);
    }
    next.hidden = !data.next;
    next.onclick = () => load(trail, search, data.next);
    renderSelection();
  } catch (error) {
    if (pending !== generation) return;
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
move.addEventListener('click', () => {
  if (!selected || !current?.data.folder || writing) return;
  const destination = current.data.folder;
  if (window.confirm('Mover “' + selected.name + '” para “' + destination.name + '”?')) {
    void write('-move', { ...selected, destination: destination.id });
  }
});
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
