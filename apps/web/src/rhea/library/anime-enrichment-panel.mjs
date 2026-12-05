import { recognizeTelegramTopic } from './unordered-recognition.mjs';
import { alphabeticDestination, episodeLabel, forumTitleLetter, proposeAnimePreview } from './anime-enrichment.mjs';
import { aniListIdFromLink, animeFormats, animeProviders, lookupAnime, lookupMessage, providerFallback,
  retryableLookup } from './anime-lookup.mjs';
import { animeProviderPreference, onAnimeProviderChange, saveAnimeProvider } from './anime-provider-preference.mjs';
import { formatWait, sharedTelegramPause as pause } from './telegram-wait.mjs';
import { manualAnimeMetadata } from './manual-anime-metadata.mjs';
import { intakeLetterBatches, letterRebuildTopics, planLetterRebuild } from './letter-rebuild.mjs';
import { rebuildIntakeScan, rebuildLetterPageLimit, rebuildLimit } from './organization-contract.mjs';
import { forumLetters, forumPageSize, letterTopicTitle } from './forum-contract.mjs';
import { discoveredRebuildPair } from './destination-check.mjs';
import { privateMessageLink, titleSortKey } from './catalog.mjs';
import { forumEnrichmentSnapshot, forumReadMessage, readSourcePage, referenceStatus, rememberSeriesTopic } from './forum-panel.mjs';
import { organizationPublication } from './organization-panel.mjs';
import { mirrorLimit } from './mirror-contract.mjs';
import { formatSize } from './sizes.mjs';
import { catalogMetadataLink } from './catalog-import.mjs';
import { validMalCover } from './catalog-caption-contract.mjs';
import { publicationPlan } from './rebuild-publications.mjs';
import { importRelations, relatedWorks } from './metadata-relations.mjs';
import { importMetadata } from './metadata-import.mjs';
import { crossCheck } from './infoanime-check.mjs';
import { episodeCoverage, episodeCoverageLines } from './episode-coverage.mjs';
import { appendEpisodeAudit } from './episode-audit-view.mjs';
import { filterWorks, linkPublications, renderFigures, renderOperation, watchOperation } from './operation-view.mjs';
import { apiPath } from '../host.mjs';

const root = document.querySelector('[data-rhea-telegram-library]');
const get = id => root.querySelector('#enrich-' + id);
const select = get('group');
const title = get('title');
const status = get('status');
let writeState = { state: 'idle', detail: {} };
const publication = organizationPublication(get, root.dataset.telegramEndpoint, { onState: (state, detail) => {
  writeState = { state, detail };
  renderWriteActions();
} });
let source;
let groups = [];
let active;
let destinationRead;
let letterDiscovery;
let discoveredIndex;
let discoveryRead;
const metadataCache = new Map();
let letterMetadata;
let intakeReader;
let intakeFailure;
let intakePublications;
let intakeWait = 0;
watchOperation(root, get);

function telegramWait() {
  return pause.remaining();
}

// The per-work destination check stays a manual action; its button only shows the shared Telegram deadline.
function updateDestinationButton() {
  const left = telegramWait();
  const button = get('check-destinations');
  button.disabled = Boolean(destinationRead) || left > 0;
  button.textContent = left ? 'Conferir destinos em ' + formatWait(left) : 'Conferir destinos';
  if (left && !pause.waiting('destination-button')) {
    pause.wait('destination-button', { render: updateDestinationButton, resume() {
      const message = get('destination-status');
      if (message.textContent.startsWith('O Telegram pediu uma pausa.')) {
        message.textContent = 'Pausa encerrada. Confira os destinos quando estiver pronto.';
      }
    } });
  }
}

function recordTelegramWait(data) {
  const result = pause.record(data);
  updateDestinationButton();
  return result;
}

function telegramWaitMessage() {
  return 'O Telegram pediu uma pausa. ' + (telegramWait() ?
    'Aguarde ' + formatWait(telegramWait()) + ' antes de conferir novamente.' : 'O prazo não foi informado; confira novamente mais tarde.');
}

// A paused read shows a live countdown next to its own status, outside the live region: the pause and the
// resumption are announced once, the seconds are not. When the wait ends the read resumes once, by itself.
function waitTimer(status) {
  const next = status.nextElementSibling;
  if (next?.dataset.telegramWait !== undefined) return next;
  const timer = Object.assign(document.createElement('p'), { className: 'library-wait', hidden: true });
  timer.dataset.telegramWait = '';
  timer.setAttribute('role', 'timer');
  status.after(timer);
  return timer;
}

function clearWait(statusId, key) {
  pause.cancel(key);
  const timer = get(statusId).nextElementSibling;
  if (timer?.dataset.telegramWait !== undefined) {
    timer.hidden = true;
    timer.textContent = '';
  }
}

const sentence = text => text[0].toUpperCase() + text.slice(1);
// Live regions are only rewritten when the message changes, so a refreshed preview is not announced again.
const say = (id, text) => { if (get(id).textContent !== text) get(id).textContent = text; };

// Returns false when the Telegram gave no deadline: the caller then offers its own retry action.
function waitAndResume(statusId, key, what, resume) {
  const status = get(statusId);
  const timer = waitTimer(status);
  const scheduled = pause.wait(key, {
    render(left) {
      if (!left) return;
      timer.hidden = false;
      timer.textContent = sentence(what) + ' continua em ' + formatWait(left);
    },
    resume() {
      timer.hidden = true;
      timer.textContent = '';
      status.textContent = 'Pausa encerrada. Retomando ' + what + '…';
      resume();
    },
  });
  status.textContent = scheduled ? 'O Telegram pediu uma pausa. ' + sentence(what) + ' continua sozinha ao fim da espera.' :
    'O Telegram pediu uma pausa sem informar o prazo. Tente de novo em alguns minutos.';
  return scheduled;
}

// The reads of an open letter share one Telegram deadline, so they share one countdown: a single line names
// what is paused, and each task's own status only says that it is waiting.
const rebuildPaused = new Map();
const joinNames = names => names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' e ' + names.at(-1);

function renderRebuildWait(left = pause.remaining()) {
  const box = get('rebuild-wait');
  if (!rebuildPaused.size || !left) {
    box.hidden = true;
    get('rebuild-wait-timer').textContent = '';
    return;
  }
  box.hidden = false;
  say('rebuild-wait-status', 'O Telegram pediu uma pausa. A RHEA retoma sozinha ao fim da espera: ' +
    joinNames([...rebuildPaused.values()]) + '.');
  get('rebuild-wait-timer').textContent = 'Retomada automática em ' + formatWait(left);
}

function pauseRebuildTask(statusId, key, name, what, resume) {
  const status = get(statusId);
  rebuildPaused.set(key, name);
  const scheduled = pause.wait(key, {
    render: renderRebuildWait,
    resume() {
      rebuildPaused.delete(key);
      renderRebuildWait();
      status.textContent = 'Retomando ' + what + '…';
      resume();
    },
  });
  if (!scheduled) {
    rebuildPaused.delete(key);
    status.textContent = 'O Telegram pediu uma pausa sem informar o prazo. Tente de novo em alguns minutos.';
  } else {
    status.textContent = sentence(what) + ' está em pausa.';
  }
  renderRebuildWait();
  return scheduled;
}

function clearRebuildWait(key) {
  pause.cancel(key);
  rebuildPaused.delete(key);
  renderRebuildWait();
}

// Telegram reads of the letter flow run one at a time: the same RPC is never in flight twice.
let telegramLane = Promise.resolve();
function inLane(task) {
  const run = telegramLane.then(task, task);
  telegramLane = run.catch(() => undefined);
  return run;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') pause.refresh();
});
let preview;
let rebuildRead;
let rebuildSelection;
let rebuildInventory;
let cooldown;
const retryAt = new Map();
const currentProvider = () => animeProviderPreference();
const searchLabel = () => 'Buscar no ' + animeProviders[currentProvider()];

const node = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
const list = (posts, showReference = false) => posts.map(p => {
  const row = node('li', episodeLabel(p) + ' · ' + (p.filename || '#' + p.id));
  if (showReference && p.referenceName) row.append(' ', node('small', 'Nome no Markdown · ' + p.referenceName));
  return row;
});
const group = () => groups.find(item => item.key === select.value);

const stepNames = ['search', 'confirm', 'destinations', 'review'];
const stepState = { done: 'concluída', current: 'etapa atual', todo: 'pendente' };

// The tracker shows position by text and marker, never by color alone.
function setStep(current) {
  const index = stepNames.indexOf(current);
  get('steps').hidden = !groups.length;
  stepNames.forEach((name, position) => {
    const item = get('steps').querySelector('[data-step="' + name + '"]');
    const state = position < index ? 'done' : position === index ? 'current' : 'todo';
    item.dataset.state = state;
    if (state === 'current') item.setAttribute('aria-current', 'step'); else item.removeAttribute('aria-current');
    let hint = item.querySelector('.library-sr');
    if (!hint) item.append(' ', hint = Object.assign(document.createElement('span'), { className: 'library-sr' }));
    hint.textContent = '(' + stepState[state] + ')';
  });
}

function summarize(work, files, letter, destinations) {
  get('sum-work').textContent = work;
  get('sum-files').textContent = files;
  get('sum-letter').textContent = letter;
  get('sum-destinations').textContent = destinations;
}

function stopCooldown() {
  clearInterval(cooldown);
  cooldown = undefined;
}

// A rate limit disables the search button for the provider's wait time (bounded by the route to 1 hour).
function updateSearchButton() {
  stopCooldown();
  const search = get('search');
  const provider = currentProvider();
  const tick = () => {
    const left = Math.ceil(((retryAt.get(provider) ?? 0) - Date.now()) / 1000);
    if (left <= 0) {
      const waited = retryAt.has(provider);
      retryAt.delete(provider);
      stopCooldown();
      search.disabled = Boolean(active);
      search.textContent = waited ? 'Tentar novamente' : searchLabel();
      return false;
    }
    search.disabled = true;
    search.textContent = 'Tentar novamente em ' + left + ' s';
    return true;
  };
  if (tick()) cooldown = setInterval(tick, 1000);
}

// The provider wait survives edits to the title so the rate limit is honored; reset() ends it.
function clearChoice() {
  publication.clear();
  clearRebuild();
  active?.abort();
  active = undefined;
  get('fetch-link').disabled = false;
  destinationRead?.abort();
  destinationRead = undefined;
  updateDestinationButton();
  preview = undefined;
  updateSearchButton();
  status.textContent = '';
  get('provider-search').hidden = true;
  get('result').hidden = true;
  for (const id of ['match', 'destination', 'volume', 'review', 'caption', 'links', 'destination-status', 'destinations']) {
    get(id).replaceChildren();
  }
  get('check-destinations').hidden = true;
  get('destinations').hidden = true;
  get('sorted').replaceChildren();
  get('candidates').replaceChildren();
  get('pilot-note').hidden = true;
  summarize('', '', '', 'Ainda não conferidos');
  setStep('search');
}

function selectGroup() {
  clearChoice();
  get('manual').reset();
  clearCapture();
  get('manual').hidden = true;
  get('manual-open').setAttribute('aria-expanded', 'false');
  get('manual-status').textContent = '';
  const item = group();
  title.value = item?.title.slice(0, 120) ?? '';
  get('original').replaceChildren(...list(item?.posts ?? []));
  if (item) status.textContent = 'Confira o título da obra. A busca envia apenas esse campo à fonte que você escolher.';
}

function recognizeSource(input) {
  const result = recognizeTelegramTopic(input.posts, input.reference);
  unorderedIntake = result.unordered;
  return result;
}

const topicSeriesReads = new Map();
let unorderedIntake = false;

function load(input, reuseIndex) {
  if (!input || input.channelId !== source?.channelId) {
    for (const count of topicSeriesReads.values()) count.controller.abort();
    topicSeriesReads.clear();
    resetIntake();
  } else if (input.topicId !== source?.topicId) {
    resetIntake();
  }
  letterDiscovery?.abort();
  letterDiscovery = undefined;
  clearWait('letter-status', 'letters');
  discoveryRead = discoveredIndex = undefined;
  source = input;
  renderIntakeState();
  if (!input) unorderedIntake = false;
  const result = input ? recognizeSource(input) : { groups: [], unassigned: 0 };
  groups = result.groups;
  get('letter-plans').hidden = true;
  get('letter-options').replaceChildren();
  select.replaceChildren(...groups.map(item => Object.assign(node('option', item.title +
    (item.season !== undefined ? ' · Temporada ' + item.season : ' · Temporada a conferir')), { value: item.key })));
  get('form').hidden = !groups.length;
  describeSource(input);
  selectGroup();
  if (input) void discoverLetters(false, reuseIndex);
}

function describeSource(input) {
  get('source').textContent = input?.complete ?
    groups.length + (groups.length === 1 ? ' obra ou temporada disponível' : ' obras ou temporadas disponíveis') : '';
}

function providerLink(text, url) {
  const link = node('a', text);
  return Object.assign(link, { href: url, target: '_blank', rel: 'noopener noreferrer' });
}

