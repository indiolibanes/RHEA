// The recognition engine shared by the Íris and the RHEA Drive catalog. One chain for both:
// what the owner taught (corrections and confirmations, kept in this browser) → the file's own metadata → the same artwork online (IQDB/SauceNAO → Danbooru) → the owner's Shaft folder, searched
// with every name the typed characters go by (Danbooru tags and wiki, MyAnimeList) → an optional local model.
// Names that do not pass the confidence bar come back tentative: shown for confirmation, never applied alone.
import { apiPath, host } from '../host.mjs';
import { automaticName } from './auto-name.mjs';
import { imageFeatures, loadEmbedder, shaftMatcher } from './shaft-index.mjs';
import { lessons, saveLesson } from './learning.mjs';
import { aliasMap, canonicalName, exactLesson, learnedAliases, makeLesson } from './learning-core.mjs';

const transient = new Set([502, 503, 504]);

// POST to the Íris route. A bare 502/503/504 (a platform page, not Íris JSON) is transient: repeated once.
export async function irisApi(data, signal, attempt = 0) {
  const response = await fetch(apiPath('iris'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    cache: 'no-store', credentials: 'same-origin', signal,
  });
  if (response.ok && response.headers.get('Content-Type')?.includes(data.mode === 'file' ? 'image/' : 'application/json')) return response;
  const failure = await response.json().catch(() => null);
  if (!failure?.error && transient.has(response.status) && attempt < 1 && data.mode !== 'file') {
    await new Promise(resolve => setTimeout(resolve, 1500));
    signal?.throwIfAborted();
    return irisApi(data, signal, attempt + 1);
  }
  const error = new Error(failure?.error || (response.ok ? 'A Íris recebeu uma resposta inesperada.'
    : transient.has(response.status)
      ? 'A hospedagem não respondeu a esta consulta (HTTP ' + response.status + '). Tente de novo em instantes.'
      : 'O servidor da Íris não respondeu como esperado (HTTP ' + response.status + ').'));
  error.status = response.status;
  error.code = failure?.code;
  throw error;
}

export const pause = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

// The indexes refuse the 7–24 MB originals that galleries serve: the browser sends a 640 px JPEG.
export async function thumbnail(blob) {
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

const itemKey = item => item.token ?? item.key ?? item.name;

// Spaced-out reverse searches; a pause request from a source stops them for the rest of the operation.
// run.reasons keeps, per image, why nothing was found. Gallery items carry their signed token; Drive files do not
// need one, since the browser sends the thumbnail itself.
export function onlineSession(signal, { onThumbnail } = {}) {
  let last = 0;
  let paused = false;
  const reasons = new Map();
  async function run(item, blob) {
    const key = itemKey(item);
    if (paused) { reasons.set(key, 'Busca online em pausa: a fonte pediu um intervalo.'); return null; }
    const thumb = blob && await thumbnail(blob);
    if (thumb) onThumbnail?.(item, thumb);
    if (!thumb && !item.token) return null;
    const wait = last + 2500 - Date.now();
    if (wait > 0) await pause(wait, signal);
    last = Date.now();
    try {
      const response = thumb
        ? await fetch(apiPath('iris'), { method: 'POST',
          headers: { 'Content-Type': 'image/jpeg', ...(item.token && { 'X-Iris-Token': item.token }) },
          body: thumb, cache: 'no-store', credentials: 'same-origin', signal })
        : await irisApi({ mode: 'identify', token: item.token }, signal);
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        throw Object.assign(new Error(failure?.error || 'HTTP ' + response.status), { status: response.status });
      }
      const result = await response.json();
      if (!result.match) reasons.set(key, 'Sem correspondência online (' + (result.notes ?? []).join('; ') + ').');
      return result.match ?? null;
    } catch (error) {
      signal.throwIfAborted();
      if (error.status === 429) paused = true;
      reasons.set(key, 'A busca online falhou: ' + error.message);
      return null;
    }
  }
  run.reasons = reasons;
  return run;
}

// Other names of each typed name: Danbooru tag and wiki names (often the Japanese ones Pixiv uses) and MyAnimeList
// (name in kanji, nicknames, the anime). Asked once per name and kept in this browser for 30 days.
const namesKey = host.storage + '-iris-other-names';
const namesTtl = 30 * 24 * 3600_000;
const lookups = new Map();
let namesCache = {};
try { namesCache = JSON.parse(localStorage.getItem(namesKey) || '{}') ?? {}; } catch { /* Start empty. */ }

