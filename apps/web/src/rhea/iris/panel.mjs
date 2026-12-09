import { Zip, ZipPassThrough, strToU8 } from 'fflate';
import { apiPath, host } from '../host.mjs';
import { maxBundleBytes, maxFileBytes, readBytes } from './limits.mjs';
import { galleryTitle, imageNameStem, needsImageName } from './naming.mjs';
import { maxHints, parseHints } from './shaft-match.mjs';
import { automaticName } from './auto-name.mjs';
import { forgetModel, loadModel, saveModel } from './model-store.mjs';
import { shaftHints, shaftMatcher, shaftStatus, shaftSuggestions, updateShaft } from './shaft-index.mjs';

const find = name => document.getElementById('iris-' + name);
const form = find('form');
const field = find('url');
const scanButton = find('scan');
const grid = find('grid');
const status = find('status');
const progress = find('progress');
const cancel = find('cancel');
const next = find('next');
const select = find('select');
const rights = find('rights');
const pack = find('pack');
const packStatus = find('pack-status');
const packCancel = find('pack-cancel');
const download = find('download');
const model = find('model');
const tags = find('tags');
const hintsField = find('hints');
const hintsState = find('hints-status');
const hintsSuggest = find('hints-suggest');
const analyze = find('analyze');
const analyzeStatus = find('analyze-status');
const modelStatus = find('model-status');
const modelForget = find('model-forget');
const shaftState = find('shaft-status');
const shaftUpdate = find('shaft-update');
const shaftProgress = find('shaft-progress');
const shaftCard = find('shaft-progress').closest('.iris-shaft');
let shaftJob = null;
const nameFields = new Map();
const previews = new Map();
const candidates = new Map();
let phase = '';
let storedModel = null;

let sourceUrl = '';
let collection = null;
let active = null;
let downloadUrl = '';
let lastScanAt = 0;
const selected = new Set();
const controls = new Map();
const eligible = () => collection?.items.filter(item => item.token) ?? [];

function clearDownload() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = '';
  download.hidden = true;
  download.removeAttribute('href');
  packStatus.textContent = '';
}

function updateSelection() {
  const count = selected.size;
  find('selection').textContent = count === 1 ? '1 selecionado' : count + ' selecionados';
  select.textContent = count && count === controls.size ? 'Limpar seleção' : 'Selecionar todas';
  select.disabled = Boolean(active) || !controls.size;
  pack.disabled = Boolean(active) || !count || !rights.checked;
  analyze.disabled = Boolean(active) || !eligible().some(item =>
    selected.has(item.token) && nameFields.has(item.token) && !galleryTitle(item));
}

function updateControls() {
  const busy = Boolean(active);
  field.disabled = scanButton.disabled = next.disabled = rights.disabled = busy;
  model.disabled = tags.disabled = hintsField.disabled = modelForget.disabled = busy;
  cancel.hidden = !busy || phase !== 'scan';
  packCancel.hidden = !busy || phase === 'scan';
  packCancel.textContent = phase === 'analyze' ? 'Cancelar análise' : 'Cancelar ZIP';
  for (const [token, row] of nameFields) {
    row.input.disabled = busy;
    row.apply.disabled = busy || !candidates.has(token);
  }
  for (const control of controls.values()) control.disabled = busy;
  updateSelection();
}

// A bare 502/503/504 (an HTML page from the platform, not the Íris JSON) is transient: reads are repeated once.
const transient = new Set([502, 503, 504]);

async function api(data, signal, attempt = 0) {
  const response = await fetch(apiPath('iris'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    cache: 'no-store', credentials: 'same-origin', signal,
  });
  if (response.ok && response.headers.get('Content-Type')?.includes(data.mode === 'file' ? 'image/' : 'application/json')) return response;
  const failure = await response.json().catch(() => null);
  if (!failure?.error && transient.has(response.status) && attempt < 1 && data.mode !== 'file') {
    await new Promise(resolve => setTimeout(resolve, 1500));
    signal?.throwIfAborted();
    return api(data, signal, attempt + 1);
  }
  const error = new Error(failure?.error || (response.ok ? 'A Íris recebeu uma resposta inesperada.'
    : transient.has(response.status)
      ? 'A hospedagem não respondeu a esta consulta (HTTP ' + response.status + '). Tente de novo em instantes ou use o endereço direto de uma página da galeria.'
      : 'O servidor da Íris não respondeu como esperado (HTTP ' + response.status + ').'));
  error.status = response.status;
  throw error;
}

// Gallery keys are long UUIDs: keep the start and the ending (size and extension).
const shortName = name => name.length > 30 ? name.slice(0, 10) + '…' + name.slice(-16) : name;

