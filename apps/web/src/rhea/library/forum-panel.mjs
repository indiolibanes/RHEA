import { canonicalReleaseName, filenameReference, forumDocumentTotals, registerFansubs } from './forum-names.mjs';
import { formatSize } from './sizes.mjs';
import { formatWait, sharedTelegramPause, retryBusyRead } from './telegram-wait.mjs';
import { apiPath } from '../host.mjs';
import { watchRecordedAudit } from './recorded-audit-panel.mjs';

const root = document.querySelector('[data-rhea-telegram-library]');
const get = id => root.querySelector('#forum-' + id);
const endpoint = root.dataset.telegramEndpoint;
const recordedAudit = watchRecordedAudit(get, endpoint, detail =>
  root.dispatchEvent(new CustomEvent('rhea:recorded-audit-details', { detail })));
const status = get('status');
const topics = new Map();
const inventories = new Map();
const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
const labels = { cover: 'Capa / imagem', document: 'Arquivo', note: 'Nota', media: 'Mídia' };
const errors = {
  disconnected: 'Conecte a conta de teste antes de ler os tópicos.',
  forum_disabled: 'O supergrupo ainda precisa ser autorizado no adaptador.',
  forum_unavailable: 'Não foi possível confirmar o supergrupo privado ou o tópico autorizado.',
  forum_changed: 'A página retornada pelo Telegram não pôde ser validada. Tente a leitura novamente.',
  forum_cursor_invalid: 'O ponto de leitura deixou de ser válido. Reabra o inventário.',
  forum_general: 'O leitor no Railway ainda precisa ser atualizado para abrir este tópico.',
  rate_limited: 'O Telegram pediu uma pausa. Tente mais tarde.',
  busy: 'Outra leitura está em andamento. Tente novamente.',
  not_allowed: 'Esta sessão não tem acesso ao inventário.',
  access_required: 'Sua sessão expirou. Entre no Private novamente.',
};
export function forumReadMessage(state) {
  return errors[state] ?? 'Não foi possível ler o inventário.';
}

const element = (tag, value) => {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  return node;
};
const privateLink = (channel, topic, message) => 'https://t.me/c/' + channel + '/' +
  (topic === 1 ? '' : topic + '/') + message;

let active;
let lastFailure;
let cursor = null;
let reference;
let referenceSource;
let referenceVersion = '';
let referenceName = '';
let referenceRequest;
let channelId;
let requestsTopicId;
let visible = 80;

function current() { return inventories.get(requestsTopicId); }

// Whether the Markdown reference is in use, still loading, or why it is missing (as shown under the button).
export function referenceStatus() {
  return { loaded: Boolean(reference), loading: Boolean(referenceRequest), message: get('reference-status').textContent };
}

export function forumEnrichmentSnapshot() {
  const selected = current();
  if (!selected) return undefined;
  const topic = topics.get(requestsTopicId);
  return { metadata: selected.metadata, title: topic?.title ?? 'Tópico carregado', topicId: topic?.id, channelId, posts: [...selected.posts.values()],
    topics: [...topics.values()], topicsCursor: cursor, complete: selected.next === null, reference };
}

export function seriesLibrarySnapshot() {
  return { reference, markdown: referenceSource, name: referenceName, channelId, inventories,
    topics: [...topics.values()], requestsTopicId };
}

// Whether an inventory was read to its last page. A failed or paused read stays incomplete.
export const inventoryComplete = entry => entry.complete ?? entry.next === null;

// Letter reads also provide evidence for the Markdown library.
export function rememberSeriesTopic(channel, topicId, posts, complete = false) {
  if (channel !== channelId || topicId === requestsTopicId) return;
  inventories.set(topicId, { posts, complete });
  root.dispatchEvent(new Event('rhea:series-topic-read'));
}

export function setTopicMetadata(metadata) {
  const selected = current();
  if (!selected) return;
  selected.metadata = metadata;
  root.dispatchEvent(new Event('rhea:catalog-metadata-change'));
}

export function setForumCaptions(updates) {
  const selected = current();
  if (!selected) return;
  for (const { id, caption } of updates) {
    const post = selected.posts.get(id);
    if (post) post.caption = caption;
  }
  render();
  root.dispatchEvent(new Event('rhea:catalog-metadata-change'));
}

function notifyInventoryChanged() {
  root.dispatchEvent(new Event('rhea:forum-inventory-change'));
}

