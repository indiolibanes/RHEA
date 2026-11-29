import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupTopicDocuments } from '../src/rhea/library/anime-enrichment.mjs';
import { archivePart, canonicalReleaseName, filenameReference, movieTitle, releaseFansub } from '../src/rhea/library/forum-names.mjs';
import { crossCheck, needsInfoAnime } from '../src/rhea/library/infoanime-check.mjs';
import { planLetterRebuild } from '../src/rhea/library/letter-rebuild.mjs';
import { metadataQuery } from '../src/rhea/library/metadata-import.mjs';

// Synthetic reference shaped like the operator's Markdown: films one per line inside folders, a film kept in three
// fansubs, a work heading with several files, and a series kept in two fansubs.
const markdown = `# Animes
## Animes
### Kestrel Circuit
#### 1st Season
- \`[Alpha Subs] Kestrel Circuit - 01 [1080p] [AAAA0001]\`
- \`[Alpha Subs] Kestrel Circuit - 02 [1080p] [AAAA0002]\`
- \`[Beta Fansub] Kestrel Circuit - 01 [720p] [BBBB0001]\`
- \`[Beta Fansub] Kestrel Circuit - 02 [720p] [BBBB0002]\`
### Kumo Station
- \`[Alpha Subs] Kumo Station - 01 [1080p] [CCCC0001]\`
- \`[Beta Fansub] Kumo Station - 02 [1080p] [CCCC0002]\`
## Movies
### Standalone
- \`[Hacchi Fansub]_Kokoro ga Sakebi Fixture. [BD 1080p][H264 AAC 8 Bits] [197BD3A8]\`
- \`[KouhaiSub] Kokoro ga Sakebi Fixture. [V2] [BD 1920x1080 x264 2FLAC] [0761051B]\`
- \`[Fenix_Hayai_&_ECN]_Kokoro_ga_Sakebi_Fixture_v2_[BDRip][1080p][FLAC][10bits][BA3AACD6]\`
- \`[Kirinashi] Kanata Tunnel (2022) [BD 1080p FLAC][4FA234F0]\`
### Folder of Films
- \`[MDAN] Kite Wing - O Filme - Phantom Fixture v2 [6B12865B]\`
#### Kasumi Chapters
- \`[EA]Kasumi_Chapters_01_[BDRIP][H264][AAC][1920x1080][A38F7043]\`
- \`[EA]Kasumi_Chapters_02_[BDRIP][H264][AAC][1920x1080][D7D31C68]\`
`;
const reference = filenameReference(markdown);
const doc = (id, filename) => ({ id, kind: 'document', filename, sizeBytes: 1 });

test('archive parts of a compressed film keep the release name and their order', () => {
  assert.deepEqual(archivePart('[A] Film [BD] [197BD3A8].7z.002'), { base: '[A] Film [BD] [197BD3A8]', suffix: '.7z.002', part: 2, archive: true });
  assert.equal(archivePart('[A] Film.part3.rar').part, 3);
  assert.equal(archivePart('[A] Film.mkv.001').part, 1);
  assert.equal(archivePart('[A] Film.r00').part, 2);
  assert.equal(archivePart('[A] Film.zip').archive, true);
  assert.equal(archivePart('[A] Series - 01.mkv').archive, false);
  const match = reference.match('[Hacchi_Fansub]_Kokoro_ga_Sakebi_Fixture._[BD_1080p][H264_AAC_8_Bits]_[197BD3A8].7z.002');
  assert.equal(match.reason, 'exact');
  assert.equal(canonicalReleaseName('x.7z.002', match), '[Hacchi Fansub]_Kokoro ga Sakebi Fixture. [BD 1080p][H264 AAC 8 Bits] [197BD3A8].7z.002');
});

test('archives without technical tags match only a unique release stem from the full Markdown', () => {
  const lookup = filenameReference(`## Animes
### Tidal Collection
#### Movie
- [Team] Tidal Collection - The Last Tide [1080p] [A1B2C3D4]
### Tundra
- [Team] Tundra - 01 [1080p] (F1E2D3C4)
- [Team] Tundra - 02 [1080p] [B1C2D3E4]
## Movies
### Standalone
- [Team] Tidal Collection - The Last Tide [1080p] [A1B2C3D4]
- [Team] Kite Wing (2022) [BD 720p] [AA11BB22]
- [Team] Kite Wing (2022) [BD 1080p] [AA33BB44]
- [Other] Kite Wing (1984) [DVD] [CC55DD66]
`);
  const film = '_Team_ Tidal_Collection_-_The_Last_Tide.zip';
  const episode = '_Team_ Tundra_01.part02.rar';
  assert.equal(canonicalReleaseName(film, lookup.match(film)), '[Team] Tidal Collection - The Last Tide [1080p] [A1B2C3D4].zip');
  assert.equal(canonicalReleaseName(episode, lookup.match(episode)), '[Team] Tundra - 01 [1080p] (F1E2D3C4).part02.rar');
  assert.equal(lookup.match('[Team] Tidal Collection - The Last Tide [A1B2C3D4].mkv').film, true);
  assert.equal(lookup.match('[Team] Tundra - 01 [F1E2D3C4].mkv').reason, 'exact');
  assert.equal(lookup.match('[Team] Tundra - 02 [F1E2D3C4].mkv').reason, 'tag');
  assert.equal(lookup.match('[Team] Kite Wing (2022).rar').reason, 'ambiguous');
  assert.equal(lookup.match('[Other] Kite Wing (1984).rar').reason, 'exact');
  assert.equal(lookup.match('Kite Wing (1984).rar').reason, 'unmatched');
});

