import { apiPath } from './host.mjs';
import { json, openOnDrive, request } from './tools.mjs';
import { comparisonLimit, duplicateGroups, isLowResolution, rankImages } from './image-catalog.mjs';
import { characterScore, imageSequences } from './image-catalog-analysis.mjs';
import { mountCharacterReferences, publicReferenceImage } from './character-reference-panel.mjs';

const byId = id => document.getElementById('image-catalog-' + id);
const status = byId('status');
const filter = byId('filter');
const form = byId('search');
const input = byId('references');
const compare = byId('compare');
const comparison = byId('comparison');
const visualOption = filter.querySelector('option[value="visual"]');
const contentOption = filter.querySelector('option[value="content"]');
const explicitOption = filter.querySelector('option[value="explicit"]');
const characterOption = filter.querySelector('option[value="character"]');
const sequenceOption = filter.querySelector('option[value="sequence"]');
const analysisForm = byId('analysis');
const analysisStatus = byId('analysis-status');
const modelInput = byId('model');
const tagsInput = byId('tags');
const analyze = byId('analyze');
const characterInput = byId('character');
const more = byId('more');
const retry = byId('retry');
const collectionSelect = byId('collection');
const dialog = byId('document-dialog');
const folderType = 'application/vnd.google-apps.folder';
const catalogPath = (action, params = {}) => 'image-catalog-' + action + '?' + new URLSearchParams({
  ...(collection && { collection }), ...params,
});
const previewPath = (id, analysis = false) => catalogPath('image', { id, ...(analysis && { quality: 'analysis' }) });
const ratingLabels = { general: 'Geral', sensitive: 'Sensível', questionable: 'Limítrofe',
  explicit: 'Explícita provável', uncertain: 'Classificação incerta' };

let folder;
let nextPage = '';
let files = new Map();
let selected = new Set();
let cards = new Map();
let vectors = new Map();
let attempted = new Set();
let references;
let listing;
let search;
let retryListing;
let tagger;
let analyzed = new Map();
let sequenceId;
let collection = '';
let collectionMode = 'read';
let publicReference;
let traitsSearch = false;
let documentRequest;

const isImage = file => file.image ?? file.mimeType.startsWith('image/');
const images = () => [...files.values()].filter(isImage);
const candidates = () => images().filter(file => file.preview && !attempted.has(file.id));
const toAnalyze = () => images().filter(file => file.preview && !analyzed.has(file.id));

function button(label, action) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'editorial-action';
  node.textContent = label;
  node.addEventListener('click', action);
  return node;
}

function renderCollections(data) {
  if (!data.collections?.length) return;
  collection = data.collection;
  collectionMode = data.collections.find(item => item.key === collection)?.mode ?? 'read';
  collectionSelect.replaceChildren(...data.collections.map(item => {
    const option = document.createElement('option');
    option.value = item.key;
    option.textContent = item.name;
    return option;
  }));
  collectionSelect.value = collection;
  byId('access').textContent = collectionMode === 'rw' ? 'Renomear habilitado' : 'Somente leitura';
  byId('collections').hidden = false;
}

function renderFolders(breadcrumbs) {
  byId('breadcrumbs').replaceChildren(...breadcrumbs.map(({ id, name }, index) => {
    const current = index === breadcrumbs.length - 1;
    if (!current) return button(name, () => void openFolder(id));
    const label = document.createElement('span');
    label.textContent = name;
    label.setAttribute('aria-current', 'location');
    return label;
  }));
  const subfolders = byId('folders');
  subfolders.replaceChildren(...[...files.values()].filter(item => item.mimeType === folderType)
    .map(item => button('Abrir ' + item.name, () => void openFolder(item.id))));
  subfolders.hidden = !subfolders.childElementCount;
}

