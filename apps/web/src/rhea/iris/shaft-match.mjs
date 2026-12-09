// Character recognition against the owner's Shaft folder. Pure functions: the browser module computes the
// features and keeps the index; these decide labels and matches, so they run the same in tests.
import { artworkId } from '../pixiv.mjs';
import { imageNameStem, needsImageName } from './naming.mjs';

// Tags that describe the picture rather than who is in it.
const generic = /^(?:オリジナル|創作|女の子|男の子|少女|イラスト|落書き|らくがき|ファンアート|fan ?art|fanart|original|illustration|girl|boy|cute|art|drawing|sketch|wip|pixiv|r-?18g?|.*users入り|.*user入り|.*0+users.*|\d+)$/i;
const key = text => text.normalize('NFKC').toLowerCase().replace(/[\s_]+/g, ' ').trim();

function label(text, source, weight) {
  const clean = imageNameStem(String(text ?? ''));
  if (clean.length < 2 || generic.test(clean) || !/\p{L}/u.test(clean)) return null;
  return { key: key(clean), text: clean, source, weight };
}

// What an indexed file says about itself: its name (when descriptive), embedded title and keywords, and Pixiv tags.
// Pixiv writes characters as "Name(Work)"; those weigh more than plain tags, which can also be a work or a theme.
export function shaftLabels(name, { title = '', keywords = [], tags = [] } = {}) {
  const found = [];
  const stem = String(name ?? '').replace(/\.[a-z0-9]{2,5}$/i, '');
  const work = artworkId(name);
  const own = work ? stem.replace(new RegExp('[ _-]*' + work + '(?:[ _]p\\d+)?$', 'i'), '') : stem;
  if (!needsImageName(name ?? '') && !/^\d*$/.test(own.trim())) found.push(label(own, 'nome', 3));
  if (title) found.push(label(title, 'metadados', 3));
  for (const word of keywords) found.push(label(word, 'metadados', 1.5));
  for (const { tag, en } of tags) {
    const character = /[(（].+[)）]$/.test(tag);
    found.push(label(en || tag, 'Pixiv', character ? 3 : 1));
  }
  const unique = new Map();
  for (const item of found) if (item && (!unique.has(item.key) || unique.get(item.key).weight < item.weight)) unique.set(item.key, item);
  return [...unique.values()].slice(0, 24);
}

export function cosine(left, right) {
  let dot = 0;
  for (let index = 0; index < left.length; index++) dot += left[index] * right[index];
  return dot;
}

// Histogram intersection of two normalized colour profiles.
export function colorSimilarity(left, right) {
  let sum = 0;
  for (let index = 0; index < left.length; index++) sum += Math.min(left[index], right[index]);
  return sum;
}

// 12 hues × 2 saturations × 2 brightness levels, plus 4 bins for greys. Background-like pixels (nearly white or black)
// count less, so hair, eyes and clothes dominate: the physical traits that stay the same from one artist to another.
export function colorProfile(pixels) {
  const bins = new Float32Array(52);
  let total = 0;
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const r = pixels[offset] / 255, g = pixels[offset + 1] / 255, b = pixels[offset + 2] / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
    const saturation = max ? delta / max : 0;
    let bin;
    if (saturation < 0.18 || max < 0.12) bin = 48 + Math.min(3, Math.floor(max * 4));
    else {
      let hue = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
      hue = (hue * 60 + 360) % 360;
      bin = Math.floor(hue / 30) * 4 + (saturation > 0.55 ? 2 : 0) + (max > 0.6 ? 1 : 0);
    }
    const weight = (max > 0.94 && saturation < 0.08) || max < 0.06 ? 0.15 : 1;
    bins[bin] += weight;
    total += weight;
  }
  if (total) for (let index = 0; index < bins.length; index++) bins[index] /= total;
  return bins;
}

const visualWeight = 0.75;
// Below this, not even a tentative name is shown.
const looseFloor = 0.3;
const neighbours = 15;