test('films are read one per line, by their own title, inside folders; a deeper heading is one work', () => {
  assert.equal(movieTitle('[Hacchi Fansub]_Kokoro ga Sakebitagatterunda. [BD 1080p]'), 'Kokoro ga Sakebitagatterunda');
  assert.equal(movieTitle('[MDAN] Hunter x Hunter - O Filme - Phantom Rouge v2 [6B12865B]'), 'Hunter x Hunter - Phantom Rouge');
  assert.equal(movieTitle('[Sakurai]_Perfect_Blue_(1998)_[BDRIP_H264+AAC]_[78AA4C6D]'), 'Perfect Blue');
  const fenix = reference.match('[Fenix_Hayai_&_ECN]_Kokoro_ga_Sakebi_Fixture_v2_[BDRip][1080p][FLAC][10bits][BA3AACD6].mkv');
  assert.deepEqual([fenix.series, fenix.edition, fenix.film, fenix.section], ['Kokoro ga Sakebi Fixture', 'Movie', true, 'Standalone']);
  assert.equal(reference.match('[Kirinashi] Kanata Tunnel (2022) [BD 1080p FLAC][4FA234F0].mkv').series, 'Kanata Tunnel');
  assert.equal(reference.match('[MDAN] Kite Wing - O Filme - Phantom Fixture v2 [6B12865B].mkv').series, 'Kite Wing - Phantom Fixture');
  const chapter = reference.match('[EA]Kasumi_Chapters_02_[BDRIP][H264][AAC][1920x1080][D7D31C68].mkv');
  assert.deepEqual([chapter.series, chapter.film], ['Kasumi Chapters', undefined]);
  assert.equal(releaseFansub('[Fenix_Hayai_&_ECN]_Kokoro'), 'Fenix Hayai & ECN');
  assert.equal(releaseFansub('ottofansub_Koori_Zokusei_01.mkv'), 'ottofansub');
  assert.equal(releaseFansub('[1991] Memórias de Ontem'), undefined);
});

test('the same work in several fansubs becomes one block per release; complementary fansubs stay together', () => {
  const posts = [
    doc(1, '[Hacchi_Fansub]_Kokoro_ga_Sakebi_Fixture._[BD_1080p][H264_AAC_8_Bits]_[197BD3A8].7z.002'),
    doc(2, '[Hacchi_Fansub]_Kokoro_ga_Sakebi_Fixture._[BD_1080p][H264_AAC_8_Bits]_[197BD3A8].7z.001'),
    doc(3, '[KouhaiSub]_Kokoro_ga_Sakebi_Fixture._[V2]_[BD_1920x1080_x264_2FLAC]_[0761051B].part1.rar'),
    doc(4, '[Fenix_Hayai_&_ECN]_Kokoro_ga_Sakebi_Fixture_v2_[BDRip][1080p][FLAC][10bits][BA3AACD6].mkv'),
    doc(5, '[KouhaiSub]_Kokoro_ga_Sakebi_Fixture._[V2]_[BD_1920x1080_x264_2FLAC]_[0761051B].part2.rar'),
    doc(6, 'Alpha_Subs_Kestrel_Circuit_01_1080p_AAAA0001.mkv'), doc(7, 'Beta_Fansub_Kestrel_Circuit_01_720p_BBBB0001.mkv'),
    doc(8, 'Alpha_Subs_Kestrel_Circuit_02_1080p_AAAA0002.mkv'), doc(9, 'Beta_Fansub_Kestrel_Circuit_02_720p_BBBB0002.mkv'),
    doc(10, '[Alpha Subs] Kumo Station - 01 [1080p] [CCCC0001].mkv'), doc(11, '[Beta Fansub] Kumo Station - 02 [1080p] [CCCC0002].mkv'),
  ];
  const { groups } = groupTopicDocuments(posts, reference);
  const films = groups.filter(group => group.film);
  assert.deepEqual(films.map(group => [group.release, group.posts.map(post => post.id)]),
    [['Hacchi Fansub', [1, 2]], ['KouhaiSub', [3, 5]], ['Fenix Hayai & ECN', [4]]]);
  assert.ok(films.every(group => group.title === 'Kokoro ga Sakebi Fixture' && group.releases === 3));
  assert.equal(metadataQuery(films[0]), 'Kokoro ga Sakebi Fixture');
  const kestrel = groups.filter(group => group.title === 'Kestrel Circuit');
  assert.deepEqual(kestrel.map(group => [group.release, group.posts.map(post => post.episode)]), [['Alpha Subs', [1, 2]], ['Beta Fansub', [1, 2]]]);
  const kumo = groups.filter(group => group.title === 'Kumo Station');
  assert.equal(kumo.length, 1, 'Alpha and Beta complete each other');
  // In the letter, each release is one block, its archive parts in order, the blocks one after the other.
  const plan = planLetterRebuild({ letter: 'K', currentPosts: [], intakeWorks: groups, reference, complete: true });
  const order = plan.order;
  assert.deepEqual(order.slice(order.indexOf(2), order.indexOf(2) + 5), [2, 1, 3, 5, 4]);
});

