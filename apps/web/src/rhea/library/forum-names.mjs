import { readSeriesAnnotation } from './series-annotations.mjs';

const extension = /\.(?:mkv|mp4|webm|avi|ass|srt|m4v|mov|ts)$/i;

// Films above Telegram's 4 GB limit travel compressed and split: "….7z.001", "….part2.rar", "….zip", "….mkv.003".
// The release name is the same for every part; the part number orders them.
const archiveSuffixes = [
  [/\.part0*(\d{1,3})\.rar$/iu, match => Number(match[1])],
  [/\.(?:7z|zip|rar|mkv|mp4|avi|webm)\.0*(\d{1,3})$/iu, match => Number(match[1])],
  [/\.z0*(\d{1,2})$/iu, match => Number(match[1])],
  [/\.r0*(\d{1,2})$/iu, match => Number(match[1]) + 2],
  [/\.(?:7z|zip|rar)$/iu, () => undefined],
];
export function archivePart(filename) {
  const value = String(filename ?? '');
  for (const [pattern, part] of archiveSuffixes) {
    const match = pattern.exec(value);
    if (match) return { base: value.slice(0, match.index), suffix: match[0], part: part(match), archive: true };
  }
  return { base: value, suffix: '', archive: false };
}
const keyFor = value => archivePart(value.normalize('NFC')).base.replace(extension, '');
const tags = value => [...new Set([...value.matchAll(/\[([a-f0-9]{8})\]|\(([a-f0-9]{8})\)/giu)]
  .map(match => (match[1] ?? match[2]).toUpperCase()))];
