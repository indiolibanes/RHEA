import { animeProviders, lookupAnime, lookupMessage } from './anime-lookup.mjs';
import { animeProviderPreference, onAnimeProviderChange } from './anime-provider-preference.mjs';
import { captionWithReleaseName, catalogCaptionBatch, catalogCaptionInput, catalogCaptionResponse,
  hasReleaseCaption } from './catalog-caption-contract.mjs';
import { catalogMetadataLink, catalogWorks } from './catalog-import.mjs';
import { importMetadata } from './metadata-import.mjs';
import { crossCheck } from './infoanime-check.mjs';
import { canonicalReleaseName } from './forum-names.mjs';
import { forumEnrichmentSnapshot, readSourcePage, setForumCaptions, setTopicMetadata } from './forum-panel.mjs';
import { formatWait, sharedTelegramPause } from './telegram-wait.mjs';
import { apiPath } from '../host.mjs';

const root = document.querySelector('[data-rhea-telegram-library]');
const get = id => root.querySelector('#catalog-import' + (id ? '-' + id : ''));
const start = get('start');
const apply = get('apply');
const stop = get('stop');
const status = get('status');
const review = get('review');
const list = review.querySelector('ul');
const maxPages = 40;
const cachedFor = 7 * 24 * 60 * 60 * 1000;
const cache = new Map();
let active;
let selection;
let pending = [];

const sameTopic = (a, b) => a?.channelId === b?.channelId && a?.topicId === b?.topicId;
const isCurrent = task => !task.signal.aborted && active === task;
const cacheKey = title => 'rhea:anime:mal:v1:' + title.normalize('NFC').toLowerCase();
function cached(provider, title) {
  const id = provider + ':' + title;
  const memory = cache.get(id);
  if (memory) return memory;
  if (provider !== 'mal') return undefined;
  try {
    const item = JSON.parse(localStorage.getItem(cacheKey(title)));
    if (item?.expires > Date.now() && item.candidate?.provider === 'mal' && catalogMetadataLink(item.candidate)) {
      return [item.candidate];
    }
  } catch { /* The provider lookup still works with browser storage disabled. */ }
}

function remember(title, candidate) {
  if (candidate.provider !== 'mal') return;
  try {
    localStorage.setItem(cacheKey(title), JSON.stringify({ expires: Date.now() + cachedFor, candidate }));
  } catch { /* A full or unavailable browser store does not interrupt the import. */ }
}

function refresh() {
  get('').hidden = !selection;
  start.disabled = Boolean(active);
  apply.disabled = Boolean(active);
  apply.hidden = !pending.length;
  const provider = animeProviderPreference();
  start.textContent = 'Importar do ' + animeProviders[provider];
  apply.textContent = 'Aplicar ' + pending.length + ' nomes às legendas';
  stop.hidden = !active;
  stop.textContent = active?.publishing ? 'Parar após o lote atual' : 'Cancelar importação';
}

function reset() {
  active?.abort();
  active = undefined;
  pending = [];
  status.textContent = '';
  review.hidden = true;
  list.replaceChildren();
}

function sync() {
  const forum = forumEnrichmentSnapshot();
  if (!sameTopic(forum, selection) || forum?.reference !== selection?.reference) reset();
  selection = forum;
  refresh();
}

function namesFor(forum) {
  return forum.posts.flatMap(post => {
    if (post.kind !== 'document' || !post.filename || post.protected) return [];
    const match = forum.reference?.match(post.filename);
    const canonical = canonicalReleaseName(post.filename, match);
    if (!canonical || canonical === post.filename || hasReleaseCaption(post.caption, match.name)) return [];
    const caption = post.caption ?? '';
    const values = { id: post.id, filename: post.filename, name: match.name, caption };
    return captionWithReleaseName(match.name, caption).length <= 1024 && catalogCaptionInput({
      channelId: forum.channelId, topicId: forum.topicId, confirm: true, posts: [values],
    }) ? [values] : [];
  });
}