function showCollection(value) {
  collection = value;
  selected.clear();
  controls.clear();
  nameFields.clear();
  candidates.clear();
  for (const image of previews.values()) if (image.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
  previews.clear();
  analyzeStatus.textContent = '';
  rights.checked = false;
  grid.replaceChildren();
  for (const item of collection.items) {
    const card = document.createElement('li');
    const title = item.title || item.name;
    const image = document.createElement('img');
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.referrerPolicy = 'no-referrer';
    if (item.preview) image.src = item.preview;
    else image.hidden = true;
    if (item.token) previews.set(item.token, image);
    card.append(image);
    const label = document.createElement('label');
    label.className = 'iris-check';
    if (item.token) {
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.addEventListener('change', () => {
        if (check.checked) selected.add(item.token);
        else selected.delete(item.token);
        rights.checked = false;
        clearDownload();
        updateSelection();
      });
      controls.set(item.token, check);
      label.append(check);
    }
    const text = document.createElement('span');
    text.className = 'iris-file';
    text.textContent = shortName(title);
    if (text.textContent !== title) text.title = title;
    label.append(text);
    card.append(label);
    const origin = document.createElement('a');
    origin.className = 'meta';
    origin.href = item.page;
    origin.target = '_blank';
    origin.rel = 'noopener noreferrer';
    origin.textContent = item.credit ? 'Origem · ' + item.credit : 'Abrir origem';
    card.append(origin);
    if (item.token && needsImageName(item.name)) addNameReview(card, item);
    if (!item.token) {
      const note = document.createElement('p');
      note.className = 'meta muted';
      note.textContent = 'Acima do limite por arquivo.';
      card.append(note);
    }
    grid.append(card);
  }
  const heading = find('source');
  heading.textContent = collection.label;
  next.hidden = !collection.next;
  find('results').hidden = !collection.items.length && !collection.next;
  heading.focus();
}

async function scan(url, before) {
  clearDownload();
  const controller = new AbortController();
  active = controller;
  phase = 'scan';
  updateControls();
  status.textContent = 'Consultando a fonte…';
  try {
    const delay = lastScanAt + 1000 - Date.now();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    controller.signal.throwIfAborted();
    lastScanAt = Date.now();
    const response = await api({ mode: 'scan', url, before }, controller.signal);
    const value = await response.json();
    showCollection(value);
    const changed = galleryKey(sourceUrl) !== galleryKey(url);
    sourceUrl = url;
    if (changed && !before) loadHints();
    const count = value.items.length;
    status.textContent = count ? count + (count === 1 ? ' mídia encontrada.' : ' mídias encontradas.')
      : 'Nenhuma imagem ou GIF identificável neste lote.';
    if (value.next) status.textContent += ' Continue a busca para consultar outras páginas.';
    if (value.limited) status.textContent += ' A busca atingiu um limite de páginas, links ou imagens.';
    if (value.skipped) status.textContent += ' Algumas páginas vinculadas não puderam ser lidas.';
    if (!count && !value.next) field.focus();
  } catch (error) {
    status.textContent = controller.signal.aborted ? 'Busca cancelada.' : error.message;
  } finally {
    active = null;
    phase = '';
    updateControls();
    if (controller.signal.aborted) field.focus();
  }
}

function addNameReview(card, item) {
  const field = document.createElement('label');
  field.className = 'iris-name-review';
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 100;
  input.placeholder = 'Nome original';
  input.setAttribute('aria-label', 'Nome no ZIP para ' + item.name);
  const note = document.createElement('p');
  note.className = 'meta';
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'editorial-action';
  apply.textContent = 'Usar sugestão';
  apply.hidden = true;
  const caption = document.createElement('span');
  caption.textContent = 'Nome no ZIP';
  field.append(caption, input);
  card.append(field, note, apply);

  const row = { input, note, apply, accepted: null, edited: false };
  nameFields.set(item.token, row);
  input.addEventListener('input', () => { row.accepted = null; row.edited = true; clearDownload(); });
  apply.addEventListener('click', () => {
    const suggestion = candidates.get(item.token);
    if (!suggestion) return;
    row.accepted = suggestion;
    row.edited = false;
    input.value = suggestion.name;
    clearDownload();
  });

  const title = galleryTitle(item);
  if (title) showSuggestion(item.token, { name: title, kind: 'metadados da fonte' });
}

function showSuggestion(token, suggestion, message) {
  const { note, apply } = nameFields.get(token);
  if (suggestion) candidates.set(token, suggestion);
  else candidates.delete(token);
  const likeness = suggestion?.score ? ' · ' + Math.round(suggestion.score * 100) + '% de semelhança' : '';
  note.textContent = !suggestion ? message : suggestion.tentative
    ? 'Provável: ' + suggestion.name + likeness + '. Confira a imagem e toque em Usar se estiver certo.'
    : suggestion.name + ' · ' + suggestion.kind + likeness;
  note.dataset.state = !suggestion ? 'none' : suggestion.tentative ? 'tentative' : 'found';
  apply.hidden = !suggestion;
}

const modelFiles = () => model.files.length && tags.files.length
  ? { model: model.files[0], tags: tags.files[0] } : storedModel;

// Online lookups, spaced out; a pause request stops them for the rest of the operation.
// The browser makes the thumbnail: the indexes refuse the 7–24 MB originals that galleries serve.
async function thumbnail(blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    return await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.86));
  } catch { return null; }
}