function refreshButtons() {
  get('load').disabled = Boolean(active);
  const selected = current();
  recordedAudit.setCanCompare(Boolean(selected));
  get('organize').hidden = !selected;
  get('organize').disabled = Boolean(active);
}

// A paused read shows a live countdown beside the status (outside the live region) and, when the operator
// started it, runs again by itself once at the deadline. The seconds come from the clock, never from Telegram.
function waitLine() {
  let line = status.nextElementSibling;
  if (line?.id !== 'forum-wait') {
    line = Object.assign(element('p'), { id: 'forum-wait', className: 'library-wait', hidden: true });
    line.setAttribute('role', 'timer');
    status.after(line);
  }
  return line;
}

function pauseRead(operation, retry) {
  const line = waitLine();
  const what = operation === 'forumtopics' ? 'A leitura dos tópicos' : 'A leitura do tópico';
  const scheduled = retry && sharedTelegramPause.wait('forum', {
    render(left) { line.hidden = !left; line.textContent = left ? what + ' continua em ' + formatWait(left) : ''; },
    resume() { line.hidden = true; void retry(); },
  });
  status.textContent = scheduled ? 'O Telegram pediu uma pausa. ' + what + ' continua sozinha ao fim da espera.' :
    sharedTelegramPause.remaining() ? 'O Telegram pediu uma pausa de ' + formatWait(sharedTelegramPause.remaining()) + '.' :
      'O Telegram pediu uma pausa sem informar o prazo. Tente de novo em alguns minutos.';
}

function cancelPausedRead() {
  sharedTelegramPause.cancel('forum');
  const line = status.nextElementSibling;
  if (line?.id === 'forum-wait') line.hidden = true;
}

async function read(operation, input, retry, quiet = false) {
  if (active) return null;
  lastFailure = undefined;
  cancelPausedRead();
  // The Telegram pause is shared with the letter review: no read is sent before the deadline.
  if (sharedTelegramPause.remaining()) {
    lastFailure = { state: 'rate_limited', retryAfter: sharedTelegramPause.remaining() };
    if (!quiet) pauseRead(operation, retry);
    return null;
  }
  const request = new AbortController();
  active = request;
  refreshButtons();
  if (!quiet) status.textContent = 'Preparando o catálogo…';
  try {
    const task = async () => {
      const response = await fetch(endpoint + '?op=' + operation, { method: 'POST', credentials: 'same-origin',
        redirect: 'error', cache: 'no-store', signal: request.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input) });
      return { ok: response.ok, result: await response.json() };
    };
    const answer = quiet ? await task() : await retryBusyRead(task, {
      signal: request.signal,
      onWait(attempt, total, delay) {
        status.textContent = 'Leitor ocupado com outra operação. Retomada automática em ' +
          formatWait(delay / 1000) + ' · tentativa ' + attempt + '/' + total + '.';
      },
    });
    if (request.signal.aborted || !answer) return null;
    const { ok, result } = answer;
    if (!ok) {
      lastFailure = { state: result.state ?? 'unavailable' };
      if (result.state === 'rate_limited') {
        lastFailure = sharedTelegramPause.record(result);
        if (!quiet) pauseRead(operation, retry);
      } else if (!quiet) status.textContent = forumReadMessage(result.state);
      return null;
    }
    return result.forum;
  } catch {
    lastFailure = { state: 'unavailable' };
    if (!quiet && !request.signal.aborted) status.textContent = 'Não foi possível ler o inventário.';
    return null;
  } finally {
    if (request === active) { active = undefined; refreshButtons(); }
  }
}

async function readTopics(next, pages = 0) {
  const data = await read('forumtopics', { cursor: next }, () => readTopics(next, pages));
  if (!data) return;
  if (channelId && channelId !== data.channelId) reset();
  if (next === null) {
    topics.clear();
    recordedAudit.setTopics([]);
    inventories.clear();
    requestsTopicId = undefined;
    notifyInventoryChanged();
    render();
  }
  channelId = data.channelId;
  for (const topic of data.topics) topics.set(topic.id, topic);
  cursor = data.next;
  if (cursor !== null) {
    if (cursor === next || pages >= 11) {
      status.textContent = 'A lista de tópicos está incompleta. Atualize o inventário para tentar de novo.';
      return;
    }
    return readTopics(cursor, pages + 1);
  }
  recordedAudit.setTopics([...topics.values()]);
  const requests = [...topics.values()].filter(topic =>
    !topic.hidden && topic.title.normalize('NFKC').trim().toLowerCase() === 'requests');
  const entry = requests.find(topic => topic.id === 1) ?? (requests.length === 1 ? requests[0] : undefined);
  if (!entry) {
    status.textContent = requests.length ? 'Há mais de uma fila de entrada chamada Requests.' : 'A fila de entrada Requests não foi encontrada.';
    return;
  }
  requestsTopicId = entry.id;
  await readPosts();
}