test('three compacted film releases keep their own numbered parts and fansub notes under a common cover', () => {
  const note = (id, caption) => ({ id, kind: 'note', caption });
  const posts = [
    doc(11, 'Hacchi_Fansub_Kokoro_ga_Sakebi_Fixture.part2.rar'),
    doc(12, 'Hacchi_Fansub_Kokoro_ga_Sakebi_Fixture.part1.rar'),
    doc(13, 'KouhaiSub_Kokoro_ga_Sakebi_Fixture.7z.001'),
    doc(14, 'Fenix_Hayai_ECN_Kokoro_ga_Sakebi_Fixture.zip'),
    doc(15, 'KouhaiSub_Kokoro_ga_Sakebi_Fixture.7z.002'),
    { id: 16, kind: 'cover', heading: 'Kokoro ga Sakebi Fixture' },
    note(17, 'Fansub: [Fênix, Hayai e ECN] [600 MB]'),
    note(18, 'Hacchi [1 GB]'),
    note(19, 'KouhaiSub [1.3 GB]'),
  ];
  const plan = planLetterRebuild({ letter: 'K', currentPosts: posts, intakeWorks: [], reference, complete: true });
  assert.deepEqual(plan.order, [16, 18, 12, 11, 19, 13, 15, 17, 14]);
  assert.deepEqual(plan.blockIds, [16, 19, 17]);
  assert.equal(plan.groups.every(group => group.releases === 3), true);
});

test('InfoAnime is asked only where MyAnimeList left something open, and it corrects a release placed under the wrong work', async () => {
  const full = (id, title, format = 'TV') => ({ id, provider: 'mal', titles: [title], format, year: 2020, episodes: 12,
    studios: ['Fixture Studio'], genres: ['Drama'] });
  const group = (key, name, extra = {}) => ({ key, title: 'Kokoro ga Sakebi Fixture', posts: [{ id: 1, referenceName: name }], ...extra });
  assert.equal(needsInfoAnime(group('a', '[Hacchi Fansub] X'), full(1, 'X')), undefined);
  assert.equal(needsInfoAnime(group('a', '[Hacchi Fansub] X'), undefined), 'missing_entry');
  assert.equal(needsInfoAnime(group('a', 'X - 01.mkv'), full(1, 'X')), 'unknown_fansub');
  assert.equal(needsInfoAnime(group('a', '[Hacchi Fansub] X'), { ...full(1, 'X'), studios: [] }), 'incomplete_entry');
  assert.equal(needsInfoAnime(group('a', '[Hacchi Fansub] X', { releases: 2, release: 'Hacchi Fansub' }), full(1, 'X')), 'releases');
  const groups = [
    group('complete', '[Alpha Subs] Kumo Station - 01', { title: 'Kumo Station' }),
    group('hacchi', '[Hacchi Fansub] Kokoro', { releases: 2, release: 'Hacchi Fansub' }),
    group('wrong', '[Night Raws] Kokoro', { releases: 2, release: 'Night Raws' }),
  ];
  const film = full(900, 'Kokoro ga Sakebi Fixture', 'MOVIE');
  const imported = new Map([['complete', full(10, 'Kumo Station')], ['hacchi', film], ['wrong', film]]);
  const searched = [];
  const pages = {
    1: { id: 1, title: 'Kokoro ga Sakebi Fixture', malId: 900, fansubs: ['Hacchi Fansub'] },
    2: { id: 2, title: 'Kokoro ga Sakebi Fixture Special', malId: 901, fansubs: ['Night Raws'] },
  };
  const { results, checked } = await crossCheck(groups, imported, {
    search: async title => { searched.push(title); return { state: 'works', works: [{ id: 1 }, { id: 2 }] }; },
    work: async id => ({ state: 'work', work: pages[id] }),
    lookupById: async malId => ({ state: 'candidates', candidates: [full(malId, 'Kokoro ga Sakebi Fixture Special', 'SPECIAL')] }),
  });
  assert.equal(checked, 2);
  assert.equal(results.has('complete'), false, 'a complete entry with a known fansub is not looked up');
  assert.equal(results.get('hacchi').state, 'confirmed');
  assert.equal(results.get('wrong').state, 'corrected');
  assert.equal(results.get('wrong').candidate.id, 901);
  assert.deepEqual(searched, ['Kokoro ga Sakebi Fixture'], 'releases of one work share one search');
});