function showPreview(token, blob) {
  const image = previews.get(token);
  if (!image || !blob) return;
  if (image.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
  image.src = URL.createObjectURL(blob);
  image.hidden = false;
}

// Spaced out lookups; a pause request stops them for the rest of the operation.
// run.reasons keeps, per image, why nothing was found.
function onlineSession(signal) {
  let last = 0;
  let paused = false;
  const reasons = new Map();
  async function run(item, blob) {
    if (!item.token) return null;
    if (paused) { reasons.set(item.token, 'Busca online em pausa: a fonte pediu um intervalo.'); return null; }
    const thumb = blob && await thumbnail(blob);
    showPreview(item.token, thumb);
    const wait = last + 2500 - Date.now();
    if (wait > 0) await pause(wait, signal);
    last = Date.now();
    try {
      const response = thumb
        ? await fetch(apiPath('iris'), { method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'X-Iris-Token': item.token },
          body: thumb, cache: 'no-store', credentials: 'same-origin', signal })
        : await api({ mode: 'identify', token: item.token }, signal);
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        throw Object.assign(new Error(failure?.error || 'HTTP ' + response.status), { status: response.status });
      }
      const result = await response.json();
      if (!result.match) reasons.set(item.token, 'Sem correspondência online (' + (result.notes ?? []).join('; ') + ').');
      return result.match ?? null;
    } catch (error) {
      signal.throwIfAborted();
      if (error.status === 429) paused = true;
      reasons.set(item.token, 'A busca online falhou: ' + error.message);
      return null;
    }
  }
  run.reasons = reasons;
  return run;
}

// The Shaft matcher, loaded once per operation and only if an image gets that far.
function shaftSession() {
  let pending;
  const hints = parseHints(hintsField.value);
  return () => pending ??= resolveHints(hints).then(shaftMatcher).catch(() => null);
}

// Other names of each typed name (Danbooru tag and wiki names, often the Japanese ones Pixiv uses), asked once per
// name and kept in this browser for 30 days. Without them, "Marcille" misses images tagged only "マルシル".
const namesKey = host.storage + '-iris-other-names';
const namesTtl = 30 * 24 * 3600_000;
const lookups = new Map();
let namesCache = {};
try { namesCache = JSON.parse(localStorage.getItem(namesKey) || '{}') ?? {}; } catch { /* Start empty. */ }

function knownNames(hint) {
  const saved = namesCache[hint.toLowerCase()];
  return saved && Date.now() - saved.at < namesTtl ? saved.matches : null;
}

function otherNamesFor(hint) {
  const id = hint.toLowerCase();
  const saved = knownNames(hint);
  if (saved) return Promise.resolve(saved);
  if (!lookups.has(id)) {
    lookups.set(id, api({ mode: 'names', term: hint }).then(response => response.json()).then(({ matches }) => {
      const list = Array.isArray(matches) ? matches : [];
      namesCache[id] = { at: Date.now(), matches: list };
      try { localStorage.setItem(namesKey, JSON.stringify(namesCache)); } catch { /* Kept for this visit only. */ }
      return list;
    }).catch(error => { lookups.delete(id); throw error; }));
  }
  return lookups.get(id);
}

// A hint becomes { hint, aliases, kind, name }: the top Danbooru match decides whether it is a character or a work,
// and only matches of that kind lend their names.
function expandedHint(hint, matches) {
  if (!matches) return { hint, lookup: 'pending', online: [] };
  const kind = matches[0]?.kind ?? 'name';
  const same = matches.filter(match => match.kind === kind);
  return { hint, aliases: same.flatMap(match => match.aliases ?? []), kind: kind === 'work' ? 'work' : 'name',
    name: same[0]?.name ?? '', online: same, lookup: 'done' };
}

const resolveHints = hints => Promise.all(hints.map(hint => otherNamesFor(hint)
  .then(matches => expandedHint(hint, matches))
  .catch(error => ({ ...expandedHint(hint, []), lookup: 'failed', error: error.message }))));

const count = (value, one, many) => value.toLocaleString('pt-BR') + ' ' + (value === 1 ? one : many);

// What each typed name finds in the Shaft, shown while typing so a misspelt name is caught before the analysis.
// The local count comes first; the other names, asked online, refine it a moment later.
// Typed names are kept per gallery, so returning to a portfolio brings its characters back.
const hintsKey = () => host.storage + '-iris-hints' + (sourceUrl ? ':' + galleryKey(sourceUrl) : '');
const galleryKey = url => { try { const page = new URL(url); return page.hostname.replace(/^www\./, '') + page.pathname.replace(/\/$/, ''); } catch { return url; } };
let hintsTimer = 0;

