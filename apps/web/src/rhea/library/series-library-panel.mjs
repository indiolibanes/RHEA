import { seriesLibrarySnapshot } from './forum-panel.mjs';
import { forumPageSize, forumResponse } from './forum-contract.mjs';
import { mirrorResponse } from './mirror-contract.mjs';
import { organizationInput, rebuildPublicationLimit } from './organization-contract.mjs';
import { annotateSeriesMarkdown, mergeSeriesLinks, telegramFileLink } from './series-annotations.mjs';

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
let visible = pageSize;
let check;

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function remember(reference, channel, topic, posts, written = false) {
  let matched = 0;
  for (const post of posts) {
    if (post.kind !== 'document' || !post.filename) continue;
    const url = telegramFileLink(channel, topic, post.id);
    if (!url) continue;
    const entry = { url, state: written ? 'written' : 'read' };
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

function fileRow(row, links) {
  const item = element('li');
  item.append(element('span', row.name));
  const details = element('small');
  if (row.section) details.append(element('span', row.section));
  if (!links.length) details.append(element('span', 'Aguardando conferência'));
  for (const link of links) {
    const checked = evidence.get(row.line)?.some(record => record.url === link.url && record.state === link.state);
    const state = link.state === 'written' ? (checked ? 'Escrita conferida' : 'Escrita registrada') :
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

function render() {
  if (!dialog.open) return;
  updateCatalog();
  get('export').disabled = !evidence.size;
  button.disabled = !groups.size || Boolean(check);
  const query = fold(search.value.trim());
  const availability = filter.value;
  const matches = [];
  for (const [series, files] of groups) {
    const titleMatches = fold(series).includes(query);
    const rows = [];
    for (const file of files) {
      if (!titleMatches && !fold(file.name + ' ' + file.section).includes(query)) continue;
      const links = mergeSeriesLinks(file.links, evidence.get(file.line) ?? []);
      if (availability === 'linked' && !links.length) continue;
      if (availability === 'written' && !links.some(link => link.state === 'written')) continue;
      rows.push({ file, links });
    }
    if (rows.length) matches.push({ series, rows });
  }
  const open = new Set([...items.querySelectorAll('details[open]')].map(row => row.dataset.series));
  const fileCount = matches.reduce((count, match) => count + match.rows.length, 0);
  get('status').textContent = !groups.size ? 'Leia o Markdown do Drive para carregar as séries.' :
    !matches.length ? 'Nenhuma série corresponde a esta busca.' :
      matches.length + (matches.length === 1 ? ' série' : ' séries') + ' · ' + fileCount +
        (fileCount === 1 ? ' arquivo' : ' arquivos') + ' · os links registram a última conferência.';
  items.replaceChildren(...matches.slice(0, visible).map(({ series, rows }) => {
    const card = element('details');
    card.dataset.series = series;
    const available = rows.filter(row => row.links.length).length;
    card.append(element('summary', series + ' · ' + available + '/' + rows.length + ' com link'));
    const populate = () => {
      const list = element('ul');
      for (const { file, links } of rows) list.append(fileRow(file, links));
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
    feedback.textContent = matched + (matched === 1 ? ' arquivo vinculado ao Markdown.' : ' arquivos vinculados ao Markdown.') +
      (pending.size ? ' A conferência terminou com publicações do registro ainda por localizar.' : '');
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
  if (reference !== catalog || !markdown || !evidence.size) return;
  const updated = annotateSeriesMarkdown(markdown, reference.catalog, evidence);
  const blob = new Blob([updated], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const download = element('a');
  download.href = url;
  const base = (name || 'Biblioteca RHEA').replace(/(?: — Telegram)?\.(?:md|markdown)$/iu, '');
  download.download = base + ' — Telegram.md';
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