async function readPosts(retry = true, restart = false, quiet = false) {
  const topicId = requestsTopicId;
  if (!topics.has(topicId)) return false;
  const existing = current();
  const selected = (!restart && existing) || { next: null, posts: new Map(), metadata: existing?.metadata };
  const data = await read('forumpage', { topicId, cursor: selected.next },
    retry ? () => { if (requestsTopicId === topicId) void readPosts(); } : undefined, quiet);
  if (!data) return false;
  if (data.channelId !== channelId || data.topicId !== topicId) {
    reset();
    status.textContent = 'O supergrupo mudou. Carregue os tópicos novamente.';
    lastFailure = { state: 'changed' };
    return false;
  }
  if (selected.next !== null && (data.next === selected.next || data.posts.some(post => selected.posts.has(post.id)))) {
    lastFailure = { state: 'forum_changed' };
    return false;
  }
  for (const post of data.posts) selected.posts.set(post.id, post);
  selected.next = data.next;
  inventories.set(topicId, selected);
  if (!quiet || selected.next === null) {
    notifyInventoryChanged();
    status.textContent = 'Catálogo disponível.';
    refreshButtons();
    render();
  }
  return true;
}

// Reads the next earlier page of the topic open in the inventory, for the letter review. The result names the
// state so the caller can wait for the Telegram deadline and continue from the same cursor.
export async function readSourcePage(topicId, channel, { recoverCursor = false } = {}) {
  if (requestsTopicId !== topicId || channel !== channelId) return { state: 'changed' };
  const progress = () => ({ state: 'ok', complete: current()?.next === null, publications: current()?.posts.size ?? 0 });
  if (current()?.next === null) return progress();
  if (active) return { state: 'busy' };
  // The letter review schedules its own resumption for this read.
  if (await readPosts(false, false, true)) return progress();
  if (recoverCursor && lastFailure?.state === 'forum_cursor_invalid' &&
      requestsTopicId === topicId && channel === channelId && await readPosts(false, true, true)) {
    return { ...progress(), restarted: true };
  }
  return lastFailure ?? { state: 'unavailable' };
}

function postLine(post, referenceMatch, topicId) {
  const line = element('div');
  const title = element('strong', labels[post.kind] + (post.heading ? ' · ' + post.heading : ''));
  const link = element('a', 'Abrir no Telegram');
  link.href = privateLink(channelId, topicId, post.id);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  line.append(title);
  if (post.caption) line.append(element('p', post.caption));
  const canonical = post.filename && canonicalReleaseName(post.filename, referenceMatch);
  if (canonical) {
    const name = element('p', canonical);
    line.append(name);
    if (navigator.clipboard?.writeText) {
      const copy = element('button', 'Copiar nome corrigido');
      copy.type = 'button';
      copy.className = 'editorial-action';
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(canonical);
          copy.textContent = 'Nome copiado';
        } catch {
          copy.textContent = 'Selecione o nome acima para copiar';
        }
      });
      line.append(copy);
    }
  }
  if (post.filename && canonical !== post.filename) line.append(element('p', 'No Telegram · ' + post.filename));
  if (referenceMatch?.name) {
    if (!canonical) line.append(element('p', 'Nome de referência · ' + referenceMatch.name));
    const section = [referenceMatch.series, referenceMatch.section].filter(Boolean).join(' · ');
    if (section) line.append(element('small', section));
    if (referenceMatch.reason === 'tag') line.append(element('small', 'Sugestão pela etiqueta hexadecimal. Confira o episódio.'));
  } else if (referenceMatch) line.append(element('small', 'Nome original pendente de conferência.'));
  if (post.declaredSize) line.append(element('p', 'Tamanho informado · ' + post.declaredSize));
  if (post.sizeBytes !== undefined) line.append(element('p', 'Tamanho do arquivo · ' + formatSize(post.sizeBytes, { exact: true })));
  if (post.protected) line.append(element('p', 'Conteúdo protegido'));
  line.append(link);
  if (post.filename) {
    const edit = element('button', 'Editar no catálogo');
    edit.type = 'button';
    edit.className = 'editorial-action';
    edit.setAttribute('aria-label', 'Editar no catálogo · Post #' + post.id);
    edit.addEventListener('click', () => root.dispatchEvent(new CustomEvent('rhea:catalog-edit', { detail: post.id })));
    line.append(' ', edit);
  }
  return line;
}

