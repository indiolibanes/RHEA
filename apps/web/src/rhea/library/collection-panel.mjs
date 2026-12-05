import { episodeLabel } from './anime-enrichment.mjs';
import { episodeCoverage, episodeCoverageLines } from './episode-coverage.mjs';
import { privateMessageLink, titleSortKey } from './catalog.mjs';
import { collectionScan, collectionTopics, collectionWorks, readCollection } from './collection.mjs';
import { formatSize } from './sizes.mjs';
import { formatWait, sharedTelegramPause as pause } from './telegram-wait.mjs';

const root = document.querySelector('[data-telegram-collection]');
const get = id => document.getElementById(id);
const letters = get('collection-letters');
const filter = get('collection-query');
const status = get('collection-status');
const progress = get('collection-progress');
const action = get('collection-refresh');
const results = get('collection-results');
const topicLink = get('collection-topic-link');
const count = new Intl.NumberFormat('pt-BR');
const plural = (value, one, many) => count.format(value) + ' ' + (value === 1 ? one : many);
let topics = collectionScan();
const scans = new Map();
let selected;
let request;
let activeCatalog;

function node(tag, text) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

function telegramLink(text, channel, id) {
  const link = node('a', text);
  Object.assign(link, { href: privateMessageLink(channel, id), target: '_blank', rel: 'noopener noreferrer' });
  return link;
}

function showFiles(posts, channel) {
  const list = node('ul');
  list.className = 'collection-files';
  for (const post of posts) {
    const item = node('li');
    const label = [Number.isFinite(post.episode) && episodeLabel(post), formatSize(post.sizeBytes)].filter(Boolean).join(' · ');
    const name = node('span', post.filename ?? 'Publicação #' + post.id);
    item.append(name);
    if (label) item.append(node('small', label));
    item.append(telegramLink('Abrir arquivo no Telegram', channel, post.id));
    list.append(item);
  }
  return list;
}

function article(work, { channelId, complete }) {
  const card = node('article');
  const info = node('div');
  info.append(node('h2', work.title), node('p', plural(work.posts.length, 'arquivo', 'arquivos')));
  card.append(info);
  const sheet = work.covers.find(post => /(?:^|\n)Ficha técnica\b/iu.test(post.caption ?? ''));
  if (sheet) {
    const details = node('details');
    const lines = sheet.caption.split(/\r?\n/u);
    const start = lines.findIndex(line => /^Ficha técnica\b/iu.test(line));
    const data = node('p', lines.slice(start + 1).join('\n'));
    data.className = 'collection-sheet';
    details.append(node('summary', 'Ficha no Telegram'), data);
    card.append(details);
  }
  if (work.covers.length) card.append(telegramLink('Ver capa no Telegram', channelId, (sheet ?? work.covers[0]).id));
  if (complete) {
    for (const report of episodeCoverage(work.groups)) {
      if (!report.overall.gaps.length && !report.releases.some(release => release.gaps.length)) continue;
      const [summary, ...releases] = episodeCoverageLines(report);
      card.append(node('p', 'Temporada ' + report.season + ' · ' + summary), ...releases.map(text => node('p', text)));
    }
  }
  if (work.posts.length) {
    const files = node('details');
    files.append(node('summary', 'Ver arquivos'));
    files.addEventListener('toggle', () => {
      if (!files.open || files.childElementCount !== 1) return;
      if (work.groups.length === 1 && !work.groups[0].season && !work.groups[0].release) {
        files.append(showFiles(work.posts, channelId));
        return;
      }
      for (const group of work.groups) {
        const label = [group.edition ?? (group.film ? 'Filme' : 'Temporada ' + (group.season ?? 1)), group.release].filter(Boolean).join(' · ');
        files.append(node('h3', label), showFiles(group.posts, channelId));
      }
    });
    card.append(files);
  }
  return card;
}

function renderResults() {
  if (!activeCatalog) return results.replaceChildren();
  const { catalog, scan } = activeCatalog;
  const query = titleSortKey(filter.value);
  const matching = catalog.works.filter(work => titleSortKey(work.title).includes(query));
  const unclassified = catalog.unclassified.filter(post => titleSortKey(post.filename ?? '').includes(query));
  const cards = matching.map(work => article(work, scan));
  if (unclassified.length) {
    const extra = node('article');
    const details = node('details');
    details.append(node('summary', plural(unclassified.length, 'arquivo sem título reconhecido', 'arquivos sem título reconhecido')));
    details.addEventListener('toggle', () => {
      if (details.open && details.childElementCount === 1) details.append(showFiles(unclassified, scan.channelId));
    });
    extra.append(details);
    cards.push(extra);
  }
  results.replaceChildren(...(cards.length ? cards : [node('p', query ? 'Nenhum título corresponde à busca neste tópico.' :
    'O tópico ainda não tem obras ou arquivos disponíveis.')]));
}