const tokenCrc = /(?:^|[^\p{L}\p{N}])([a-f0-9]{8})(?=$|[^\p{L}\p{N}])/giu;
const episodeToken = /(?:^| )(?:e|ep)?\d{1,4}(?:v\d+)?(?= |$)/giu;
const endsInEpisode = /(?:^| )(?:e|ep)?\d{1,4}(?:v\d+)?$/iu;
const technicalTag = /[\[(](?:\d{3,4}(?:p|x\d{3,4})|bd(?:rip)?|blu-?ray|web(?:-?dl|rip)?|dvd(?:rip)?|h\.?26[45]|x26[45]|hevc|avc|hi10p|flac|aac|opus|softsub|[a-f0-9]{8})(?=[^\p{L}\p{N}]|$)/iu;
function releaseHead(name) {
  const start = /^\[[^\[\]]+\]/u.exec(name)?.[0].length ?? 0;
  const index = name.slice(start).search(technicalTag);
  return transportKey(index < 0 ? name : name.slice(0, start + index));
}
const bracketedPrefix = /^\[([^\[\]]+)\][ ._-]*/u;
const episodePlaceholder = /\[XX\]/giu;
const knownFansub = /^(Infinite[ ._]+Fansub)[ ._-]+(?=\S)/iu;
const fileLine = /^(?:\[[^\[\]]+\]|#[^_\s]+_).*(?:\[[^\[\]]+\]|\([a-f0-9]{8}\))(?:v\d+)?$/iu;
const prefixKey = value => value.toLowerCase().replace(/[ ._]+/gu, ' ');
const seasonHeading = /^(?:(\d{1,3})(?:st|nd|rd|th|[ªº])?\s+(?:Season|Temporada)|(?:Season|Temporada)\s+(\d{1,3}))\b/iu;
const collectionHeading = /^(?:animes?|missing|(?:(?:letter|letra)\s+)?[a-z])$/iu;
// "## Movies" lists films one per line, inside folders such as "### Standalone" or "### Studio Ghibli"; a deeper
// heading ("#### Byousoku 5 Centimeter") is one work with several files.
const movieCollection = /^(?:movies?|films?|filmes?|longas?(?:[ -]metragens?)?)$/iu;
const editionWords = /\b(?:movies?|films?|filmes?|ovas?|oads?|onas?|specials?|especial|especiais|extras?|spin[ -]?off|gekijouban)\b/iu;
const movieEdition = /\b(?:movies?|films?|filmes?|gekijouban)\b/iu;

function singleEntry(entries) {
  if (entries.size === 1) return entries.values().next().value;
  const candidates = [...entries.values()];
  const films = candidates.filter(entry => entry.film);
  const [film] = films;
  // A film can appear both under its series' Movie subsection and in the Movies index.
  if (films.length === 1 && candidates.every(entry => entry === film ||
      (keyFor(entry.name) === keyFor(film.name) && movieEdition.test(entry.edition ?? '') &&
        entry.series && compactKey(film.series).startsWith(compactKey(entry.series))))) return film;
}

// "2nd Season — Kaguya-sama wa Kokurasetai?: …", "OVA 1: Kako-hen", "Biyori (Especial)", "Movie": the season,
// the edition and the provider title written after an em dash.
function sectionOf(title) {
  const ordinal = seasonHeading.exec(title);
  const alternate = /\s[—–]\s(.+)$/u.exec(title)?.[1]?.trim();
  return { section: title, season: ordinal ? Number(ordinal[1] ?? ordinal[2]) : undefined,
    edition: editionWords.test(title.replace(/\s[—–]\s.+$/u, '')) ? title.replace(/\s[—–]\s.+$/u, '').trim() : undefined,
    alternate: alternate && alternate.length <= 160 ? alternate : undefined };
}

// Telegram filenames can contain percent escapes and flatten brackets, spaces and punctuation into underscores
// or drop them ("[WF] Kusuriya no Hitorigoto - 19 [BD Ma10p]" → "WF_Kusuriya_no_Hitorigoto_19_BD_Ma10p").
// The transport key keeps only letters and digits, so both spellings meet.
function transportKey(value) {
  try { value = decodeURIComponent(value); } catch { /* Keep a literal percent sign. */ }
  return keyFor(value.normalize('NFKC')).replace(/^#(?=[^_\s]+[_\s])/u, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
// Telegram may also glue neighbouring words when it drops a bracket ("FLAC][8908" → "FLAC8908"). The compact
// key keeps letters and digits only, with no separators at all.
const compactKey = value => transportKey(value.replace(/['’`´]/gu, '')).replace(/ /gu, '');
// Some clients also drop accents ("FênixFansub" → "FenixFansub", "Pâncreas" → "Pancreas"): the last fallback compares
// the compact key without combining marks.
const foldedKey = value => compactKey(value).normalize('NFD').replace(/\p{M}+/gu, '');
const withoutSpaces = value => value.replace(/ /gu, '');
// A name cut short by the client ("…Osananajimi_Datta_Ken_-_0") keeps its beginning: it is read as the start of one
// reference name only when a good part of the name is there and a real piece is missing, so "… 01" never becomes "… 01v2".
const truncationMinimum = 40;
const truncationLoss = 8;

// A filename shortened by a client keeps its beginning: accept it when it is the start of exactly one reference
// name, covers most of it and still includes the episode number.
const shortenedMatch = (key, keys) => {
  if (key.length < 24 || !/ \d{1,4}(?: |$)/u.test(key)) return undefined;
  const found = keys.filter(candidate => candidate.length > key.length && candidate.startsWith(key + ' ') &&
    key.length >= candidate.length * 0.6);
  return found.length === 1 ? found[0] : found.length ? null : undefined;
};


// Fansub names learned outside the Markdown (InfoAnime's list of Brazilian groups), compared without separators.
const registeredFansubs = new Set();
export function registerFansubs(names) {
  for (const name of names ?? []) {
    const key = typeof name === 'string' ? name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') : '';
    if (key.length >= 2 && key.length <= 64) registeredFansubs.add(key);
  }
}

// A release name always starts with the fansub. When Telegram removed the brackets, a leading word that names a
// group ("ottofansub", "BakeSubs", "Câncer-sub") or a registered group of one to three words is the fansub.
const subWord = /^([\p{L}\p{N}!&.'+-]*?(?:fan[ _.-]?subs?|subs?|scans?|raws?))[ ._-]+(?=[\p{L}\p{N}])/iu;
function stripUnknownFansub(value) {
  // A bracketed tag is already read as the fansub by the filename parsers.
  if (/^\[[^\[\]]+\]/u.test(value)) return value;
  const named = subWord.exec(value);
  if (named) return value.slice(named[0].length);
  if (!registeredFansubs.size) return value;
  const words = [...value.matchAll(/[^ ._-]+[ ._-]*/gu)].slice(0, 3);
  let consumed = '';
  let best = 0;
  for (const word of words) {
    consumed += word[0];
    if (registeredFansubs.has(consumed.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''))) best = consumed.length;
  }
  return best && best < value.length ? value.slice(best) : value;
}

// Prefixes present in the reference or known release names are stripped first; then the generic rule above.
export function stripFansubPrefix(filename, reference) {
  const known = reference?.stripPrefix(filename) ?? filename.replace(knownFansub, '');
  return known !== filename ? known : stripUnknownFansub(filename);
}

// The film's own title from its release name: "[Hacchi Fansub]_Kokoro ga Sakebitagatterunda. [BD 1080p]…" →
// "Kokoro ga Sakebitagatterunda"; "Hunter x Hunter - O Filme - Phantom Rouge v2" → "Hunter x Hunter - Phantom Rouge".
export function movieTitle(name) {
  let text = keyFor(String(name ?? '')).normalize('NFKC').replace(/^(?:\[[^\[\]]*\][ ._-]*)+/u, '').replace(/_/gu, ' ');
  text = text.replace(/\s*[\[(].*$/u, '');
  text = text.replace(/\s+[-–]\s+(?:o\s+)?(?:filme|movie|film)(?:\s+\d{1,2})?(?=\s+[-–]\s|$)/giu, '')
    .replace(/\s+(?:v\d|softsub|legendado|fim)$/iu, '').replace(/[\s.,:;–-]+$/u, '').replace(/\s{2,}/gu, ' ').trim();
  return text.length >= 2 && text.length <= 120 && /\p{L}/u.test(text) ? text : undefined;
}

// The fansub of a release: its leading tag ("[Boteco] …") or, when Telegram removed the brackets, the prefix the
// reference or the generic rule recognises ("ottofansub_Koori_…").
export function releaseFansub(name, reference) {
  const value = String(name ?? '').normalize('NFKC');
  const tag = /^\[([^\[\]]{1,80})\]/u.exec(value)?.[1]?.replace(/^#/u, '').replace(/_/gu, ' ').trim();
  if (tag) return /^(?:\d{4}|filme|movie)$/iu.test(tag) ? undefined : tag;
  const stripped = stripFansubPrefix(value, reference);
  if (stripped === value) return undefined;
  return value.slice(0, value.length - stripped.length).replace(/[ ._-]+$/u, '').replace(/_/gu, ' ').trim() || undefined;
}

// Preserve explicit extensions and numbered parts when matching a downloadable file.
function catalogFileKey(name) {
  const archive = archivePart(name);
  const suffix = archive.suffix || extension.exec(name)?.[0] || '';
  return [compactKey(name), suffix.toLowerCase()];
}

export function filenameReference(markdown) {
  const catalog = [];
  const catalogByName = new Map();
  const byName = new Map();
  const byRelease = new Map();
  const byTag = new Map();
  const byTransport = new Map();
  const byCompact = new Map();
  const byFolded = new Map();
  const byHead = new Map();
  const byFilmRelease = new Map();
  const byEpisodeHead = new Map();
  const episodeTemplates = [];
  const prefixes = new Set();
  let parent = '';
  let series = '';
  let section = '';
  let season;
  let edition;
  let alternate;
  let seriesLevel = 0;
  let count = 0;
  let films = false;
  let folder = '';
  // The first spelling of a film names it for every later release of the same film ("Virgin Punk꞉ …").
  const filmNames = new Map();
  for (const [lineNumber, raw] of markdown.split(/\r?\n/).entries()) {
    const { original: line, links } = readSeriesAnnotation(raw);
    const heading = /^(#{1,6})[ \t]+(.+?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2];
      const ordinal = seasonHeading.exec(title);
      if (level === 1) {
        parent = series = section = folder = '';
        seriesLevel = 0;
        films = false;
        season = edition = alternate = undefined;
      } else if (level === 2 && movieCollection.test(title)) {
        parent = series = section = folder = '';
        seriesLevel = 0;
        films = true;
        season = edition = alternate = undefined;
      } else if (films && level === 3) {
        folder = title;
        series = section = '';
        season = edition = alternate = undefined;
      } else if (films && level === 4) {
        series = section = title;
        seriesLevel = 4;
        season = edition = alternate = undefined;
      } else if (level === 2 && parent && ordinal) {
        // "## Work" followed by "## 2nd Season": the season belongs to the last work.
        series = parent;
        ({ section, season, edition, alternate } = sectionOf(title));
      } else if (level === 2) {
        films = false;
        folder = '';
        parent = collectionHeading.test(title) ? '' : title;
        series = parent;
        seriesLevel = parent ? 2 : 0;
        section = '';
        season = edition = alternate = undefined;
      } else if (level === 3 && !parent) {
        // "## Animes" / "### Work" / "#### 2nd Season" / "##### Fansub": the work is the level-3 heading.
        series = title;
        seriesLevel = 3;
        section = '';
        season = edition = alternate = undefined;
      } else if (series && level === seriesLevel + 1) {
        ({ section, season, edition, alternate } = sectionOf(title));
      } else if (series && level > seriesLevel + 1) {
        // A fansub or a part inside a season keeps the season; its own season or edition word refines it.
        const inner = sectionOf(title);
        if (inner.season !== undefined) season = inner.season;
        if (inner.edition) edition = inner.edition;
        if (inner.alternate) alternate = inner.alternate;
      }
      continue;
    }
    const bare = line.trim().replace(/^[-*+]\s+/u, '');
    const name = /^\s*(?:[-*]\s+)?`([^`]+)`\s*$/.exec(line)?.[1] ??
      ((series || films) && (fileLine.test(bare) || extension.test(bare) || archivePart(bare).archive) &&
        !/\]\(|https?:\/\//iu.test(bare) ? bare : undefined);
    if (!name || name.length > 512 || /[\x00-\x1f]/.test(name)) continue;
    const film = films && !series ? movieTitle(name) : undefined;
    if (film && !filmNames.has(compactKey(film))) filmNames.set(compactKey(film), film);
    const entry = film ? { name, series: filmNames.get(compactKey(film)), section: folder, edition: 'Movie', film: true,
      title: filmNames.get(compactKey(film)) } :
      { name, series, section, ...(season !== undefined && { season }), ...(edition && { edition }),
        ...(alternate && { title: alternate }) };
    count++;
    if (entry.series) {
      const [stem, suffix] = catalogFileKey(name);
      const row = { ...entry, line: lineNumber, suffix, links };
      catalog.push(row);
      if (!catalogByName.has(stem)) catalogByName.set(stem, []);
      catalogByName.get(stem).push(row);
    }
    const key = keyFor(name);
    if (series && [...key.matchAll(episodePlaceholder)].length === 1) {
      const [start, end] = key.split(episodePlaceholder);
      if (transportKey(start) && transportKey(end)) {
        episodeTemplates.push({ entry, start: transportKey(start) + ' ', end: compactKey(end) });
      }
    }
    const identity = JSON.stringify([name, series, section]);
    if (!byName.has(key)) byName.set(key, new Map());
    byName.get(key).set(identity, entry);
    const transported = transportKey(name);
    if (!byTransport.has(transported)) byTransport.set(transported, new Map());
    byTransport.get(transported).set(identity, entry);
    const compact = compactKey(name);
    if (!byCompact.has(compact)) byCompact.set(compact, new Map());
    byCompact.get(compact).set(identity, entry);
    const folded = foldedKey(name);
    if (!byFolded.has(folded)) byFolded.set(folded, new Map());
    byFolded.get(folded).set(identity, entry);
    const prefix = bracketedPrefix.exec(key);
    if (prefix && /\p{L}/u.test(prefix[1]) && prefix[1].length <= 64) {
      const tag = prefixKey(prefix[1]);
      prefixes.add(tag);
      const release = tag + '\0' + key.slice(prefix[0].length);
      if (!byRelease.has(release)) byRelease.set(release, new Map());
      byRelease.get(release).set(identity, entry);
      const head = releaseHead(key);
      if (series || film) {
        if (!byHead.has(head)) byHead.set(head, new Map());
        byHead.get(head).set(identity, entry);
        if (film) {
          const release = foldedKey(prefix[1] + ' ' + film);
          if (!byFilmRelease.has(release)) byFilmRelease.set(release, new Map());
          byFilmRelease.get(release).set(identity, entry);
        }
        if (series && !film && endsInEpisode.test(head)) {
          const compactHead = withoutSpaces(head);
          if (!byEpisodeHead.has(compactHead)) byEpisodeHead.set(compactHead, new Map());
          byEpisodeHead.get(compactHead).set(identity, entry);
        }
      }
    }
    for (const tag of tags(name)) {
      if (!byTag.has(tag)) byTag.set(tag, new Map());
      byTag.get(tag).set(identity, entry);
    }
  }
  const escaped = [...prefixes].sort((a, b) => b.length - a.length)
    .map(prefix => prefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replaceAll(' ', '[ ._]+'));
  const unbracketed = escaped.length ? new RegExp('^(' + escaped.join('|') + ')[ ._-]+(?=\\S)', 'iu') : knownFansub;
  // Reference names that begin like a shortened filename (same compact key, folded), one entry per distinct name.
  const truncatedEntries = filename => {
    const key = foldedKey(filename);
    if (key.length < truncationMinimum) return undefined;
    const found = new Map();
    for (const [candidate, entries] of byFolded) {
      if (candidate.length < key.length + truncationLoss || !candidate.startsWith(key)) continue;
      for (const entry of entries.values()) found.set(entry.name, entry);
    }
    return found.size ? [...found.values()] : undefined;
  };
  return {
    count, catalog,
    catalogMatch(filename) {
      const [stem, suffix] = catalogFileKey(filename);
      const candidates = catalogByName.get(stem) ?? [];
      const compatible = candidates.filter(entry => !entry.suffix || entry.suffix === suffix);
      const exact = compatible.filter(entry => entry.suffix === suffix);
      const rows = exact.length ? exact : compatible;
      const first = rows[0];
      // A repeated row can be annotated in both places if it names the same file in the same work.
      return first && rows.every(entry => entry.series === first.series && entry.name === first.name) ? rows : [];
    },
    stripPrefix: filename => filename.replace(unbracketed, '').replace(knownFansub, ''),
    match(filename) {
      if (!filename) return { reason: 'unmatched' };
      const key = keyFor(filename);
      const prefix = bracketedPrefix.exec(key) ?? unbracketed.exec(key);
      const transported = transportKey(filename);
      const exact = byName.get(key) ?? (prefix && byRelease.get(prefixKey(prefix[1]) + '\0' + key.slice(prefix[0].length))) ??
        byTransport.get(transported) ?? byCompact.get(compactKey(filename)) ?? byFolded.get(foldedKey(filename));
      if (exact) {
        const entry = singleEntry(exact);
        return entry ? { ...entry, reason: 'exact' } : { reason: 'ambiguous' };
      }
      const templates = new Map();
      for (const { entry, start, end } of episodeTemplates) {
        if (!transported.startsWith(start)) continue;
        const parsed = /^(\d{1,3})(?: (.+))?$/u.exec(transported.slice(start.length));
        if (!parsed || Number(parsed[1]) < 1) continue;
        const [, number, tail = ''] = parsed;
        const technical = withoutSpaces(tail);
        const hasChecksum = technical.startsWith(end) && /^[a-f0-9]{8}$/u.test(technical.slice(end.length));
        if (technical && !hasChecksum && (technical.length < 3 || !end.startsWith(technical))) continue;
        const name = entry.name.replace(episodePlaceholder, '[' + number.padStart(2, '0') + ']');
        templates.set(JSON.stringify([entry.series, entry.section, name]), { ...entry, name, episode: Number(number) });
      }
      if (templates.size) {
        const entry = singleEntry(templates);
        return entry ? { ...entry, reason: 'exact' } : { reason: 'ambiguous' };
      }
      // Preserve the complete fansub, title and episode boundary. A missing or clipped technical suffix can be
      // recovered when it agrees with one reference row. A visible conflicting codec, episode or CRC is evidence too.
      for (const match of transported.matchAll(episodeToken)) {
        const boundary = match.index + match[0].length;
        const head = withoutSpaces(transported.slice(0, boundary));
        if (head.length < 35) continue;
        const candidates = byEpisodeHead.get(head);
        if (!candidates) continue;
        const tail = withoutSpaces(transported.slice(boundary));
        const compatible = [...candidates].filter(([, entry]) => !tail ||
          (tail.length >= 3 && compactKey(entry.name).startsWith(head + tail)) ||
          tags(entry.name).includes(tail.toUpperCase()));
        if (compatible.length === 1) return { ...compatible[0][1], reason: 'exact' };
        if (compatible.length > 1) return { reason: 'ambiguous' };
      }
      const shortened = shortenedMatch(transported, [...byTransport.keys()]);
      if (shortened === null) return { reason: 'ambiguous' };
      if (shortened) {
        const entry = singleEntry(byTransport.get(shortened));
        return entry ? { ...entry, reason: 'exact' } : { reason: 'ambiguous' };
      }
      const markers = [...new Set([...transported.matchAll(tokenCrc)].map(match => match[1].toUpperCase()))];
      if (markers.length === 1 && byTag.has(markers[0])) {
        const entry = singleEntry(byTag.get(markers[0]));
        if (!entry) return { reason: 'ambiguous' };
        const head = releaseHead(entry.name);
        const confirmed = entry.series && (entry.film || endsInEpisode.test(head)) &&
          transported.startsWith(head + ' ');
        return { ...entry, reason: confirmed ? 'exact' : 'tag' };
      }
      // A compressed release can be named after only the fansub and title (and episode, for a series).
      // Use that complete stem only when no other release shares it.
      const archive = archivePart(filename).archive ? byHead.get(transported) : undefined;
      if (archive) {
        const entry = singleEntry(archive);
        if (!entry) return { reason: 'ambiguous' };
        if (entry.film || endsInEpisode.test(transported)) return { ...entry, reason: 'exact' };
      }
      if (archivePart(filename).archive) {
        // Archive labels often omit a year or V2 from the original name. Only use a complete release and
        // film title, with one catalog row, and keep stronger filename/checksum matches above this fallback.
        const stem = transported.replace(/(?: (?:19|20)\d{2})?(?: v\d+)?$/u, '').trim();
        const candidates = byFilmRelease.get(foldedKey(stem));
        if (candidates) {
          const entry = singleEntry(candidates);
          if (!entry) return { reason: 'ambiguous' };
          const year = / (?:19|20)\d{2}(?= |$)/u.exec(transported)?.[0];
          if (!year || transportKey(entry.name).includes(year)) return { ...entry, reason: 'exact' };
        }
      }
      const truncated = truncatedEntries(filename);
      if (truncated?.length === 1) return { ...truncated[0], reason: 'exact', truncated: true };
      if (truncated?.length > 1) return { reason: 'ambiguous', truncated: true };
      return { reason: 'unmatched' };
    },
  };
}

export function canonicalReleaseName(filename, referenceMatch) {
  if (referenceMatch?.reason !== 'exact' || !referenceMatch.series) return undefined;
  // Keep the transport ending of the file: ".mkv", or the archive part (".7z.001", ".part2.rar").
  const { base, suffix } = archivePart(filename);
  const ending = (base.match(extension)?.[0] ?? '') + suffix;
  return keyFor(referenceMatch.name) + ending;
}

export function forumDocumentTotals(posts) {
  const total = { count: 0, sized: 0, bytes: 0n };
  const groups = new Map();
  const add = (bucket, size) => {
    bucket.count++;
    if (!Number.isSafeInteger(size) || size < 0) return;
    bucket.sized++;
    bucket.bytes += BigInt(size);
  };
  for (const { post, referenceMatch } of posts) {
    if (post.kind !== 'document') continue;
    add(total, post.sizeBytes);
    if (referenceMatch?.reason !== 'exact' || !referenceMatch.series) continue;
    const { series, section } = referenceMatch;
    const key = JSON.stringify([series, section]);
    if (!groups.has(key)) groups.set(key, { series, section, count: 0, sized: 0, bytes: 0n });
    add(groups.get(key), post.sizeBytes);
  }
  return { ...total, groups: [...groups.values()] };
}
