// What the Íris learns from its owner. Every correction (or confirmation) becomes a taught image: its visual features
// plus the name the owner gave it. Taught images join the Shaft index as references with more weight than any tag, so
// each correction improves the next recognition, and every confirmed recognition becomes one more reference.
// Pure functions: the browser module keeps the database, these decide what a lesson is and how it is used.
import { cosine, colorSimilarity, hintKey } from './shaft-match.mjs';
import { imageNameStem, needsImageName } from './naming.mjs';
import { fingerprintDistance } from '../image-fingerprint.mjs';

// A correction counts more than a confirmation, and both count more than a Pixiv tag (3).
export const lessonWeights = { corrected: 6, confirmed: 4 };
export const maxLessons = 2000;
// Same rule the Shaft uses to say two files are the same artwork.
const sameFingerprint = (left, right) => Boolean(left && right) && fingerprintDistance(left, right, 0.12) <= 0.03;
const visualWeight = 0.75;
// How alike a new image must be to a corrected one for the corrected one's rejected names to be ruled out.
export const blockSimilarity = 0.75;

const similarity = (query, lesson) => visualWeight * cosine(query.vector, lesson.vector) +
  (1 - visualWeight) * colorSimilarity(query.color, lesson.color);

// What a file name says about the image, when it says anything: "baal.png" → "baal"; opaque names and bare ids → "".
// A trailing Pixiv id is dropped ("Kafka 12345678_p0.png" → "Kafka").
export function sourceStem(filename) {
  if (needsImageName(String(filename ?? ''))) return '';
  const stem = imageNameStem(String(filename ?? '')).replace(/[ _-]*\d{6,}(?:[ _]p\d+)?$/i, '').trim();
  return validName(stem);
}

function validName(text) {
  const name = imageNameStem(String(text ?? ''));
  return name.length >= 2 && /\p{L}/u.test(name) ? name : '';
}

// previousKind: 'source' when the previous name came from the artist or the file ("baal"), 'guess' when it came from
// the Íris ("Ethyria"). A source name becomes an alias of the right name; a wrong guess is remembered as rejected.
export function makeLesson({ name, previous = '', previousKind = '', features = {}, confirmed = false, now = Date.now(), id } = {}) {
  const clean = validName(name);
  if (!clean) return null;
  const old = validName(previous);
  const different = old && hintKey(old) !== hintKey(clean);
  return {
    id: id ?? now.toString(36) + Math.random().toString(36).slice(2, 8),
    name: clean, key: hintKey(clean), source: confirmed ? 'confirmed' : 'corrected',
    from: different && previousKind === 'source' ? [{ name: old, key: hintKey(old) }] : [],
    rejected: different && previousKind === 'guess' ? [old] : [],
    vector: features.vector ?? null, color: features.color ?? null, fingerprint: features.fingerprint ?? null, at: now,
  };
}

export const sameImage = (left, right) => sameFingerprint(left.fingerprint, right.fingerprint);

const unionBy = (first, second, keyOf) => {
  const seen = new Map();
  for (const item of [...first, ...second]) if (!seen.has(keyOf(item))) seen.set(keyOf(item), item);
  return [...seen.values()];
};

// Adds a lesson to the owner's set. The same image taught again replaces the old lesson (the newest name wins; the
// previous name becomes rejected; the aliases are kept). Past the cap, confirmations go first, oldest first.
// Returns { saved, removed }: the lesson to store and the ids to delete.
export function addLesson(existing, lesson) {
  const removed = [];
  let saved = lesson;
  const twin = existing.find(other => sameImage(other, lesson));
  if (twin) {
    const rejected = unionBy([...twin.rejected, ...(twin.key !== lesson.key ? [twin.name] : [])], lesson.rejected, hintKey)
      .filter(name => hintKey(name) !== lesson.key);
    saved = { ...lesson, id: twin.id, from: unionBy(twin.from, lesson.from, item => item.key).filter(item => item.key !== lesson.key),
      rejected, vector: lesson.vector ?? twin.vector, color: lesson.color ?? twin.color,
      source: twin.source === 'corrected' || lesson.source === 'corrected' ? 'corrected' : 'confirmed' };
  }
  const rest = existing.filter(other => other.id !== saved.id);
  if (rest.length + 1 > maxLessons) {
    const order = [...rest].sort((left, right) => (left.source === 'confirmed' ? 0 : 1) - (right.source === 'confirmed' ? 0 : 1) || left.at - right.at);
    removed.push(...order.slice(0, rest.length + 1 - maxLessons).map(other => other.id));
  }
  return { saved, removed };
}