// entries: [{ id, labels, vector, color, exact }]. query: { vector, color }. exact(entry) tells whether the query is
// the same artwork as the entry (fingerprint match). Votes use the similarity sharpened and the label's rarity, so a
// tag on every image (the game's name, "girl") cannot outvote a character tag that several close neighbours share.
export function matchShaft(query, entries, { exact = () => false, loose = false } = {}) {
  const labelled = entries.filter(entry => entry.labels?.length && entry.vector);
  if (!labelled.length) return null;
  for (const entry of labelled) {
    if (!exact(entry)) continue;
    const best = [...entry.labels].sort((left, right) => right.weight - left.weight)[0];
    return { name: best.text, kind: 'Shaft · mesma arte', score: 1, source: entry.id };
  }
  const frequency = new Map();
  for (const entry of labelled) for (const item of entry.labels) frequency.set(item.key, (frequency.get(item.key) ?? 0) + 1);
  const scored = labelled.map(entry => ({ entry,
    score: visualWeight * cosine(query.vector, entry.vector) + (1 - visualWeight) * colorSimilarity(query.color, entry.color) }))
    .sort((left, right) => right.score - left.score).slice(0, neighbours);
  const votes = new Map();
  let strengthTotal = 0;
  for (const { entry, score } of scored) {
    const strength = Math.max(0, score) ** 6;
    strengthTotal += strength;
    for (const item of entry.labels) {
      // A label on most of the folder (a theme, "beautiful girl") names nobody.
      if (labelled.length >= 20 && frequency.get(item.key) / labelled.length > 0.6) continue;
      const current = votes.get(item.key) ?? { text: item.text, vote: 0, support: 0, count: 0 };
      current.vote += strength * item.weight * Math.log(1 + labelled.length / frequency.get(item.key));
      current.support += strength;
      current.count++;
      votes.set(item.key, current);
    }
  }
  const [first, second] = [...votes.values()].sort((left, right) => right.vote - left.vote);
  if (!first || !strengthTotal) return null;
  // loose: the closest name is still worth showing for the owner to confirm, never used on its own.
  const tentative = () => loose && scored[0].score >= looseFloor
    ? { name: first.text, kind: 'Shaft · provável, confira', score: Math.min(1, scored[0].score), tentative: true } : null;
  if (scored[0].score < 0.55) return tentative();
  // support: how much of the neighbourhood, by closeness, carries this label.
  // One neighbour is not a pattern: a name needs two agreeing images unless the closest one is very close.
  if ((first.count < 2 && scored[0].score < 0.8) || first.support / strengthTotal < 0.35 ||
      (second && first.vote < 1.4 * second.vote)) return tentative();
  return { name: first.text, kind: 'Shaft · ' + first.count + ' imagens parecidas', score: Math.min(1, scored[0].score) };
}

// Names or keywords the owner types for a gallery ("Kafka, Phrolova"). Accents and case do not matter.
export const hintKey = text => key(String(text ?? '')).normalize('NFD').replace(/\p{M}/gu, '');
export const maxHints = 12;

export function parseHints(text) {
  const unique = new Map();
  for (const part of String(text ?? '').split(/[,;\n]+/)) {
    const clean = part.trim().replace(/\s+/g, ' ');
    const found = hintKey(clean);
    if (found.length >= 2 && !unique.has(found)) unique.set(found, clean);
  }
  return [...unique.values()].slice(0, maxHints);
}

// Everything an entry says about itself, as searchable keys: labels, file name, folder, title, keywords, Pixiv tags.
function haystack(entry) {
  return [...(entry.labels ?? []).map(item => item.text), entry.name, entry.folder, entry.title, ...(entry.keywords ?? []),
    ...(entry.tags ?? []).flatMap(tag => [tag.tag, tag.en])].filter(Boolean).map(hintKey);
}

// The Shaft images each hint points at. A hint is the typed text, or { hint, aliases, kind, name } once its other
// names are known ("Marcille" → "Marcille Donato", "マルシル"): Pixiv tags often exist only in Japanese. Its display
// name is the label carrying one of those names that most images share, so "kafka" becomes "Kafka (Honkai Star Rail)".
const usableAlias = alias => /[^\x00-\x7f]/.test(alias) ? alias.length >= 2 : alias.length >= 3;

export function hintGroups(hints, entries) {
  const searchable = entries.map(entry => ({ entry, keys: haystack(entry) }));
  return hints.map(value => {
    const { hint, aliases = [], kind = 'name', name: known = '' } = typeof value === 'string' ? { hint: value } : value;
    const needles = [...new Set([hint, ...aliases].map(hintKey).filter(usableAlias))];
    const found = searchable.filter(({ keys }) => keys.some(text => needles.some(needle => text.includes(needle)))).map(({ entry }) => entry);
    const names = new Map();
    for (const entry of found) {
      for (const item of entry.labels ?? []) {
        if (needles.some(needle => hintKey(item.text).includes(needle))) names.set(item.text, (names.get(item.text) ?? 0) + 1);
      }
    }
    const name = [...names].sort((left, right) => right[1] - left[1])[0]?.[0] ?? (known || hint);
    return { hint, name, kind, entries: found };
  });
}

const hintNeighbours = 25;
// Below this, an image is not like any hinted character, whatever the ranking says.
const hintFloor = 0.45;
const similarity = (query, entry) => visualWeight * cosine(query.vector, entry.vector) +
  (1 - visualWeight) * colorSimilarity(query.color, entry.color);

