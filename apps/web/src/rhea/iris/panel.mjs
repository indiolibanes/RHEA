import { Zip, ZipPassThrough, strToU8 } from 'fflate';
import { apiPath } from '../host.mjs';
import { maxBundleBytes, maxFileBytes, readBytes } from './limits.mjs';
import { suggestedImageName } from './naming.mjs';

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
}

function updateControls() {
  const busy = Boolean(active);
  field.disabled = scanButton.disabled = next.disabled = rights.disabled = busy;
  model.disabled = tags.disabled = busy;
  cancel.hidden = !busy || !progress.hidden;
  packCancel.hidden = !busy || progress.hidden;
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
      : 'Nenhuma imagem ou GIF disponível neste lote.';
    if (value.next) status.textContent += ' Há mais resultados nesta fonte.';
    if (!count && !value.next) field.focus();
  } catch (error) {
    status.textContent = controller.signal.aborted ? 'Busca cancelada.' : error.message;
  } finally {
    active = null;
    updateControls();
    if (controller.signal.aborted) field.focus();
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
  let tagger;
  const parts = [];
  let zipError;
  const zip = new Zip((error, chunk) => {
    if (error) zipError = error;
    else parts.push(chunk);
  });
  let size = 0;
  active = controller;
  progress.max = items.length;
  progress.value = 0;
  progress.hidden = false;
  updateControls();
  try {
    if (Boolean(model.files?.length) !== Boolean(tags.files?.length)) {
      packStatus.textContent = 'Selecione o modelo e o CSV correspondente para identificar personagens.';
      return;
    }
    if (model.files?.length) {
      packStatus.textContent = 'Carregando o modelo de identificação neste dispositivo…';
      const { createTagger } = await import('../image-catalog-tagger.mjs');
      tagger = await createTagger(model.files[0], tags.files[0]);
      signal.throwIfAborted();
    }
    for (const [index, item] of items.entries()) {
      packStatus.textContent = 'Preparando arquivo ' + (index + 1) + ' de ' + items.length + '…';
      try {
        const remaining = maxBundleBytes - size;
        if (!remaining || item.size > remaining) throw new RangeError();
        const response = await api({ mode: 'file', token: item.token }, signal);
        const mime = response.headers.get('Content-Type').split(';')[0].trim().toLowerCase();
        const blob = await readBytes(response, Math.min(remaining, maxFileBytes), signal);
        let suggestion = null;
        if (tagger) {
          try { suggestion = suggestedImageName(await tagger.analyze(blob)); }
          catch { /* Keep the original name if this image cannot be analyzed. */ }
          signal.throwIfAborted();
        }
        const name = zipName(index + 1, suggestion?.name ?? item.name, mime);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        signal.throwIfAborted();
        addZipEntry(zip, name, bytes);
        if (zipError) throw zipError;
        size += bytes.byteLength;
        files.push({ arquivo: name, nome_original: item.name, identificacao: suggestion ? {
          sugestao: suggestion.name, tipo: suggestion.kind, confianca_modelo: suggestion.score, observacao: 'Sugestão automática; confirme antes de usar como identificação.'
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
      + (tagger ? ' Identificações são sugestões; confira origens.json.' : '')
      + (skipped.length ? ' ' + skipped.length + ' sem cópia. Veja os motivos em origens.json.' : '');
  } catch (error) {
    packStatus.textContent = signal.aborted ? 'Preparação cancelada.' : 'Não foi possível montar o ZIP. ' + (error.message || '');
  } finally {
    if (tagger) await tagger.release().catch(() => {});
    zip.terminate();
    active = null;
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
for (const input of [model, tags]) input.addEventListener('change', clearDownload);
pack.addEventListener('click', () => {
  if (!active && selected.size && rights.checked) prepareZip();
});
for (const button of [cancel, packCancel]) button.addEventListener('click', () => active?.abort());
window.addEventListener('pagehide', () => {
  active?.abort();
  clearDownload();
});
updateControls();