function show(candidate, manual = false) {
  publication.clear();
  clearRebuild();
  destinationRead?.abort();
  destinationRead = undefined;
  get('destination-status').textContent = '';
  get('destinations').replaceChildren();
  get('destinations').hidden = true;
  const choice = group();
  const plan = proposeAnimePreview(choice, candidate, source.topics);
  preview = plan;
  const fmt = animeFormats[candidate.format];
  get('provider-search').hidden = true;
  const providerLabel = candidate.provider === 'manual' ? 'Dados preenchidos manualmente' : animeProviders[candidate.provider ?? 'anilist'];
  get('match').textContent = [plan.title, manual ? 'Título informado, sem metadados do AniList' : providerLabel, fmt,
    candidate.year, candidate.episodes && candidate.episodes + ' episódios',
    candidate.duration && candidate.duration + ' min por episódio', candidate.studios[0],
    candidate.genres.join(', ')].filter(Boolean).join(' · ');
  get('destination').textContent = 'Origem · ' + source.title + ' · Índice sugerido · ' + plan.letter;
  get('volume').textContent = plan.sizedCount ?
    formatSize(plan.totalBytes, { exact: true }) + ' em ' + plan.sizedCount + ' de ' +
      plan.sorted.length + ' arquivos.' : 'Tamanho dos arquivos pendente de conferência.';
  const warnings = [];
  if (plan.countMismatch) warnings.push('A entrada tem menos episódios que a numeração dos arquivos. Confira a edição.');
  if (!manual && plan.editionReview) warnings.push('Confira se o formato escolhido corresponde a esta temporada.');
  if (choice.duplicate) warnings.push('Há episódios com a mesma numeração.');
  if (choice.missingEpisode) warnings.push('Há arquivos sem número de episódio.');
  if (choice.albumReview) warnings.push('Confira a associação e a ordem dos álbuns antes de usá-los.');
  if (choice.posts.some(post => post.protected)) warnings.push('Há arquivos com proteção de conteúdo.');
  if (source.complete && !plan.editionReview) {
    const [season] = episodeCoverage([choice], { candidateFor: () => ({ ...candidate, match: 'selected' }), reference: source.reference });
    if (season) warnings.push(...episodeCoverageLines(season));
  }
  if (!source.complete) warnings.push('A prévia cobre só as páginas carregadas.');
  get('review').textContent = warnings.join(' ');
  const caption = plan.caption.find(x => x.value)?.value;
  get('caption').textContent = caption || 'Confirme a edição e a numeração para montar a legenda.';
  get('sorted').replaceChildren(...list(plan.sorted, true));
  const links = [];
  if (candidate.url) links.push(providerLink(candidate.provider === 'mal' ? 'Ver no MyAnimeList' : 'Ver no AniList', candidate.url));
  if (candidate.cover) links.push(providerLink('Abrir capa sugerida', candidate.cover));
  get('links').replaceChildren(...links);
  summarize(plan.title, plan.sorted.length + (plan.sorted.length === 1 ? ' arquivo' : ' arquivos') +
    (plan.sizedCount ? ' · ' + formatSize(plan.totalBytes) : ''), plan.letter === '#' ? letterLabel(plan.letter) : (plan.letter ?? 'Indefinida'),
    'Ainda não conferidos');
  setStep('destinations');
  updateDestinationButton();
  get('check-destinations').hidden = !plan.letter;
  get('result').hidden = false;
  get('review-title').focus();
}

async function readForumTopics(scope, signal, existing) {
  if (existing?.topicsCursor === null) return { channelId: existing.channelId, topics: existing.topics };
  if (telegramWait()) return { state: 'rate_limited', retryAfter: telegramWait() };
  const topics = [...(existing?.topics ?? [])];
  const seen = new Set(topics.map(topic => topic.id));
  let channelId = existing?.channelId;
  let cursor = existing?.topicsCursor ?? null;
  for (let page = 0; page < 12; page++) {
    const response = await fetch(root.dataset.telegramEndpoint + '?op=forumtopics', {
      method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cursor, ...(scope ? { scope } : {}) }),
    });
    const data = await response.json();
    if (data.state === 'forum_disabled' && scope) return { state: 'unconfigured' };
    if (data.state === 'rate_limited') return recordTelegramWait(data);
    if (data.state === 'busy' || data.state === 'disconnected' ||
        data.state === 'access_required' || data.state === 'not_allowed' || data.state === 'forum_unavailable') {
      return { state: data.state };
    }
    if (scope && data.state === 'invalid_request') return { state: 'adapter_update' };
    if (!response.ok || data.state !== 'forum_topics' || data.forum?.scope !== scope) return { state: 'unavailable' };
    const forum = data.forum;
    if ((!scope && forum.channelId !== source.channelId) || (scope && forum.channelId === source.channelId) ||
        (channelId && channelId !== forum.channelId)) return { state: 'unavailable' };
    channelId = forum.channelId;
    if (forum.topics.some(topic => seen.has(topic.id))) return { state: 'changed' };
    for (const topic of forum.topics) {
      seen.add(topic.id);
      topics.push(topic);
    }
    if (forum.next === null) return { channelId, topics };
    if (!forum.next || forum.next === cursor) return { state: 'changed' };
    cursor = forum.next;
  }
  return { state: 'incomplete' };
}

// One page is enough to know whether a topic already holds publications.
async function topicHasContent(channelId, topic, signal) {
  const response = await fetch(root.dataset.telegramEndpoint + '?op=forumpage', {
    method: 'POST', credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topicId: topic.id, cursor: null }),
  });
  const data = await response.json();
  if (data.state === 'rate_limited') return recordTelegramWait(data);
  const forum = data.forum;
  if (!response.ok || data.state !== 'forum_page' || forum?.channelId !== channelId ||
      forum.topicId !== topic.id || !Array.isArray(forum.posts)) return undefined;
  return forum.posts.length > 0 ? true : forum.next === null ? false : undefined;
}

async function checkForum(letter, scope, signal) {
  // A complete, already read list can establish the current/[NEW] pair without another Telegram RPC.
  // Only use a positive pair for the read-only preview; negative results need a fresh check.
  if (!scope) {
    const cached = discoveryRead ? await discoveryRead.catch(() => undefined) : discoveredIndex;
    if (signal.aborted) return { state: 'unavailable' };
    const pair = discoveredRebuildPair(letter, cached, source);
    if (pair) return pair;
    if (cached?.state === 'rate_limited' && telegramWait()) return cached;
  }
  const index = await readForumTopics(scope, signal);
  if (signal.aborted) return { state: 'unavailable' };
  if (!index.topics) return index;
  if (scope) return { channelId: index.channelId, ...alphabeticDestination(letter, index.topics) };
  discoveredIndex = index;
  const { current, replacement } = letterRebuildTopics(letter, index.topics, source.topicId);
  return { channelId: index.channelId, ...current, replacement };
}

async function discoverLetters(refresh = false, reuseIndex) {
  const intake = source;
  const batches = intakeLetterBatches(groups);
  const section = get('letter-plans');
  const options = get('letter-options');
  const status = get('letter-status');
  const retry = get('refresh-letters');
  section.hidden = !intake;
  if (!intake) return;
  letterDiscovery?.abort();
  clearWait('letter-status', 'letters');
  discoveredIndex = undefined;
  const request = new AbortController();
  letterDiscovery = request;
  const keep = reuseIndex?.topics && reuseIndex.channelId === intake.channelId;
  if (!keep) options.replaceChildren();
  retry.hidden = true;
  retry.disabled = true;
  if (!keep) status.textContent = '';
  try {
    // A complete index read for the same forum is reused when only the Requests pages changed.
    const pending = keep ? Promise.resolve(reuseIndex) :
      inLane(() => request.signal.aborted ? { state: 'unavailable' } :
        readForumTopics(undefined, request.signal, refresh ? undefined : intake));
    discoveryRead = pending;
    const index = await pending;
    if (request.signal.aborted) return;
    if (index.topics) discoveredIndex = index;
    if (!index.topics) {
      if (index.state === 'rate_limited') {
        waitAndResume('letter-status', 'letters', 'a leitura dos tópicos das letras', () => {
          if (source === intake) void discoverLetters(refresh);
        });
      } else {
        status.textContent = 'Não foi possível conferir os tópicos. Tente atualizar.';
        retry.hidden = false;
      }
      return;
    }
    const byLetter = new Map(batches.map(batch => [batch.letter, batch]));
    for (const letter of forumLetters) {
      if (byLetter.has(letter)) continue;
      byLetter.set(letter, { letter, series: 0, files: 0 });
    }
    let needsRefresh = byLetter.size === 0;
    const cards = [...byLetter.values()].sort((a, b) => a.letter.localeCompare(b.letter)).map(({ letter, series, files }) => {
      const { current, replacement } = letterRebuildTopics(letter, index.topics, intake.topicId);
      const row = node('li');
      row.dataset.letter = letter;
      const currentLabel = current.topic?.title ? 'Tópico atual: ' + current.topic.title + (current.state === 'closed' ? ' · fechado' : '') :
        current.state === 'missing' ? 'Sem tópico atual' : 'A RHEA vai conferir os tópicos com este nome';
      const targetLabel = replacement.state === 'found' ? 'Destino: ' + replacement.topic.title :
        replacement.state === 'missing' ? 'A RHEA vai conferir se é preciso criar [NEW]' :
          replacement.state === 'closed' ? 'Destino [NEW] fechado · será reaberto se estiver vazio' : 'Confira qual é o destino [NEW]';
      if (!current.topic || replacement.state !== 'found') needsRefresh = true;
      const button = node('button', letter === '#' ? 'Organizar ' + letterTopicTitle(letter) : 'Organizar letra ' + letter);
      button.type = 'button';
      button.className = 'editorial-action';
      button.dataset.organizeLetter = '';
      button.addEventListener('click', () => {
        publication.clear();
        clearRebuild();
        startRebuild({ channelId: index.channelId, ...current, replacement }, letter);
        get('rebuild-title').focus();
      });
      if (rebuildSelection?.letter === letter) button.setAttribute('aria-current', 'true');
      row.append(node('strong', letterLabel(letter)),
        ...(intake.complete ? [node('span', intake.title + ' · ' + seriesLabel(series) + ' · ' + files +
          (files === 1 ? ' arquivo' : ' arquivos'))] : []),
        node('span', currentLabel), node('span', targetLabel));
      if (current.topic) row.append(topicSeriesControls(index.channelId, current.topic, letter));
      row.append(button);
      if (replacement.topic) {
        const audit = node('button', 'Conferir ' + replacement.topic.title);
        audit.type = 'button';
        audit.className = 'editorial-action';
        audit.dataset.auditLetter = '';
        audit.addEventListener('click', () => {
          publication.clear();
          clearRebuild();
          startRebuild({ channelId: index.channelId, ...current, replacement }, letter, undefined, true);
          get('rebuild-title').focus();
        });
        row.append(audit);
      }
      return row;
    });
    options.replaceChildren(...cards);
    retry.hidden = !needsRefresh;
    renderIntakeState();
    if (!intake.complete && !intakeFailure) void completeIntake();
  } catch {
    if (!request.signal.aborted) {
      status.textContent = 'Não foi possível conferir os tópicos. Tente atualizar.';
      retry.hidden = false;
    }
  } finally {
    if (letterDiscovery === request) {
      letterDiscovery = discoveryRead = undefined;
      retry.disabled = false;
    }
  }
}

get('refresh-letters').addEventListener('click', () => {
  if (rebuildSelection) {
    publication.clear();
    clearRebuild();
  }
  void discoverLetters(true);
});

function clearRebuild() {
  rebuildSelection?.controller.abort();
  rebuildRead?.abort();
  backupRead?.abort();
  for (const key of ['letter-read', 'backup', 'destination', 'reverse-audit']) clearRebuildWait(key);
  rebuildRead = rebuildSelection = rebuildInventory = undefined;
  letterMetadata?.controller.abort();
  letterMetadata = undefined;
  get('rebuild').hidden = get('backup').hidden = get('rebuild-summary').hidden = true;
  get('retry-destinations').hidden = true;
  get('metadata-panel').hidden = get('rebuild-works').hidden = true;
  get('reverse').hidden = get('reverse-review').hidden = get('reverse-retry').hidden = get('reverse-prepare').hidden = true;
  get('reverse-review').open = false;
  get('reverse-counts').replaceChildren();
  get('reverse-details').replaceChildren();
  say('reverse-status', '');
  for (const id of ['rebuild-metadata', 'metadata-progress', 'current-progress']) say(id, '');
  get('plan-review').open = false;
  get('rebuild-work-list').replaceChildren();
  get('work-tools').hidden = false;
  showCurrentReading('');
  for (const id of ['current-inventory', 'rebuild-status']) get(id).textContent = '';
  get('inventory-alert').hidden = true;
}

function reconstructionInput(plan, publications, targetTopicId, { backupTopicId, repairOfTopicId, useCurrentTopic } = {}) {
  const { current, letter } = rebuildSelection;
  const coverIds = plan.groups.filter(group => group.header && group.posts.length)
    .flatMap(group => [group.header, group.nextHeader].filter(Boolean).map(header => header.id));
  return { currentTopicId: useCurrentTopic ? null : current?.id ?? null, replacementTopicId: targetTopicId,
    ...(useCurrentTopic && { useCurrentTopic }), sourceTopicId: source.topicId,
    ...(backupTopicId !== undefined && { backupTopicId }), ...(repairOfTopicId && { repairOfTopicId }),
    letter, beforeId: null, ids: plan.ids, order: plan.order,
    ...(coverIds.length && { coverIds }), ...(plan.blockIds.length && { blockIds: plan.blockIds }),
    ...(plan.excludeIds.length && { excludeIds: plan.excludeIds }), ...(publications.length && { publications }) };
}

