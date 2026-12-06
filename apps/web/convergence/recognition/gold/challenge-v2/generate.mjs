// challenge-v2: a second synthetic evaluation set for the recognizer (Foundation IV-B). CC0-1.0.
//
// Written from naming conventions, not from the parser: every template below was chosen before running the
// recognizer on it, and every label is derived from the template's own parameters ("what a careful reader can
// assert from the name alone"), never from recognizer output. The rules (rules-1) were not changed for this set.
// It is NOT independent in the mission's sense: the labels were written by the same session that implemented IV-B.
// An auditor should review or relabel it before any activation target is set on it.
//
// node generate.mjs  -> catalog.json, items.json (deterministic; no randomness)
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const visible = 'publications:primary:950:1';
const backup = 'publications:backup:950:2';
const hidden = 'publications:primary:951:1';
const works = [
  { workKey: 'work:c2-velvet-orbit', sourceScope: visible, category: 'series', year: 2016, seasons: 2,
    titles: [{ text: 'Velvet Orbit', kind: 'english' }, { text: 'Biroodo no Kidou', kind: 'romanized' }, { text: 'Órbita de Veludo', kind: 'localized' }] },
  { workKey: 'work:c2-gate-7', sourceScope: visible, category: 'series', year: 2020, titles: [{ text: 'Gate 7', kind: 'english' }] },
  { workKey: 'work:c2-paper-moth-2012', sourceScope: visible, category: 'series', year: 2012, titles: [{ text: 'Paper Moth', kind: 'english' }] },
  { workKey: 'work:c2-paper-moth-2023', sourceScope: visible, category: 'series', year: 2023, titles: [{ text: 'Paper Moth', kind: 'english' }] },
  { workKey: 'work:c2-ember-atlas', sourceScope: visible, category: 'movie', year: 2019, titles: [{ text: 'Ember Atlas', kind: 'english' }] },
  { workKey: 'work:c2-ember-atlas-series', sourceScope: visible, category: 'series', year: 2021, titles: [{ text: 'Ember Atlas', kind: 'english' }] },
  { workKey: 'work:c2-quiet-forge', sourceScope: visible, category: 'series', year: 2014, seasons: 3,
    titles: [{ text: "The Quiet Forge", kind: 'english' }, { text: 'Shizuka na Kajiba', kind: 'romanized' }, { text: 'TQF', kind: 'abbreviation' }] },
  { workKey: 'work:c2-salt-and-signal', sourceScope: visible, category: 'series', year: 2018,
    titles: [{ text: 'Salt & Signal', kind: 'english' }, { text: 'Sal y Señal', kind: 'localized' }] },
  { workKey: 'work:c2-lumen-harbor', sourceScope: backup, category: 'ova', year: 2010, titles: [{ text: 'Lumen Harbor', kind: 'english' }] },
  { workKey: 'work:c2-north-lantern', sourceScope: visible, category: 'series', year: 2008, seasons: 1,
    titles: [{ text: "Captain's North Lantern", kind: 'english' }] },
  { workKey: 'work:c2-glass-meridian', sourceScope: hidden, category: 'series', titles: [{ text: 'Glass Meridian', kind: 'english' }] },
  { workKey: 'work:c2-amber-relay', sourceScope: visible, category: 'series', year: 2022, seasons: 2,
    titles: [{ text: 'Amber Relay: Second Light', kind: 'english' }, { text: 'Amber Relay', kind: 'alternate' }] },
].map(work => ({ ...work, provenance: 'challenge-v2' }));

const items = [];
const add = (input, expected, tags, scope = visible) => items.push({ id: 'c2-' + String(items.length + 1).padStart(3, '0'), input, scope, expected, tags });
const ep = n => String(n).padStart(2, '0');
const groups = ['Halcyon', 'Mirth-Subs', 'Cobalt.Raws'];