function hintLine({ hint, name, kind, count: found }, expanded) {
  const line = document.createElement('li');
  line.dataset.state = found ? 'found' : 'none';
  const known = expanded?.online?.[0];
  const what = kind === 'work' ? 'obra' : 'personagem';
  if (found) {
    line.textContent = hint + ': ' + count(found, 'ilustração', 'ilustrações') + ' na Shaft' +
      (name.toLowerCase() !== hint.toLowerCase() ? ' (' + name + ')' : '') + (kind === 'work' ? ' · obra: a Íris procura a personagem dentro dela' : '') + '.';
  } else if (expanded?.lookup === 'pending') {
    line.textContent = hint + ': nada na Shaft com esse nome; procurando outros nomes (japonês, Danbooru)…';
  } else if (known) {
    line.textContent = hint + ': ' + what + ' conhecida no Danbooru (' + known.name + '), mas nenhuma ilustração dela está na Shaft. Sem referência, a Íris não tem com o que comparar.';
  } else if (expanded?.lookup === 'done') {
    line.dataset.state = 'oc';
    line.textContent = hint + ': não está na Shaft nem no Danbooru. Pode ser um OC (personagem original) do artista ou um nome escrito de outra forma.';
  } else {
    line.textContent = hint + ': nada na Shaft com esse nome, e a busca por outros nomes falhou agora' +
      (expanded?.error ? ' (' + expanded.error.replace(/\.$/, '') + ')' : '') + '. Confira a grafia ou tente de novo.';
  }
  return line;
}

async function showHints() {
  const text = hintsField.value;
  try { localStorage.setItem(hintsKey(), text); } catch { /* The field still works without storage. */ }
  showGalleryHints();
  const hints = parseHints(text);
  const render = async expanded => {
    const { indexed, groups } = await shaftHints(expanded).catch(() => ({ indexed: 0, groups: [] }));
    if (hintsField.value !== text) return;
    hintsState.replaceChildren();
    if (!indexed) {
      hintsState.textContent = 'A Shaft ainda não foi lida: os nomes passam a valer quando a leitura terminar.';
      return;
    }
    const list = document.createElement('ul');
    groups.forEach((group, index) => list.append(hintLine(group, expanded[index])));
    hintsState.append(list);
    if (text.split(/[,;\n]+/).filter(part => part.trim()).length > maxHints) {
      hintsState.append(document.createTextNode('A Íris usa os ' + maxHints + ' primeiros nomes.'));
    }
  };
  if (!hints.length) { hintsState.replaceChildren(); return; }
  await render(hints.map(hint => expandedHint(hint, knownNames(hint))));
  if (hints.some(hint => !knownNames(hint))) await render(await resolveHints(hints));
}

// Names the gallery itself suggests (configured for a known portfolio), as chips that add the name when tapped.
const hintsGallery = find('hints-gallery');
function showGalleryHints() {
  const typed = new Set(parseHints(hintsField.value).map(hint => hint.toLowerCase()));
  const offered = (collection?.hints ?? []).filter(hint => !typed.has(hint.toLowerCase()));
  hintsGallery.replaceChildren(...offered.map(hint => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'iris-chip';
    button.dataset.name = hint;
    button.textContent = hint;
    return button;
  }));
  hintsGallery.hidden = !offered.length;
  hintsGallery.previousElementSibling.hidden = !offered.length;
}
hintsGallery.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  const text = hintsField.value.replace(/[,;\s]*$/, '');
  hintsField.value = (text ? text + ', ' : '') + button.dataset.name + ', ';
  showHints();
});

function loadHints() {
  try { hintsField.value = localStorage.getItem(hintsKey()) ?? ''; } catch { /* Nothing saved. */ }
  showHints();
}
try { hintsField.value = localStorage.getItem(hintsKey()) ?? ''; } catch { /* Nothing saved. */ }
hintsField.addEventListener('input', () => {
  clearTimeout(hintsTimer);
  hintsTimer = setTimeout(showHints, 350);
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(showSuggestions, 120);
});

// Suggestions for the name under the cursor: tapping one completes it and starts the next name.
let suggestTimer = 0;
function currentTerm() {
  const text = hintsField.value;
  const caret = hintsField.selectionStart ?? text.length;
  const start = Math.max(...[',', ';', '\n'].map(separator => text.lastIndexOf(separator, caret - 1))) + 1;
  const after = text.slice(caret).search(/[,;\n]/);
  const end = after < 0 ? text.length : caret + after;
  return { start, end, term: text.slice(start, end).trim() };
}

function chip({ name, count: images }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'iris-chip';
  button.dataset.name = name;
  button.textContent = name;
  const total = document.createElement('span');
  total.textContent = images.toLocaleString('pt-BR');
  total.setAttribute('aria-label', count(images, 'ilustração', 'ilustrações'));
  button.append(total);
  return button;
}