function plannedPublications(plan) {
  return publicationPlan(plan, [...source.posts, ...(rebuildInventory?.posts ?? [])],
    letterMetadata.result?.imported ?? new Map(), source.reference);
}

function prepareReconstruction(plan) {
  const { target, useCurrentTopic, auditTopic, backup, localOnly } = rebuildSelection;
  const publications = localOnly ? [] : plannedPublications(plan);
  const sheets = publications.filter(item => item.kind !== 'name').length;
  const pictures = publications.filter(item => item.url).length;
  const names = publications.length - sheets;
  renderFigures(get('plan-enrichment'), [
    sheets && counted(sheets, 'ficha', 'fichas'),
    pictures && counted(pictures, 'capa nova do MyAnimeList', 'capas novas do MyAnimeList'),
    names && counted(names, 'legenda com nome do Markdown', 'legendas com nomes do Markdown'),
  ].filter(Boolean));
  publication.prepare(reconstructionInput(plan, publications, target.id, auditTopic ?
    { repairOfTopicId: auditTopic.id } : { useCurrentTopic, backupTopicId: localOnly ? undefined : backup.topic.id }), plan.order,
    { target: target.title, backup: backup?.topic?.title });
  setStep('review');
}

const seriesLabel = count => count + (count === 1 ? ' série' : ' séries');

function showTopicSeries(topicId, feedback, button) {
  const read = topicSeriesReads.get(topicId);
  const message = read?.message ?? '';
  if (feedback.textContent !== message) feedback.textContent = message;
  button.disabled = Boolean(read?.active);
  button.textContent = read?.active ? 'Contando séries…' : read?.complete ? 'Recontar séries do tópico' :
    read?.letterRead?.cursor ? 'Continuar contagem' : 'Contar séries do tópico';
}

function topicSeriesControls(channelId, current, letter) {
  const controls = node('div');
  controls.className = 'library-actions';
  controls.dataset.topicSeries = String(current.id);
  const feedback = node('span');
  feedback.setAttribute('role', 'status');
  const button = node('button');
  button.type = 'button';
  button.className = 'editorial-action';
  button.setAttribute('aria-label', 'Contar séries em ' + current.title + ' (' + letterLabel(letter) + ')');
  button.addEventListener('click', () => void countTopicSeries(channelId, current));
  controls.append(button, feedback);
  showTopicSeries(current.id, feedback, button);
  return controls;
}

async function countTopicSeries(channelId, current) {
  const previous = topicSeriesReads.get(current.id);
  if (previous?.active) return;
  const controller = new AbortController();
  const context = { channelId, current, controller, active: true, countOnly: true, letterRead: previous?.letterRead };
  topicSeriesReads.set(current.id, context);
  const progress = message => {
    context.message = message;
    const controls = get('letter-options').querySelector('[data-topic-series="' + current.id + '"]');
    if (controls) showTopicSeries(current.id, controls.querySelector('[role="status"]'), controls.querySelector('button'));
  };
  const report = ({ posts, complete }) => {
    const inventory = recognizeTelegramTopic(posts, source.reference);
    const titles = new Set(inventory.groups.map(group => titleSortKey(group.referenceSeries ?? group.title)));
    const status = complete ? '' : ' · leitura parcial';
    return [seriesLabel(titles.size) + (titles.size === 1 ? ' identificada em ' : ' identificadas em ') + current.title + status,
      inventory.unassigned ? inventory.unassigned + (inventory.unassigned === 1 ? ' arquivo sem série identificada' :
        ' arquivos sem série identificada') : '',
      posts.length + (posts.length === 1 ? ' publicação lida' : ' publicações lidas')].filter(Boolean).join(' · ');
  };
  progress('Lendo ' + current.title + '…');
  let result;
  try {
    result = await inLane(() => controller.signal.aborted ? undefined :
      readCurrentLetter(context, controller.signal, page => progress(report(page))));
  } catch {
    result = { state: 'unavailable' };
  }
  if (controller.signal.aborted) return;
  context.active = false;
  if (result.posts) {
    context.complete = result.complete;
    if (result.complete) context.letterRead = undefined;
    progress(report(result));
    return;
  }
  if (result.state === 'stale') context.letterRead = undefined;
  progress(result.state === 'rate_limited' ? telegramWaitMessage() :
    letterReadErrors[result.state] ?? forumReadMessage(result.state));
}

// Reads the current letter page by page. The verified pages and the cursor stay in the selection, so a read
// paused by the Telegram continues from the last valid point instead of starting over.
async function readCurrentLetter(selection, signal, onPage, { sample = false } = {}) {
  const { channelId, current } = selection;
  const read = selection.letterRead ??= { posts: new Map(), cursor: null, pages: 0, complete: false };
  if (read.complete) return { posts: [...read.posts.values()], complete: true };
  if (telegramWait()) return { state: 'rate_limited', retryAfter: telegramWait() };
  const pageLimit = selection.countOnly ? read.pages + requestsPageLimit : rebuildLetterPageLimit;
  while (read.pages < pageLimit && (selection.countOnly || read.posts.size <= rebuildLimit)) {
    const response = await fetch(root.dataset.telegramEndpoint + '?op=forumpage', {
      method: 'POST', credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topicId: current.id, cursor: read.cursor }),
    });
    const data = await response.json().catch(() => ({}));
    if (data.state === 'rate_limited') return recordTelegramWait(data);
    if (['busy', 'disconnected', 'access_required', 'not_allowed'].includes(data.state)) return { state: data.state };
    const forum = data.forum;
    if (!response.ok || data.state !== 'forum_page' || forum?.channelId !== channelId || forum.topicId !== current.id ||
        !Array.isArray(forum.posts) || forum.posts.some(post => read.posts.has(post.id)) ||
        (forum.next !== null && (!forum.next || forum.next === read.cursor))) {
      return { state: read.cursor !== null ? 'stale' : 'unverified' };
    }
    for (const post of forum.posts) read.posts.set(post.id, post);
    read.pages++;
    rememberSeriesTopic(channelId, current.id, read.posts, forum.next === null);
    if (forum.next === null) {
      read.complete = true;
      read.cursor = null;
      return { posts: [...read.posts.values()], complete: true };
    }
    read.cursor = forum.next;
    if (sample && read.posts.size) break;
    onPage?.({ posts: [...read.posts.values()], complete: false });
  }
  return { posts: [...read.posts.values()], complete: false };
}

const letterReadErrors = {
  busy: 'O leitor do Telegram está ocupado com outra leitura.',
  disconnected: 'Conecte o Telegram na seção acima.',
  access_required: 'Sua sessão expirou. Entre no Private novamente.',
  not_allowed: 'O Private não autorizou a leitura. Confira a conta conectada.',
};

async function resolveCurrentLetter(selection, signal) {
  const candidates = [...selection.candidates].sort((a, b) =>
    Number(Boolean(a.closed)) - Number(Boolean(b.closed)) || a.id - b.id);
  let fallback;
  let populated;
  for (const topic of candidates) {
    if (signal.aborted) return { state: 'aborted' };
    const candidate = { channelId: selection.channelId, current: topic };
    const page = await readCurrentLetter(candidate, signal, undefined, { sample: true });
    if (!page.posts || (!page.posts.length && !page.complete)) return { state: page.state ?? 'unverified' };
    fallback ??= candidate;
    if (!page.posts.length) continue;
    if (populated) return { state: 'multiple_current_topics', topics: [populated.current.id, topic.id] };
    populated = candidate;
  }
  const resolved = populated ?? fallback;
  selection.current = resolved.current;
  selection.currentState = resolved.current.closed ? 'closed' : 'found';
  selection.letterRead = resolved.letterRead;
  return { state: 'resolved' };
}

function showCurrentReading(message, active = false) {
  const reading = get('current-reading');
  reading.hidden = !message;
  reading.querySelector('progress').hidden = !active;
  say('current-progress', message);
}

async function loadCurrentLetter({ restarted = false } = {}) {
  const selection = rebuildSelection;
  if (!selection || rebuildRead) return;
  clearRebuildWait('letter-read');
  get('rebuild-review').hidden = true;
  const feedback = get('current-inventory');
  showCurrentReading('');
  if (selection.currentState === 'missing') {
    feedback.textContent = 'Sem tópico anterior para esta letra.';
    rebuildInventory = { posts: [], complete: true };
    renderRebuildPlan(rebuildInventory);
    return;
  }
  let label = selection.current?.title ?? letterLabel(selection.letter);
  if (!selection.current && !selection.candidates?.length) {
    feedback.textContent = 'A RHEA não conseguiu identificar o tópico atual.';
    return;
  }
  const request = new AbortController();
  rebuildRead = request;
  selection.currentConflict = false;
  feedback.textContent = '';
  const reading = () => 'Lendo ' + label + ' · ' +
    counted(selection.letterRead?.posts.size ?? 0, 'publicação lida', 'publicações lidas');
  showCurrentReading(selection.current ? reading() : 'Identificando o tópico da letra…', true);
  let result;
  try {
    result = await inLane(async () => {
      if (request.signal.aborted) return { state: 'aborted' };
      if (!selection.current) {
        const resolved = await resolveCurrentLetter(selection, request.signal);
        if (resolved.state !== 'resolved' || request.signal.aborted) return resolved;
        label = selection.current.title;
        showCurrentReading(reading(), true);
      }
      return readCurrentLetter(selection, request.signal, partial => {
        if (request.signal.aborted || rebuildSelection !== selection) return;
        showCurrentReading(reading(), true);
        if (!partial.posts.length || rebuildInventory?.posts?.length) return;
        rebuildInventory = partial;
        renderRebuildPlan(partial);
      });
    });
  } catch {
    result = { state: 'network' };
  } finally {
    if (rebuildRead === request) rebuildRead = undefined;
  }
  if (request.signal.aborted || rebuildSelection !== selection) return;
  showCurrentReading(result.complete ?
    'Leitura de ' + label + ' concluída · ' + counted(result.posts.length, 'publicação', 'publicações') :
    selection.letterRead?.posts.size ?
      counted(selection.letterRead.posts.size, 'publicação lida', 'publicações lidas') + ' em ' + label : '');
  if (result.posts) {
    rebuildInventory = { posts: result.posts, complete: result.complete };
    if (!result.complete) feedback.textContent = 'O tópico excede o limite de publicações para esta cópia.';
    renderRebuildPlan(rebuildInventory);
    return;
  }
  if (result.state === 'multiple_current_topics') {
    selection.currentConflict = true;
    feedback.textContent = 'Há publicações em mais de um tópico de ' + label + ' (' +
      result.topics.map(id => '#' + id).join(', ') + '). A RHEA precisa de uma origem única para esta cópia.';
    get('rebuild-review').hidden = false;
    renderRebuildPlan(rebuildInventory);
    return;
  }
  if (result.state === 'rate_limited') {
    if (!pauseRebuildTask('current-inventory', 'letter-read', label, 'a leitura de ' + label, () => {
      if (rebuildSelection === selection) void loadCurrentLetter();
    })) get('rebuild-review').hidden = false;
    return;
  }
  if (result.state === 'stale' && !restarted) {
    // The adapter no longer accepts the saved cursor: read again from the start, once.
    selection.letterRead = undefined;
    void loadCurrentLetter({ restarted: true });
    return;
  }
  feedback.textContent = (letterReadErrors[result.state] ?? 'A leitura de ' + label + ' falhou.') +
    ' Toque em Tentar leitura novamente.';
  get('rebuild-review').hidden = false;
}

get('rebuild-review').addEventListener('click', () => {
  if (rebuildSelection && !telegramWait()) void loadCurrentLetter();
});

const requestsPageLimit = rebuildIntakeScan / forumPageSize;

// Check the backup while Requests is loading, before the final copy mode is known.
let backupRead;
async function loadBackup(context) {
  if (context.localOnly) return;
  backupRead?.abort();
  const request = new AbortController();
  backupRead = request;
  clearRebuildWait('backup');
  context.backup = { state: 'checking' };
  context.backupPrepared = false;
  get('backup').hidden = false;
  setReviewList('review-backup-topic', []);
  get('retry-destinations').hidden = true;
  get('backup-status').textContent = 'Localizando a letra no grupo de backup…';
  await inLane(async () => {
    if (request.signal.aborted) return;
    const backup = await checkForum(context.letter, 'backup', request.signal);
    if (!request.signal.aborted) setBackup(context, backup);
  }).catch(() => {
    if (!request.signal.aborted) setBackup(context, { state: 'unavailable' });
  });
}

