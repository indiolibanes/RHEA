import { inventoryComplete, seriesLibrarySnapshot } from './forum-panel.mjs';
import { forumPageSize, forumResponse } from './forum-contract.mjs';
import { mirrorResponse } from './mirror-contract.mjs';
import { organizationInput, rebuildPublicationLimit } from './organization-contract.mjs';
import { annotateSeriesMarkdown, mergeSeriesLinks, seriesFileStatus, telegramFileLink } from './series-annotations.mjs';
import { seriesScanState } from './series-evidence.mjs';

const root = document.querySelector('[data-rhea-telegram-library]');
const get = id => root.querySelector('#series-library-' + id);
const dialog = root.querySelector('#series-library');
const search = get('search');
const filter = get('filter');
const button = get('verify');
const feedback = get('feedback');
const items = get('items');
const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
const pageSize = 30;
const fold = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

let catalog;
let catalogChannel;
const scanned = new Map();
let groups = new Map();
let evidence = new Map();
// Catalog lines whose last write receipt names a copy the reader did not find in [NEW].
const unlocated = new Set();
let visible = pageSize;
let check;

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

// A post read in Requests is located but still waits for its copy; letter topics and [NEW] confirm the library.
function remember(reference, channel, topic, posts, written = false) {
  let matched = 0;
  const pending = !written && topic === seriesLibrarySnapshot().requestsTopicId;
  for (const post of posts) {
    if (post.kind !== 'document' || !post.filename) continue;
    const url = telegramFileLink(channel, topic, post.id);
    if (!url) continue;
    const entry = { url, state: written ? 'written' : pending ? 'pending' : 'read' };
    const rows = reference.catalogMatch(post.filename);
    if (rows.length) matched++;
    for (const row of rows) {
      const links = evidence.get(row.line) ?? [];
      evidence.set(row.line, mergeSeriesLinks(links, [entry]));
    }
  }
  return matched;
}

function updateCatalog() {
  const { reference, channelId, inventories } = seriesLibrarySnapshot();
  if (catalog !== reference || catalogChannel !== channelId) {
    check?.abort();
    feedback.textContent = '';
    catalog = reference;
    catalogChannel = channelId;
    scanned.clear();
    unlocated.clear();
    evidence = new Map();
    groups = new Map();
    for (const row of reference?.catalog ?? []) {
      if (!groups.has(row.series)) groups.set(row.series, []);
      groups.get(row.series).push(row);
    }
    groups = new Map([...groups].sort(([left], [right]) => collator.compare(left, right)));
    visible = pageSize;
  }
  if (!reference || !channelId) return;
  for (const [topic, { posts }] of inventories) {
    const previous = scanned.get(topic);
    if (previous?.posts === posts && previous.size === posts.size) continue;
    remember(reference, channelId, topic, posts.values());
    scanned.set(topic, { posts, size: posts.size });
  }
}

// What the reads in this tab prove about each file, in the words shown and exported.
const statusText = {
  missing: 'Não localizado na leitura completa',
  inconclusive: 'Conferência inconclusiva: leitura parcial ou fonte indisponível',
  receipt: 'Conferência inconclusiva: o recibo registra a cópia, mas ela não foi localizada no [NEW]',
  unchecked: 'Aguardando conferência',
};

// The read state of every series, from the topics that could hold its files (letter, [NEW] and Requests).
function scanStates() {
  const { topics, inventories, requestsTopicId } = seriesLibrarySnapshot();
  const scans = new Map([...inventories].map(([topic, entry]) => [topic, inventoryComplete(entry)]));
  const bySeries = new Map();
  return series => {
    if (!bySeries.has(series)) bySeries.set(series, seriesScanState(series, topics ?? [], scans, requestsTopicId));
    return bySeries.get(series);
  };
}

function fileStatus(file, links, scanOf) {
  return seriesFileStatus(links, scanOf(file.series), { unlocatedReceipt: unlocated.has(file.line) });
}

function fileRow(row, links, status) {
  const item = element('li');
  item.dataset.status = status;
  item.append(element('span', row.name));
  const details = element('small');
  if (row.section) details.append(element('span', row.section));
  if (status === 'inconclusive' || !links.length) {
    details.append(element('span', unlocated.has(row.line) && status === 'inconclusive' ? statusText.receipt : statusText[status]));
  }
  for (const link of links) {
    const checked = evidence.get(row.line)?.some(record => record.url === link.url && record.state === link.state);
    const state = link.state === 'written' ? (checked ? 'Escrita conferida' : 'Escrita registrada') :
      link.state === 'pending' ? (checked ? 'Cópia pendente em Requests' : 'Cópia pendente registrada') :
      checked ? 'Leitura conferida' : 'Leitura registrada';
    const action = element('a', state + ' · Abrir no Telegram');
    action.href = link.url;
    action.target = '_blank';
    action.rel = 'noopener noreferrer';
    details.append(action);
  }
  item.append(details);
  return item;
}