// Shaft names first, at once. From three letters, the names known online ("mar" → "Marcille Donato") are added a
// moment later when the Shaft has images under any of their other names, such as the Japanese Pixiv tag.
async function showSuggestions() {
  const { term } = currentTerm();
  const others = parseHints(hintsField.value).filter(hint => hint.toLowerCase() !== term.toLowerCase());
  const found = term.length >= 2 ? await shaftSuggestions(term, others).catch(() => []) : [];
  if (currentTerm().term !== term) return;
  hintsSuggest.replaceChildren(...found.map(chip));
  hintsSuggest.hidden = !found.length;
  if (term.length < 3 || found.length >= 6) return;
  await new Promise(resolve => setTimeout(resolve, 400));
  if (currentTerm().term !== term) return;
  const matches = await otherNamesFor(term).catch(() => []);
  const shown = new Set([...found.map(item => item.name.toLowerCase()), ...others.map(hint => hint.toLowerCase())]);
  const fresh = matches.filter(match => !shown.has(match.name.toLowerCase()));
  if (!fresh.length) return;
  const { groups } = await shaftHints(fresh.map(match => ({ hint: match.name, aliases: match.aliases, kind: match.kind })))
    .catch(() => ({ groups: [] }));
  if (currentTerm().term !== term) return;
  const online = groups.filter(group => group.count).map(group => ({ name: group.hint, count: group.count }));
  if (!online.length) return;
  hintsSuggest.append(...online.slice(0, 6 - found.length).map(chip));
  hintsSuggest.hidden = false;
}

function chooseSuggestion(name) {
  const { start, end } = currentTerm();
  const text = hintsField.value;
  const before = text.slice(0, start).replace(/\s*$/, start ? ' ' : '');
  const rest = text.slice(end).replace(/^[,;\s]*/, '');
  hintsField.value = before + name + ', ' + rest;
  const caret = (before + name + ', ').length;
  hintsField.focus();
  hintsField.setSelectionRange(caret, caret);
  hintsSuggest.hidden = true;
  hintsSuggest.replaceChildren();
  showHints();
}

// pointerdown keeps the focus in the field, so the keyboard stays open on the phone.
hintsSuggest.addEventListener('pointerdown', event => { if (event.target.closest('button')) event.preventDefault(); });
hintsSuggest.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button) chooseSuggestion(button.dataset.name);
});
hintsField.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !hintsSuggest.hidden) { hintsSuggest.hidden = true; event.preventDefault(); }
  if (event.key === 'ArrowDown' && !hintsSuggest.hidden) { hintsSuggest.querySelector('button')?.focus(); event.preventDefault(); }
});
hintsSuggest.addEventListener('keydown', event => {
  const buttons = [...hintsSuggest.querySelectorAll('button')];
  const at = buttons.indexOf(document.activeElement);
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') buttons[(at + 1) % buttons.length]?.focus();
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') (at > 0 ? buttons[at - 1] : hintsField).focus();
  else if (event.key === 'Escape') { hintsSuggest.hidden = true; hintsField.focus(); }
  else return;
  event.preventDefault();
});
showHints();

const when = time => new Date(time).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

// Each sentence answers one question: how much was read, how much can be used, what happens to the rest.
function shaftSummary({ total, labelled, pending, resume, checkedAt }) {
  if (!total) return resume ? 'Leitura pausada: faltam ' + count(resume, 'ilustração', 'ilustrações') + '. Ela continua de onde parou.'
    : 'A Íris ainda não leu a pasta Shaft.';
  const unnamed = total - labelled;
  const parts = [count(total, 'ilustração lida', 'ilustrações lidas') + '.',
    labelled === total ? 'Todas têm nome de personagem e entram na comparação.'
      : labelled ? count(labelled, 'tem', 'têm') + ' nome de personagem e ' + (labelled === 1 ? 'entra' : 'entram') + ' na comparação.'
      : 'Nenhuma tem nome de personagem ainda, então a comparação por nome não funciona.'];
  if (unnamed) {
    parts.push(pending >= unnamed
      ? (unnamed === 1 ? 'A outra ainda está sem nome: a Íris busca as etiquetas dela' : 'As outras ' + unnamed.toLocaleString('pt-BR') +
        ' ainda estão sem nome: a Íris busca as etiquetas delas') + ' no Pixiv na próxima verificação.'
      : count(unnamed, 'fica', 'ficam') + ' de fora por não ter nome' + (pending ? '; ' + pending.toLocaleString('pt-BR') + ' ainda serão buscadas no Pixiv' : '') + '.');
  }
  if (resume) parts.push('Leitura pausada: faltam ' + count(resume, 'ilustração nova', 'ilustrações novas') + '. Ela continua de onde parou.');
  if (checkedAt) parts.push('Última verificação: ' + when(checkedAt) + '.');
  return parts.join(' ');
}

async function showShaft(note = '') {
  const state = await shaftStatus().catch(() => ({ total: 0, labelled: 0, pending: 0, resume: 0 }));
  shaftState.textContent = note || shaftSummary(state);
  shaftCard.dataset.state = state.resume ? 'paused' : state.total ? 'ready' : 'empty';
  return state;
}