function setBackup(context, result) {
  if (rebuildSelection !== context || context.localOnly) return;
  context.backup = result;
  setReviewList('review-backup-topic', result.topic ? [result.topic.title] : []);
  const content = result.topic?.hasPublications === true ? 'Contém publicações' :
    result.topic?.hasPublications === false ? 'Vazio' : 'Conteúdo não confirmado';
  get('backup-status').textContent = result.topic ? content + (result.state === 'closed' ? ' · fechado' : '') :
    result.state === 'missing' ? 'Tópico ' + letterTopicTitle(context.letter) + ' ausente.' : destinationMessage(result.state, context.letter);
  if (result.state === 'rate_limited') {
    pauseRebuildTask('backup-status', 'backup', 'backup', 'a conferência do backup', () => {
      if (rebuildSelection === context) void loadBackup(context);
    });
  }
  get('retry-destinations').hidden = result.state === 'rate_limited' ||
    (result.state === 'found' && !context.localError);
  renderRebuildPlan(rebuildInventory);
}

async function prepareLetterDestinations(context, hasRequests) {
  context.preparing = true;
  const signal = context.signal;
  try {
    await inLane(async () => {
      if (signal.aborted) return;
      if (!context.target && !context.localError) {
        if (['missing', 'closed'].includes(context.replacementState)) {
          const local = await ensureDestination(context.letter, 'replacement', signal);
          if (signal.aborted) return;
          if (local.state === 'found' && local.channelId === context.channelId) context.replacementTopic = local.topic;
          else context.localError = local.state === 'found' ? 'unverified' : local.state;
        } else {
          context.localError = context.replacementState;
        }
      }
      if (signal.aborted || !hasRequests || (!context.target && !context.replacementTopic) ||
          context.backupPrepared || !['missing', 'closed'].includes(context.backup?.state)) return;
      context.backupPrepared = true;
      get('backup-status').textContent = 'Preparando ' + letterTopicTitle(context.letter) + ' no grupo de backup…';
      const backup = await ensureDestination(context.letter, 'backup', signal).catch(() => ({ state: 'unavailable' }));
      if (!signal.aborted) setBackup(context, backup);
    });
  } catch {
    if (!signal.aborted) context.localError = 'unavailable';
  } finally {
    context.preparing = false;
  }
  if (signal.aborted) return;
  if (context.localError === 'rate_limited') {
    pauseRebuildTask('rebuild-status', 'destination', 'destino titular', 'a preparação do destino titular', () => {
      if (rebuildSelection !== context) return;
      context.localError = undefined;
      renderRebuildPlan(rebuildInventory);
    });
  }
  if (context.localError) get('retry-destinations').hidden = false;
  renderRebuildPlan(rebuildInventory);
}