const filters = {
  linked: links => links.length > 0,
  written: links => links.some(link => link.state === 'written'),
  pending: (links, status) => status === 'pending',
  review: (links, status) => ['inconclusive', 'missing'].includes(status),
};

// Lines that have no link to export but a result worth recording: an inconclusive check or a confirmed absence.
function exportStatuses() {
  const scanOf = scanStates();
  const statuses = new Map();
  for (const files of groups.values()) {
    for (const file of files) {
      const status = fileStatus(file, mergeSeriesLinks(file.links, evidence.get(file.line) ?? []), scanOf);
      if (status === 'inconclusive' || status === 'missing') statuses.set(file.line, status);
    }
  }
  return statuses;
}

function render() {
  if (!dialog.open) return;
  updateCatalog();
  const scanOf = scanStates();
  button.disabled = !groups.size || Boolean(check);
  const query = fold(search.value.trim());
  const keep = filters[filter.value];
  const matches = [];
  const totals = { written: 0, read: 0, pending: 0, inconclusive: 0, missing: 0, unchecked: 0 };
  for (const [series, files] of groups) {
    const titleMatches = fold(series).includes(query);
    const rows = [];
    for (const file of files) {
      const links = mergeSeriesLinks(file.links, evidence.get(file.line) ?? []);
      const status = fileStatus(file, links, scanOf);
      totals[status]++;
      if (!titleMatches && !fold(file.name + ' ' + file.section).includes(query)) continue;
      if (keep && !keep(links, status)) continue;
      rows.push({ file, links, status });
    }
    if (rows.length) matches.push({ series, rows });
  }
  get('export').disabled = !evidence.size && !totals.inconclusive && !totals.missing;
  const open = new Set([...items.querySelectorAll('details[open]')].map(row => row.dataset.series));
  const fileCount = matches.reduce((count, match) => count + match.rows.length, 0);
  get('status').textContent = !groups.size ? 'Leia o Markdown do Drive para carregar as séries.' :
    !matches.length ? 'Nenhuma série corresponde a esta busca.' :
      matches.length + (matches.length === 1 ? ' série' : ' séries') + ' · ' + fileCount +
        (fileCount === 1 ? ' arquivo' : ' arquivos') + ' · os links registram a última conferência.';
  const summary = [[totals.written, 'escrita confirmada', 'escritas confirmadas'],
    [totals.read, 'localizado', 'localizados'], [totals.pending, 'cópia pendente', 'cópias pendentes'],
    [totals.inconclusive, 'inconclusivo', 'inconclusivos'], [totals.missing, 'não localizado', 'não localizados']]
    .filter(([count]) => count).map(([count, one, many]) => count + ' ' + (count === 1 ? one : many));
  get('summary').textContent = groups.size && summary.length ? 'No catálogo: ' + summary.join(' · ') + '.' : '';
  items.replaceChildren(...matches.slice(0, visible).map(({ series, rows }) => {
    const card = element('details');
    card.dataset.series = series;
    const available = rows.filter(row => row.links.length).length;
    card.append(element('summary', series + ' · ' + available + '/' + rows.length + ' com link'));
    const populate = () => {
      const list = element('ul');
      for (const { file, links, status } of rows) list.append(fileRow(file, links, status));
      card.append(list);
    };
    if (open.has(series)) {
      card.open = true;
      populate();
    } else {
      card.addEventListener('toggle', () => { if (card.open && card.children.length === 1) populate(); });
    }
    return card;
  }));
  get('more').hidden = matches.length <= visible;
}