function render() {
  const selected = current();
  const total = get('size-total');
  const bySeason = get('size-by-season');
  total.hidden = !selected;
  bySeason.hidden = true;
  get('size-list').replaceChildren();
  if (!selected) { total.textContent = ''; get('items').replaceChildren(); get('more-results').hidden = true; return; }
  const term = get('query').value.trim().toLocaleLowerCase('pt-BR');
  const posts = [...selected.posts.values()].map(post => ({
    post, referenceMatch: post.filename ? reference?.match(post.filename) : undefined,
  }));
  const volumes = forumDocumentTotals(posts);
  const format = bucket => formatSize(bucket.bytes, { exact: true }) + ' em ' +
    bucket.sized + ' de ' + bucket.count + ' arquivos.';
  total.textContent = (selected.next ? 'Páginas carregadas' : 'Tópico completo') + ' · ' + format(volumes);
  if (volumes.groups.length) {
    bySeason.hidden = false;
    const rows = volumes.groups.sort((a, b) => collator.compare(a.series, b.series) || collator.compare(a.section, b.section));
    get('size-list').replaceChildren(...rows.map(group =>
      element('li', [group.series, group.section, format(group)].filter(Boolean).join(' · '))));
  }
  const filtered = posts.filter(({ post, referenceMatch }) =>
    [post.filename, post.heading, post.caption, referenceMatch?.name].some(value => value?.toLocaleLowerCase('pt-BR').includes(term)) || !term);
  const groups = new Map();
  const nodes = [];
  for (const { post, referenceMatch } of filtered.slice(0, visible)) {
    const line = postLine(post, referenceMatch, requestsTopicId);
    if (!post.albumId) { nodes.push(line); continue; }
    if (!groups.has(post.albumId)) {
      const group = element('details');
      group.append(element('summary', 'Lote de arquivos'));
      groups.set(post.albumId, group);
      nodes.push(group);
    }
    groups.get(post.albumId).append(line);
  }
  for (const details of groups.values()) {
    const count = details.children.length - 1;
    details.firstChild.textContent += ' · ' + count + (count === 1 ? ' item' : ' itens') + ' nesta lista';
  }
  get('items').replaceChildren(...nodes);
  get('more-results').hidden = filtered.length <= visible;
}

function reset() {
  active?.abort();
  active = undefined;
  cancelPausedRead();
  topics.clear();
  recordedAudit.setTopics([]);
  inventories.clear();
  notifyInventoryChanged();
  cursor = null;
  channelId = undefined;
  requestsTopicId = undefined;
  visible = 80;
  get('query').value = '';
  status.textContent = 'Aguardando a leitura do inventário.';
  refreshButtons();
  render();
}