async function finishInventory(task) {
  for (let page = 0; page < maxPages && !selection.complete; page++) {
    status.textContent = 'Lendo o tópico · ' + selection.posts.length + ' publicações carregadas…';
    let result = await readSourcePage(selection.topicId, selection.channelId);
    if (!isCurrent(task)) return false;
    if (result.state === 'rate_limited' && result.retryAfter) {
      status.textContent = 'O Telegram pediu uma pausa de ' + formatWait(result.retryAfter) + '. A leitura retoma automaticamente.';
      await waitThenResume(task, result.retryAfter);
      if (!isCurrent(task)) return false;
      result = await readSourcePage(selection.topicId, selection.channelId);
      if (!isCurrent(task)) return false;
    }
    if (result.state === 'ok') continue;
    status.textContent = result.state === 'rate_limited' && result.retryAfter ?
      'O Telegram pediu uma pausa de ' + formatWait(result.retryAfter) + '. Retome a importação após a pausa.' :
      'A leitura do tópico foi interrompida. Os itens já lidos podem ser retomados.';
    return false;
  }
  if (selection.complete) return true;
  status.textContent = 'Há mais páginas no tópico. Retome a leitura para continuar.';
  return false;
}

function waitThenResume(task, seconds) {
  return new Promise(resolve => {
    if (task.signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      task.signal.removeEventListener('abort', done);
      task.endWait = undefined;
      resolve();
    };
    const timer = setTimeout(done, seconds * 1000);
    task.endWait = done;
    task.signal.addEventListener('abort', done, { once: true });
  });
}

function showReview(titles) {
  list.replaceChildren(...titles.map(title => Object.assign(document.createElement('li'), { textContent: title })));
  review.hidden = !titles.length;
}

start.addEventListener('click', async () => {
  if (!selection || active) return;
  const task = active = new AbortController();
  const provider = animeProviderPreference();
  const imported = new Map();
  const unresolved = [];
  let failure;
  pending = [];
  showReview([]);
  refresh();
  try {
    if (!await finishInventory(task)) return;
    pending = namesFor(selection);
    const { groups } = catalogWorks(selection.posts, selection.reference);
    const result = await importMetadata(groups, {
      signal: task.signal,
      lookup: query => lookupAnime(root.dataset.animeMetadataEndpoint, query, task.signal, provider).catch(() => ({ state: 'network' })),
      sleep: ms => waitThenResume(task, ms / 1000),
      cached: query => cached(provider, query),
      remember: (query, candidate) => {
        cache.set(provider + ':' + query, [candidate]);
        remember(query, candidate);
      },
      onProgress: ({ index, total, group, imported: done }) => {
        status.textContent = animeProviders[provider] + ' · ' + (index + 1) + '/' + total + ' obras · ' + done +
          ' fichas · ' + group.title;
      },
    });
    if (!isCurrent(task)) return;
    // Second source: InfoAnime confirms the entry and the fansub, and names the entry the search missed.
    let confirmed = 0;
    if (!(result.fatal && provider === 'mal')) {
      const api = (op, params) => fetch(apiPath('infoanime?') + new URLSearchParams({ op, ...params }), {
        credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal: task.signal }).then(response => response.json());
      const checked = await crossCheck(groups, result.imported, {
        signal: task.signal, sleep: ms => waitThenResume(task, ms / 1000),
        search: title => api('search', { title }),
        work: id => api('work', { id: String(id) }),
        lookupById: malId => lookupAnime(root.dataset.animeMetadataEndpoint, { malId }, task.signal, 'mal'),
        reference: selection.reference,
        onProgress: ({ index, total }) => { status.textContent = 'InfoAnime · ' + (index + 1) + '/' + total + ' obras conferidas…'; },
      }).catch(() => undefined);
      if (!isCurrent(task)) return;
      for (const [key, item] of checked?.results ?? []) {
        if (item.state === 'confirmed') confirmed += 1;
        if (!item.candidate) continue;
        result.imported.set(key, item.candidate);
        result.unresolved = result.unresolved.filter(entry => entry.group.key !== key);
      }
    }
    for (const [key, candidate] of result.imported) imported.set(key, candidate);
    unresolved.push(...result.unresolved.map(({ group, reason }) => group.title + (group.season ? ' · Temporada ' + group.season : '') +
      (reason === 'ambiguous' ? ' · mais de uma ficha possível' : reason === 'not_found' ? ' · sem ficha encontrada' : '')));
    failure = result.fatal ? lookupMessage(result.fatal, provider) : undefined;
    setTopicMetadata(imported);
    showReview(unresolved);
    status.textContent = imported.size + '/' + groups.length + ' fichas vinculadas · ' + confirmed + ' conferidas no InfoAnime · ' + pending.length +
      ' legendas com correção disponível.' + (failure ? ' ' + failure : '');
  } catch {
    if (!isCurrent(task)) return;
    setTopicMetadata(imported);
    showReview(unresolved);
    status.textContent = imported.size + ' fichas vinculadas. A consulta foi interrompida. Tente novamente.';
  } finally {
    if (active === task) { active = undefined; refresh(); }
  }
});