function createCard(file) {
  const node = document.createElement('li');
  node.className = 'image-catalog-card prism-surface';
  const figure = document.createElement('figure');
  const placeholder = document.createElement('span');
  placeholder.className = 'meta';
  placeholder.textContent = 'Prévia indisponível';
  if (file.preview) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.addEventListener('error', () => figure.replaceChildren(placeholder), { once: true });
    img.src = apiPath(previewPath(file.id));
    figure.append(img);
  } else figure.append(placeholder);

  const link = openOnDrive(file);
  link.textContent = file.name;
  link.title = 'Abrir no Google Drive';
  const meta = document.createElement('p');
  meta.className = 'meta';
  const review = document.createElement('label');
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = selected.has(file.id);
  checkbox.setAttribute('aria-label', 'Marcar para revisão: ' + file.name);
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) selected.add(file.id);
    else selected.delete(file.id);
    if (filter.value === 'review') {
      renderImages();
      filter.focus();
    }
  });
  review.append(checkbox, 'Revisar');
  const sequence = button('Ver sequência', () => {
    sequenceId = file.id;
    sequenceOption.disabled = false;
    filter.value = 'sequence';
    renderImages();
    filter.focus();
  });
  const lookup = button('Consultar sugestão online', () => {
    const names = analyzed.get(file.id)?.characters.slice(0, 3).map(tag => tag.name.replaceAll('_', ' '));
    if (names?.length) online.fill(names.join(' | '));
  });
  const byTraits = button('Buscar personagem pelos traços', () => {
    const traits = analyzed.get(file.id)?.traits;
    if (traits?.length >= 2) online.findByTraits(traits, previewPath(file.id, true));
  });
  node.append(figure, link, meta, sequence, lookup, byTraits, review);
  if (collectionMode === 'rw') node.append(button('Renomear', () => void renameFile(file)));
  return { node, meta, sequence, lookup, byTraits };
}

function renderImages() {
  const all = images();
  const groups = duplicateGroups(all);
  const sequences = imageSequences(all);
  let visible = all;
  if (filter.value === 'duplicates') visible = all.filter(file => groups.has(file.id))
    .sort((a, b) => groups.get(a.id) - groups.get(b.id));
  if (filter.value === 'low') visible = all.filter(isLowResolution);
  if (filter.value === 'review') visible = all.filter(file => selected.has(file.id));
  if (filter.value === 'visual') visible = rankImages(all, vectors, references ?? []).map(result => result.image);
  if (filter.value === 'content' || filter.value === 'explicit') visible = all.filter(file => {
    const rating = analyzed.get(file.id)?.rating;
    if (filter.value === 'explicit') return rating === 'explicit' || rating === 'questionable';
    return rating && rating !== 'general';
  });
  if (filter.value === 'character') visible = all.map(file => ({
    file, score: characterScore(analyzed.get(file.id)?.characters ?? [], characterInput.value),
  })).filter(result => result.score > 0).sort((left, right) => right.score - left.score).map(result => result.file);
  if (filter.value === 'sequence') visible = (sequences.get(sequenceId)?.sequence ?? []).map(frame => files.get(frame.id));
  byId('grid').replaceChildren(...visible.map(file => {
    if (!cards.has(file.id)) cards.set(file.id, createCard(file));
    const { node, meta, sequence, lookup, byTraits } = cards.get(file.id);
    const labels = [];
    if (file.width && file.height) labels.push(file.width + ' × ' + file.height + ' px');
    if (groups.has(file.id)) labels.push('Duplicata · grupo ' + groups.get(file.id));
    if (isLowResolution(file)) labels.push('Baixa resolução');
    const frame = sequences.get(file.id);
    if (frame) labels.push('Quadro ' + frame.index + ' · ' + frame.sequence.length + ' na sequência');
    sequence.hidden = !frame || filter.value === 'sequence';
    const result = analyzed.get(file.id);
    lookup.hidden = !result?.characters.length;
    byTraits.hidden = !traitsSearch || !(result?.traits.length >= 2);
    if (result?.rating) labels.push(ratingLabels[result.rating]);
    if (result?.traits.length) labels.push('Traços: ' + result.traits.join(', '));
    if (result?.characters.length) labels.push('Sugestão: ' +
      result.characters.slice(0, 3).map(tag => tag.name.replaceAll('_', ' ')).join(', '));
    meta.textContent = labels.join(' · ');
    meta.hidden = !labels.length;
    return node;
  }));
  byId('count').textContent = visible.length + ' de ' + all.length + ' ilustrações carregadas';
}

function renderDocuments() {
  const other = [...files.values()].filter(file => file.mimeType !== folderType && !isImage(file));
  const list = byId('document-list');
  list.replaceChildren(...other.map(file => {
    const row = document.createElement('li');
    const link = openOnDrive(file);
    link.textContent = file.name;
    const mime = document.createElement('p');
    mime.className = 'meta';
    mime.textContent = file.mimeType;
    row.append(link, mime);
    if (file.document) row.append(button('Ler prévia', () => void openDocument(file)));
    if (collectionMode === 'rw') row.append(button('Renomear', () => void renameFile(file)));
    return row;
  }));
  byId('documents').hidden = !other.length;
}