function showScan(scan) {
  activeCatalog = { catalog: collectionWorks([...scan.items.values()]), scan };
  filter.disabled = false;
  renderResults();
}

const messages = {
  access_required: 'Entre novamente para acessar o acervo.',
  not_allowed: 'Esta conta não tem acesso ao acervo.',
  disconnected: 'O leitor precisa ser conectado no painel de gerenciamento.',
  busy: 'O leitor do Telegram está ocupado. Tente retomar em instantes.',
  rate_limited: 'O Telegram pausou a leitura. Tente retomar em instantes.',
  forum_changed: 'O tópico mudou durante a leitura. Atualize para conferir o conteúdo.',
  forum_cursor_invalid: 'A leitura anterior expirou. Atualize o tópico para começar de novo.',
};

async function run(scan, topic) {
  request?.abort();
  pause.cancel('collection');
  const current = new AbortController();
  request = current;
  progress.hidden = false;
  action.disabled = true;
  const describe = () => {
    status.textContent = topic ? 'Lendo ' + topic.title + ' · ' + plural(scan.items.size, 'publicação lida', 'publicações lidas') :
      'Localizando tópicos do acervo · ' + plural(scan.items.size, 'tópico lido', 'tópicos lidos');
  };
  const onPage = () => describe();
  let result;
  if (pause.remaining()) result = { state: 'rate_limited' };
  else {
    describe();
    result = await readCollection(root.dataset.endpoint, scan, { topicId: topic?.id, signal: current.signal, onPage })
      .catch(() => ({ state: 'unavailable' }));
    if (current.signal.aborted) return;
    if (result.state === 'rate_limited') pause.record(result);
  }
  if (result.state === 'rate_limited' && pause.wait('collection', {
    render: seconds => { status.textContent = 'Pausa do Telegram · retomada em ' + formatWait(seconds) + '.'; },
    resume: () => { if (request === current) void run(scan, topic); },
  })) return;
  if (topic && (scan.complete || scan.items.size)) showScan(scan);
  progress.hidden = true;
  action.disabled = false;
  if (result.state !== 'complete') {
    action.textContent = ['forum_changed', 'forum_cursor_invalid'].includes(result.state) ? 'Atualizar leitura' : 'Retomar leitura';
    if (action.textContent === 'Atualizar leitura') {
      if (topic) scans.delete(topic.id);
      else topics = collectionScan();
    }
    status.textContent = (messages[result.state] ?? 'Não foi possível concluir a leitura do Telegram.') +
      (scan.items.size ? ' A leitura ficou parcial.' : '');
    return;
  }
  action.textContent = topic ? 'Atualizar tópico' : 'Atualizar tópicos';
  if (topic) {
    status.textContent = plural(activeCatalog.catalog.works.length, 'obra', 'obras') + ' · ' +
      plural(scan.items.size, 'publicação lida', 'publicações lidas');
  } else showTopics();
}

function selectTopic(topic, refresh = false) {
  selected = topic;
  if (refresh || !scans.has(topic.id)) scans.set(topic.id, collectionScan(topics.channelId));
  const url = new URL(location.href);
  url.searchParams.set('letra', topic.letter);
  history.replaceState(null, '', url);
  letters.value = topic.letter;
  Object.assign(topicLink, { hidden: false, href: privateMessageLink(topics.channelId, topic.id) });
  get('collection-title').textContent = topic.title;
  filter.value = '';
  filter.disabled = true;
  activeCatalog = undefined;
  renderResults();
  void run(scans.get(topic.id), topic);
}

function showTopics() {
  const options = collectionTopics([...topics.items.values()]);
  letters.replaceChildren(new Option('Escolha uma letra', ''), ...options.map(topic => new Option(topic.letter === '#' ? '0–9' : topic.letter, topic.letter)));
  letters.disabled = !options.length;
  letters.onchange = () => {
    const topic = options.find(item => item.letter === letters.value);
    if (topic) selectTopic(topic);
    else letters.value = selected?.letter ?? '';
  };
  status.textContent = options.length ? 'Escolha uma letra para consultar o acervo.' : 'Nenhum tópico [NEW] disponível.';
  const chosen = options.find(topic => topic.letter === new URLSearchParams(location.search).get('letra'));
  if (chosen) selectTopic(chosen);
}

action.addEventListener('click', () => {
  if (selected) {
    const scan = scans.get(selected.id);
    if (scan && !scan.complete) void run(scan, selected);
    else selectTopic(selected, true);
  } else {
    if (topics.complete) topics = collectionScan();
    void run(topics);
  }
});
filter.addEventListener('input', renderResults);
document.addEventListener('visibilitychange', () => { if (!document.hidden) pause.refresh(); });
void run(topics);