async function read(operation, signal, body) {
  const response = await fetch(root.dataset.telegramEndpoint + '?op=' + operation, {
    credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (result.state === 'rate_limited') throw new Error('O Telegram pediu uma pausa. Tente conferir novamente mais tarde.');
  if (!response.ok) throw new Error('Não foi possível consultar o leitor do Telegram.');
  return result;
}

// A receipt without its copy in [NEW] proves neither the write nor its absence: the source files stay inconclusive.
function markUnlocated(reference, copies) {
  const { inventories } = seriesLibrarySnapshot();
  let marked = 0;
  for (const { sourceId } of copies) {
    const post = [...inventories.values()].map(entry => entry.posts.get(sourceId)).find(Boolean);
    if (post?.kind !== 'document' || !post.filename) continue;
    for (const row of reference.catalogMatch(post.filename)) {
      if (!unlocated.has(row.line)) marked++;
      unlocated.add(row.line);
    }
  }
  return marked;
}

async function verifyLastWrite() {
  if (check || !catalog) return;
  const controller = new AbortController();
  check = controller;
  const { signal } = controller;
  const reference = catalog;
  button.disabled = true;
  feedback.textContent = 'Consultando a última reconstrução…';
  try {
    const queue = await read('rebuildqueue', signal);
    if (signal.aborted) return;
    const selection = organizationInput('rebuildstatus', queue.selection);
    if (queue.state !== 'rebuild_queue' || queue.activity?.phase !== 'done' || !selection) {
      feedback.textContent = 'O leitor ainda não tem uma reconstrução concluída para conferir.';
      return;
    }
    const status = await read('rebuildstatus', signal, selection);
    if (signal.aborted) return;
    const receipt = status.state === 'mirror_done' && mirrorResponse('mirror_done', status.mirror, rebuildPublicationLimit);
    const copies = selection.backupTopicId === undefined ? receipt?.copies : receipt?.localCopies;
    if (!Array.isArray(copies) || copies.length !== receipt.total) {
      feedback.textContent = 'O leitor não disponibilizou as confirmações do tópico [NEW].';
      return;
    }
    const pending = new Set(copies.map(copy => copy.destinationId));
    unlocated.clear();
    const topicId = selection.replacementTopicId;
    const seen = new Set();
    let cursor = null;
    let channel;
    let matched = 0;
    const expectedChannel = seriesLibrarySnapshot().channelId;
    for (let page = 0; page <= Math.ceil(rebuildPublicationLimit / forumPageSize); page++) {
      feedback.textContent = 'Conferindo publicações da letra ' + selection.letter + ' no tópico [NEW]…';
      const result = await read('forumpage', signal, { topicId, cursor });
      if (signal.aborted) return;
      const data = result.state === 'forum_page' && forumResponse('forum_page', result.forum);
      if (!data || data.topicId !== topicId || (expectedChannel && data.channelId !== expectedChannel) ||
          (channel && data.channelId !== channel) || (data.next && seen.has(data.next))) {
        throw new Error('Não foi possível validar a leitura do tópico [NEW].');
      }
      channel = data.channelId;
      const found = data.posts.filter(post => pending.delete(post.id));
      matched += remember(reference, channel, topicId, found, true);
      cursor = data.next;
      if (!pending.size || !cursor) break;
      seen.add(cursor);
    }
    const missing = markUnlocated(reference, copies.filter(copy => pending.has(copy.destinationId)));
    feedback.textContent = matched + (matched === 1 ? ' arquivo vinculado ao Markdown.' : ' arquivos vinculados ao Markdown.') +
      (pending.size ? ' ' + pending.size + (pending.size === 1 ? ' publicação do recibo não foi localizada' :
        ' publicações do recibo não foram localizadas') + ' no [NEW]' +
        (missing ? '; ' + missing + (missing === 1 ? ' arquivo do catálogo ficou inconclusivo.' :
          ' arquivos do catálogo ficaram inconclusivos.') : '.') : '');
  } catch (error) {
    if (!signal.aborted) feedback.textContent = error.message || 'Não foi possível conferir a última escrita.';
  } finally {
    if (check === controller) {
      check = undefined;
      render();
    }
  }
}

get('open').addEventListener('click', () => {
  dialog.showModal();
  render();
  if (!catalog) root.querySelector('#forum-reference').click();
});
dialog.addEventListener('close', () => check?.abort());
root.addEventListener('rhea:forum-inventory-change', render);
root.addEventListener('rhea:series-topic-read', render);
root.addEventListener('rhea:telegram-hide', () => {
  if (dialog.open) dialog.close();
  check?.abort();
  catalog = catalogChannel = undefined;
  scanned.clear();
  unlocated.clear();
  evidence.clear();
  groups.clear();
});
get('load').addEventListener('click', () => root.querySelector('#forum-reference').click());
search.addEventListener('input', () => { visible = pageSize; render(); });
filter.addEventListener('change', () => { visible = pageSize; render(); });
get('more').addEventListener('click', () => { visible += pageSize; render(); });
button.addEventListener('click', verifyLastWrite);
get('export').addEventListener('click', () => {
  const { reference, markdown, name } = seriesLibrarySnapshot();
  if (reference !== catalog || !markdown) return;
  const statuses = exportStatuses();
  if (!evidence.size && !statuses.size) return;
  const updated = annotateSeriesMarkdown(markdown, reference.catalog, evidence, statuses);
  const blob = new Blob([updated], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const download = element('a');
  download.href = url;
  const base = (name || 'Biblioteca RHEA').replace(/(?: — Telegram)?\.(?:md|markdown)$/iu, '');
  download.download = base + ' — Telegram.md';
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