async function openDocument(file) {
  documentRequest?.abort();
  const task = new AbortController();
  documentRequest = task;
  byId('document-title').textContent = file.name;
  byId('document-text').textContent = '';
  byId('document-status').textContent = 'Carregando prévia…';
  if (!dialog.open) dialog.showModal();
  try {
    const result = await json(catalogPath('document', { id: file.id }), { signal: task.signal });
    if (task.signal.aborted) return;
    byId('document-text').textContent = result.text;
    byId('document-status').textContent = result.truncated ? 'Prévia limitada aos primeiros 64 KiB.' : '';
  } catch (error) {
    if (!task.signal.aborted) byId('document-status').textContent = error.message;
  }
}

async function renameFile(file) {
  const name = window.prompt('Novo nome no Google Drive', file.name);
  if (!name || name === file.name) return;
  const current = files;
  try {
    const updated = await json(catalogPath('rename'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: file.id, name, previousName: file.name }),
    });
    if (current !== files) return;
    files.set(file.id, updated.file);
    cards.delete(file.id);
    renderImages();
    renderDocuments();
    status.textContent = 'Nome atualizado no Drive.';
  } catch (error) {
    if (current === files) status.textContent = error.message;
  }
}

function renderCharacterNames() {
  const names = new Set();
  for (const result of analyzed.values()) {
    for (const { name } of result?.characters ?? []) names.add(name.replaceAll('_', ' '));
  }
  byId('character-names').replaceChildren(...[...names].sort().slice(0, 500).map(name => {
    const option = document.createElement('option');
    option.value = name;
    return option;
  }));
}

function controls() {
  more.hidden = !nextPage;
  more.disabled = Boolean(listing || search);
  input.disabled = Boolean(listing || search);
  filter.disabled = Boolean(search);
  visualOption.disabled = !vectors.size;
  compare.disabled = Boolean(listing || search) || (!input.files.length && !publicReference) || !candidates().length;
  const available = [...analyzed.values()].some(result => result !== null);
  explicitOption.disabled = !available;
  contentOption.disabled = !available;
  characterOption.disabled = !available || !characterInput.value.trim();
  sequenceOption.disabled = !sequenceId;
  characterInput.disabled = Boolean(search) || !available;
  modelInput.disabled = tagsInput.disabled = Boolean(search || tagger);
  analyze.disabled = Boolean(listing || search) || !(modelInput.files.length && tagsInput.files.length) || !toAnalyze().length;
}

async function load(id, page, focusFolder = false) {
  const task = new AbortController();
  listing = task;
  retry.hidden = true;
  retryListing = () => load(id, page, focusFolder);
  controls();
  status.textContent = page ? 'Carregando mais itens…' : 'Abrindo a pasta do catálogo…';
  const params = { ...(id && { folder: id }), ...(page && { page }) };
  try {
    const data = await json(catalogPath('files', params), { signal: task.signal });
    if (listing !== task) return;
    renderCollections(data);
    traitsSearch = data.traitsSearch === true;
    folder = data.breadcrumbs.at(-1).id;
    nextPage = data.page;
    for (const file of data.files) files.set(file.id, file);
    renderFolders(data.breadcrumbs);
    renderImages();
    renderDocuments();
    byId('catalog').hidden = false;
    status.textContent = '';
    if (focusFolder) filter.focus();
  } catch (error) {
    if (listing !== task) return;
    status.textContent = error.message;
    retry.hidden = false;
  } finally {
    if (listing === task) {
      listing = undefined;
      controls();
    }
  }
}

function resetComparison() {
  references = undefined;
  vectors = new Map();
  attempted = new Set();
  if (filter.value === 'visual') filter.value = 'all';
  comparison.textContent = '';
}

function openFolder(id) {
  online.reset();
  listing?.abort();
  search?.abort();
  search = undefined;
  resetComparison();
  files = new Map();
  cards = new Map();
  selected = new Set();
  analyzed = new Map();
  renderCharacterNames();
  sequenceId = undefined;
  analysisStatus.textContent = '';
  nextPage = '';
  filter.value = 'all';
  byId('catalog').hidden = true;
  byId('grid').replaceChildren();
  byId('document-list').replaceChildren();
  return load(id, '', Boolean(id));
}