export function knownNames(hint) {
  const saved = namesCache[hint.toLowerCase()];
  return saved && Date.now() - saved.at < namesTtl ? saved.matches : null;
}

export function otherNamesFor(hint) {
  const id = hint.toLowerCase();
  const saved = knownNames(hint);
  if (saved) return Promise.resolve(saved);
  if (!lookups.has(id)) {
    lookups.set(id, irisApi({ mode: 'names', term: hint }).then(response => response.json()).then(({ matches }) => {
      const list = Array.isArray(matches) ? matches : [];
      namesCache[id] = { at: Date.now(), matches: list };
      try { localStorage.setItem(namesKey, JSON.stringify(namesCache)); } catch { /* Kept for this visit only. */ }
      return list;
    }).catch(error => { lookups.delete(id); throw error; }));
  }
  return lookups.get(id);
}

// A hint becomes { hint, aliases, kind, name }: the top match decides whether it is a character or a work, and only
// matches of that kind lend their names. MyAnimeList characters also lend their anime's title as context.
export function expandedHint(hint, matches) {
  if (!matches) return { hint, lookup: 'pending', online: [] };
  const kind = matches[0]?.kind ?? 'name';
  const same = matches.filter(match => match.kind === kind);
  return { hint, aliases: same.flatMap(match => match.aliases ?? []), kind: kind === 'work' ? 'work' : 'name',
    name: same[0]?.name ?? '', online: same, lookup: 'done' };
}

// The owner's corrections also say what a name goes by ("baal" is Raiden Shogun), whatever the online lookup answers.
export const resolveHints = async hints => {
  const taught = await lessons();
  const learned = hint => learnedAliases(hint, taught);
  return Promise.all(hints.map(hint => otherNamesFor(hint)
    .then(matches => expandedHint(hint, matches))
    .catch(error => ({ ...expandedHint(hint, []), lookup: 'failed', error: error.message }))
    .then(expanded => ({ ...expanded, aliases: [...(expanded.aliases ?? []), ...learned(hint)] }))));
};

// The owner says what an image is. Saved with the image's features, it becomes a reference for the next recognitions;
// without the visual model (it failed to load) only the fingerprint is kept, which still recognises the same image.
// previousKind: 'source' for a name from the artist or file, 'guess' for one the Íris suggested.
export async function teach(blob, name, { previous = '', previousKind = '', confirmed = false } = {}) {
  let features;
  try { features = await imageFeatures(blob, await loadEmbedder()); } catch { features = await imageFeatures(blob, null); }
  const lesson = makeLesson({ name, previous, previousKind, features, confirmed });
  if (!lesson) throw new Error('Digite o nome da personagem com pelo menos duas letras.');
  const saved = await saveLesson(lesson);
  return { lesson: saved, visual: Boolean(features.vector) };
}

// The owner's name for exactly this image, if they taught one; cheap (no visual model).
export async function taught(blob) {
  const all = await lessons();
  if (!all.length) return null;
  return exactLesson(await imageFeatures(blob, null), all);
}

export async function canonical(title) {
  return canonicalName(aliasMap(await lessons()), title);
}

// The Shaft matcher for one operation, with the typed names resolved; loaded once and only if an image gets that far.
export function shaftSession(hints = []) {
  let pending;
  return () => pending ??= resolveHints(hints).then(shaftMatcher).catch(() => null);
}

// One operation of the engine. name(item, blob) runs the whole chain for one image; reasons tells why an image got
// no name. item: a gallery item ({ token, name, title, ... }) or a Drive file ({ key: id, name }).
export function recognition({ signal, hints = [], online = true, loadTagger, onThumbnail } = {}) {
  const identify = online ? onlineSession(signal, { onThumbnail }) : null;
  const shaft = shaftSession(hints);
  return {
    identify,
    shaft,
    reasons: identify?.reasons ?? new Map(),
    taught: blob => taught(blob),
    canonical,
    name: (item, blob) => automaticName(item, blob, { identify, shaft, loadTagger, signal, taught, canonical }),
  };
}
