import { cloud, cloudMessages } from './api.mjs';
import { catalogLetter, catalogMedia, catalogQueries, catalogTopicLabel, roleLabels, sourceLabels } from './catalog.mjs';
import { cloudFormatSize } from './contract.mjs';
import { el } from './view.mjs';

const statusText = { ready: 'Consultado', partial: 'Parcial', unavailable: 'Indisponível', blocked: 'Protegido' };
const sortByTitle = (a, b) => a.title.localeCompare(b.title, 'pt-BR', { numeric: true, sensitivity: 'base' });
const option = (value, label) => el('option', undefined, label, { value });
const timestamp = seconds => new Date(seconds * 1000).toLocaleString('pt-BR');

export function mountCatalog(root, inventory, { initialQuery = '' } = {}) {
  const get = id => root.querySelector('#tc-catalog-' + id);
  const source = get('source');
  const folder = get('folder');
  const query = get('query');
  const alphabet = get('letter');
  const status = get('status');
  const more = get('more');
  const filters = get('filters');
  let sources = inventory.sources;
  let request;
  let pages = new Map();
  let scope;

  function selectedSources() {
    const role = source.value;
    return sources.filter(row => !role ||
      (row.key === 'archive' ? ['original', 'organized', 'requests'].includes(role) : row.key === role));
  }

  function setSources() {
    const selected = source.value;
    const roles = sources.flatMap(row => row.key === 'archive' ? ['original', 'requests', 'organized'] : [row.key]);
    source.replaceChildren(option('', 'Todas as origens'), ...roles.map(role => option(role, roleLabels[role])));
    if (roles.includes(selected)) source.value = selected;
    setFolders();
  }

  function setFolders() {
    const selection = folder.value;
    const rows = selectedSources().flatMap(row => row.topics.filter(topic => !source.value || topic.role === source.value)
      .map(topic => ({ ...topic, source: row.key }))).sort(sortByTitle);
    folder.replaceChildren(option('', 'Todos os tópicos'), ...rows.map(topic =>
      option(topic.source + ':' + topic.id, catalogTopicLabel(topic.title) + ' · ' + roleLabels[topic.role])));
    if (rows.some(topic => topic.source + ':' + topic.id === selection)) folder.value = selection;
  }

  function showSources() {
    get('origins').replaceChildren(...sources.map(row => {
      const count = row.topics.length;
      return el('li', undefined, sourceLabels[row.key] + ' · ' + statusText[row.status] + ' · ' +
        count + (count === 1 ? ' tópico listado' : ' tópicos listados'));
    }));
  }

  function render() {
    const rows = [...pages.values()].flatMap(page => page.files)
      .filter(file => (!source.value || file.role === source.value) && (!alphabet.value || catalogLetter(file.title || file.name) === alphabet.value));
    get('list').replaceChildren(...catalogMedia(rows).map(({ file, locations, variant }) => {
      const row = el('li', 'tc-file tc-catalog-entry');
      const body = el('div', 'tc-file-text');
      body.append(el('strong', 'tc-file-name', file.title || file.name));
      if (file.title && file.title !== file.name) body.append(el('span', 'tc-meta', file.name));
      body.append(el('span', 'tc-meta', [cloudFormatSize(file.size), file.mime,
        file.season === undefined ? '' : 'Temporada ' + file.season,
        file.episode === undefined ? '' : 'Episódio ' + file.episode, file.fansub].filter(Boolean).join(' · ')));
      if (file.caption) body.append(el('span', 'tc-caption', file.caption));
      if (locations.length > 1 || variant) body.append(el('span', 'tc-meta',
        [locations.length > 1 && locations.length + ' publicações com a mesma mídia', variant && 'Possíveis versões no mesmo episódio'].filter(Boolean).join(' · ')));
      const links = el('ul', 'tc-catalog-locations');
      for (const item of locations) {
        const location = el('li');
        location.append(el('a', 'tc-quiet', roleLabels[item.role] + ' · ' + catalogTopicLabel(item.topic) + ' · Abrir no Telegram',
          { href: item.link, target: '_blank', rel: 'noopener noreferrer' }));
        links.append(location);
      }
      body.append(links);
      row.append(body);
      return row;
    }));
    more.hidden = ![...pages.values()].some(page => page.cursors.size);
    get('empty').hidden = Boolean(rows.length);
    get('empty').textContent = scope ? 'Nenhum arquivo nesta leitura.' : 'Escolha um tópico ou busque um arquivo.';
    get('coverage').textContent = [...pages].map(([key, page]) =>
      sourceLabels[key] + ' · ' + statusText[page.status] + (page.checkedAt ? ' · ' + timestamp(page.checkedAt) : '')).join(' · ');
  }

  function cancel() {
    request?.abort();
    request = undefined;
    filters.removeAttribute('aria-busy');
  }

  async function run(append = false) {
    cancel();
    const [key, topic] = folder.value.split(':');
    const q = query.value.trim();
    if (!append) {
      pages = new Map();
      scope = q || topic ? { key, topic, q } : undefined;
    }
    if (!scope) { status.textContent = ''; render(); return; }
    const keys = scope.key ? [scope.key] : selectedSources().map(row => row.key);
    const pending = keys.filter(key => !append || pages.get(key)?.cursors.size);
    const controller = new AbortController();
    request = controller;
    const signal = controller.signal;
    status.textContent = 'Consultando metadados…';
    filters.setAttribute('aria-busy', 'true');
    more.disabled = true;
    for (const source of pending) {
      const previous = pages.get(source);
      const queries = append ? previous.cursors : new Map(catalogQueries(scope.q).map(q => [q, undefined]));
      const cursors = new Map();
      const matches = new Map((previous?.files ?? []).map(file => [file.id, file]));
      let coverage;
      let checkedAt = previous?.checkedAt;
      for (const [q, before] of queries) {
        try {
          const page = await cloud.catalogEntries({ source, folder: scope.topic, q, before }, signal);
          if (signal.aborted) return;
          for (const file of page.files) matches.set(file.id, file);
          if (page.next) cursors.set(q, page.next);
          coverage = coverage && coverage !== page.status ? 'partial' : page.status;
          checkedAt = page.checkedAt;
        } catch (error) {
          if (signal.aborted) return;
          coverage = (coverage || previous) ? 'partial' : 'unavailable';
          if (before) cursors.set(q, before);
          status.textContent = error.message;
        }
      }
      pages.set(source, { files: [...matches.values()], status: coverage, checkedAt, cursors });
    }
    if (status.textContent === 'Consultando metadados…') status.textContent = 'Consulta concluída. A busca do Telegram pode ser parcial.';
    filters.removeAttribute('aria-busy');
    more.disabled = false;
    render();
  }

  setSources();
  showSources();
  render();
  filters.addEventListener('submit', event => { event.preventDefault(); void run(); });
  source.addEventListener('change', () => { folder.value = ''; setFolders(); void run(); });
  folder.addEventListener('change', () => { void run(); });
  alphabet.addEventListener('change', render);
  more.addEventListener('click', () => { void run(true); });
  get('refresh').addEventListener('click', async () => {
    cancel();
    const controller = new AbortController();
    request = controller;
    status.textContent = 'Atualizando origens…';
    try {
      const result = await cloud.catalog(controller.signal);
      if (controller.signal.aborted) return;
      sources = result.sources;
      setSources();
      showSources();
      await run();
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = 'Inventário anterior · ' + (error.message || cloudMessages.unavailable);
    }
  });
  if (initialQuery) {
    query.value = initialQuery.slice(0, 80);
    void run();
  }
}