// Runs in the background; the ZIP uses whatever is already indexed. Every file read is saved at once, so closing or
// reloading the page loses nothing: the next visit resumes with the files that were left.
async function refreshShaft(full = false) {
  if (shaftJob) { shaftJob.abort(); return; }
  const job = new AbortController();
  shaftJob = job;
  shaftUpdate.textContent = 'Pausar leitura';
  shaftCard.dataset.state = 'running';
  shaftProgress.hidden = false;
  shaftProgress.removeAttribute('value');
  try {
    const result = await updateShaft({ full, signal: job.signal, onProgress: step => {
      if (step.phase === 'list') shaftState.textContent = 'Procurando novidades: ' + step.folder + '…';
      if (step.phase === 'index') {
        shaftProgress.max = step.total || 1;
        shaftProgress.value = step.done;
        shaftState.textContent = (step.mode === 'resume' ? 'Retomando: imagem ' : 'Lendo imagem nova ') + (step.done + 1) + ' de ' + step.total + '…';
      }
    } });
    await showShaft();
    if (!result.read) shaftState.textContent += ' Nenhuma ilustração nova.';
    else shaftState.textContent += ' ' + result.read + (result.read === 1 ? ' imagem lida agora.' : ' imagens lidas agora.');
    if (result.pixivPaused) shaftState.textContent += ' O Pixiv pediu uma pausa; o restante fica para a próxima verificação.';
  } catch (error) {
    if (job.signal.aborted) {
      await showShaft();
      shaftState.textContent += ' Leitura pausada; ela continua daqui na próxima vez.';
    } else if (error.code === 'busy') shaftState.textContent = error.message;
    else {
      await showShaft(error.message);
      if (error.code === 'connect') shaftState.append(' ', Object.assign(document.createElement('a'), { href: '/rhea/gdrive', textContent: 'Abrir Meu Drive' }));
    }
  } finally {
    shaftJob = null;
    shaftUpdate.textContent = 'Verificar novidades agora';
    shaftProgress.hidden = true;
    if (shaftCard.dataset.state === 'running') shaftCard.dataset.state = 'ready';
  }
}

// One session per operation, created only when an image actually needs recognition.
function taggerSession(signal) {
  let pending;
  let failure = '';
  return {
    get failure() { return failure; },
    load() {
      const files = modelFiles();
      if (!files) return null;
      pending ??= import('../image-catalog-tagger.mjs')
        .then(module => { signal.throwIfAborted(); return module.createTagger(files.model, files.tags); })
        .catch(error => { failure = error.message || 'Falha ao abrir o modelo.'; return null; });
      return pending;
    },
    async release() { await (await pending)?.release().catch(() => {}); },
  };
}

function showModel() {
  modelStatus.textContent = storedModel
    ? 'Modelo salvo neste dispositivo: ' + storedModel.model.name + '. A identificação é automática.'
    : 'Escolha os dois arquivos uma vez; a Íris os guarda neste dispositivo.';
  modelForget.hidden = !storedModel;
  updateSelection();
}

async function rememberModel() {
  if (!model.files.length || !tags.files.length) return;
  const files = { model: model.files[0], tags: tags.files[0] };
  try {
    await saveModel(files);
    storedModel = files;
    showModel();
  } catch {
    modelStatus.textContent = 'O navegador não guardou o modelo. Ele vale só enquanto esta página estiver aberta.';
  }
}

async function analyzeNames() {
  const controller = new AbortController();
  const { signal } = controller;
  const items = eligible().filter(item => selected.has(item.token) && nameFields.has(item.token) && !galleryTitle(item));
  if (!items.length) return;
  const tagger = taggerSession(signal);
  const identify = onlineSession(signal);
  const shaft = shaftSession();
  let found = 0;
  let likely = 0;
  let failed = 0;
  active = controller;
  phase = 'analyze';
  progress.hidden = false;
  progress.value = 0;
  progress.max = items.length;
  progress.setAttribute('aria-label', 'Análise de imagens');
  updateControls();
  try {
    analyzeStatus.textContent = 'Preparando a análise neste dispositivo…';
    for (const [index, item] of items.entries()) {
      signal.throwIfAborted();
      analyzeStatus.textContent = 'Analisando ' + (index + 1) + ' de ' + items.length + '…';
      try {
        const { blob } = await fetchImage(item, maxFileBytes, signal);
        const suggestion = await automaticName(item, blob, { identify, shaft, loadTagger: tagger.load, signal });
        if (tagger.failure) throw new Error(tagger.failure);
        signal.throwIfAborted();
        showSuggestion(item.token, suggestion, identify.reasons.get(item.token) || 'Nenhuma identificação clara.');
        if (suggestion?.tentative) likely++;
        else if (suggestion) found++;
      } catch (error) {
        signal.throwIfAborted();
        failed++;
        showSuggestion(item.token, null, 'Não foi possível analisar esta imagem.');
        if (tagger.failure || [401, 403, 429].includes(error.status)) throw error;
      } finally {
        progress.value = index + 1;
      }
    }
    analyzeStatus.textContent = analysisSummary(items.length, found, failed, likely);
  } catch (error) {
    analyzeStatus.textContent = signal.aborted ? 'Análise cancelada.' : error.message;
  } finally {
    await tagger.release();
    active = null;
    phase = '';
    progress.hidden = true;
    updateControls();
    if (signal.aborted) analyze.focus();
  }
}