// With hints, the question is narrower: which of these characters is this? The image is compared with the whole
// index, and each hint counts the close neighbours it owns. A small group (a few dozen images among thousands) that
// owns several of the 25 nearest images is a pattern, not chance. Without that, a clearly closer group still wins.
export function matchHinted(query, groups, entries, { exact = () => false, loose = false } = {}) {
  const usable = groups.filter(group => group.entries.length);
  if (!usable.length) return null;
  for (const group of usable) {
    if (group.entries.some(entry => entry.vector && exact(entry))) return { name: group.name, kind: 'Shaft · mesma arte', score: 1 };
  }
  const scores = new Map();
  for (const entry of entries) if (entry.vector) scores.set(entry, similarity(query, entry));
  const nearest = [...scores].sort((left, right) => right[1] - left[1]).slice(0, hintNeighbours);
  const ranked = usable.map(group => {
    const members = new Set(group.entries);
    const close = nearest.filter(([entry]) => members.has(entry));
    const own = group.entries.filter(entry => scores.has(entry)).map(entry => scores.get(entry)).sort((left, right) => right - left);
    const top = own.slice(0, 3);
    return { group, count: close.length, weight: close.reduce((sum, [, score]) => sum + Math.max(0, score) ** 6, 0),
      mean: top.length ? top.reduce((sum, score) => sum + score, 0) / top.length : 0 };
  });
  const byWeight = [...ranked].sort((left, right) => right.weight - left.weight);
  const [first, second] = byWeight;
  // lift: how many more of the nearest images the group owns than its size alone would give it by chance.
  const lift = first.count / nearest.length / (first.group.entries.length / scores.size);
  // A work spans many characters, so its images are spread wider; it needs less concentration than one character.
  const minimumLift = first.group.kind === 'work' ? 1.5 : 2;
  if (first.count >= 2 && first.mean >= hintFloor && lift >= minimumLift && (!second || first.weight >= 1.4 * second.weight)) {
    // A work ("Dungeon Meshi") narrows the search; the character comes from the work's own images.
    if (first.group.kind === 'work') {
      const inside = matchShaft(query, first.group.entries.filter(entry => entry.labels?.length && entry.vector));
      return inside ? { ...inside, kind: 'Shaft · obra digitada, ' + inside.kind.replace(/^Shaft · /, '') }
        : { name: first.group.name, kind: 'Shaft · obra digitada, personagem não identificada', score: Math.min(1, first.mean) };
    }
    return { name: first.group.name, kind: 'Shaft · nome digitado, ' + first.count + ' imagens parecidas', score: Math.min(1, first.mean) };
  }
  const [closest, runnerUp] = [...ranked].sort((left, right) => right.mean - left.mean);
  if (closest.group.kind !== 'work' && closest.mean >= 0.6 && (!runnerUp || closest.mean - runnerUp.mean >= 0.03)) {
    return { name: closest.group.name, kind: 'Shaft · nome digitado', score: Math.min(1, closest.mean) };
  }
  // The typed name the image is closest to, for the owner to confirm: shown, never applied on its own.
  if (loose && closest.mean >= looseFloor && (!runnerUp || closest.mean > runnerUp.mean)) {
    return { name: closest.group.name, kind: 'Shaft · provável entre os nomes digitados, confira', score: Math.min(1, closest.mean), tentative: true };
  }
  return null;
}

// Every distinct label in the index, with how many images carry it: the vocabulary for suggestions while typing.
export function nameIndex(entries) {
  const names = new Map();
  for (const entry of entries) {
    for (const item of entry.labels ?? []) {
      const found = hintKey(item.text);
      const current = names.get(found) ?? { key: found, name: item.text, count: 0, weight: 0,
        words: found.split(/[^\p{L}\p{N}]+/u).filter(Boolean) };
      current.count++;
      current.weight = Math.max(current.weight, item.weight);
      names.set(found, current);
    }
  }
  return [...names.values()];
}

const score = item => item.count * (item.weight >= 3 ? 2 : 1);

// Names that start with what is being typed ("ph" → "Phrolova (Wuthering Waves)", "ha" → "Hatsune Miku"), or have a
// word that does. Whole-name matches come first, then the most frequent, with character tags ("Name(Work)") counting
// double over works and themes.
export function suggestNames(index, term, { exclude = [], limit = 6 } = {}) {
  const needle = hintKey(term);
  if (needle.length < 2) return [];
  const skip = new Set(exclude.map(hintKey));
  return index.filter(item => !skip.has(item.key))
    .map(item => ({ item, rank: item.key.startsWith(needle) ? 0 : item.words.some(word => word.startsWith(needle)) ? 1 : -1 }))
    .filter(({ rank }) => rank >= 0)
    .sort((left, right) => left.rank - right.rank || score(right.item) - score(left.item) ||
      left.item.name.localeCompare(right.item.name))
    .slice(0, limit).map(({ item }) => ({ name: item.name, count: item.count }));
}