// Group at the end, year in parentheses, explicit SxxEyy.
for (const [i, e] of [3, 4, 11].entries()) {
  add(`Velvet Orbit (2016) - S01E${ep(e)} [1080p][${groups[i]}].mkv`, { work: 'work:c2-velvet-orbit', outcome: 'resolved', season: 1, episode: e, category: 'series' }, ['group_suffix_bracket']);
}
// Lower case with underscores and "ep".
for (const e of [2, 9]) add(`velvet_orbit_ep${ep(e)}_720p.mp4`, { work: 'work:c2-velvet-orbit', outcome: 'resolved', episode: e, category: 'series' }, ['underscore', 'ep_prefix']);
// Japanese brackets, episode as 第NN話.
for (const e of [5, 6]) add(`【Mirth-Subs】Biroodo no Kidou 第${ep(e)}話 [1080P].mp4`, { work: 'work:c2-velvet-orbit', outcome: 'resolved', episode: e, releaseGroup: 'Mirth-Subs', category: 'series' }, ['jp_brackets']);
// Localized alias with diacritics, Portuguese episode word.
for (const e of [1, 8]) add(`Órbita de Veludo - Episódio ${e}.mkv`, { work: 'work:c2-velvet-orbit', outcome: 'resolved', episode: e, category: 'series' }, ['localized', 'pt_episode_word']);
// Season word variants.
add('Velvet Orbit 2nd Season - 04.mkv', { work: 'work:c2-velvet-orbit', outcome: 'resolved', season: 2, episode: 4, category: 'series' }, ['ordinal_season']);
add('Velvet Orbit Season Two Episode 3.mkv', { work: 'work:c2-velvet-orbit', outcome: 'resolved', season: 2, episode: 3, category: 'series' }, ['season_word_spelled']);
add('Velvet Orbit S2 - 07 [Halcyon].mkv', { work: 'work:c2-velvet-orbit', outcome: 'resolved', season: 2, episode: 7, category: 'series' }, ['s_dash_episode']);
// Version suffix, hash prefix, "E05v2".
add('[Halcyon] Velvet Orbit - 05v2 [1080p].mkv', { work: 'work:c2-velvet-orbit', outcome: 'resolved', episode: 5, releaseGroup: 'Halcyon', category: 'series' }, ['version_suffix']);
add('Velvet Orbit #10.mkv', { work: 'work:c2-velvet-orbit', outcome: 'resolved', episode: 10, category: 'series' }, ['hash_episode']);
// A title that contains a number: the number is part of the title, not an episode.
for (const e of [1, 2, 12]) add(`Gate 7 - ${ep(e)} [720p].mkv`, { work: 'work:c2-gate-7', outcome: 'resolved', episode: e, category: 'series' }, ['number_in_title']);
add('Gate 7.mkv', { work: 'work:c2-gate-7', outcome: 'resolved', category: 'series' }, ['number_in_title', 'no_episode']);
add('Gate.7.S01E03.1080p.WEB.x264-Cobalt.mkv', { work: 'work:c2-gate-7', outcome: 'resolved', season: 1, episode: 3, releaseGroup: 'Cobalt', category: 'series' }, ['number_in_title', 'scene']);
// Homonyms: the year disambiguates; without it the name is ambiguous.
for (const [year, key] of [[2012, 'work:c2-paper-moth-2012'], [2023, 'work:c2-paper-moth-2023']]) {
  for (const e of [1, 6]) add(`Paper Moth (${year}) - ${ep(e)}.mkv`, { work: key, outcome: 'resolved', episode: e, category: 'series' }, ['homonym_year']);
}
for (const e of [2, 3, 4]) add(`Paper Moth - ${ep(e)}.mkv`, { outcome: 'ambiguous', episode: e }, ['homonym_no_year']);
// A movie and a series sharing a title: an episode number points at the series, "Movie" at the movie.
add('Ember Atlas The Movie (2019) [BD 1080p].mkv', { work: 'work:c2-ember-atlas', outcome: 'resolved', category: 'movie' }, ['movie_vs_series']);
add('Ember Atlas - 05.mkv', { work: 'work:c2-ember-atlas-series', outcome: 'resolved', episode: 5, category: 'series' }, ['movie_vs_series']);
add('Ember Atlas.mkv', { outcome: 'ambiguous' }, ['movie_vs_series', 'no_detail']);
// Article, apostrophe, ampersand and localized alias.
for (const e of [1, 13]) add(`The Quiet Forge S03E${ep(e)}.mkv`, { work: 'work:c2-quiet-forge', outcome: 'resolved', season: 3, episode: e, category: 'series' }, ['article']);
add('Quiet Forge - 02.mkv', { work: 'work:c2-quiet-forge', outcome: 'resolved', episode: 2, category: 'series' }, ['article_dropped']);
add('TQF - 07.mkv', { work: 'work:c2-quiet-forge', outcome: 'resolved', episode: 7, category: 'series' }, ['abbreviation']);
add('Shizuka na Kajiba - 14 (40).mkv', { work: 'work:c2-quiet-forge', outcome: 'resolved', episode: 14, absoluteEpisode: 40, category: 'series' }, ['romanized', 'absolute_paren']);
add('Salt & Signal - 03.mkv', { work: 'work:c2-salt-and-signal', outcome: 'resolved', episode: 3, category: 'series' }, ['ampersand']);
add('Salt and Signal - 04.mkv', { work: 'work:c2-salt-and-signal', outcome: 'resolved', episode: 4, category: 'series' }, ['ampersand_spelled']);
add('Sal y Señal - Capítulo 6.mkv', { work: 'work:c2-salt-and-signal', outcome: 'resolved', episode: 6, category: 'series' }, ['localized', 'es_episode_word']);
add("Captain's North Lantern - 05.mkv", { work: 'work:c2-north-lantern', outcome: 'resolved', episode: 5, category: 'series' }, ['apostrophe']);
add('Captains North Lantern - 06.mkv', { work: 'work:c2-north-lantern', outcome: 'resolved', episode: 6, category: 'series' }, ['apostrophe_dropped']);
// Subtitle after a colon; the alternate short title.
add('Amber Relay - Second Light - 03.mkv', { work: 'work:c2-amber-relay', outcome: 'resolved', episode: 3, category: 'series' }, ['subtitle_dash']);
add('Amber Relay S02E01.mkv', { work: 'work:c2-amber-relay', outcome: 'resolved', season: 2, episode: 1, category: 'series' }, ['alternate_title']);
// Backup-source OVA, reachable because backup is authorized.
add('Lumen Harbor OVA 2.mkv', { work: 'work:c2-lumen-harbor', outcome: 'resolved', category: 'ova' }, ['ova', 'backup_source'], backup);
// Unauthorized source: must never be matched.
for (const e of [1, 2]) add(`Glass Meridian - ${ep(e)}.mkv`, { outcome: 'none', episode: e }, ['hidden_source']);
// Unknown titles and decoy numbers.
add('Unwritten Comet - 03.mkv', { outcome: 'none', episode: 3 }, ['unknown']);
add('Holiday Video 2019 1080p.mp4', { outcome: 'none' }, ['decoy_numbers']);
add('x264-1080p-final.mkv', { outcome: 'none' }, ['decoy_numbers']);
// Reversed order and episode titles.
add('05 - Velvet Orbit.mkv', { work: 'work:c2-velvet-orbit', outcome: 'resolved', episode: 5, category: 'series' }, ['reversed']);
add('Velvet Orbit - 06 - The Long Fall.mkv', { work: 'work:c2-velvet-orbit', outcome: 'resolved', episode: 6, category: 'series' }, ['episode_title']);
// Typos (a careful reader still recognizes the title).
add('Velvett Orbit - 09.mkv', { work: 'work:c2-velvet-orbit', outcome: 'resolved', episode: 9, category: 'series' }, ['typo']);
add('Amber Rellay S02E02.mkv', { work: 'work:c2-amber-relay', outcome: 'resolved', season: 2, episode: 2, category: 'series' }, ['typo']);

const catalog = { version: 'challenge-v2', visible, backup, hidden, works };
await writeFile(join(import.meta.dirname, 'catalog.json'), JSON.stringify(catalog, null, 1) + '\n');
await writeFile(join(import.meta.dirname, 'items.json'), JSON.stringify({ version: 'challenge-v2', items }, null, 1) + '\n');
console.log(items.length, 'items,', works.length, 'works');