// One sentence with the outcome, then what to do about it.
function analysisSummary(total, found, failed, likely = 0) {
  const missing = total - found - failed - likely;
  const toCheck = likely ? ' ' + count(likely, 'tem um nome provável', 'têm um nome provável') +
    ' para você conferir na lista (toque em Usar); sem confirmação, o arquivo mantém o nome original.' : '';
  const hinted = parseHints(hintsField.value).length;
  const advice = hinted
    ? ' Para as que ficaram sem nome, confira a grafia dos nomes digitados ou acrescente outros.'
    : ' Digite acima os nomes das personagens desta galeria para a Íris procurar na Shaft.';
  const unread = failed ? ' ' + count(failed, 'imagem não pôde ser lida', 'imagens não puderam ser lidas') + '.' : '';
  if (!found) return (total === 1 ? 'A imagem analisada não foi reconhecida com segurança.' : 'Nenhuma das ' + total + ' imagens analisadas foi reconhecida com segurança.') +
    unread + toCheck + (missing ? advice : '');
  if (found === total) return total === 1 ? 'A imagem foi reconhecida.' : 'Todas as ' + total + ' imagens foram reconhecidas.';
  return count(found, 'imagem reconhecida', 'imagens reconhecidas') + ' de ' + total + '.' +
    (missing ? ' ' + count(missing, 'ficou', 'ficaram') + ' sem nome.' : '') + unread + toCheck + (missing ? advice : '');
}

function safeName(input) {
  return input.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '') || 'imagem';
}

const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif' };
function zipName(index, name, mime) {
  const stem = safeName(name.replace(/\.[a-z0-9]+$/i, '')).slice(0, 135);
  return 'midias/' + String(index).padStart(3, '0') + '-' + stem + '.' + extensions[mime];
}

// Typed names win, an emptied field keeps the original, and everything else is named automatically.
async function chosenName(item, blob, tagger, identify, shaft, signal) {
  const row = nameFields.get(item.token);
  if (!row) return { custom: '', suggestion: null };
  const typed = imageNameStem(row.input.value);
  if (row.edited || typed) return { custom: typed, suggestion: typed ? row.accepted : null };
  let suggestion = candidates.get(item.token);
  if (!suggestion) {
    try {
      suggestion = await automaticName(item, blob, { identify, shaft, loadTagger: tagger.load, signal });
    } catch {
      signal.throwIfAborted();
    }
    showSuggestion(item.token, suggestion, identify.reasons.get(item.token) || 'Nenhuma identificação clara.');
  }
  // A tentative name waits for the owner: it is shown in the list, but the file keeps its original name.
  if (!suggestion || suggestion.tentative) return { custom: '', suggestion: null };
  row.accepted = suggestion;
  row.input.value = suggestion.name;
  row.apply.hidden = true;
  return { custom: imageNameStem(suggestion.name), suggestion };
}

function addZipEntry(zip, name, bytes) {
  const entry = new ZipPassThrough(name);
  zip.add(entry);
  entry.push(bytes, true);
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

// Server and network failures are often momentary: try again twice, a little later each time.
async function fetchImage(item, limit, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await api({ mode: 'file', token: item.token }, signal);
      const mime = response.headers.get('Content-Type').split(';')[0].trim().toLowerCase();
      return { mime, blob: await readBytes(response, limit, signal) };
    } catch (error) {
      signal.throwIfAborted();
      const passing = error.status === undefined || error.status >= 500 || error.status === 408;
      if (attempt >= 2 || !passing || error instanceof RangeError) throw error;
      await pause(attempt ? 6000 : 2000, signal);
    }
  }
}

function summarize(skipped) {
  const counts = new Map();
  for (const { motivo } of skipped) counts.set(motivo, (counts.get(motivo) ?? 0) + 1);
  return [...counts].map(([motivo, count]) => count + ' × ' + motivo).join(' ');
}