async function maintenance(operation, body, signal) {
  const response = await fetch(root.dataset.telegramEndpoint + '?op=' + operation, {
    method: 'POST', credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return response.json().catch(() => ({ state: 'unavailable' }));
}

async function ensureDestination(letter, target, signal) {
  const wait = telegramWait();
  if (wait) return { state: 'rate_limited', retryAfter: wait };
  const result = await maintenance('rebuilddestinations', { letter, target }, signal);
  if (result.state === 'rate_limited') return recordTelegramWait(result);
  if (result.state === 'rebuild_topic_ready') return { ...result, state: 'found' };
  if (result.state === 'rebuild_topic_blocked') return { state: result.reason ?? 'unavailable' };
  return result;
}

get('retry-destinations').addEventListener('click', () => {
  if (!rebuildSelection) return;
  rebuildSelection.localError = undefined;
  if (rebuildSelection.localOnly) renderRebuildPlan(rebuildInventory);
  else void loadBackup(rebuildSelection);
});

const cleanupLetter = get('cleanup-letter');
const cleanupPreview = get('cleanup-preview');
const cleanupDialog = get('cleanup-dialog');
const cleanupStatus = get('cleanup-status');
const cleanupSource = get('cleanup-source');
const closeOriginal = get('cleanup-close-original');
cleanupSource.addEventListener('change', () => {
  closeOriginal.disabled = cleanupSource.value === 'requests';
  if (closeOriginal.disabled) closeOriginal.checked = false;
});
let cleanupApproval;
cleanupLetter.append(...[...forumLetters].map(letter => Object.assign(node('option', letter), { value: letter })));

get('cleanup-after-copy').addEventListener('click', () => {
  const { cleanup } = writeState.detail;
  if (!cleanup) return;
  cleanupLetter.value = cleanup.letter;
  cleanupSource.value = cleanup.fromRequests ? 'requests' : 'topic';
  closeOriginal.checked = false;
  cleanupSource.dispatchEvent(new Event('change'));
  cleanupStatus.textContent = 'Escolha a origem e confira quais publicações foram verificadas nos dois destinos.';
  get('cleanup-options').open = true;
  root.querySelector('#library-flow [data-flow-go="3"]')?.click();
  cleanupLetter.focus();
});

get('cleanup-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (cleanupPreview.disabled || cleanupDialog.open) return;
  cleanupPreview.disabled = true;
  cleanupStatus.textContent = 'Conferindo as publicações no [NEW] e no backup…';
  try {
    const letter = cleanupLetter.value;
    const selection = { letter, source: cleanupSource.value,
      ...(closeOriginal.checked && !closeOriginal.disabled && { closeOriginal: true }) };
    const result = await inLane(() => maintenance('rebuildcleanuppreview', selection));
    if (result.state !== 'rebuild_cleanup_preview') {
      if (result.state === 'rate_limited') recordTelegramWait(result);
      cleanupStatus.textContent = result.state === 'rebuild_cleanup_blocked' ?
        'Nenhuma limpeza verificável para esta letra e origem. Confira o registro e as duas cópias.' :
        destinationMessage(result.state, letter);
      return;
    }
    cleanupApproval = result.approval;
    get('cleanup-summary').textContent = 'Letra ' + result.letter +
      ' · exclusão definitiva das publicações listadas. O [NEW] e o backup mantêm as cópias verificadas.' +
      (result.closeOriginal ? ' O tópico original será fechado se ficar vazio.' : '');
    get('cleanup-topics').replaceChildren(...result.topics.map(topic => {
      const item = node('li', topic.title + ' · ' + topic.ids.length + ' publicações');
      const details = node('details');
      details.append(node('summary', 'Ver IDs das publicações'), node('p', topic.ids.map(id => '#' + id).join(', ')));
      item.append(details);
      return item;
    }));
    cleanupStatus.textContent = '';
    cleanupDialog.showModal();
  } catch {
    cleanupStatus.textContent = 'A prévia não ficou disponível. Tente novamente.';
  } finally {
    cleanupPreview.disabled = false;
  }
});
get('cleanup-submit').addEventListener('click', async () => {
  if (!cleanupDialog.open || !cleanupApproval) return;
  const approval = cleanupApproval;
  cleanupApproval = undefined;
  cleanupDialog.close();
  cleanupPreview.disabled = true;
  cleanupStatus.textContent = 'Apagando as publicações selecionadas…';
  try {
    const result = await inLane(() => maintenance('rebuildcleanup', { approval, confirm: true }));
    if (result.state === 'rate_limited') recordTelegramWait(result);
    const closure = { closed: ' O tópico original foi fechado.', occupied: ' O tópico original ainda contém publicações.',
      unverified: ' O fechamento do tópico original não pôde ser confirmado.' }[result.originalTopic] ?? '';
    cleanupStatus.textContent = result.state === 'rebuild_cleanup_done' ? result.deleted + ' exclusões confirmadas no Telegram.' + closure :
      result.state === 'rebuild_cleanup_partial' ? result.deleted + ' de ' + result.total +
        ' exclusões confirmadas. Confira o tópico de origem antes de tentar novamente.' :
      result.state === 'rebuild_cleanup_blocked' ? 'A exclusão foi bloqueada. Gere outra prévia para conferir as cópias.' :
      result.state === 'rate_limited' ? telegramWaitMessage() : 'Resultado indisponível. Confira o tópico de origem.';
  } catch {
    cleanupStatus.textContent = 'A resposta se perdeu. Confira o tópico de origem.';
  } finally {
    cleanupPreview.disabled = false;
  }
});

const letterLabel = letter => letter === '#' ? letterTopicTitle(letter) : 'Letra ' + letter;

function startRebuild(local, letter, confirmed, audit = false) {
  clearWait('letter-status', 'letters');
  root.dispatchEvent(new Event('rhea:reference-refresh'));
  const controller = new AbortController();
  const current = local.topic;
  const candidates = local.candidates;
  const replacement = local.replacement;
  rebuildSelection = { channelId: local.channelId, current, currentState: local.state, candidates,
    replacementState: replacement.state, replacementTopic: replacement.state === 'found' ? replacement.topic : undefined, letter, confirmed, controller, signal: controller.signal };
  if (audit) rebuildSelection.auditTopic = replacement.topic;
  get('rebuild-title').textContent = letter === '#' ? 'Organizar ' + letterTopicTitle(letter) : 'Organizar letra ' + letter;
  get('rebuild').hidden = false;
  get('work-tools').hidden = !confirmed;
  void loadCurrentLetter();
  renderIntakeState();
  if (!intakeFailure) void completeIntake();
  if (audit) {
    get('rebuild-title').textContent = 'Conferir ' + replacement.topic.title;
    get('reverse').hidden = false;
    setStep('review');
  }
  renderRebuildPlan(rebuildInventory);
}

function refreshRebuildSource(snapshot, result) {
  source = snapshot;
  renderIntakeState();
  groups = result.groups;
  if (rebuildSelection) renderRebuildPlan(rebuildInventory);
}

onAnimeProviderChange(value => {
  get('provider').value = value;
  updateSearchButton();
});

function renderRebuildPlan({ posts = [], complete = false } = {}) {
  const selection = rebuildSelection;
  const intakeWorks = groups.map(group => group.key === selection.confirmed?.group.key ?
    { ...group, title: selection.confirmed.preview.title } : group);
  const hasRequests = intakeWorks.some(group => group.posts.length && forumTitleLetter(group.title) === selection.letter);
  const { auditTopic } = selection;
  const ready = source.complete && complete;
  const createOnly = !auditTopic && ready && !hasRequests && !posts.length;
  const localOnly = !auditTopic && ready && !hasRequests && posts.length > 0;
  selection.localOnly = localOnly;
  selection.createOnly = createOnly;
  // Topic preparation can run while Requests is still loading. The copy plan requires the complete inventory.
  const useReplacement = createOnly || posts.length > 0 || ['missing', 'closed'].includes(selection.currentState);
  const direct = hasRequests && complete && !posts.length && selection.currentState === 'found';
  selection.useCurrentTopic = !auditTopic && direct;
  selection.target = auditTopic ? selection.repairTopic ?? auditTopic :
    useReplacement ? selection.replacementTopic : direct ? selection.current : undefined;
  setReviewList('review-origins', [(!complete || posts.length) && selection.current?.title, !localOnly && source.title].filter(Boolean));
  setReviewList('review-target', selection.target ? [selection.target.title] : []);
  say('review-target-status', selection.target ? 'Tópico confirmado' :
    selection.localError ? 'Tópico pendente de conferência' : 'Identificando o destino…');
  if (localOnly) {
    backupRead?.abort();
    clearRebuildWait('backup');
    get('backup').hidden = true;
    get('retry-destinations').hidden = !selection.localError || selection.localError === 'rate_limited';
  } else if (!auditTopic && !selection.backup && (hasRequests || createOnly || !source.complete)) {
    void loadBackup(selection);
  }
  const backupState = selection.backup?.state ?? 'checking';
  const needsLocal = !auditTopic && useReplacement && !selection.target && !selection.localError;
  const needsBackup = !auditTopic && selection.target && hasRequests && !selection.backupPrepared && ['missing', 'closed'].includes(backupState);
  if (!selection.preparing && (needsLocal || needsBackup)) void prepareLetterDestinations(selection, hasRequests);
  const exceedsLimit = posts.length > rebuildLimit;
  const limitMessage = 'O leitor aceita até ' + rebuildLimit.toLocaleString('pt-BR') + ' publicações por reconstrução.';
  const plan = !ready || createOnly || exceedsLimit ? undefined : planLetterRebuild({ letter: selection.letter, currentPosts: posts, intakeWorks,
    intakePosts: source.posts, reference: source.reference, complete: true, unorderedIntake });
  if (auditTopic) {
    renderReviewSummary(plan, posts.length);
    renderReverseAudit(selection, plan, exceedsLimit ? limitMessage : '');
    refreshOperation();
    return;
  }
  const noRequests = 'Nenhum arquivo desta letra foi identificado em ' + source.title + '. ';
  const localStatus = selection.localError ? destinationMessage(selection.localError, selection.letter) : 'Preparando o tópico [NEW]…';
  const blocker = createOnly ? noRequests + (selection.target ? 'Tópico ' + selection.target.title + ' pronto. Nenhuma publicação foi copiada.' : localStatus) :
    exceedsLimit ? limitMessage :
    useReplacement && !selection.target ? localStatus :
    !ready ? (selection.currentConflict ? 'A cópia aguarda a resolução dos tópicos com publicações.' :
      intakeFailure ? '' : 'Preparando a prévia…') :
    !selection.target ? localStatus :
    !localOnly && backupState !== 'found' ? (backupState === 'checking' ? 'Localizando o destino no backup…' : 'Aguardando a validação do backup.') :
    !localOnly && !plan.ids.length ? 'Há arquivos desta letra em ' + source.title + ' que precisam de revisão antes da cópia.' :
    !plan.order.length ? 'Nenhuma publicação da letra está disponível para cópia.' :
    plan.order.length + plan.excludeIds.length > rebuildLimit ? limitMessage :
    plan.checks.protectedGroups || posts.some(post => post.protected) ? 'O Telegram protege publicações desta letra contra cópia.' :
    // Without the Markdown the copy would keep the names Telegram shows: wait for it instead of copying.
    !source.reference ? (referenceStatus().loading ? 'Carregando o Markdown de referência do Google Drive…' :
      'A letra só é copiada com os nomes do Markdown, e ele não foi carregado. ' + (referenceStatus().message || 'Toque em Atualizar Markdown.')) : '';
  say('rebuild-status', blocker || '');
  renderReviewSummary(plan, posts.length);
  if (plan && localOnly) renderLetterWorks(plan, { preserved: true });
  else if (plan) void importLetterMetadata(plan);
  if (blocker) publication.clear();
  else if (localOnly || letterMetadata?.done) prepareReconstruction(plan);
  else publication.clear();
  refreshOperation();
}

// The four stages above the review read the same facts the panels below it show.
function refreshOperation() {
  const selection = rebuildSelection;
  if (!selection) return;
  const run = letterMetadata;
  renderOperation(get, {
    read: { complete: Boolean(source?.complete && rebuildInventory?.complete), failed: Boolean(intakeFailure),
      waiting: intakeWait > 0, count: source?.complete ? source.posts.length : intakePublications ?? source?.posts.length ?? 0 },
    destinations: { target: Boolean(selection.target), backup: selection.localOnly ? 'checking' : selection.backup?.state ?? 'checking',
      localError: selection.localError, backupPrepared: selection.backupPrepared && !selection.preparing,
      createOnly: Boolean(selection.auditTopic || selection.createOnly || selection.localOnly) },
    sheets: selection.localOnly ? { preserved: true } : run && { done: Boolean(run.done), index: run.step?.index ?? 0, total: run.step?.total ?? 0,
      failed: Boolean(run.done && (!run.result || run.result.fatal)), found: run.result?.imported.size ?? 0, works: run.works },
    write: { state: writeState.state, hasBackup: writeState.detail.hasBackup,
      blocked: writeState.state === 'ready' && sheetGate().state === 'blocked' },
  });
}

// The meter follows the lookup that is running and rests on the share of works that received an entry.
function sheetStep(run, index, total) {
  run.step = { index, total };
  const meter = get('metadata-meter');
  meter.hidden = !total;
  meter.max = total || 1;
  meter.value = index;
  refreshOperation();
}

function counted(count, singular, plural) {
  return count.toLocaleString('pt-BR') + ' ' + (count === 1 ? singular : plural);
}

function renderReverseAudit(selection, plan, limitMessage) {
  if (selection.repairTopic && plan && letterMetadata?.done) {
    say('rebuild-status', 'Autorize a escrita para montar a versão reparada na ordem conferida.');
    prepareReconstruction(plan);
    return;
  }
  say('rebuild-status', '');
  const status = limitMessage || (!plan ? 'Aguardando a leitura completa do tópico original e de Requests.' :
    !plan.order.length ? 'As origens acessíveis não contêm publicações suficientes para comparar.' :
    !source.reference ? 'Carregue o Markdown de referência para confirmar as obras e a ordem.' : '');
  if (status) {
    say('reverse-status', status);
    return;
  }
  if (!letterMetadata?.done) {
    say('reverse-status', 'Consultando o MyAnimeList para conferir as fichas e capas.');
    void importLetterMetadata(plan);
    return;
  }
  if (!selection.auditStarted) void checkReverseAudit(selection, plan);
}

async function checkReverseAudit(selection, plan) {
  selection.auditStarted = true;
  const auditInput = reconstructionInput(plan, plannedPublications(plan), selection.auditTopic.id);
  say('reverse-status', 'Comparando a ordem, os arquivos e as legendas no Telegram…');
  get('reverse-retry').hidden = true;
  try {
    const result = await inLane(() => maintenance('rebuildaudit', auditInput, selection.signal));
    if (selection.signal.aborted) return;
    if (result.state === 'rate_limited') {
      recordTelegramWait(result);
      if (pauseRebuildTask('reverse-status', 'reverse-audit', selection.auditTopic.title, 'a conferência inversa', () => {
        if (rebuildSelection === selection) void checkReverseAudit(selection, plan);
      })) return;
    }
    if (result.state !== 'rebuild_audit') {
      say('reverse-status', result.state === 'busy' ? 'O leitor está ocupado. Tente a conferência de novo.' :
        'A RHEA não conseguiu validar as origens e o destino. A conferência ficou pendente.');
      return;
    }
    const audit = result.audit;
    const imported = letterMetadata.result?.imported ?? new Map();
    const unresolved = plan.groups.filter(group => group.posts.length && !imported.has(group.key))
      .map(group => workLabel(group));
    const coversUnavailable = new Set(auditInput.publications?.filter(item => item.kind === 'insert' && !item.url)
      .map(item => item.id));
    const missingArtwork = plan.groups.filter(group => {
      const anchor = group.header?.id ?? group.lead?.[0] ?? group.posts[0]?.id;
      return coversUnavailable.has(anchor);
    }).map(group => workLabel(group));
    const issues = [
      ['Arquivos ou publicações que faltam', audit.missing],
      ['Fichas técnicas que faltam', audit.sheets],
      ['Capas que faltam', audit.covers],
      ['Publicações fora de ordem', audit.order],
      ['Conteúdo, formatação ou vínculos diferentes', audit.changed],
      ['Publicações sem correspondência nas origens', audit.unexpected],
      ['Publicações do registro anterior ausentes nas origens', audit.sources],
      ['Fichas existentes sem equivalente no novo plano', audit.preserve],
    ];
    const needsRepair = issues.slice(0, 6).some(([, ids]) => ids.length);
    const protectsExisting = Boolean(audit.sources.length || audit.preserve.length);
    const groups = issues.filter(([, ids]) => ids.length).map(([label, ids]) =>
      [label, ids.map(id => '#' + id)]);
    if (unresolved.length) groups.push(['Obras sem ficha recuperada do catálogo', unresolved]);
    if (missingArtwork.length) groups.push(['Obras sem capa disponível no MyAnimeList', missingArtwork]);
    const episodeIssues = reviewEpisodes(plan, letterMetadata).filter(({ overall, releases }) =>
      overall.gaps.length || overall.unnumbered || releases.some(release => release.gaps.length));
    if (episodeIssues.length) groups.push(['Episódios a conferir nas origens', episodeIssues.map(season =>
      season.title + ' · Temporada ' + season.season + ' · ' + episodeCoverageLines(season).join(' '))]);
    const missingIds = new Set(audit.missing);
    const absentCopies = reviewEpisodes(plan, letterMetadata).flatMap(report => report.releaseFiles.flatMap(release =>
      release.posts.filter(post => Number.isSafeInteger(post.episode) && post.episode > 0 && missingIds.has(post.id)).map(post =>
        report.title + ' · Temporada ' + report.season + ' · ' + (release.name || 'Fansub não identificado') +
        ' · Episódio ' + post.episode + ' · publicação #' + post.id)));
    if (absentCopies.length) groups.push(['Episódios de origem sinalizados pela auditoria de cópia', absentCopies]);
    get('reverse-details').replaceChildren(...groups.map(([label, entries]) => {
      const section = node('section');
      const list = reviewNameList(entries);
      for (const item of list.children) {
        if (/^#\d+$/.test(item.textContent)) linkPublications(item, item.textContent, publicationLink);
      }
      section.append(node('h5', label), list);
      return section;
    }));
    setReviewList('reverse-counts', [
      counted(audit.expected, 'publicação prevista', 'publicações previstas'),
      counted(audit.actual, 'publicação no destino', 'publicações no destino'),
      counted(audit.matched, 'correspondência', 'correspondências'),
    ]);
    get('reverse-review').hidden = !groups.length;
    const canRepair = needsRepair && !protectsExisting && sheetGate().state === 'ready';
    get('reverse-prepare').hidden = !canRepair;
    say('reverse-status', protectsExisting ? 'Revise as origens e as fichas existentes antes de montar a versão reparada.' :
      canRepair ? 'Foram encontradas diferenças. O novo tópico será conferido antes de você publicar a versão reparada.' :
      needsRepair ? 'Foram encontradas diferenças. O reparo aguarda uma importação válida do MyAnimeList.' :
      unresolved.length || missingArtwork.length ? 'As cópias conferem com o plano. Há fichas ou capas pendentes.' :
      episodeIssues.length ? 'As cópias conferem com o plano. Há episódios a conferir nas origens.' :
      'As publicações, fichas e capas do plano conferem com o destino.');
  } catch {
    if (!selection.signal.aborted) say('reverse-status', 'A conexão caiu durante a conferência. Tente novamente.');
  } finally {
    if (!selection.signal.aborted && !rebuildPaused.has('reverse-audit')) get('reverse-retry').hidden = false;
  }
}

get('reverse-retry').addEventListener('click', () => {
  const selection = rebuildSelection;
  if (!selection?.auditTopic || selection.repairTopic) return;
  selection.auditStarted = false;
  get('reverse-prepare').hidden = get('reverse-retry').hidden = true;
  letterMetadata?.controller.abort();
  letterMetadata = undefined;
  renderRebuildPlan(rebuildInventory);
});

get('reverse-prepare').addEventListener('click', async () => {
  const selection = rebuildSelection;
  const button = get('reverse-prepare');
  if (!selection?.auditTopic || button.hidden || button.disabled) return;
  button.disabled = true;
  get('reverse-retry').hidden = true;
  say('reverse-status', 'Preparando o tópico da versão reparada…');
  try {
    const result = await inLane(() => maintenance('rebuilddestinations',
      { letter: selection.letter, target: 'repair', repairOfTopicId: selection.auditTopic.id }, selection.signal));
    if (selection.signal.aborted) return;
    if (result.state === 'rate_limited') recordTelegramWait(result);
    if (result.state === 'rebuild_topic_ready' && result.channelId === selection.channelId) {
      selection.repairTopic = result.topic;
      button.hidden = true;
      say('reverse-status', 'Tópico preparado. A versão atual continua disponível enquanto o reparo é montado.');
      renderRebuildPlan(rebuildInventory);
    } else {
      say('reverse-status', result.state === 'rate_limited' ? telegramWaitMessage() :
        'O leitor não pôde preparar o tópico de reparo. Confira a fila e tente novamente.');
    }
  } catch {
    if (!selection.signal.aborted) say('reverse-status', 'A conexão caiu ao preparar o tópico de reparo. Tente novamente.');
  } finally {
    button.disabled = false;
  }
});

function setReviewList(id, items) {
  const list = get(id);
  if (list.children.length === items.length && items.every((item, index) => list.children[index].textContent === item)) return;
  list.replaceChildren(...items.map(item => node('li', item)));
}

function reviewNameList(entries) {
  const list = node('ul');
  list.className = 'library-review-list';
  list.setAttribute('role', 'list');
  list.append(...entries.map(entry => node('li', entry)));
  return list;
}

function publicationLink(id) {
  try {
    return privateMessageLink(rebuildSelection?.channelId, id);
  } catch {
    return undefined;
  }
}

function renderReviewSummary(plan, sourceCount) {
  get('rebuild-summary').hidden = !plan;
  if (!plan) return;
  renderFigures(get('plan-counts'), [
    counted(plan.groups.length, 'bloco de obra', 'blocos de obras'),
    counted(plan.order.length, 'publicação', 'publicações'),
  ]);
  renderFigures(get('plan-enrichment'), []);
  const { current, currentState, localOnly } = rebuildSelection;
  say('plan-sources', localOnly ? 'Nenhum arquivo desta letra foi identificado em ' + source.title +
    '. A cópia reordena as publicações de ' + current.title + ' e preserva as legendas e fichas existentes.' :
    sourceCount ? '' : (current ?
    currentState === 'closed' ? 'O tópico anterior está vazio e fechado.' : 'O tópico atual está vazio.' : '') +
    ' A cópia usa apenas publicações de ' + source.title + '.');
  const notes = [
    ['Permanecem na origem', plan.excluded.map(({ title, letter, sharesAlbum }) =>
      title + (sharesAlbum ? ' (compartilha um álbum)' : ' (' + letterLabel(letter) + ')'))],
    ['Publicações incluídas para completar álbuns', plan.includedAlbumPosts.map(id => '#' + id)],
    ['Álbuns mantidos em Requests', plan.heldAlbums.map(({ ids, blockedBy, reason }) =>
      ids.map(id => '#' + id).join(', ') + ' — ' + (reason === 'other_letter' ?
        '#' + blockedBy + ' pertence a outra letra' : reason === 'mixed_identity' ?
        'Vínculo ou edição a conferir' : '#' + blockedBy + ' impede a cópia do álbum'))],
    ['Capas e legendas a conferir', plan.heldHeaders.map(({ id, title }) => '#' + id + ' ' + title)],
    ['Respostas mantidas na origem', plan.heldReplies.map(({ id, parentId }) => '#' + id + ' responde a #' + parentId)],
    ['Arquivos sem título reconhecível', plan.unassignedPosts.map(post => '#' + post.id + ' ' + (post.filename || '(sem nome)'))],
  ].filter(([, entries]) => entries.length);
  get('plan-review').hidden = !notes.length;
  get('plan-notes').replaceChildren(...notes.map(([title, entries]) => {
    const section = node('section');
    const list = reviewNameList(entries);
    for (const item of list.children) linkPublications(item, item.textContent, publicationLink);
    const heading = node('h5', title);
    heading.dataset.count = String(entries.length);
    section.append(heading, list);
    return section;
  }));
}

function destinationMessage(state, letter) {
  const messages = {
    missing: 'Não há tópico ' + letterTopicTitle(letter) + ' neste grupo. Crie o tópico e confira novamente.',
    closed: 'O tópico ' + letterTopicTitle(letter) + ' está fechado. Reabra-o e confira novamente.',
    ambiguous: 'Há mais de um tópico ativo com essa letra.',
    source: 'O tópico encontrado é a origem. Use outro tópico.',
    missing_local: 'A preparação precisa de um destino [NEW] aberto.',
    permission: 'A conta conectada precisa ter permissão para gerenciar tópicos neste grupo.',
    occupied: 'O destino fechado ainda contém publicações. Confira o conteúdo antes de reabrir o tópico.',
    unverified: 'O leitor não conseguiu confirmar o tópico no Telegram. Confira novamente antes de publicar.',
    unconfigured: 'O grupo de backup ainda precisa ser autorizado no Railway.',
    adapter_update: 'A consulta ao backup precisa da versão atual da RHEA no Railway e no Private.',
    unavailable: 'Não foi possível conferir o supergrupo.',
    forum_unavailable: 'O Telegram não confirmou o grupo privado. Confira o convite e a participação da conta conectada.',
    busy: 'O leitor está ocupado. Aguarde e confira novamente.',
    rate_limited: telegramWaitMessage(),
    not_checked: 'Consulta pendente; não foi realizada durante a pausa do Telegram.',
    disconnected: 'Conecte o Telegram na seção acima e confira novamente.',
    access_required: 'Sua sessão expirou. Entre no Private novamente.',
    not_allowed: 'O Private não autorizou a leitura. Confira a conta conectada.',
    changed: 'A lista de tópicos mudou durante a consulta. Confira novamente.',
    incomplete: 'A lista excede o limite de conferência.',
  };
  return messages[state] ?? messages.unavailable;
}

function destinationLine(label, target, letter) {
  const line = node('li', label + ' · ');
  line.append(target.state === 'found' ?
    providerLink(target.topic.title, 'https://t.me/c/' + target.channelId + '/' + target.topic.id) :
    document.createTextNode(destinationMessage(target.state, letter)));
  return line;
}

get('check-destinations').addEventListener('click', async () => {
  if (!preview || destinationRead || telegramWait()) return;
  const request = new AbortController();
  destinationRead = request;
  const button = get('check-destinations');
  const feedback = get('destination-status');
  const results = get('destinations');
  button.disabled = true;
  results.hidden = true;
  feedback.textContent = 'Conferindo os tópicos de destino…';
  const { letter } = preview;
  if (!letter) {
    feedback.textContent = 'Use um título com inicial de A a Z ou com um número para identificar o tópico.';
    button.disabled = false;
    destinationRead = undefined;
    return;
  }
  publication.clear();
  clearRebuild();
  const lookup = scope => checkForum(letter, scope, request.signal).catch(() => ({ state: 'unavailable' }));
  try {
    const local = await lookup(undefined);
    if (request.signal.aborted) return;
    if (local.state === 'rate_limited') {
      results.replaceChildren(destinationLine('No mesmo grupo', local, letter),
        destinationLine('No backup', { state: 'not_checked' }, letter));
      results.hidden = false;
      get('pilot-note').hidden = true;
      get('sum-destinations').textContent = 'Consulta pausada · Backup não conferido';
      feedback.textContent = telegramWaitMessage();
      return;
    }
    if (local.topic && ['found', 'closed'].includes(local.state) && local.replacement?.state === 'found') {
      startRebuild(local, letter, { group: group(), preview });
      results.replaceChildren(destinationLine('Tópico atual (origem)', { ...local, state: 'found' }, letter),
        destinationLine('Destino da reconstrução', { ...local.replacement, channelId: local.channelId }, letter));
      results.hidden = false;
      get('pilot-note').hidden = true;
      get('sum-destinations').textContent = local.replacement.topic.title;
      feedback.textContent = 'A RHEA está preparando a letra e conferindo o backup.';
      return;
    }
    if (['closed', 'ambiguous'].includes(local.replacement?.state)) {
      feedback.textContent = local.replacement.state === 'closed' ? 'O tópico de reconstrução está fechado.' :
        'Há mais de um tópico de reconstrução com a mesma letra.';
      return;
    }
    if (local.state === 'found' && local.replacement?.state === 'missing') {
      // A letter that already has content cannot receive a direct copy: it needs the empty [NEW] topic.
      const filled = await topicHasContent(local.channelId, local.topic, request.signal).catch(() => undefined);
      if (request.signal.aborted) return;
      if (filled?.state === 'rate_limited' || filled === undefined) {
        results.replaceChildren(destinationLine('Tópico atual (origem)', local, letter));
        results.hidden = false;
        get('pilot-note').hidden = true;
        get('sum-destinations').textContent = 'Conteúdo do tópico atual não conferido';
        feedback.textContent = filled?.state === 'rate_limited' ? telegramWaitMessage() :
          'Não foi possível confirmar se o tópico atual está vazio. Confira novamente.';
        return;
      }
      if (filled) {
        results.replaceChildren(destinationLine('Tópico atual do grupo titular', local, letter));
        results.hidden = false;
        get('pilot-note').hidden = true;
        get('sum-destinations').textContent = 'Falta o tópico ' + letterTopicTitle(letter, true);
        feedback.textContent = 'O tópico ' + letterTopicTitle(letter) + ' do grupo titular já tem publicações. Para acrescentar esta obra, ' +
          'crie no titular um tópico vazio chamado "' + letterTopicTitle(letter, true) + '" e toque em Conferir destinos de novo.';
        return;
      }
    }
    const backup = await lookup('backup');
    if (request.signal.aborted) return;
    results.replaceChildren(destinationLine('No mesmo grupo', local, letter), destinationLine('No backup', backup, letter));
    results.hidden = false;
    get('pilot-note').hidden = false;
    if (backup.state === 'rate_limited') {
      get('pilot-note').hidden = true;
      get('sum-destinations').textContent = 'Mesmo grupo: ' + (local.topic?.title ?? 'não confirmado') + ' · Backup: consulta pausada';
      feedback.textContent = telegramWaitMessage();
      return;
    }
    const found = Number(local.state === 'found') + Number(backup.state === 'found');
    const word = target => target.state === 'found' ? 'encontrado' : target.state === 'closed' ? 'fechado' :
      target.state === 'ambiguous' ? 'ambíguo' : target.state === 'missing' ? 'ausente' : 'indisponível';
    get('sum-destinations').textContent = 'Mesmo grupo: ' + word(local) + ' · Backup: ' + word(backup);
    feedback.textContent = found === 2 ? '2 de 2 destinos encontrados.' :
      found + ' de 2 destinos encontrados. Veja o que falta abaixo.';
    if (found === 2) {
      const choice = group();
      const blocker = unorderedIntake ? 'Para origens misturadas, use a reconstrução em um tópico [NEW] para conferir os vínculos.' :
        !source.complete ? (intakeFailure || 'A prévia ainda está sendo preparada.') :
        preview.sorted.length > mirrorLimit ? 'O piloto permite até ' + mirrorLimit + ' arquivos por obra.' :
        choice.posts.some(post => post.protected) ? 'O Telegram protege um ou mais arquivos contra cópia.' :
        choice.duplicate || choice.missingEpisode || choice.albumReview || preview.countMismatch || preview.editionReview ?
          'Confira a edição, os episódios e os álbuns antes de publicar.' : '';
      if (blocker) feedback.textContent += ' ' + blocker;
      else {
        publication.prepare({
          sourceTopicId: source.topicId, localTopicId: local.topic.id, backupTopicId: backup.topic.id,
          letter, ids: preview.sorted.map(post => post.id),
        });
        setStep('review');
      }
    }
  } finally {
    if (destinationRead === request) {
      destinationRead = undefined;
      updateDestinationButton();
    }
  }
});

function candidateChoices(items) {
  return items.map(candidate => {
    const card = document.createElement('article');
    const description = [animeFormats[candidate.format], candidate.year, candidate.episodes && candidate.episodes + ' episódios',
      ...candidate.studios, ...candidate.genres].filter(Boolean).join(' · ');
    const choose = Object.assign(node('button', 'Confirmar obra'), { type: 'button', className: 'editorial-action' });
    choose.setAttribute('aria-pressed', 'false');
    choose.addEventListener('click', () => {
      for (const button of get('candidates').querySelectorAll('button')) button.setAttribute('aria-pressed', 'false');
      choose.setAttribute('aria-pressed', 'true');
      show(candidate);
    });
    card.append(node('h3', candidate.titles[0]), node('p', description), choose);
    return card;
  });
}

root.querySelector('#forum-organize').addEventListener('click', () => {
  root.querySelector('#anime-enrichment').open = true;
  load(forumEnrichmentSnapshot());
  if (get('letter-plans').hidden) (group() ? title : get('source')).focus();
  else get('letter-title').focus();
});

root.addEventListener('rhea:recorded-audit-details', ({ detail }) => {
  const intake = forumEnrichmentSnapshot();
  if (!intake) return;
  const { letter, topic } = detail;
  const { current, replacement } = letterRebuildTopics(letter, intake.topics, intake.topicId);
  if (replacement.topic?.id !== topic.id) return;
  load(intake);
  startRebuild({ channelId: intake.channelId, ...current, replacement }, letter, undefined, true);
  get('rebuild-title').focus();
});

get('use-title').addEventListener('click', () => {
  if (!group() || !title.value.trim() || !title.reportValidity()) return;
  clearChoice();
  show({ titles: [title.value.trim()], studios: [], genres: [] }, true);
});
get('manual-open').addEventListener('click', () => {
  const form = get('manual');
  form.hidden = !form.hidden;
  get('manual-open').setAttribute('aria-expanded', String(!form.hidden));
  if (!form.hidden) form.elements.link.focus();
});
function clearCapture() {
  captureVersion++;
  const canvas = get('capture-preview');
  canvas.hidden = true;
  canvas.width = canvas.height = 0;
  get('capture-status').textContent = 'A imagem fica neste aparelho para você consultar enquanto preenche os campos.';
}

let captureVersion = 0;
const captureTypes = ['image/png', 'image/jpeg', 'image/webp'];

async function showCapture(file) {
  clearCapture();
  if (!file) return;
  const version = captureVersion;
  const feedback = get('capture-status');
  if (!captureTypes.includes(file.type) || file.size > 8 * 1024 ** 2) {
    feedback.textContent = 'Use uma imagem PNG, JPEG ou WebP de até 8 MiB.';
    return;
  }
  let image;
  try {
    image = await createImageBitmap(file);
    if (version !== captureVersion) return;
    const canvas = get('capture-preview');
    const scale = Math.min(1, 950 / image.width, 1800 / image.height);
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    canvas.hidden = false;
    feedback.textContent = 'Consulte a captura abaixo e preencha os campos que você quer usar na prévia.';
  } catch {
    if (version === captureVersion) feedback.textContent = 'Não foi possível abrir essa imagem neste navegador.';
  } finally {
    image?.close();
  }
}

get('capture').addEventListener('change', event => void showCapture(event.currentTarget.files[0]));
const pasteArea = get('paste-area');
pasteArea.addEventListener('input', () => { pasteArea.value = ''; });
pasteArea.addEventListener('paste', event => {
  event.preventDefault();
  const files = [...(event.clipboardData?.files ?? [])];
  const file = files.find(item => captureTypes.includes(item.type)) ?? files[0];
  if (file) {
    get('capture').value = '';
    void showCapture(file);
  } else {
    get('capture-status').textContent = 'Copie uma imagem e cole nesta área.';
  }
});

get('paste-image').addEventListener('click', async () => {
  const version = captureVersion;
  try {
    const items = await navigator.clipboard.read();
    if (version !== captureVersion) return;
    for (const item of items) {
      const type = captureTypes.find(value => item.types.includes(value));
      if (!type) continue;
      const file = await item.getType(type);
      if (version !== captureVersion) return;
      get('capture').value = '';
      await showCapture(file);
      return;
    }
    get('capture-status').textContent = 'Copie uma imagem e cole nesta área.';
  } catch {
    if (version !== captureVersion) return;
    get('capture-status').textContent = 'Toque e segure na área de colagem e selecione Colar, ou use Ctrl+V.';
  }
  pasteArea.focus();
});

get('fetch-link').addEventListener('click', () => {
  const value = get('manual').elements.link.value;
  const id = aniListIdFromLink(value);
  if (!id) {
    get('manual-status').textContent = 'Cole o link da ficha da obra no AniList, no formato anilist.co/anime/ID.';
    return;
  }
  if ((retryAt.get('anilist') ?? 0) > Date.now()) {
    get('manual-status').textContent = 'Aguarde o limite temporário do AniList. O preenchimento manual já está disponível.';
    return;
  }
  get('manual-status').textContent = '';
  void runLookup('anilist', 'https://anilist.co/anime/' + id);
});
get('manual').addEventListener('submit', event => {
  event.preventDefault();
  if (!group() || !title.reportValidity()) return;
  const fields = Object.fromEntries(new FormData(event.currentTarget));
  const candidate = manualAnimeMetadata({ ...fields, title: title.value });
  if (!candidate) {
    get('manual-status').textContent = 'Confira os campos. O link deve apontar para a ficha da obra no AniList.';
    return;
  }
  get('manual-status').textContent = '';
  get('manual').hidden = true;
  get('capture').value = '';
  clearCapture();
  get('manual-open').setAttribute('aria-expanded', 'false');
  clearChoice();
  show(candidate);
});
select.addEventListener('change', selectGroup);
title.addEventListener('input', clearChoice);
get('provider').addEventListener('change', event => {
  // A change of source keeps an open letter review; it only resets the lookup by work.
  if (!rebuildSelection) clearChoice();
  saveAnimeProvider(event.target.value);
});
get('provider').value = animeProviderPreference();
get('manual').elements.link.addEventListener('input', clearChoice);

get('form').addEventListener('submit', event => {
  event.preventDefault();
  void runLookup(currentProvider(), title.value);
});

async function runLookup(provider, query) {
  if (!source || !group() || active || (retryAt.get(provider) ?? 0) > Date.now()) return;
  clearChoice();
  const request = new AbortController();
  active = request;
  get('search').disabled = true;
  get('fetch-link').disabled = true;
  status.textContent = 'Consultando o ' + animeProviders[provider] + '…';
  try {
    const result = await lookupAnime(root.dataset.animeMetadataEndpoint, query, request.signal, provider);
    if (request.signal.aborted) return;
    if (result.state !== 'candidates') {
      status.textContent = lookupMessage(result, provider);
      const site = get('provider-search');
      const id = provider === 'anilist' ? aniListIdFromLink(query) : undefined;
      site.href = provider === 'mal' ? 'https://myanimelist.net/anime.php' :
        id ? 'https://anilist.co/anime/' + id : 'https://anilist.co/search/anime';
      site.textContent = id ? 'Abrir a ficha no AniList' : 'Pesquisar no site do ' + animeProviders[provider];
      site.hidden = !providerFallback.has(result.state);
      if (result.state === 'rate_limited' && result.retryAfter) {
        retryAt.set(provider, Date.now() + result.retryAfter * 1000);
        updateSearchButton();
      }
      else if (retryableLookup.has(result.state)) get('search').textContent = 'Tentar novamente';
      return;
    }
    get('candidates').replaceChildren(...candidateChoices(result.candidates));
    if (result.candidates.length) setStep('confirm');
    status.textContent = result.candidates.length ? 'Escolha o resultado que corresponde à edição dos seus arquivos.' :
      'Nenhuma obra encontrada. Tente um título alternativo ou use o título sem metadados.';
  } catch {
    if (!request.signal.aborted) {
      status.textContent = lookupMessage({ state: 'network' });
      get('search').textContent = 'Tentar novamente';
    }
  } finally {
    if (active === request) {
      active = undefined;
      get('fetch-link').disabled = false;
      if (!cooldown) get('search').disabled = false;
    }
  }
}

const reset = () => {
  load(undefined);
  stopCooldown();
};

// Reading earlier pages refreshes the inventory without discarding the chosen work or title. An open letter
// keeps its verified pages while Requests is still being read.
function refreshSource(snapshot) {
  if (rebuildSelection) {
    const result = recognizeSource(snapshot);
    const key = select.value;
    refreshRebuildSource(snapshot, result);
    select.replaceChildren(...groups.map(item => Object.assign(node('option', item.title +
      (item.season !== undefined ? ' · Temporada ' + item.season : ' · Temporada a conferir')), { value: item.key })));
    if ([...select.options].some(option => option.value === key)) select.value = key;
    describeSource(snapshot);
    // Refresh the letter cards from the index already read; never read the topic list again for this.
    if (discoveredIndex) void discoverLetters(false, discoveredIndex);
    return;
  }
  const keep = { key: select.value, title: title.value };
  load(snapshot, discoveredIndex);
  if ([...select.options].some(option => option.value === keep.key)) {
    select.value = keep.key;
    selectGroup();
    title.value = keep.title;
  }
}

root.addEventListener('rhea:telegram-hide', reset);
root.addEventListener('rhea:forum-clear', reset);
root.addEventListener('rhea:forum-inventory-change', () => {
  if (!source) return;
  const snapshot = forumEnrichmentSnapshot();
  if (snapshot && snapshot.topicId === source.topicId && snapshot.channelId === source.channelId) refreshSource(snapshot);
  else reset();
});
let shown = root.dataset.telegramAutoload === 'true';
root.addEventListener('rhea:telegram-show', () => { shown = true; publication.restore(); });
root.addEventListener('rhea:telegram-hide', () => {
  shown = false;
  publication.stopActivity();
});
window.addEventListener('pagehide', () => {
  publication.stopActivity();
  reset();
});
window.addEventListener('pageshow', event => { if (event.persisted && shown) publication.restore(); });
reset();
if (shown) publication.restore();


// ── Letter metadata and Markdown names ─────────────────────────────────────────────────────────────────────────
// Opening a letter also imports the provider metadata of every work in it (current letter and Requests) and
// Prepares metadata and Markdown names for the destination publications.
const malCacheKey = query => 'rhea:anime:mal:v2:' + query.normalize('NFC').toLowerCase();

function cachedCandidates(provider, query) {
  const memory = metadataCache.get(provider + ':' + query);
  if (memory || provider !== 'mal') return memory;
  try {
    const item = JSON.parse(localStorage.getItem(malCacheKey(query)));
    if (item?.expires > Date.now() && item.candidate?.provider === 'mal') return [item.candidate];
  } catch { /* Browser storage can be disabled; the lookup still works. */ }
}

function rememberCandidate(provider, query, candidate) {
  metadataCache.set(provider + ':' + query, [candidate]);
  if (provider !== 'mal') return;
  try {
    localStorage.setItem(malCacheKey(query), JSON.stringify({ expires: Date.now() + 7 * 24 * 3600_000, candidate }));
  } catch { /* A full store does not stop the import. */ }
}

const workLabel = group => (group.referenceSeries ?? group.title) +
  (group.film ? ' · Filme' : group.edition ? ' · ' + group.edition : group.season ? ' · Temporada ' + group.season : '') +
  (group.release ? ' · ' + group.release : '');
const fichaLine = candidate => [candidate.titles?.[0], animeFormats[candidate.format], candidate.year,
  candidate.episodes && candidate.episodes + ' episódios'].filter(Boolean).join(' · ');

// Why the first unnamed file did not match the Markdown, in words the operator can act on.
function referenceReasonText(post) {
  return {
    ambiguous: 'o nome aparece mais de uma vez no Markdown',
    truncated: 'o nome do arquivo está cortado e serve para mais de uma linha do Markdown',
    tag: 'só o código final bateu, o resto do nome é diferente',
    unmatched: 'o nome não consta no Markdown carregado (atualize o Markdown no Drive se ele foi alterado)',
  }[post.referenceReason] ?? 'sem correspondência';
}

function reviewEpisodes(plan, run) {
  return episodeCoverage(plan.groups, { reference: source.reference, candidateFor: group =>
    run.infoanime?.get(group.key)?.state === 'conflict' ? undefined : run.result?.imported.get(group.key) });
}

function renderLetterWorks(plan, run) {
  const list = get('rebuild-work-list');
  get('work-filters').hidden = Boolean(run.preserved);
  const unresolved = new Map(run.result?.unresolved.map(item => [item.group.key, item.reason]) ?? []);
  const episodes = new Map(reviewEpisodes(plan, run).map(season => [season.group, season]));
  list.replaceChildren(...plan.groups.map(group => {
    const row = document.createElement('li');
    const names = group.posts.flatMap(post => post.referenceName ? [post.referenceName] : []);
    const candidate = run.result?.imported.get(group.key) ?? run.partial?.get(group.key);
    row.append(node('strong', workLabel(group)), node('p', [
      group.header && group.posts.length ? 'abertura antes dos arquivos' : '',
      !run.preserved && group.posts.length && !group.header && !plan.groups.some(item => item.header && item.title === group.title &&
        item.season === group.season && item.edition === group.edition) ?
        validMalCover(candidate?.cover) ? 'capa do MyAnimeList' : 'sem imagem vinculada' : '',
      group.posts.length ? group.posts.length + (group.posts.length === 1 ? ' arquivo' : ' arquivos') : 'capa',
      group.origin === 'current' ? rebuildSelection?.current?.title : source.title,
    ].filter(Boolean).join(' · ')));
    const season = episodes.get(group);
    if (season) appendEpisodeAudit(row, season, { origin: true, complete: plan.checks?.incomplete === false && plan.checks?.unclassified === 0 && !plan.heldAlbums?.length && !plan.heldHeaders?.length && !plan.heldReplies?.length && !plan.unassignedPosts?.length, endpoint: root.dataset.animeMetadataEndpoint });
    if (names.length) {
      const details = node('details');
      details.append(node('summary', counted(names.length, 'nome do Markdown', 'nomes do Markdown')), reviewNameList(names));
      row.append(details);
    }
    const unnamed = group.posts.filter(post => post.referenceReason && post.referenceReason !== 'unmatched' && !post.referenceName);
    if (source.reference && unnamed.length) {
      row.append(node('small', 'Correspondências do Markdown a conferir'), reviewNameList(unnamed.map(post =>
        '#' + post.id + ' ' + post.filename + ' — ' + referenceReasonText(post))));
    }
    const line = node('p');
    const check = run.infoanime?.get(group.key);
    row.dataset.ficha = candidate && check?.state !== 'conflict' ? 'ok' : run.result ? 'open' : 'pending';
    if (candidate) {
      line.append(fichaLine(candidate) + (['subtitle', 'sequence'].includes(candidate.match) ? ' · por aproximação' : '') + ' · ');
      const link = catalogMetadataLink(candidate);
      if (link) line.append(providerLink(animeProviders[candidate.provider ?? 'mal'], link));
      if (check && infoAnimeNotes[check.state]) {
        line.append(' · ' + infoAnimeNotes[check.state](check));
        if (check.work?.id) line.append(' ', providerLink('InfoAnime', 'https://infoanime.com.br/dados?obra=' + check.work.id));
      }
      if (run.relations) {
        const labels = { prequel: 'prequel', sequel: 'sequel', side_story: 'história paralela', spin_off: 'spin-off',
          parent_story: 'obra principal', full_story: 'história completa', summary: 'resumo', other: 'relacionada' };
        const related = relatedWorks(group, run.result.imported, run.relations);
        if (related.length) {
          row.append(line, node('small', 'Relações do MyAnimeList'), reviewNameList(related.map(item =>
            item.title + ' · ' + (labels[item.type] ?? 'relacionada'))));
          return row;
        }
      }
    } else {
      const reason = unresolved.get(group.key);
      line.textContent = run.preserved ? '' : !run.result ? 'Ficha em consulta…' : reason === 'ambiguous' ? 'Ficha a conferir: mais de uma possível' :
        reason === 'not_found' ? 'Sem ficha encontrada' : reason === 'title' ? 'Sem título pesquisável' :
          run.result.fatal ? 'Ficha pendente' : 'Ficha pendente: a fonte não respondeu';
      const outcome = { not_found: 'InfoAnime não encontrou uma ficha vinculada.', conflict: 'InfoAnime encontrou mais de uma ficha possível.',
        unavailable: 'A conferência pelo InfoAnime ficou pendente.' }[check?.state];
      if (outcome) {
        row.append(line, node('p', outcome));
        return row;
      }
    }
    if (line.textContent) row.append(line);
    return row;
  }));
  get('rebuild-works').hidden = !plan.groups.length;
  filterWorks(get);
}

async function importLetterMetadata(plan) {
  const selection = rebuildSelection;
  const key = JSON.stringify([selection.letter, plan.groups.map(group => group.key)]);
  if (letterMetadata?.key === key) return renderLetterWorks(plan, letterMetadata);
  letterMetadata?.controller.abort();
  const controller = new AbortController();
  const run = letterMetadata = { key, controller, partial: new Map(), works: plan.groups.length };
  get('metadata-meter').hidden = true;
  renderWriteActions();
  // The authorization waits for this promise, so the covers get the entries found for their works.
  run.settled = (async () => {
  const provider = 'mal';
  get('metadata-panel').hidden = false;
  say('rebuild-metadata', animeProviders[provider]);
  say('metadata-progress', 'Iniciando a consulta das fichas…');
  renderLetterWorks(plan, run);
  // The lookup checks the current server credential. A failed or stale health probe must not gate the import.
  const sleep = ms => new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  const result = await importMetadata(plan.groups, {
    signal: controller.signal, sleep,
    lookup: query => lookupAnime(root.dataset.animeMetadataEndpoint, query, controller.signal, provider).catch(() => ({ state: 'network' })),
    cached: query => selection.auditTopic ? undefined : cachedCandidates(provider, query),
    remember: (query, candidate) => rememberCandidate(provider, query, candidate),
    onProgress: ({ index, total, imported }) => {
      sheetStep(run, index + 1, total);
      say('metadata-progress', 'MyAnimeList · consultando ' + (index + 1) + ' de ' + total + ' obras. ' +
        counted(imported, 'ficha encontrada', 'fichas encontradas') + '.');
    },
  });
  if (controller.signal.aborted || letterMetadata !== run || rebuildSelection !== selection) return;
  run.result = result;
  const summary = () => {
    const review = run.result.unresolved.length;
    const asked = run.infoanime?.size ?? 0;
    const recovered = [...(run.infoanime?.values() ?? [])].filter(item => item.state === 'filled').length;
    const providerLabel = result.fatal ? lookupMessage(result.fatal, provider) + ' ' : animeProviders[provider] + ': ';
    return [
      providerLabel + run.result.imported.size + '/' + plan.groups.length + ' obras com ficha.',
      asked && 'InfoAnime conferiu ' + counted(asked, 'obra', 'obras') + ' e recuperou ' +
        counted(recovered, 'ficha', 'fichas') + '.',
      review && counted(review, 'obra sem ficha automática', 'obras sem ficha automática') + '.',
    ].filter(Boolean).join(' ');
  };
  say('rebuild-metadata', summary());
  say('metadata-progress', '');
  renderLetterWorks(plan, run);
  if (result.fatal && provider === 'mal') return;
  // Second source, only where MyAnimeList left something open (no entry, missing fields, an unread fansub, the same
  // work in several fansubs): InfoAnime confirms the entry and the fansub and names the entry the search missed.
  const api = (query, params) => fetch(apiPath('infoanime?') + new URLSearchParams({ op: query, ...params }), {
    credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal: controller.signal }).then(response => response.json());
  const checked = await crossCheck(plan.groups, result.imported, {
    signal: controller.signal, sleep,
    search: title => api('search', { title }),
    work: id => api('work', { id: String(id) }),
    lookupById: malId => lookupAnime(root.dataset.animeMetadataEndpoint, { malId }, controller.signal, 'mal'),
    reference: source.reference,
    onProgress: ({ index, total }) => {
      sheetStep(run, index + 1, total);
      say('metadata-progress', 'InfoAnime · conferindo ' + (index + 1) + ' de ' + total + ' obras…');
    },
  }).catch(() => undefined);
  if (controller.signal.aborted || letterMetadata !== run || rebuildSelection !== selection) return;
  if (checked) {
    run.infoanime = checked.results;
    for (const [key, item] of checked.results) {
      if (!item.candidate) continue;
      result.imported.set(key, item.candidate);
      result.unresolved = result.unresolved.filter(entry => entry.group.key !== key);
    }
  }
  say('rebuild-metadata', summary());
  const relationResult = await importRelations(result.imported, {
    signal: controller.signal, sleep,
    lookup: id => lookupAnime(root.dataset.animeMetadataEndpoint, { malId: id }, controller.signal, 'mal'),
    onProgress: ({ index, total }) => {
      sheetStep(run, index + 1, total);
      say('metadata-progress', 'Relações do MyAnimeList · consultando ' + (index + 1) + ' de ' + total + ' obras…');
    },
  });
  if (controller.signal.aborted || letterMetadata !== run || rebuildSelection !== selection) return;
  run.relations = relationResult.relations;
  say('rebuild-metadata', summary());
  say('metadata-progress', [
    checked ? '' : 'InfoAnime indisponível.',
    relationResult.incomplete ? 'Relações pendentes para ' + counted(relationResult.incomplete, 'obra', 'obras') + '.' : '',
  ].filter(Boolean).join(' '));
  renderLetterWorks(plan, run);
  })().finally(() => {
    run.done = true;
    if (letterMetadata === run) {
      const meter = get('metadata-meter');
      meter.hidden = !run.works;
      meter.max = run.works || 1;
      meter.value = run.result?.imported.size ?? 0;
    }
    if (letterMetadata === run && rebuildSelection === selection && rebuildInventory) renderRebuildPlan(rebuildInventory);
    renderWriteActions();
  });
  return run.settled;
}

// ── Write buttons ─────────────────────────────────────────────────────────────────────────────────────────────────
// Authorization publishes the reviewed copies with the planned captions and covers.
// A combined reconstruction needs imported entries. Reordering the existing topic preserves its captions.
// 'waiting' = still checking or importing, 'blocked' = it cannot continue until the operator fixes something.
function sheetGate() {
  const run = letterMetadata;
  if (!rebuildSelection) return { state: 'waiting', message: '' };
  if (rebuildSelection.localOnly) return { state: 'ready', message: '' };
  if (!run) return { state: 'waiting', message: 'Aguardando a verificação do MyAnimeList antes de liberar a escrita…' };
  if (!run.done) return { state: 'waiting', message: 'Autorizar escrita fica disponível ao fim da importação das fichas do MyAnimeList.' };
  const result = run.result;
  if (!result) return { state: 'blocked', message: 'A importação das fichas foi interrompida. Toque em Refazer escrita para consultar de novo.' };
  if (result.fatal) return { state: 'blocked', message: lookupMessage(result.fatal, 'mal') +
    ' A escrita só é liberada com as fichas importadas, para não copiar apenas o seu trabalho. Corrija a configuração e toque em Refazer escrita.' };
  if (!result.imported.size) return { state: 'blocked', message: 'Nenhuma obra desta letra recebeu ficha do MyAnimeList, então a escrita não foi liberada. ' +
    'Confira os títulos da lista acima e toque em Refazer escrita.' };
  const open = result.unresolved.length;
  return { state: 'ready', message: open ? open + (open === 1 ? ' obra segue sem ficha' : ' obras seguem sem ficha') +
    ' (marcadas na lista); as demais recebem a ficha e todas recebem os nomes do Markdown.' : '' };
}

function renderWriteActions() {
  const { state, detail } = writeState;
  const actions = get('write-actions');
  const authorize = get('write-authorize');
  const redo = get('write-redo');
  const telegram = get('write-telegram');
  const hint = get('write-hint');
  const alert = get('write-alert');
  const gate = sheetGate();
  get('cleanup-after-copy').hidden = state !== 'done' || !detail.cleanup;
  actions.hidden = !rebuildSelection || state === 'idle';
  telegram.hidden = state !== 'done' || !detail.topicId || detail.topicId !== rebuildSelection?.target?.id;
  if (!telegram.hidden) telegram.href = privateMessageLink(rebuildSelection.channelId, detail.topicId);
  else telegram.removeAttribute('href');
  authorize.hidden = !telegram.hidden;
  authorize.disabled = state !== 'ready' || gate.state !== 'ready';
  redo.disabled = ['checking', 'waiting', 'writing', 'activity'].includes(state);
  redo.textContent = state === 'occupied' ? 'Diagnosticar e procurar operação' : 'Refazer escrita';
  const message = detail.message || (!telegram.hidden ? 'Escrita concluída e conferida.' :
    state === 'ready' ? [gate.message, detail.notice].filter(Boolean).join(' ') : '');
  hint.hidden = actions.hidden || !(state === 'checking' || state === 'activity' || message);
  hint.dataset.tone = (detail.message && state !== 'waiting') || (gate.state === 'blocked' && state === 'ready') ? 'blocked' : 'info';
  hint.textContent = state === 'checking' ? detail.previewMessage ?? 'Conferindo os tópicos selecionados…' :
    state === 'activity' ? 'Confira a operação pendente no painel Reconstrução no Telegram.' : message;
  alert.hidden = state !== 'occupied';
  if (state === 'occupied') {
    const topics = detail.topics ?? [];
    alert.textContent = (topics.length > 1 ? 'Os tópicos ' + topics.join(' e ') + ' já têm arquivos.' :
      'O tópico ' + (topics[0] ?? 'de destino') + ' já tem arquivos.') +
      (detail.archiveAvailable ? ' A fila está livre. Você pode verificar e retomar a cópia arquivada no painel Reconstrução no Telegram.' :
        ' Use Diagnosticar e procurar operação para consultar novamente o registro do leitor.');
  }
  refreshOperation();
}
get('write-authorize').addEventListener('click', () => publication.authorize());
get('write-redo').addEventListener('click', () => {
  if (sheetGate().state === 'blocked' && rebuildInventory) {
    letterMetadata?.controller.abort();
    letterMetadata = undefined;
    renderRebuildPlan(rebuildInventory);
  }
  publication.redo();
});

const infoAnimeNotes = {
  confirmed: item => 'conferida no InfoAnime' + (item.fansub ? ' · ' + item.fansub : ''),
  same_entry: item => 'mesma ficha no InfoAnime' + (item.fansub ? ', sem ' + item.fansub + ' na lista de fansubs' : ''),
  conflict: item => 'InfoAnime aponta outra ficha' + (item.work?.title ? ' (' + item.work.title + ')' : '') + ' · conferir',
  filled: item => 'ficha indicada pelo InfoAnime' + (item.fansub ? ' · ' + item.fansub : ''),
  corrected: item => 'ficha corrigida pelo InfoAnime pelo fansub ' + item.fansub,
};

// A MyAnimeList state learned later, or a Client ID typed for this session, runs the letter import again.
for (const event of ['rhea:mal-state', 'rhea:mal-client-ready']) {
  root.addEventListener(event, () => {
    if (!rebuildSelection || !rebuildInventory || (letterMetadata?.result && !letterMetadata.result.fatal)) return;
    letterMetadata?.controller?.abort();
    letterMetadata = undefined;
    renderRebuildPlan(rebuildInventory);
  });
}

// One background scan serves both the letter cards and the write preview.
function resetIntake() {
  intakeReader?.abort();
  intakeReader = intakeFailure = intakePublications = undefined;
  intakeWait = 0;
  pause.cancel('intake');
  renderIntakeState();
}

function renderIntakeState() {
  say('letter-status', intakeFailure || '');
  say('rebuild-requests', intakeFailure || '');
  get('inventory-alert').hidden = !rebuildSelection || !intakeFailure;
  get('retry-inventory').hidden = !intakeFailure;
  const complete = source?.complete;
  const publications = complete ? source.posts.length : intakePublications ?? source?.posts.length ?? 0;
  const phase = complete ? 'Leitura concluída' : intakeFailure ? 'Leitura interrompida' :
    intakeWait ? 'Leitura em pausa' : 'Leitura em andamento';
  const count = counted(publications, 'publicação lida', 'publicações lidas');
  for (const [panel, status, timer] of [
    ['intake-progress', 'intake-progress-text', 'intake-timer'],
    ['review-intake-progress', 'review-requests-progress', 'review-requests-timer'],
  ]) {
    get(panel).hidden = !source;
    get(panel).querySelector('progress').hidden = Boolean(complete || intakeWait || intakeFailure);
    say(status, phase + ' · ' + (source?.title || 'Requests') + ' · ' + count);
    get(timer).hidden = !intakeWait;
    say(timer, intakeWait ? 'Retomada automática em ' + formatWait(intakeWait) : '');
  }
  refreshOperation();
}

async function completeIntake() {
  if (intakeReader || pause.waiting('intake') || !source || source.complete) return;
  const reader = new AbortController();
  intakeReader = reader;
  intakeFailure = undefined;
  renderIntakeState();
  const { topicId, channelId } = source;
  let restarted = false;
  let failed = 0;
  let page = 0;
  try {
    while (page < requestsPageLimit && !reader.signal.aborted) {
      const result = await inLane(() => reader.signal.aborted ? { state: 'changed' } :
        readSourcePage(topicId, channelId, { recoverCursor: !restarted }));
      if (reader.signal.aborted) return;
      if (result.state === 'ok') {
        intakePublications = result.publications;
        renderIntakeState();
        if (result.complete) return;
        restarted ||= result.restarted === true;
        failed = 0;
        page = result.restarted ? 1 : page + 1;
        continue;
      }
      if (result.state === 'rate_limited') {
        pause.record(result);
        if (pause.wait('intake', {
          render(left) { intakeWait = left; renderIntakeState(); },
          resume() { if (!reader.signal.aborted) void completeIntake(); },
        })) return;
      }
      if (['busy', 'unavailable', 'forum_changed'].includes(result.state) && failed < 2) {
        await new Promise(resolve => setTimeout(resolve, ++failed * 750));
        continue;
      }
      intakeFailure = 'Não foi possível preparar a prévia. ' + forumReadMessage(result.state);
      return;
    }
    if (!reader.signal.aborted) intakeFailure = 'O inventário passou do limite de publicações. Tente retomar para concluir.';
  } catch {
    if (!reader.signal.aborted) intakeFailure = 'Não foi possível preparar a prévia. Tente novamente.';
  } finally {
    if (intakeReader === reader) {
      intakeReader = undefined;
      renderIntakeState();
      if (intakeFailure && rebuildSelection) renderRebuildPlan(rebuildInventory);
    }
  }
}

for (const id of ['retry-inventory', 'retry-requests']) {
  get(id).addEventListener('click', () => void completeIntake());
}