get('load').addEventListener('click', () => readTopics(null));
get('more-results').addEventListener('click', () => { visible += 80; render(); });
get('query').addEventListener('input', () => { visible = 80; render(); });
async function refreshReference() {
  if (referenceRequest) return;
  const request = new AbortController();
  referenceRequest = request;
  const { signal } = request;
  const feedback = get('reference-status');
  get('reference').disabled = true;
  feedback.textContent = 'Consultando o Markdown no Google Drive…';
  const notice = message => feedback.textContent = message + (reference ? ' A versão anterior válida' +
    (referenceVersion ? ' (' + referenceVersion + ')' : '') + ' foi mantida.' : '');
  try {
    const response = await fetch(apiPath('telegram-reference'), {
      credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal,
    });
    if (signal.aborted) return;
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      if (signal.aborted) return;
      if (response.status === 401 || response.status === 403 || response.type === 'opaqueredirect') {
        reference = referenceSource = undefined;
        notifyInventoryChanged();
        render();
        const message = payload?.code === 'drive_connection_required' ?
          'Conecte o Google Drive em Armazenamento e toque em Atualizar Markdown.' :
          'Entre no Private e confira a conexão com o Google Drive.';
        feedback.textContent = message;
        return;
      }
      notice(payload?.code === 'reference_missing' ?
        'Nenhum Markdown de referência na pasta da RHEA no Drive. Envie o arquivo .md pela aba Armazenamento (de preferência com o nome "RHEA — Files Structured.md") e toque em Atualizar Markdown.' :
        payload?.code === 'reference_ambiguous' ? 'Confira se há apenas uma referência com esse nome na pasta da RHEA.' :
        response.status === 413 || response.status === 415 ? 'Use um arquivo Markdown de até 2 MiB.' :
        'Não foi possível atualizar o Markdown do Drive. Tente novamente.');
      return;
    }
    if (!/^text\/plain(?:;|$)/i.test(response.headers.get('Content-Type') ?? '')) {
      notice('O Private devolveu um formato inesperado para o Markdown.');
      return;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await response.arrayBuffer());
    if (signal.aborted) return;
    const modified = Date.parse(response.headers.get('X-Rhea-Reference-Modified') ?? '');
    let fileName = '';
    try { fileName = decodeURIComponent(response.headers.get('X-Rhea-Reference-Name') ?? ''); } catch { /* Name is only shown. */ }
    const version = Number.isFinite(modified) ? 'versão de ' + new Intl.DateTimeFormat('pt-BR',
      { dateStyle: 'short', timeStyle: 'short' }).format(modified) : '';
    referenceName = fileName;
    if (referenceSource !== text) {
      const next = filenameReference(text);
      if (!next.count) {
        notice('Nenhum nome de arquivo foi reconhecido no Markdown.');
        return;
      }
      reference = next;
      referenceSource = text;
      referenceVersion = version;
      notifyInventoryChanged();
      render();
    }
    feedback.textContent = 'Referência de nomes em uso: ' + reference.count +
      (reference.count === 1 ? ' nome' : ' nomes') + (referenceVersion ? ', ' + referenceVersion : '') + ', do Google Drive' +
      (fileName ? ' (' + fileName + ')' : '') + '.';
  } catch {
    if (!signal.aborted) notice('Não foi possível ler o Markdown do Drive. Tente novamente.');
  } finally {
    if (referenceRequest === request) {
      referenceRequest = undefined;
      get('reference').disabled = false;
      // The letter plan waits for the reference: tell it the load ended, whatever the outcome.
      if (!signal.aborted) notifyInventoryChanged();
    }
  }
}

let shown = root.dataset.telegramAutoload === 'true';
function closeReference() {
  referenceRequest?.abort();
  referenceRequest = reference = referenceSource = undefined;
  referenceVersion = referenceName = '';
  get('reference').disabled = false;
  get('reference-status').textContent = '';
  reset();
}
get('reference').addEventListener('click', refreshReference);
// InfoAnime's list of Brazilian fansub groups teaches the parser which leading word of a flattened filename is
// the group ("ottofansub_Koori_…"), also for groups the Markdown does not list yet. Read once per page load.
let fansubsLoaded;
async function loadFansubs() {
  if (fansubsLoaded) return;
  fansubsLoaded = true;
  try {
    const response = await fetch(apiPath('infoanime?op=fansubs'), { credentials: 'same-origin', redirect: 'manual', cache: 'no-store' });
    const result = await response.json();
    if (result.state !== 'fansubs' || !Array.isArray(result.fansubs)) throw new Error('fansubs');
    registerFansubs(result.fansubs);
    notifyInventoryChanged();
    render();
  } catch {
    fansubsLoaded = false;
  }
}

root.addEventListener('rhea:telegram-show', () => {
  shown = true;
  void refreshReference();
  void loadFansubs();
  // Opening the tab loads the topic index and the Requests inventory.
  if (!requestsTopicId && !active) void readTopics(null);
});
root.addEventListener('rhea:reference-refresh', () => { if (shown && reference) void refreshReference(); });
root.addEventListener('rhea:telegram-hide', () => { shown = false; closeReference(); });
root.addEventListener('rhea:forum-clear', reset);
window.addEventListener('pagehide', closeReference);
window.addEventListener('pageshow', event => { if (event.persisted && shown) void refreshReference(); });
reset();
if (shown) void refreshReference();
