// Audiovisual attribute parsing (Foundation IV-A), versioned rules over one normalized name.
//
// Everything here is *declared* by a filename or caption: never a verified technical property of the content,
// and nothing is downloaded to fill a gap. An attribute the name does not support has no observation (no default
// season 1, no default episode 1). Each observation records the rule that produced it and the span of `clean` it
// came from, so the interpretation is reproducible.
//
// Safety: the input is bounded by `normalize`; tokens are bounded; every pattern below is anchored and runs on one
// short token with bounded quantifiers (no backtracking over the whole name). Names are data: nothing in them is
// interpreted as an instruction.
import { defaultLimits, foldText, looseKey, normalize, numericKey } from './normalize.mjs';

export const rulesVersion = 'rules-1';

const opening = { '[': ']', '(': ')', '【': '】', '「': '」', '『': '』', '{': '}' };
const extensions = { mkv: 'matroska', mp4: 'mp4', m4v: 'mp4', avi: 'avi', webm: 'webm', ts: 'mpeg-ts', m2ts: 'mpeg-ts', mov: 'quicktime',
  wmv: 'asf', flv: 'flv', zip: 'archive', rar: 'archive', '7z': 'archive', srt: 'subtitle', ass: 'subtitle', ssa: 'subtitle' };
const codecs = { x264: 'h264', h264: 'h264', 'h.264': 'h264', avc: 'h264', x265: 'h265', h265: 'h265', 'h.265': 'h265', hevc: 'h265',
  av1: 'av1', vp9: 'vp9', xvid: 'xvid', divx: 'divx' };
const audio = { aac: 'aac', flac: 'flac', opus: 'opus', ac3: 'ac3', eac3: 'eac3', 'e-ac3': 'eac3', dts: 'dts', truehd: 'truehd', mp3: 'mp3',
  ddp: 'eac3', dd: 'ac3', 'dual-audio': 'dual', dualaudio: 'dual' };
const sources = { bd: 'bd', bdrip: 'bd', bluray: 'bd', 'blu-ray': 'bd', bdremux: 'bd', remux: 'bd', web: 'web', 'web-dl': 'web', webdl: 'web',
  webrip: 'web', dvd: 'dvd', dvdrip: 'dvd', tv: 'tv', hdtv: 'tv', tvrip: 'tv' };
const languages = { 'pt-br': 'pt-BR', ptbr: 'pt-BR', eng: 'en', english: 'en', jpn: 'ja', japanese: 'ja', esp: 'es', spa: 'es', spanish: 'es',
  ita: 'it', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', multi: 'multi' };
const subtitleMarks = { legendado: 'subtitled', leg: 'subtitled', sub: 'subtitled', subs: 'subtitled', subbed: 'subtitled', 'multi-subs': 'multi',
  multisubs: 'multi', multisub: 'multi', vostfr: 'subtitled', raw: 'none', hardsub: 'hardsub', softsub: 'softsub' };
const dubMarks = { dublado: 'dubbed', dub: 'dubbed', dubbed: 'dubbed' };
const editions = { uncut: 'uncut', uncensored: 'uncensored', extended: 'extended', remastered: 'remastered', remaster: 'remastered',
  theatrical: 'theatrical' };
const categoryWords = { movie: 'movie', film: 'movie', gekijouban: 'movie', ova: 'ova', oad: 'ova', special: 'special', specials: 'special',
  sp: 'special' };
const specialKinds = { recap: 'recap', ncop: 'creditless', nced: 'creditless', creditless: 'creditless', bonus: 'bonus', extra: 'bonus',
  extras: 'bonus', pv: 'promotional', trailer: 'promotional', preview: 'promotional' };
// Packaging words describe how files were bundled, not the work's title.
const packaging = { complete: 'complete', batch: 'batch', collection: 'collection' };
const ordinals = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };

const tagLike = lower => Boolean(/^(\d{3,4})[pi]$/.test(lower) || lower === '4k' || codecs[lower] || audio[lower] || sources[lower] ||
  languages[lower] || subtitleMarks[lower] || dubMarks[lower] || /^(?:8|10|12)-?bit$/.test(lower) || lower === 'hi10p' ||
  /^[257]\.[01]$/.test(lower) || /^(\d{3,4})x(\d{3,4})$/.test(lower) || /^[0-9a-f]{8}$/.test(lower) || /^v\d{1,2}$/.test(lower) ||
  /^(?:ddp|dd|aac)[257]\.[01]$/.test(lower));

// Splits `clean` into bracket groups and main-text tokens, keeping offsets.
function tokenize(clean, limits) {
  const tokens = [];
  const groups = [];
  let text = clean;
  let extension = null;
  const ext = /\.([A-Za-z0-9]{2,4})$/.exec(text);
  if (ext && extensions[ext[1].toLowerCase()]) {
    extension = { value: ext[1].toLowerCase(), start: ext.index, end: text.length };
    text = text.slice(0, ext.index);
  }
  let i = 0;
  let word = '';
  let wordStart = 0;
  const push = (value, start, bracket) => {
    if (!value || tokens.length >= limits.maxTokens) return;
    // Dot-separated names: split on dots except fractions, channel layouts and dotted codecs.
    const parts = /^[^.]+(?:\.[^.]+)+$/.test(value) && !/^\d{1,4}\.5$/.test(value) && !/^[257]\.[01]$/.test(value) &&
      !/^[hx]\.26[45]$/i.test(value) && !/^(?:ddp|dd|aac)[257]\.[01]$/i.test(value) ? value.split('.') : [value];
    let offset = start;
    for (const part of parts) {
      if (part && tokens.length < limits.maxTokens) tokens.push({ text: part.slice(0, limits.maxTokenLength), lower: part.toLowerCase().slice(0, limits.maxTokenLength),
        start: offset, end: offset + part.length, bracket });
      offset += part.length + 1;
    }
  };
  const flush = () => { push(word, wordStart, null); word = ''; };
  while (i < text.length) {
    const char = text[i];
    const close = opening[char];
    if (close) {
      const end = text.indexOf(close, i + 1);
      if (end > i && end - i <= 200) {
        flush();
        const content = text.slice(i + 1, end);
        const group = { content, start: i, end: end + 1, index: groups.length };
        groups.push(group);
        // Tokens inside a bracket keep their bracket index.
        let inner = '';
        let innerStart = i + 1;
        for (let j = 0; j <= content.length; j++) {
          const c = content[j];
          if (c === undefined || c === ' ' || c === '_' || c === ',') {
            push(inner, innerStart, group.index);
            inner = '';
            innerStart = i + 2 + j;
          } else inner += c;
        }
        i = end + 1;
        wordStart = i;
        continue;
      }
    }
    if (char === ' ' || char === '_') {
      flush();
      wordStart = i + 1;
    } else {
      if (!word) wordStart = i;
      word += char;
    }
    i++;
  }
  flush();
  return { tokens, groups, extension };
}