async function analyzeImages() {
  if (analyze.disabled) return;
  const task = new AbortController();
  search = task;
  const batch = toAnalyze().slice(0, 12);
  analysisStatus.textContent = 'Carregando o modelo local…';
  controls();
  try {
    if (!tagger) {
      const model = modelInput.files[0];
      const tags = tagsInput.files[0];
      tagger = import('./image-catalog-tagger.mjs').then(module => module.createTagger(model, tags));
      tagger.catch(() => { tagger = undefined; });
    }
    const classifier = await tagger;
    if (search !== task) return;
    let done = 0;
    for (const file of batch) {
      analysisStatus.textContent = 'Analisando imagem ' + (done + 1) + ' de ' + batch.length + '…';
      let result = null;
      try {
        const response = await request(previewPath(file.id, true), { signal: task.signal, headers: { Accept: 'image/*' } });
        result = await classifier.analyze(await response.blob());
      } catch {
        if (search !== task) return;
      }
      if (search !== task) return;
      analyzed.set(file.id, result);
      done++;
    }
    const processed = [...analyzed.values()].filter(Boolean).length;
    const failed = analyzed.size - processed;
    analysisStatus.textContent = processed + ' imagens analisadas.' +
      (failed ? ' Falha na análise de ' + failed + ' imagens.' : '') +
      (toAnalyze().length ? ' Há mais imagens carregadas para analisar.' : '');
    renderCharacterNames();
    renderImages();
  } catch {
    if (search === task) analysisStatus.textContent = tagger ?
      'A análise foi interrompida.' : 'Não foi possível abrir o modelo. Confira o arquivo ONNX e o CSV correspondente.';
  } finally {
    if (search === task) {
      search = undefined;
      controls();
    }
  }
}

async function compareImages() {
  if (compare.disabled) return;
  const source = [...input.files];
  if (source.length > 3 || source.some(file => file.size > 12 * 1024 ** 2)) {
    comparison.textContent = 'Escolha até três referências de no máximo 12 MiB cada.';
    return;
  }
  const batch = candidates().slice(0, comparisonLimit);
  const task = new AbortController();
  search = task;
  controls();
  comparison.textContent = 'Preparando o modelo visual…';
  try {
    const { visualEmbedder } = await import('./image-catalog-embedding.mjs');
    const embed = await visualEmbedder();
    if (search !== task) return;
    let referenceImages = source;
    if (!references && publicReference) {
      referenceImages = [await publicReferenceImage(publicReference, task.signal)];
    }
    const referenceVectors = references ?? await Promise.all(referenceImages.map(embed));
    if (search !== task) return;
    references = referenceVectors;
    let done = 0;
    const scan = async queue => {
      for (const image of queue) {
        if (search !== task) return;
        try {
          const response = await request(previewPath(image.id), { signal: task.signal, headers: { Accept: 'image/*' } });
          const vector = await embed(await response.blob());
          if (search !== task) return;
          vectors.set(image.id, vector);
        } catch {
          if (search !== task) return;
        }
        attempted.add(image.id);
        comparison.textContent = 'Comparando ilustrações… ' + ++done + '/' + batch.length;
      }
    };
    await Promise.all([scan(batch.filter((_, index) => index % 2 === 0)), scan(batch.filter((_, index) => index % 2 === 1))]);
    if (search !== task) return;
    comparison.textContent = vectors.size + ' ilustrações ordenadas por semelhança visual.' +
      (attempted.size > vectors.size ? ' ' + (attempted.size - vectors.size) + ' prévias indisponíveis.' : '') +
      (candidates().length ? ' Há mais imagens carregadas para comparar.' : '');
    if (vectors.size) filter.value = 'visual';
    renderImages();
  } catch {
    if (search === task) comparison.textContent = 'A comparação não pôde ser feita. Confira as referências ou tente novamente.';
  } finally {
    if (search === task) {
      search = undefined;
      controls();
    }
  }
}

input.addEventListener('change', () => {
  publicReference = undefined;
  byId('online-reference').hidden = true;
  resetComparison();
  controls();
  renderImages();
});
const online = mountCharacterReferences(byId, candidate => {
  if (search) return;
  publicReference = candidate;
  input.value = '';
  const text = byId('online-reference');
  text.textContent = 'Referência online selecionada · ' + candidate.title;
  text.hidden = false;
  resetComparison();
  controls();
  renderImages();
  void compareImages();
});
collectionSelect.addEventListener('change', () => {
  collection = collectionSelect.value;
  void openFolder();
});
dialog.addEventListener('close', () => documentRequest?.abort());
filter.addEventListener('change', renderImages);
characterInput.addEventListener('input', () => {
  controls();
  if (characterOption.disabled && filter.value === 'character') filter.value = 'all';
  if (!characterOption.disabled) filter.value = 'character';
  renderImages();
});
for (const field of [modelInput, tagsInput]) field.addEventListener('change', controls);
analysisForm.addEventListener('submit', event => {
  event.preventDefault();
  void analyzeImages();
});
form.addEventListener('submit', event => {
  event.preventDefault();
  void compareImages();
});
more.addEventListener('click', () => void load(folder, nextPage));
retry.addEventListener('click', () => void retryListing());
window.addEventListener('pagehide', event => {
  if (!event.persisted) {
    listing?.abort();
    search?.abort();
    online.reset();
  }
});
void openFolder();
