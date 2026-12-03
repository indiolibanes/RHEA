import { Zip, ZipPassThrough, strToU8 } from 'fflate';
import { apiPath } from '../host.mjs';
import { maxBundleBytes, maxFileBytes, readBytes } from './limits.mjs';
import { galleryTitle, imageNameStem, namingViews, needsImageName, suggestedImageName } from './naming.mjs';
import { loadNamingReferences, matchNamingReference, maxReferences } from './naming-reference.mjs';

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
const referenceFiles = find('references');
const analyze = find('analyze');
const analyzeStatus = find('analyze-status');
const nameFields = new Map();
const candidates = new Map();
let phase = '';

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
  const canAnalyze = referenceFiles.files.length || (model.files.length && tags.files.length);
  analyze.disabled = Boolean(active) || !canAnalyze || !eligible().some(item =>
    selected.has(item.token) && nameFields.has(item.token) && !galleryTitle(item));
}

function updateControls() {
  const busy = Boolean(active);
  field.disabled = scanButton.disabled = next.disabled = rights.disabled = busy;
  model.disabled = tags.disabled = referenceFiles.disabled = busy;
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

async function api(data, signal) {
  const response = await fetch(apiPath('iris'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    cache: 'no-store', credentials: 'same-origin', signal,
  });
  if (response.ok && response.headers.get('Content-Type')?.includes(data.mode === 'file' ? 'image/' : 'application/json')) return response;
  const failure = await response.json().catch(() => null);
  const error = new Error(failure?.error || 'A Íris está indisponível nesta sessão.');
  error.status = response.status;
  throw error;
}

function showCollection(value) {
  collection = value;
  selected.clear();
  controls.clear();
  nameFields.clear();
  candidates.clear();
  analyzeStatus.textContent = '';
  rights.checked = false;
  grid.replaceChildren();
  for (const item of collection.items) {
    const card = document.createElement('li');
    const title = item.title || item.name;
    if (item.preview) {
      const image = document.createElement('img');
      image.src = item.preview;
      image.alt = '';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.referrerPolicy = 'no-referrer';
      card.append(image);
    }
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
    label.append(document.createTextNode(title));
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
    sourceUrl = url;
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
  input.placeholder = 'Manter nome original';
  input.setAttribute('aria-label', 'Nome no ZIP para ' + item.name);
  const note = document.createElement('p');
  note.className = 'meta';
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'editorial-action';
  apply.textContent = 'Usar sugestão';
  apply.hidden = true;
  field.append('Nome no ZIP', input);
  card.append(field, note, apply);

  const row = { input, note, apply, accepted: null };
  nameFields.set(item.token, row);
  input.addEventListener('input', () => { row.accepted = null; clearDownload(); });
  apply.addEventListener('click', () => {
    const suggestion = candidates.get(item.token);
    if (!suggestion) return;
    row.accepted = suggestion;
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
  note.textContent = suggestion ? suggestion.name + ' · ' + suggestion.kind : message;
  apply.hidden = !suggestion;
}

async function analyzeNames() {
  const controller = new AbortController();
  const { signal } = controller;
  const items = eligible().filter(item => selected.has(item.token) && nameFields.has(item.token) && !galleryTitle(item));
  if (!items.length) return;
  let tagger;
  let found = 0;
  let failed = 0;
  active = controller;
  phase = 'analyze';
  progress.hidden = false;
  progress.value = 0;
  progress.max = items.length;
  progress.setAttribute('aria-label', 'Análise de imagens');
  updateControls();
  try {
    if (referenceFiles.files.length > maxReferences) {
      throw new Error('Selecione até ' + maxReferences + ' referências.');
    }
    analyzeStatus.textContent = 'Preparando a análise neste dispositivo…';
    const references = await loadNamingReferences(referenceFiles.files, signal);
    if (model.files.length && tags.files.length) {
      const { createTagger } = await import('../image-catalog-tagger.mjs');
      signal.throwIfAborted();
      tagger = await createTagger(model.files[0], tags.files[0]);
    }
    if (!references.length && !tagger) throw new Error('Selecione pelo menos uma referência com nome descritivo.');
    for (const [index, item] of items.entries()) {
      signal.throwIfAborted();
      analyzeStatus.textContent = 'Analisando ' + (index + 1) + ' de ' + items.length + '…';
      try {
        const response = await api({ mode: 'file', token: item.token }, signal);
        const blob = await readBytes(response, maxFileBytes, signal);
        let suggestion = await matchNamingReference(blob, references);
        signal.throwIfAborted();
        if (!suggestion && tagger) {
          suggestion = suggestedImageName(await tagger.analyzeViews(blob, namingViews, signal));
        }
        signal.throwIfAborted();
        showSuggestion(item.token, suggestion, 'Nenhuma identificação clara.');
        if (suggestion) found++;
      } catch (error) {
        signal.throwIfAborted();
        failed++;
        showSuggestion(item.token, null, 'Não foi possível analisar esta imagem.');
        if ([401, 403, 429].includes(error.status)) throw error;
      } finally {
        progress.value = index + 1;
      }
    }
    analyzeStatus.textContent = found + ' com sugestão · ' +
      (items.length - found - failed) + ' sem identificação' + (failed ? ' · ' + failed + ' com falha' : '') + '.';
  } catch (error) {
    analyzeStatus.textContent = signal.aborted ? 'Análise cancelada.' : error.message;
  } finally {
    if (tagger) await tagger.release().catch(() => {});
    active = null;
    phase = '';
    progress.hidden = true;
    updateControls();
    if (signal.aborted) analyze.focus();
  }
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

function addZipEntry(zip, name, bytes) {
  const entry = new ZipPassThrough(name);
  zip.add(entry);
  entry.push(bytes, true);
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
  const zip = new Zip((error, chunk) => {
    if (error) zipError = error;
    else parts.push(chunk);
  });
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
        const response = await api({ mode: 'file', token: item.token }, signal);
        const mime = response.headers.get('Content-Type').split(';')[0].trim().toLowerCase();
        const blob = await readBytes(response, Math.min(remaining, maxFileBytes), signal);
        const row = nameFields.get(item.token);
        const custom = imageNameStem(row?.input.value ?? '');
        const suggestion = custom && row?.accepted;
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
      + (skipped.length ? ' ' + skipped.length + ' sem cópia. Veja os motivos em origens.json.' : '');
  } catch (error) {
    packStatus.textContent = signal.aborted ? 'Preparação cancelada.' : 'Não foi possível montar o ZIP. ' + (error.message || '');
  } finally {
    zip.terminate();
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
for (const input of [model, tags, referenceFiles]) input.addEventListener('change', updateSelection);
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