export function parseName(input, { limits = defaultLimits, version = rulesVersion } = {}) {
  if (![rulesVersion, 'rules-2'].includes(version)) throw new RangeError('Unsupported parser version');
  const conservative = version === 'rules-2';
  const normalized = normalize(input, limits);
  if (!normalized.ok) return { ok: false, reason: normalized.reason, version };
  const { clean } = normalized;
  const { tokens, groups, extension } = tokenize(clean, limits);
  const observations = [];
  const used = new Set();
  const observe = (field, value, rule, from, to = from, extra = {}) => {
    const first = tokens[from];
    const last = tokens[to];
    observations.push({ field, value, rule, raw: clean.slice(first.start, last.end), start: first.start, end: last.end, ...extra });
    for (let k = from; k <= to; k++) used.add(k);
  };
  if (extension) {
    observations.push({ field: 'extension', value: extension.value, rule: 'extension', raw: clean.slice(extension.start), start: extension.start, end: extension.end });
    observations.push({ field: 'container', value: extensions[extension.value], rule: 'extension', raw: clean.slice(extension.start), start: extension.start, end: extension.end });
  }
  // A combined Japanese marker can sit inside one token: 第2期, 第07話.
  const japanese = [];
  for (let k = 0; k < tokens.length; k++) {
    const { text } = tokens[k];
    if (text.length > 24) continue;
    let match = /^第(\d{1,2})(?:期|シーズン)$/u.exec(text);
    if (match) { observe('season', Number(match[1]), 'jp_season', k); japanese.push(k); continue; }
    match = /^第?(\d{1,4})[話话]$/u.exec(text);
    if (match) { observe('episode', Number(match[1]), 'jp_episode', k); japanese.push(k); continue; }
    if (/^(?:劇場版|映画)$/u.test(text)) { observe('category', 'movie', 'jp_movie', k); continue; }
  }
  for (let k = 0; k < tokens.length; k++) {
    if (used.has(k)) continue;
    const { lower } = tokens[k];
    const next = tokens[k + 1]?.lower;
    const after = tokens[k + 2]?.lower;
    let match;
    if ((match = /^s(\d{1,2})e(\d{1,4})(?:v(\d{1,2}))?$/.exec(lower))) {
      observe('season', Number(match[1]), 'sxxexx', k);
      observations.push({ ...observations.at(-1), field: 'episode', value: Number(match[2]) });
      if (match[3]) observations.push({ ...observations.at(-1), field: 'version', value: Number(match[3]) });
      // An absolute number right after it, in parentheses: "S02E05 (30)".
      const paren = groups.find(group => group.start >= tokens[k].end && group.start - tokens[k].end <= 2 && /^\d{1,4}$/.test(group.content));
      if (paren && clean[paren.start] === '(') observations.push({ field: 'absoluteEpisode', value: Number(paren.content), rule: 'sxxexx_absolute',
        raw: clean.slice(paren.start, paren.end), start: paren.start, end: paren.end });
      continue;
    }
    if ((match = /^s(\d{1,2})e(\d{1,4})-e?(\d{1,4})$/.exec(lower))) {
      observe('season', Number(match[1]), 'sxxexx_range', k);
      observations.push({ ...observations.at(-1), field: 'episodeRange', value: { from: Number(match[2]), to: Number(match[3]) } });
      continue;
    }
    if ((match = /^s(\d{1,2})e(\d{1,4})((?:e\d{1,4}){1,5})$/.exec(lower))) {
      observe('season', Number(match[1]), 'sxxexx_multi', k);
      observations.push({ ...observations.at(-1), field: 'episodeList', value: [Number(match[2]), ...match[3].slice(1).split('e').map(Number)] });
      continue;
    }
    if ((match = /^(\d{1,2})x(\d{1,3})$/.exec(lower)) && !/^\d{3,4}x\d{3,4}$/.test(lower)) {
      observe('season', Number(match[1]), 'nxnn', k);
      observations.push({ ...observations.at(-1), field: 'episode', value: Number(match[2]) });
      continue;
    }
    if ((match = /^s(\d{1,2})$/.exec(lower)) && next && /^e(\d{1,4})$/.test(next)) {
      observe('season', Number(match[1]), 's_e', k, k + 1);
      observations.push({ ...observations.at(-1), field: 'episode', value: Number(/^e(\d{1,4})$/.exec(next)[1]) });
      k++;
      continue;
    }
    if (lower === 'season' && next && /^\d{1,2}$/.test(next)) {
      observe('season', Number(next), 'season_word', k, k + 1);
      k++;
      continue;
    }
    if ((match = /^(\d{1,2})(?:st|nd|rd|th)$/.exec(lower)) && next === 'season') {
      observe('season', Number(match[1]), 'ordinal_season', k, k + 1);
      k++;
      continue;
    }
    if (ordinals[lower] && next === 'season') {
      observe('season', ordinals[lower], 'ordinal_season', k, k + 1);
      k++;
      continue;
    }
    if (lower === 'final' && next === 'season') {
      observe('seasonLabel', 'final', 'final_season', k, k + 1);
      k++;
      continue;
    }
    if ((lower === 'part' || lower === 'cour') && next && /^\d{1,2}$/.test(next)) {
      observe('part', Number(next), 'part', k, k + 1);
      k++;
      continue;
    }
    if ((lower === 'episode' || lower === 'ep' || lower === 'ep.') && next && (match = /^(\d{1,4})(?:v(\d{1,2}))?$/.exec(next))) {
      observe('episode', Number(match[1]), 'episode_word', k, k + 1);
      if (match[2]) observations.push({ ...observations.at(-1), field: 'version', value: Number(match[2]) });
      k++;
      continue;
    }
    if ((match = /^e(?:p)?(\d{1,4})(?:v(\d{1,2}))?$/.exec(lower))) {
      observe('episode', Number(match[1]), 'e_number', k);
      if (match[2]) observations.push({ ...observations.at(-1), field: 'version', value: Number(match[2]) });
      continue;
    }
    if ((match = /^abs(?:olute)?(\d{1,4})$/.exec(lower)) || (lower === 'absolute' && next && /^\d{1,4}$/.test(next))) {
      const value = match ? Number(match[1]) : Number(next);
      observe('absoluteEpisode', value, 'absolute_word', k, match ? k : k + 1);
      if (!match) k++;
      continue;
    }
    if ((match = /^sp(\d{1,2})$/.exec(lower))) {
      observe('category', 'special', 'special_number', k);
      observations.push({ ...observations.at(-1), field: 'specialNumber', value: Number(match[1]) });
      continue;
    }
    if (lower === 'ona') { observe('format', 'ona', 'ona', k); continue; }
    if (categoryWords[lower]) {
      // "The Movie", "Movie 2"; "SP" alone is only a special when not part of a longer title word.
      observe('category', categoryWords[lower], 'category_word', k);
      if (categoryWords[lower] === 'movie' && next && /^\d{1,2}$/.test(next) && !tokens[k + 1].bracket) {
        observations.push({ field: 'movieNumber', value: Number(next), rule: 'movie_number', raw: tokens[k + 1].text, start: tokens[k + 1].start, end: tokens[k + 1].end });
        used.add(k + 1);
        k++;
      }
      continue;
    }
    if (specialKinds[lower]) {
      observe('category', 'special', 'special_kind', k);
      observations.push({ ...observations.at(-1), field: 'specialKind', value: specialKinds[lower] });
      continue;
    }
    if ((lower === 'directors' || lower === "director's") && next === 'cut') {
      observe('edition', 'directors-cut', 'edition', k, k + 1);
      k++;
      continue;
    }
    if (editions[lower]) { observe('edition', editions[lower], 'edition', k); continue; }
    if (packaging[lower] && k > 0) { observe('packaging', packaging[lower], 'packaging', k); continue; }
    if ((match = /^(\d{3,4})[pi]$/.exec(lower))) { observe('resolution', match[1] + 'p', 'resolution', k); continue; }
    if (lower === '4k' || lower === 'uhd') { observe('resolution', '2160p', 'resolution', k); continue; }
    if ((match = /^(\d{3,4})x(\d{3,4})$/.exec(lower))) { observe('resolution', match[2] + 'p', 'resolution_dimensions', k); continue; }
    if (codecs[lower]) { observe('codec', codecs[lower], 'codec', k); continue; }
    if (/^(?:8|10|12)-?bit$/.test(lower) || lower === 'hi10p') { observe('bitDepth', lower === 'hi10p' ? 10 : Number(/\d+/.exec(lower)[0]), 'bit_depth', k); continue; }
    if ((match = /^(ddp|dd|aac)([257]\.[01])$/.exec(lower))) {
      observe('audio', audio[match[1]], 'audio', k);
      observations.push({ ...observations.at(-1), field: 'audioChannels', value: match[2] });
      continue;
    }
    if (audio[lower]) { observe('audio', audio[lower], 'audio', k); continue; }
    if (lower === 'dual' && next === 'audio') { observe('audio', 'dual', 'audio', k, k + 1); k++; continue; }
    if (/^[257]\.[01]$/.test(lower)) { observe('audioChannels', lower, 'audio_channels', k); continue; }
    if (sources[lower]) { observe('source', sources[lower], 'source', k); continue; }
    if (languages[lower]) { observe('language', languages[lower], 'language', k); continue; }
    if (subtitleMarks[lower]) { observe('subtitles', subtitleMarks[lower], 'subtitles', k); continue; }
    if (dubMarks[lower]) { observe('dub', dubMarks[lower], 'dub', k); continue; }
    if (tokens[k].bracket !== null && /^[0-9a-f]{8}$/.test(lower)) { observe('checksum', lower, 'crc32', k); continue; }
    if (tokens[k].bracket !== null && /^(?:19|20)\d{2}$/.test(lower)) { observe('year', Number(lower), 'year', k); continue; }
    if ((match = /^v(\d{1,2})$/.exec(lower))) { observe('version', Number(match[1]), 'version', k); continue; }
  }

  // Scene style trailer: "...x264-GROUP" (a known tag, a hyphen, a group name) at the end of the main text.
  const mainTokens = tokens.map((token, index) => ({ token, index })).filter(({ token }) => token.bracket === null);
  const lastMain = mainTokens.at(-1);
  let sceneGroup = null;
  if (lastMain && !used.has(lastMain.index)) {
    // The first hyphen whose left side is a known tag ("x264-Some-Group": the group may contain hyphens).
    const text = lastMain.token.text;
    let dash = -1;
    for (let at = text.indexOf('-'); at > 0 && at < text.length - 1; at = text.indexOf('-', at + 1)) {
      if (tagLike(text.slice(0, at).toLowerCase()) && /^[A-Za-z0-9][A-Za-z0-9-]{1,23}$/.test(text.slice(at + 1))) { dash = at; break; }
    }
    if (dash > 0 && (!conservative || (mainTokens.length > 1 && !text.slice(dash + 1).split('-').some(word => tagLike(word.toLowerCase()))))) {
      const left = text.slice(0, dash).toLowerCase();
      const right = text.slice(dash + 1);
      {
        sceneGroup = right;
        const start = lastMain.token.start + dash + 1;
        observations.push({ field: 'releaseGroup', value: right, rule: 'scene_group', raw: right, start, end: lastMain.token.end });
        if (codecs[left]) observations.push({ field: 'codec', value: codecs[left], rule: 'codec', raw: lastMain.token.text.slice(0, dash), start: lastMain.token.start, end: start - 1 });
        if (sources[left]) observations.push({ field: 'source', value: sources[left], rule: 'source', raw: lastMain.token.text.slice(0, dash), start: lastMain.token.start, end: start - 1 });
        if ((/^(\d{3,4})p$/.exec(left))) observations.push({ field: 'resolution', value: left, rule: 'resolution', raw: lastMain.token.text.slice(0, dash), start: lastMain.token.start, end: start - 1 });
        used.add(lastMain.index);
      }
    }
  }
  // Fansub style: a leading bracket that is not a tag names the release group.
  const leading = groups[0];
  if (!sceneGroup && leading && leading.start === 0) {
    const inside = tokens.filter(token => token.bracket === 0);
    if (inside.length && !inside.every(token => tagLike(token.lower)) && leading.content.length <= 40 && !/^\d+$/.test(leading.content)) {
      observations.push({ field: 'releaseGroup', value: leading.content.trim(), rule: 'leading_bracket', raw: clean.slice(leading.start, leading.end),
        start: leading.start, end: leading.end });
      inside.forEach(token => used.add(tokens.indexOf(token)));
    }
  }

  // Bare episode numbers (fansub style "Title - 07", "Title 07 [1080p]"): only in the main text, after at least one
  // title word, and only when no other rule gave an episode. The numbering kind (season-relative or absolute) is
  // not stated by such a name: it is recorded as unspecified.
  const hasEpisode = observations.some(item => ['episode', 'episodeRange', 'episodeList'].includes(item.field));
  for (let m = 0; m < mainTokens.length; m++) {
    const { token, index } = mainTokens[m];
    if (used.has(index)) continue;
    const dashBefore = mainTokens[m - 1]?.token.text === '-';
    const restAreTags = mainTokens.slice(m + 1).every(({ token: t, index: i }) => used.has(i) || tagLike(t.lower) || t.text === '-');
    let match;
    if (!hasEpisode && m > 0 && (dashBefore || (restAreTags && (!conservative || /^0\d/.test(token.lower))))) {
      // Scene style "Title.2020.1080p...": a year right before the tags is a year, never an episode.
      if (/^(?:19|20)\d{2}$/.test(token.lower) && !dashBefore && restAreTags && mainTokens.slice(m + 1).some(({ token: t }) => tagLike(t.lower))) {
        observe('year', Number(token.lower), 'scene_year', index);
        continue;
      }
      if ((match = /^(\d{1,4})(?:v(\d{1,2}))?$/.exec(token.lower)) && !(token.lower.length === 4 && /^(?:19|20)/.test(token.lower) && !dashBefore)) {
        observe('episode', Number(match[1]), 'bare_number', index, index, { numbering: 'unspecified' });
        if (match[2]) observations.push({ ...observations.at(-1), field: 'version', value: Number(match[2]), numbering: undefined });
        continue;
      }
      if ((match = /^(\d{1,4})\.5$/.exec(token.lower))) {
        observe('episodeFraction', token.lower, 'fraction', index);
        continue;
      }
      if ((match = /^(\d{1,4})[-~](\d{1,4})$/.exec(token.lower)) && Number(match[2]) > Number(match[1])) {
        observe('episodeRange', { from: Number(match[1]), to: Number(match[2]) }, 'number_range', index);
        continue;
      }
    }
  }
  // The title: the first run of main-text words that no rule consumed and that are not tags (leading markers such
  // as 劇場版 are skipped), without separators. A trailing article before a category word ("The Movie") is dropped.
  const free = ({ token, index }) => !used.has(index) && !tagLike(token.lower);
  let first = mainTokens.findIndex(item => free(item) && item.token.text !== '-');
  const titleTokens = [];
  for (let m = first; first >= 0 && m < mainTokens.length && free(mainTokens[m]); m++) titleTokens.push(mainTokens[m].token);
  while (titleTokens.length && titleTokens.at(-1).text === '-') titleTokens.pop();
  const following = mainTokens[first + titleTokens.length];
  if (titleTokens.length > 1 && titleTokens.at(-1).lower === 'the' && following && categoryWords[following.token.lower]) titleTokens.pop();
  const title = titleTokens.length ? clean.slice(titleTokens[0].start, titleTokens.at(-1).end).replace(/[\s._-]+$/u, '') : '';
  const folded = foldText(title);

  // Conflicts: one field, two different values from different rules (e.g. S01E05 and "Season 2"). Neither wins.
  const conflicts = [];
  for (const field of ['season', 'episode', 'absoluteEpisode', 'category']) {
    const values = new Set(observations.filter(item => item.field === field).map(item => JSON.stringify(item.value)));
    if (values.size > 1) conflicts.push(field);
  }
  return { ok: true, version, normalizer: normalized.version, original: input, clean, flags: normalized.flags,
    suspicious: normalized.suspicious,
    title: title ? { text: title, folded, loose: looseKey(folded), numericKey: numericKey(folded),
      tokens: folded ? folded.split(' ') : [], start: titleTokens[0].start, end: titleTokens.at(-1).end } : null,
    observations, conflicts };
}