async function prepareZip() {
  clearDownload();
  const controller = new AbortController();
  const { signal } = controller;
  const items = eligible().filter(item => selected.has(item.token));
  const files = [];
  const skipped = [];
  const parts = [];
  let zipError;
  // Blob parts let the browser move finished data out of the page's memory.
  const zip = new Zip((error, chunk) => {
    if (error) zipError = error;
    else parts.push(new Blob([chunk]));
  });
  const tagger = taggerSession(signal);
  const identify = onlineSession(signal);
  const shaft = shaftSession();
  let unnamed = 0;
  let size = 0;
  active = controller;
  phase = 'pack';
  progress.setAttribute('aria-label', 'Preparação do ZIP');
  progress.max = items.length;
  progress.value = 0;
  progress.hidden = false;
  updateControls();
  try {
    for (const [index, item] of items.entries()) {
      packStatus.textContent = 'Preparando arquivo ' + (index + 1) + ' de ' + items.length + '…';
      try {
        const remaining = maxBundleBytes - size;
        if (!remaining || item.size > remaining) throw new RangeError();
        const { mime, blob } = await fetchImage(item, Math.min(remaining, maxFileBytes), signal);
        const { custom, suggestion } = await chosenName(item, blob, tagger, identify, shaft, signal);
        if (!custom && nameFields.has(item.token)) unnamed++;
        const name = zipName(index + 1, custom || item.name, mime);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        signal.throwIfAborted();
        addZipEntry(zip, name, bytes);
        if (zipError) throw zipError;
        size += bytes.byteLength;
        files.push({ arquivo: name, nome_original: item.name, identificacao: custom ? {
          nome: custom, origem: suggestion?.kind || 'nome informado', pontuacao_modelo: suggestion?.score ?? null,
          vistas_concordantes: suggestion?.views ?? null,
        } : null, autoria: item.credit || null, pagina: item.page, fonte: item.source, bytes: bytes.byteLength });
      } catch (error) {
        signal.throwIfAborted();
        if (zipError) throw zipError;
        const reason = error instanceof RangeError ? 'Limite de tamanho atingido.' : error.message;
        skipped.push({ nome: item.name, pagina: item.page, motivo: reason });
        if ([401, 429].includes(error.status)) {
          for (const rest of items.slice(index + 1)) skipped.push({ nome: rest.name, pagina: rest.page, motivo: reason });
          break;
        }
      } finally {
        progress.value = index + 1;
      }
    }
    if (!files.length) {
      packStatus.textContent = 'Nenhum arquivo incluído. ' + (skipped[0]?.motivo || '');
      return;
    }
    signal.throwIfAborted();
    addZipEntry(zip, 'origens.json', strToU8(JSON.stringify({
      colecao: collection.label, pagina: sourceUrl, arquivos: files, ignorados: skipped,
    }, null, 2)));
    zip.end();
    if (zipError) throw zipError;
    downloadUrl = URL.createObjectURL(new Blob(parts, { type: 'application/zip' }));
    download.href = downloadUrl;
    download.download = 'iris-' + safeName(collection.label).slice(0, 80) + '.zip';
    download.hidden = false;
    download.focus();
    packStatus.textContent = 'ZIP pronto com ' + files.length + (files.length === 1 ? ' arquivo.' : ' arquivos.')
      + (skipped.length ? ' ' + skipped.length + ' sem cópia: ' + summarize(skipped) + ' Detalhes em origens.json.' : '')
      + (unnamed ? ' ' + unnamed + ' com o nome original' + (tagger.failure ? ' (o modelo não abriu: ' + tagger.failure + ').'
        : ' (sem correspondência online nem na Shaft' + (modelFiles() ? ' e no modelo).' : ').')) : '');
  } catch (error) {
    packStatus.textContent = signal.aborted ? 'Preparação cancelada.' : 'Não foi possível montar o ZIP. ' + (error.message || '');
  } finally {
    zip.terminate();
    await tagger.release();
    active = null;
    phase = '';
    progress.hidden = true;
    updateControls();
    if (signal.aborted) pack.focus();
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  if (!active) scan(field.value.trim(), null);
});
next.addEventListener('click', () => {
  if (!active && collection?.next) scan(sourceUrl, collection.next);
});
select.addEventListener('click', () => {
  const choose = selected.size !== controls.size;
  selected.clear();
  for (const [token, control] of controls) {
    control.checked = choose;
    if (choose) selected.add(token);
  }
  rights.checked = false;
  clearDownload();
  updateSelection();
});
rights.addEventListener('change', () => {
  if (!rights.checked) clearDownload();
  updateSelection();
});
for (const input of [model, tags]) input.addEventListener('change', updateSelection);
for (const input of [model, tags]) input.addEventListener('change', () => void rememberModel());
modelForget.addEventListener('click', async () => {
  await forgetModel().catch(() => {});
  storedModel = null;
  model.value = tags.value = '';
  showModel();
});
analyze.addEventListener('click', () => { if (!active) void analyzeNames(); });
pack.addEventListener('click', () => {
  if (!active && selected.size && rights.checked) prepareZip();
});
for (const button of [cancel, packCancel]) button.addEventListener('click', () => active?.abort());
window.addEventListener('pagehide', () => {
  active?.abort();
  clearDownload();
});
updateControls();
loadModel().then(files => { storedModel = files ?? null; }).catch(() => {}).finally(showModel);
shaftUpdate.addEventListener('click', () => void refreshShaft());
// Automatic: an unfinished reading resumes when the page opens; otherwise the Drive is asked for new files,
// which costs one listing when nothing changed.
showShaft().then(state => {
  if (state.resume || !state.checkedAt || Date.now() - state.checkedAt > 15 * 60_000) void refreshShaft();
});
