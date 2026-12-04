import { artistId, artistLink, artworkId, artworkLink } from '../pixiv.mjs';
import { rankImages } from '../image-catalog.mjs';
import { imageFingerprint } from '../image-fingerprint.mjs';
import { describeFingerprint, qualityFlags, reviewDuplicates, reviewRating } from '../image-review.mjs';
import { namingViews, suggestedImageName } from '../iris/naming.mjs';
import { characterScore } from '../image-catalog-analysis.mjs';
import { deleteValue, getValue, putValue } from './store.mjs';

export const ratingLabels = { general: 'Geral', sensitive: 'Sensível', questionable: 'Limítrofe', explicit: 'Explícita provável', uncertain: 'Classificação incerta' };
const percent = value => Math.round(value * 100) + '%';

// What the names alone say: an artwork id and, when the parent folder is "Nome (ID)", the artist.
export function pixivFacts(file, parentName = '') {
  const work = artworkId(file.name);
  const artist = artistId(parentName);
  if (!work && !artist) return null;
  return { work, workUrl: work ? artworkLink(work) : null, artist, artistUrl: artist ? artistLink(artist) : null, folder: artist ? parentName : null };
}

export function createRecognizer(client) {
  const results = new Map(); // id → { sample, analysis, vector, failed }
  let tagger = null;
  let embed = null;
  let references = null;
  let referenceLabel = '';
  let character = '';
  let groups = new Map();

  const entry = id => {
    if (!results.has(id)) results.set(id, {});
    return results.get(id);
  };

  async function useModel(model, tags) {
    const { createTagger } = await import('../image-catalog-tagger.mjs');
    tagger = await createTagger(model, tags);
    for (const value of results.values()) delete value.analysis;
    return true;
  }

  async function rememberModel(model, tags) {
    await Promise.all([putValue('models', 'model', model), putValue('models', 'tags', tags)]);
  }

  // The model chosen once in this browser comes back on the next visit.
  async function restoreModel() {
    const [model, tags] = await Promise.all([getValue('models', 'model'), getValue('models', 'tags')]);
    if (!(model instanceof Blob) || !(tags instanceof Blob)) return false;
    try { return await useModel(model, tags); } catch { return false; }
  }

  async function forgetModel() {
    tagger = null;
    for (const value of results.values()) delete value.analysis;
    await Promise.all([deleteValue('models', 'model'), deleteValue('models', 'tags')]);
  }

  async function setReference(blob, label) {
    const { visualEmbedder } = await import('../image-catalog-embedding.mjs');
    embed ??= await visualEmbedder();
    references = [await embed(blob)];
    referenceLabel = label;
    for (const value of results.values()) delete value.vector;
  }

  const clearReference = () => {
    references = null;
    referenceLabel = '';
    for (const value of results.values()) delete value.vector;
  };

  async function analyze(file, blob, signal) {
    const value = entry(file.id);
    if (!value.sample) value.sample = describeFingerprint(await imageFingerprint(blob));
    if (tagger && !value.analysis) {
      const views = await tagger.analyzeViews(blob, namingViews, signal);
      value.analysis = { ...views[0], rating: reviewRating(views), suggestion: suggestedImageName(views) };
    }
    if (references && !value.vector) value.vector = await embed(blob);
    value.failed = false;
  }

  const needs = file => {
    const value = results.get(file.id);
    return !value?.sample || (tagger && !value.analysis) || (references && !value.vector);
  };

  // Sequential on purpose: the tagger runs one session. The next image downloads while the current one is analysed.
  async function run(images, { signal, onProgress, onItem }) {
    const queue = images.filter(file => file.image && file.preview && needs(file)).slice(0, 400);
    let failed = 0;
    const load = file => client.image(file.id, Boolean(tagger), signal).then(blob => ({ blob }), error => ({ error }));
    let next = queue.length ? load(queue[0]) : null;
    for (const [index, file] of queue.entries()) {
      signal.throwIfAborted();
      onProgress(index, queue.length);
      const current = await next;
      next = queue[index + 1] ? load(queue[index + 1]) : null;
      try {
        if (current.error) throw current.error;
        await analyze(file, current.blob, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        entry(file.id).failed = true;
        failed++;
        if ([401, 403, 429].includes(error?.status)) throw error;
      }
      onItem(file.id);
    }
    onProgress(queue.length, queue.length);
    return { analyzed: queue.length - failed, failed, skipped: images.filter(file => file.image && !file.preview).length };
  }

  function refresh(images) {
    const samples = new Map([...results].filter(([, value]) => value.sample).map(([id, value]) => [id, value.sample]));
    groups = reviewDuplicates(images.filter(file => file.image), samples);
  }

  const scores = images => {
    const vectors = new Map([...results].filter(([, value]) => value.vector).map(([id, value]) => [id, value.vector]));
    return new Map(rankImages(images, vectors, references ?? []).map(({ image, score }) => [image.id, score]));
  };

  // Everything a card or the detail panel shows for a file, as small labelled facts.
  function describe(file, parentName, similarity = new Map()) {
    const value = results.get(file.id) ?? {};
    const facts = [];
    const pixiv = pixivFacts(file, parentName);
    if (pixiv?.work) facts.push({ lens: 'pixiv', tone: 'blue', text: 'Pixiv ' + pixiv.work });
    else if (pixiv?.artist) facts.push({ lens: 'pixiv', tone: 'blue', text: 'Artista ' + pixiv.artist });
    const [top] = value.analysis?.characters ?? [];
    if (top && top.score >= 0.5) facts.push({ lens: 'character', tone: 'green', text: top.name.replaceAll('_', ' ') + ' ' + percent(top.score) });
    if (character && value.analysis && characterScore(value.analysis.characters, character) >= 0.35) {
      facts.push({ lens: 'character', tone: 'green', text: 'Corresponde a ' + character });
    }
    if (similarity.has(file.id)) facts.push({ lens: 'similar', tone: 'green', text: 'Semelhança ' + percent(Math.max(0, similarity.get(file.id))) });
    if (groups.has(file.id)) facts.push({ lens: 'duplicate', tone: 'yellow', text: groups.get(file.id).exactGroup ? 'Cópia exata' : 'Parecida com outra' });
    for (const flag of qualityFlags(file, value.sample)) facts.push({ lens: 'quality', tone: 'yellow', text: flag });
    if (value.analysis?.rating && value.analysis.rating !== 'general') facts.push({ lens: 'rating', tone: 'yellow', text: ratingLabels[value.analysis.rating] });
    return { facts, value, pixiv };
  }

  return {
    get hasModel() { return Boolean(tagger); },
    get hasReference() { return Boolean(references); },
    get referenceLabel() { return referenceLabel; },
    set character(text) { character = text; },
    useModel, rememberModel, restoreModel, forgetModel, setReference, clearReference,
    run, refresh, describe, scores, result: id => results.get(id),
    forget: () => results.clear(),
  };
}