// A lesson as an index entry, so every matcher (exact, typed names, whole folder, tentative) can use it as it uses the Shaft.
export const lessonEntry = lesson => ({
  id: 'ensinado:' + lesson.id, name: lesson.name, folder: '', title: '', keywords: [], tags: [], lesson: true,
  labels: [{ key: lesson.key, text: lesson.name, source: 'ensinado', weight: lessonWeights[lesson.source] ?? lessonWeights.confirmed }],
  vector: lesson.vector, color: lesson.color, fingerprint: lesson.fingerprint,
});

// The owner already taught this very image: their name wins over everything, the artist's title included.
export function exactLesson(query, lessons) {
  const found = lessons.filter(lesson => sameFingerprint(query.fingerprint, lesson.fingerprint)).sort((left, right) => right.at - left.at)[0];
  if (!found) return null;
  return { name: found.name, kind: found.source === 'corrected' ? 'Aprendido · você corrigiu esta imagem' : 'Aprendido · você confirmou esta imagem', score: 1 };
}

// How alike an image must be to one the owner taught for the name to be used at once; two taught images of the same
// name that are both close count as a pattern; and the floor below which not even a suggestion is shown.
export const taughtStrong = 0.8;
export const taughtAgree = 0.7;
export const taughtFloor = 0.5;

// The owner's lessons answer first, before the Shaft: they are what the owner said, not what a tag guessed.
// loose: a name worth showing for confirmation (never applied alone); a confirmation then becomes one more lesson.
export function matchTaught(query, lessons, { loose = false } = {}) {
  if (!query.vector || !query.color) return null;
  const byName = new Map();
  for (const lesson of lessons) {
    if (!lesson.vector || !lesson.color) continue;
    const score = similarity(query, lesson);
    const current = byName.get(lesson.key) ?? { name: lesson.name, best: -Infinity, close: 0 };
    current.best = Math.max(current.best, score);
    if (score >= taughtAgree) current.close++;
    byName.set(lesson.key, current);
  }
  const [first, second] = [...byName.values()].sort((left, right) => right.best - left.best);
  if (!first) return null;
  // Two different names equally close are not a pattern.
  const lead = !second || first.best - second.best >= 0.03;
  if (lead && (first.best >= taughtStrong || first.close >= 2)) {
    return { name: first.name, score: Math.min(1, first.best), kind: 'Aprendido · parecida com ' +
      (first.close > 1 ? first.close + ' imagens que você ensinou' : 'uma imagem que você ensinou') };
  }
  if (loose && first.best >= taughtFloor && (!second || first.best > second.best)) {
    return { name: first.name, score: Math.min(1, first.best), tentative: true, kind: 'Aprendido · provável, confira' };
  }
  return null;
}

// How alike the closest of these entries is to the query: a taught name is only applied at once when its image is about
// as close as the closest Shaft image, so a blue figure is not called Galbrena because one green picture was taught.
export const closest = (query, entries) => entries.reduce((best, entry) =>
  entry.vector && entry.color ? Math.max(best, similarity(query, entry)) : best, 0);
export const taughtMargin = 0.03;
// So alike that no Shaft image can outweigh it.
export const taughtCertain = 0.95;

// Names the owner has said do not belong to images that look like this one ("Ethyria" for a Galbrena).
export function blockedNames(query, lessons) {
  const blocked = new Set();
  if (!query.vector || !query.color) return blocked;
  for (const lesson of lessons) {
    if (!lesson.rejected?.length || !lesson.vector || !lesson.color) continue;
    if (similarity(query, lesson) >= blockSimilarity) for (const name of lesson.rejected) blocked.add(hintKey(name));
  }
  return blocked;
}

// Entries without the blocked names among their labels, for one query. Untouched entries are shared, not copied.
export function withoutLabels(entries, blocked) {
  if (!blocked.size) return entries;
  return entries.map(entry => entry.labels?.some(label => blocked.has(hintKey(label.text)))
    ? { ...entry, labels: entry.labels.filter(label => !blocked.has(hintKey(label.text))) } : entry);
}

// What the artist or the file called an image → the name the owner gave it ("baal" → "Raiden Shogun"). Newest lesson wins.
export function aliasMap(lessons) {
  const map = new Map();
  for (const lesson of [...lessons].sort((left, right) => left.at - right.at)) {
    for (const alias of lesson.from ?? []) map.set(alias.key, lesson.name);
  }
  return map;
}

export const canonicalName = (map, title) => map.get(hintKey(title)) ?? null;

// Other names a typed name goes by, according to the owner's corrections: both directions ("baal" ↔ "Raiden Shogun").
export function learnedAliases(hint, lessons) {
  const key = hintKey(hint);
  const found = new Map();
  for (const lesson of lessons) {
    const names = [lesson.name, ...(lesson.from ?? []).map(alias => alias.name)];
    if (names.some(name => hintKey(name) === key)) for (const name of names) if (hintKey(name) !== key) found.set(hintKey(name), name);
  }
  return [...found.values()];
}