apply.addEventListener('click', async () => {
  if (!selection || active || !pending.length) return;
  const task = active = new AbortController();
  task.publishing = true;
  const total = pending.length;
  let verified = 0;
  let skipped = 0;
  refresh();
  try {
    while (pending.length && isCurrent(task) && !task.stopping) {
      const posts = pending.slice(0, catalogCaptionBatch);
      const input = catalogCaptionInput({ channelId: selection.channelId, topicId: selection.topicId, confirm: true, posts });
      if (!input) throw new TypeError('Invalid caption batch.');
      status.textContent = 'Atualizando legendas · ' + (verified + skipped) + '/' + total + ' conferidas…';
      const response = await fetch(root.dataset.telegramEndpoint + '?op=catalogcaptions', {
        method: 'POST', credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal: task.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      const result = await response.json().catch(() => ({}));
      if (!isCurrent(task)) return;
      const receipts = result.state === 'catalog_captions' && catalogCaptionResponse(result.results);
      if (!response.ok || !receipts || receipts.length !== posts.length ||
          receipts.some((row, index) => row.id !== posts[index].id)) {
        const wait = result.state === 'rate_limited' ? sharedTelegramPause.record(result).retryAfter : undefined;
        if (wait) {
          status.textContent = verified + ' legendas confirmadas. O Telegram pediu uma pausa de ' +
            formatWait(wait) + '. A aplicação retoma automaticamente.';
          await waitThenResume(task, wait);
          continue;
        }
        status.textContent = verified + ' legendas confirmadas. ' +
          (result.state === 'busy' ? 'Há outra operação no leitor. Retome quando ela terminar.' :
            'O leitor não confirmou este lote. A aplicação pode ser retomada.');
        return;
      }
      const updates = receipts.flatMap((row, index) => {
        if (!['updated', 'current'].includes(row.outcome)) return [];
        const { id, name, caption } = posts[index];
        return [{ id, caption: captionWithReleaseName(name, caption) }];
      });
      verified += updates.length;
      skipped += posts.length - updates.length;
      pending = pending.slice(posts.length);
      setForumCaptions(updates);
    }
    if (isCurrent(task)) status.textContent = verified + ' legendas confirmadas · ' + skipped + ' pendentes de revisão.' +
      (pending.length ? ' Restam ' + pending.length + ' para aplicar.' : '');
  } catch {
    if (isCurrent(task)) status.textContent = verified + ' legendas confirmadas. Retome para conferir os itens restantes.';
  } finally {
    if (active === task) { active = undefined; refresh(); }
  }
});

stop.addEventListener('click', () => {
  if (active?.publishing) {
    active.stopping = true;
    active.endWait?.();
    status.textContent = 'Parando após a conferência do lote atual…';
    return;
  }
  active?.abort();
  active = undefined;
  status.textContent = 'Operação interrompida. A RHEA confere os itens restantes ao retomar.';
  refresh();
});
root.addEventListener('rhea:forum-inventory-change', sync);
onAnimeProviderChange(refresh);
sync();
