import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseCandidate, importMetadata, looseTitle } from '../src/rhea/library/metadata-import.mjs';

// Synthetic MyAnimeList-shaped entries; ids and numbers are fixtures, not provider data.
const tv = (id, titles, year, episodes = 12, format = 'TV') => ({ id, provider: 'mal', titles, year, episodes, format });
const work = (title, extra = {}) => ({ key: JSON.stringify([title.toLowerCase(), extra.season ?? null]), title,
  posts: (extra.episodes ?? [1, 2]).map((episode, i) => ({ id: 100 + i, episode })), ...extra });

test('compares titles by letters and digits only', () => {
  assert.equal(looseTitle('K-On!!'), looseTitle('k on'));
  assert.equal(looseTitle('Kaguya-sama wa Kokurasetai?'), 'kaguya sama wa kokurasetai');
});

test('finds the entry for punctuation, written seasons and roman numerals without asking', () => {
  assert.equal(chooseCandidate(work('K-ON!'), [tv(1, ['K-On!'], 2009, 13)]).id, 1);
  const kusuriya = [tv(10, ['Kusuriya no Hitorigoto', 'The Apothecary Diaries'], 2023, 24),
    tv(11, ['Kusuriya no Hitorigoto 2nd Season'], 2025, 24)];
  assert.equal(chooseCandidate(work('Kusuriya no Hitorigoto', { episodes: [19] }), kusuriya).id, 10);
  const second = chooseCandidate(work('Kusuriya no Hitorigoto', { season: 2, referenceSeries: 'Kusuriya no Hitorigoto' }), kusuriya);
  assert.equal(second.id, 11);
  assert.equal(chooseCandidate(work('Kimetsu no Yaiba', { season: 3 }), [tv(20, ['Kimetsu no Yaiba'], 2019, 26),
    tv(21, ['Kimetsu no Yaiba Season 3'], 2023, 11)]).id, 21);
  assert.equal(chooseCandidate(work('Kingdom', { season: 2 }), [tv(30, ['Kingdom'], 2012, 38), tv(31, ['Kingdom II'], 2013, 39)]).id, 31);
});

test('a later season numbered from the first season still fits its entry', () => {
  const entries = [tv(10, ['Kusuriya no Hitorigoto'], 2023, 24), tv(11, ['Kusuriya no Hitorigoto 2nd Season'], 2025, 24)];
  const absolute = work('Kusuriya no Hitorigoto', { season: 2, episodes: [25, 26, 48] });
  assert.equal(chooseCandidate(absolute, entries).id, 11);
  assert.equal(chooseCandidate(work('Kusuriya no Hitorigoto', { episodes: [30] }), [tv(10, ['Kusuriya no Hitorigoto'], 2023, 24)]), undefined);
});

test('subtitled entries: the first season by release year, later seasons by their position', () => {
  const entries = [tv(40, ['Kaguya-sama wa Kokurasetai: Tensai-tachi no Renai Zunousen'], 2019),
    tv(41, ['Kaguya-sama wa Kokurasetai? Tensai-tachi no Renai Zunousen'], 2020),
    tv(42, ['Kaguya-sama wa Kokurasetai: Ultra Romantic'], 2022, 13),
    tv(43, ['Kaguya-sama wa Kokurasetai: First Kiss wa Owaranai'], 2022, 4, 'MOVIE')];
  const first = chooseCandidate(work('Kaguya-sama wa Kokurasetai'), entries);
  assert.deepEqual([first.id, first.match], [40, 'subtitle']);
  const third = chooseCandidate(work('Kaguya-sama wa Kokurasetai', { season: 3 }), entries);
  assert.deepEqual([third.id, third.match], [42, 'sequence']);
  const movie = chooseCandidate(work('Kaguya-sama wa Kokurasetai', { edition: 'Movie', episodes: [] }), entries);
  assert.equal(movie.id, 43);
});

test('two equally good entries stay for review instead of being guessed', () => {
  assert.equal(chooseCandidate(work('Kanon'), [tv(50, ['Kanon'], 2002, 13), tv(51, ['Kanon'], 2006, 24)]), undefined);
});

test('imports every work, retries a refusal burst and continues after a failure', async () => {
  const groups = ['Kanade Sky', 'Kotone Field', 'Kumo Station', 'Kestrel Circuit', 'Kyrie Note'].map(title => work(title));
  const answers = {
    'Kanade Sky': [{ state: 'candidates', candidates: [tv(1, ['Kanade Sky'], 2020)] }],
    // MyAnimeList answers a burst with 403: the same work is tried again after a pause.
    'Kotone Field': [{ state: 'provider_refused' }, { state: 'provider_refused' }, { state: 'candidates', candidates: [tv(2, ['Kotone Field'], 2021)] }],
    'Kumo Station': [{ state: 'invalid_title' }],
    'Kestrel Circuit': [{ state: 'provider_timeout' }, { state: 'provider_timeout' }, { state: 'provider_timeout' }, { state: 'provider_timeout' }],
    'Kyrie Note': [{ state: 'candidates', candidates: [tv(5, ['Kyrie Note'], 2022)] }],
  };
  const sleeps = [];
  const result = await importMetadata(groups, { lookup: async title => answers[title].shift(), sleep: async ms => { sleeps.push(ms); } });
  assert.deepEqual([...result.imported.values()].map(candidate => candidate.id), [1, 2, 5]);
  assert.deepEqual(result.unresolved.map(item => [item.group.title, item.reason]),
    [['Kumo Station', 'invalid_title'], ['Kestrel Circuit', 'provider_timeout']]);
  assert.equal(result.fatal, undefined);
  assert.equal(result.requests, 10);
  assert.ok(sleeps.filter(ms => ms === 400).length >= 4, 'requests are paced');
});

test('a refused credential ends the run once instead of failing work by work', async () => {
  let calls = 0;
  const groups = Array.from({ length: 29 }, (_, i) => work('Kestrel ' + i));
  const result = await importMetadata(groups, { lookup: async () => { calls++; return { state: 'credential_refused' }; },
    sleep: async () => {} });
  assert.equal(calls, 1);
  assert.equal(result.fatal.state, 'credential_refused');
  assert.equal(result.imported.size, 0);
});

test('29 works resolve with one request per distinct title and the cache is reused', async () => {
  const titles = Array.from({ length: 29 }, (_, i) => 'Kestrel ' + String.fromCharCode(65 + i % 26) + i);
  const groups = titles.map(title => work(title));
  const seen = [];
  const lookup = async title => { seen.push(title); return { state: 'candidates', candidates: [tv(seen.length, [title], 2020)] }; };
  const remembered = new Map();
  const first = await importMetadata(groups, { lookup, sleep: async () => {}, remember: (query, candidate) => remembered.set(query, [candidate]) });
  assert.equal(first.imported.size, 29);
  assert.equal(seen.length, 29);
  const second = await importMetadata(groups, { lookup, sleep: async () => {}, cached: query => remembered.get(query) });
  assert.equal(second.imported.size, 29);
  assert.equal(seen.length, 29, 'a second run makes no provider request');
});
