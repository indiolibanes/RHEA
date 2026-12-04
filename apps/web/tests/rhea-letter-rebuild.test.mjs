import assert from 'node:assert/strict';
import { test } from 'node:test';
import { intakeLetterBatches, letterRebuildTopics, planLetterRebuild } from '../src/rhea/library/letter-rebuild.mjs';
import { manualAnimeMetadata } from '../src/rhea/library/manual-anime-metadata.mjs';
import { forumCatalogSnapshot } from '../src/rhea/library/live-catalog.mjs';
import { buildCatalog } from '../src/rhea/library/catalog.mjs';
import { publicationPlan } from '../src/rhea/library/rebuild-publications.mjs';
import { organizationInput } from '../src/rhea/library/organization-contract.mjs';
import { groupTopicDocuments } from '../src/rhea/library/anime-enrichment.mjs';

test('places 5-toubun no Hanayome Movie after the regular seasons in G', () => {
  const document = (id, filename) => ({ id, kind: 'document', filename });
  const currentPosts = [
    document(12, '[Fixture] Go-toubun no Hanayome S01E01.mkv'),
    document(13, '[Fixture] Go-toubun no Hanayome S02E01.mkv'),
    document(14, '[Fixture] Grand Blue S01E01.mkv'),
  ];
  const intakePosts = [
    document(60, '[Fixture] 5-toubun no Hanayome Movie [1080p].mkv'),
    document(61, '[Fixture] 5 Centimeters per Second Movie [1080p].mkv'),
  ];
  const intakeWorks = groupTopicDocuments(intakePosts).groups;
  assert.deepEqual(intakeLetterBatches(intakeWorks), [
    { letter: '#', series: 1, files: 1 }, { letter: 'G', series: 1, files: 1 },
  ]);
  const g = planLetterRebuild({ letter: 'G', currentPosts, intakePosts, intakeWorks, complete: true });
  assert.deepEqual(g.order, [12, 13, 60, 14]);
  assert.equal(g.groups[2].title, '5-toubun no Hanayome Movie');
  assert.equal(g.groups[2].film, true);
  const numeric = planLetterRebuild({ letter: '#', currentPosts: [], intakePosts, intakeWorks, complete: true });
  assert.deepEqual(numeric.order, [61]);
});

test('plans one Tsuki ga Kirei cover with the total from both fansubs and the exact Markdown archive caption', () => {
  const cover = 'https://cdn.myanimelist.net/images/anime/2/900.jpg';
  const work = { id: 34822, provider: 'mal', titles: ['Tsuki ga Kirei', '月がきれい'], cover, format: 'TV',
    year: 2017, episodes: 12, rank: 100, startSeason: 'Primavera 2017', synopsis: 'Um resumo. '.repeat(200) };
  const first = { id: 11, filename: 'Crystal_Tsuki_ga_Kirei_01.part1.rar', sizeBytes: 1024 ** 3 };
  const second = { id: 12, filename: 'Infinite_Tsuki_ga_Kirei_01.zip', sizeBytes: 1024 ** 3 / 2 };
  const exactName = '[Crystal] Tsuki ga Kirei - 01 [1080p]';
  const reference = { match: name => name === first.filename ? { reason: 'exact', series: work.titles[0], name: exactName } : {} };
  const groups = [{ key: 'crystal', title: work.titles[0], release: 'Crystal', posts: [first] },
    { key: 'infinite', title: work.titles[0], release: 'Infinite', posts: [second] }];
  const candidates = new Map(groups.map(group => [group.key, work]));
  const publications = publicationPlan({ groups }, [first, second], candidates, reference);
  assert.deepEqual(publications[0], { id: 11, kind: 'name', text: exactName });
  assert.equal(publications.length, 2);
  const sheet = publications[1];
  assert.equal(sheet.id, 11);
  assert.equal(sheet.kind, 'insert');
  assert.equal(sheet.url, cover);
  assert.equal(sheet.text.slice(0, sheet.bold), 'Tsuki ga Kirei');
  assert.match(sheet.text, /^Tsuki ga Kirei \[1,5 GiB\]/u);
  assert.match(sheet.text, /Crystal · Infinite\nRanking MAL: #100/u);
  assert.match(sheet.text, /Sinopse: .+…\nhttps:\/\/myanimelist\.net\/anime\/34822$/u);
  assert.ok(sheet.text.length <= 1024);
  const input = { currentTopicId: 2, replacementTopicId: 3, sourceTopicId: 1, beforeId: null, letter: 'T',
    ids: [], order: [first.id, second.id], publications };
  assert.deepEqual(organizationInput('rebuildpreview', input), input);
  assert.equal(organizationInput('rebuildpreview', { ...input, publications: [{ ...sheet, url: 'https://example.invalid/cover.jpg' }] }), null);
  delete second.sizeBytes;
  const existing = { id: 13, kind: 'cover' };
  groups[0].header = existing;
  const reused = publicationPlan({ groups }, [first, second, existing], candidates, reference)[1];
  assert.equal(reused.id, existing.id);
  assert.equal(reused.kind, 'sheet');
  assert.match(reused.text, /^Tsuki ga Kirei \[1 GiB parcial\]/u);
});

test('one MAL film entry gets one sheet even when releases have different reference titles', () => {
  const candidate = { provider: 'mal', id: 55, titles: ['Koe no Katachi'], format: 'MOVIE' };
  const groups = [
    { key: 'a', film: true, title: 'Koe no Katachi', posts: [{ id: 10 }] },
    { key: 'b', film: true, title: 'A Silent Voice', posts: [{ id: 11 }] },
  ];
  const result = publicationPlan({ groups }, [], new Map(groups.map(g => [g.key, candidate])));
  assert.equal(result.filter(item => item.kind === 'insert').length, 1);
});

test('matches delayed fansub labels across films by unique file size', async () => {
  const { filenameReference } = await import('../src/rhea/library/forum-names.mjs');
  const reference = filenameReference('## Movies\n### Standalone\n- `[Team] Koe no Katachi (2016) [1080p]`\n- `[Other] Koe no Katachi (2016) [1080p]`\n- `[Team] Kokoro ga Sakebitagatterunda (2015) [1080p]`\n- `[Other] Kokoro ga Sakebitagatterunda (2015) [1080p]`');
  const posts = [
    { id: 10, kind: 'cover', heading: 'Koe no Katachi (2016)' },
    { id: 11, kind: 'document', filename: '[Team] Koe no Katachi (2016) [1080p].mkv', sizeBytes: 2_500_000_000 },
    { id: 12, kind: 'document', filename: '[Other] Koe no Katachi (2016) [1080p].mkv', sizeBytes: 4_500_000_000 },
    { id: 13, kind: 'cover', heading: 'Kokoro ga Sakebitagatterunda (2015)' },
    { id: 14, kind: 'document', filename: '[Team] Kokoro ga Sakebitagatterunda (2015) [1080p].mkv', sizeBytes: 3_500_000_000 },
    { id: 15, kind: 'document', filename: '[Other] Kokoro ga Sakebitagatterunda (2015) [1080p].mkv', sizeBytes: 5_500_000_000 },
    { id: 16, kind: 'note', caption: 'Team [2,50 GB]' },
    { id: 17, kind: 'note', caption: 'Other [4,50 GB]' },
    { id: 18, kind: 'note', caption: 'Team [3,50 GB]' },
    { id: 19, kind: 'note', caption: 'Other [5,50 GB]' },
  ];
  const plan = planLetterRebuild({ letter: 'K', currentPosts: posts, intakeWorks: [], reference, complete: true });
  for (const [label, file] of [[16, 11], [17, 12], [18, 14], [19, 15]]) {
    assert.equal(plan.order.indexOf(label) + 1, plan.order.indexOf(file));
  }
});

test('detects every intake initial and counts a series once across seasons', () => {
  const groups = [
    { title: 'Zenith', posts: [{ id: 7 }] },
    { title: 'Élan', posts: [{ id: 1 }] },
    { title: 'élan', posts: [{ id: 2 }, { id: 3 }] },
    { title: '霧', posts: [{ id: 4 }] },
    { title: '９ Horizons', posts: [{ id: 6 }] },
    { title: 'Kumo', posts: [{ id: 5 }] },
  ];
  assert.deepEqual(intakeLetterBatches(groups), [
    { letter: '#', series: 1, files: 1 }, { letter: 'E', series: 1, files: 3 },
    { letter: 'K', series: 1, files: 1 }, { letter: 'Z', series: 1, files: 1 },
  ]);
});

test('suggests the kind of an explicitly marked extra without assigning its series', () => {
  const posts = [
    { id: 20, kind: 'document', filename: '[Fixture] Tidal Library - OVA [1080p].mkv' },
    { id: 21, kind: 'document', filename: '[Fixture] Tidal Library [Especial 1].mkv' },
    { id: 22, kind: 'document', filename: '[Fixture] Special Library - 01.mkv' },
    { id: 23, kind: 'document', filename: '[OVA] Tidal Library - 02.mkv' },
  ];
  const catalog = buildCatalog(forumCatalogSnapshot({ title: 'Letter T', channelId: '11111', topicId: 10, posts, complete: true }));
  assert.deepEqual(catalog.chronological.map(post => post.kind), ['ova', 'special', 'episode', 'episode']);
  assert.deepEqual(catalog.unresolved.flatMap(unit => unit.items.map(item => item.id)), [20, 21]);
});

test('resolves Letter T as the current catalog and Letter T [NEW] as a separate target', () => {
  const current = { id: 11, title: 'Letter T' };
  const replacement = { id: 13, title: 'Letter "T" [NEW]' };
  const topics = [current, replacement, { id: 14, title: 'Letter L [NEW]' }, { id: 1, title: 'Requests' }];
  assert.deepEqual(letterRebuildTopics('T', topics, 1), {
    current: { state: 'found', topic: current }, replacement: { state: 'found', topic: replacement },
  });
  assert.equal(letterRebuildTopics('T', [...topics, { id: 15, title: 'Letra T [NEW]' }], 1).replacement.state, 'ambiguous');
  assert.equal(letterRebuildTopics('T', topics, 13).replacement.state, 'source');
});

test('previews an alphabetical combination and keeps duplicate works and attachments for review', () => {
  const currentPosts = [
    { id: 11, kind: 'document', filename: '[Fixture] Tundra - 01.mkv' },
    { id: 12, kind: 'document', filename: '[Fixture] Tapestry - 01.mkv' },
    { id: 13, kind: 'document', filename: 'unknown.zip' },
    { id: 14, kind: 'cover', caption: 'Tundra' },
  ];
  const input = { letter: 'T', currentPosts, intakeGroup: { title: 'Timber', posts: [{ id: 31, episode: 10 }, { id: 32, episode: 2 }] },
    intakeTitle: 'Timber', complete: true };
  const plan = planLetterRebuild(input);
  assert.deepEqual(plan.groups.map(g => [g.title, g.origin]), [['Tapestry', 'current'], ['Timber', 'intake'], ['Tundra', 'current']]);
  assert.deepEqual(plan.groups[1].posts.map(post => post.episode), [2, 10]);
  assert.equal(plan.checks.unclassified, 1);
  assert.deepEqual(plan.order, [12, 32, 31, 14, 11, 13]);
  const duplicate = planLetterRebuild({ ...input, intakeTitle: 'Tundra', complete: false });
  assert.equal(duplicate.checks.incomplete, true);
  assert.equal(duplicate.groups.length, 3);
});

test('accepts manual AniList attribution without provider access and rejects unrelated links', () => {
  const fields = { title: 'Synthetic Title', link: 'https://anilist.co/anime/123/Synthetic-Title?unused=1',
    format: 'TV', year: '2017', episodes: '12', duration: '25', studio: 'Test Studio', genres: 'Drama, Romance, Drama' };
  assert.deepEqual(manualAnimeMetadata(fields), { titles: ['Synthetic Title'], url: 'https://anilist.co/anime/123',
    provider: 'manual', format: 'TV', year: 2017, episodes: 12, duration: 25, studios: ['Test Studio'], genres: ['Drama', 'Romance'] });
  assert.equal(manualAnimeMetadata({ ...fields, link: 'https://anilist.co.invalid/anime/123' }), null);
  assert.equal(manualAnimeMetadata({ ...fields, episodes: '0' }), null);
});

test('uses cover titles and safe numbered formats in the same catalog and plans multiple Requests works', () => {
  const posts = [
    { id: 11, kind: 'cover', heading: 'Tales Archive [2 GB]' },
    { id: 12, kind: 'document', filename: 'E01.mkv' },
    { id: 13, kind: 'cover', heading: 'Towa no Yuugure' },
    { id: 14, kind: 'document', filename: '01 [1080p].mkv' },
    { id: 15, kind: 'document', filename: 'Tundra Files - EP01.mkv' },
  ];
  const snapshot = forumCatalogSnapshot({ title: 'Letter T', channelId: '123', topicId: 10, posts, complete: true });
  assert.deepEqual(buildCatalog(snapshot).entries.map(item => item.title), ['Tales Archive', 'Towa no Yuugure', 'Tundra Files']);
  const incoming = [{ title: 'Tsuki ga Kirei', posts: [{ id: 31, episode: 2 }, { id: 32, episode: 1 }] },
    { title: 'Tada-kun', posts: [{ id: 41, episode: 1 }] }, { title: 'Amber Archive', posts: [{ id: 45, episode: 1 }] }];
  const plan = planLetterRebuild({ letter: 'T', currentPosts: posts, intakeWorks: incoming, complete: true });
  assert.equal(plan.checks.unclassified, 0);
  assert.deepEqual(plan.groups.filter(group => group.origin === 'intake').map(group => group.title), ['Tada-kun', 'Tsuki ga Kirei']);
  assert.deepEqual(plan.order, [41, 11, 12, 13, 14, 32, 31, 15]);
  assert.equal(planLetterRebuild({ letter: 'T', currentPosts: posts, intakeWorks: incoming, complete: false }).checks.incomplete, true);
  assert.deepEqual(planLetterRebuild({ letter: 'L', currentPosts: [], intakeWorks: incoming, complete: true }).order, []);
});

test('includes a cover-only work and explains, without asking, a weak title at the insertion boundary', () => {
  const plan = planLetterRebuild({ letter: 'T', complete: true,
    currentPosts: [{ id: 32, kind: 'cover', caption: 'Towa no Yuugure' }], intakeWorks: [
      { title: 'Tada-kun', posts: [{ id: 29, episode: 1 }] },
    ] });
  assert.deepEqual(plan.groups.map(item => item.title), ['Tada-kun', 'Towa no Yuugure']);
  assert.deepEqual(plan.order, [29, 32]);
});

test('reports unidentified documents and keeps them in the reconstructed topic', () => {
  const plan = planLetterRebuild({ letter: 'K', complete: true, intakeWorks: [], currentPosts: [
    { id: 10, kind: 'document', filename: 'E01.mkv' },
    { id: 11, kind: 'document', filename: '[Team] Kestrel Circuit - 01.mkv' },
    { id: 12, kind: 'note', caption: 'A note' },
  ] });
  assert.deepEqual(plan.unassignedPosts, [{ id: 10, filename: 'E01.mkv' }]);
  assert.ok(plan.order.includes(10));
});

test('keeps more than ten titled covers visible in both catalog and reconstruction', () => {
  const titles = [...Array.from({ length: 11 }, (_, i) => 'Tales Collection ' + String(i + 1).padStart(2, '0')), 'Towa no Yuugure'];
  const posts = titles.map((heading, i) => ({ id: 20 + i, kind: 'cover', heading }));
  const catalog = buildCatalog(forumCatalogSnapshot({ title: 'Letter T', channelId: '11111', topicId: 10, posts, complete: true }));
  const plan = planLetterRebuild({ letter: 'T', currentPosts: posts, complete: true,
    intakeWorks: [{ title: 'Tsuki ga Kirei', posts: [{ id: 90, episode: 1 }] }] });
  assert.deepEqual(catalog.entries.map(entry => entry.title), titles);
  assert.deepEqual(plan.groups.filter(entry => entry.origin === 'current').map(entry => entry.title), titles);
  assert.equal(plan.order.at(-1), 90);
});

test('places each fansub heading before its release and leaves unrelated notes in order', () => {
  const currentPosts = [
    { id: 10, kind: 'cover', heading: 'Tidal Collection' },
    { id: 11, kind: 'document', filename: '[Alpha Subs] Tidal Collection - 01.mkv', albumId: '20' },
    { id: 12, kind: 'document', filename: '[Alpha Subs] Tidal Collection - 02.mkv', albumId: '20' },
    { id: 13, kind: 'document', filename: '[Beta] Tidal Collection - 01.mkv' },
    { id: 14, kind: 'document', filename: '[Beta] Tidal Collection - 02.mkv' },
    { id: 15, kind: 'note', heading: 'Alpha Subs', caption: 'Alpha Subs [2,5 GB]' },
    { id: 16, kind: 'note', caption: 'Beta [900 MB]' },
    { id: 17, kind: 'note', caption: 'Unrelated note' },
  ];
  const plan = planLetterRebuild({ letter: 'T', currentPosts, intakeWorks: [], complete: true });
  assert.deepEqual(plan.order, [10, 15, 11, 12, 16, 13, 14, 17]);
  assert.equal(plan.checks.unclassified, 1);
});

test('a trusted cover precedes its files even if it originally followed the first episode', () => {
  const currentPosts = [
    { id: 10, kind: 'document', filename: '[Team] Tundra - 01.mkv' },
    { id: 11, kind: 'cover', heading: 'Tundra' },
    { id: 12, kind: 'document', filename: '[Team] Tundra - 02.mkv' },
  ];
  const plan = planLetterRebuild({ letter: 'T', currentPosts, intakeWorks: [], complete: true });
  assert.deepEqual(plan.order, [11, 10, 12]);
});

test('places a single-file special under its own cover when the disc numbers it with the season', async () => {
  const { filenameReference } = await import('../src/rhea/library/forum-names.mjs');
  const reference = filenameReference(`## Animes
### K-On!
#### 2nd Season
- \`[EA-Seitokai]K-On!!_-_26_[1920x1080][BDRIP][h264][0BEE912D]\`
- \`[EA-Seitokai]K-On!!_-_27_Final_[1920x1080][BDRIP][h264][B4A48572]\`
`);
  const currentPosts = [
    { id: 10, kind: 'cover', heading: 'K-On!!' },
    { id: 11, kind: 'document', filename: 'EA_SeitokaiK_On!!_26_1920x1080BDRIPh2640BEE912D.mkv', sizeBytes: 721_000_000 },
    { id: 12, kind: 'document', filename: 'EA_SeitokaiK_On!!_27_Final_1920x1080BDRIPh264B4A48572.mkv', sizeBytes: 738_616_934 },
    { id: 13, kind: 'cover', heading: 'K-ON!!: Keikaku!', declaredSize: '739MB' },
  ];
  const input = { letter: 'K', currentPosts, intakeWorks: [], reference, complete: true };
  assert.deepEqual(planLetterRebuild(input).order, [10, 11, 13, 12]);
  currentPosts[1].sizeBytes = 739_000_001;
  assert.deepEqual(planLetterRebuild(input).order, [10, 11, 12, 13]);
});

test('a film cover bearing the year leads the multipart archive, even with a technical sheet and no bold text', async () => {
  const { filenameReference } = await import('../src/rhea/library/forum-names.mjs');
  const reference = filenameReference('## Movies\n### Standalone\n- `[SubVision] Totsukuni no Shoujo (2022) [1080p] [CE402180]`');
  const currentPosts = [
    { id: 10, kind: 'document', filename: '[SubVision] Totsukuni no Shoujo (2022) [1080p] [CE402180].part1.rar', albumId: '99' },
    { id: 11, kind: 'document', filename: '[SubVision] Totsukuni no Shoujo (2022) [1080p] [CE402180].part2.rar', albumId: '99' },
    { id: 12, kind: 'cover', caption: 'Totsukuni no Shoujo (2022) [6.76GB]\n\nFicha técnica · Totsukuni no Shoujo (2022)' },
  ];
  const plan = planLetterRebuild({ letter: 'T', currentPosts, intakeWorks: [], reference, complete: true });
  assert.deepEqual(plan.order, [12, 10, 11]);
});

test('a plain series cover leads the regular season when a separately listed OVA has the same filename title', async () => {
  const { filenameReference } = await import('../src/rhea/library/forum-names.mjs');
  const base = 'Kobayashi-san Chi no Maid Dragon';
  const regular = '[Team] ' + base + ' - 01 [1080p]';
  const ova = '[Team] ' + base + ' - 14 [1080p]';
  const reference = filenameReference('## Animes\n### ' + base + '\n#### 1st Season\n- `' + regular + '`\n#### OVA\n- `' + ova + '`');
  const currentPosts = [
    { id: 10, kind: 'document', filename: regular + '.mkv' },
    { id: 11, kind: 'cover', heading: 'Kobayashi-san Chi no Maidragon' },
    { id: 12, kind: 'document', filename: ova + '.mkv' },
  ];
  const plan = planLetterRebuild({ letter: 'K', currentPosts, intakeWorks: [], reference, complete: true });
  assert.deepEqual(plan.order, [11, 10, 12]);
});

test('copies a matched Tsuki ga Kirei cover from Requests ahead of the files, including files already in the letter', () => {
  const title = 'Tsuki ga Kirei';
  const currentPosts = [{ id: 10, kind: 'document', filename: '[Team] ' + title + ' - 01.mkv' }];
  const intakePosts = [{ id: 22, kind: 'cover', heading: 'Tsukigakirei' }];
  const plan = planLetterRebuild({ letter: 'T', currentPosts, intakePosts, intakeWorks: [], complete: true });
  assert.deepEqual(plan.order, [22, 10]);
  assert.deepEqual(plan.ids, [22]);
  assert.equal(plan.groups[0].header.origin, 'intake');
  const missing = planLetterRebuild({ letter: 'T', currentPosts, intakeWorks: [], complete: true });
  assert.equal(missing.groups[0].header, undefined);
});

test('Kokoro Connect keeps its four specials under their own cover', () => {
  const currentPosts = [
    { id: 20, kind: 'cover', heading: 'Kokoro Connect' },
    { id: 21, kind: 'document', filename: '[Team] Kokoro Connect - 13.mkv', albumId: '77' },
    { id: 22, kind: 'document', filename: '[Team] Kokoro Connect - 14.mkv', albumId: '77' },
    { id: 23, kind: 'document', filename: '[Team] Kokoro Connect - 15.mkv', albumId: '77' },
    { id: 24, kind: 'document', filename: '[Team] Kokoro Connect Michi Random - 03.mkv' },
    { id: 25, kind: 'document', filename: '[Team] Kokoro Connect Michi Random - 04.mkv' },
    { id: 26, kind: 'cover', heading: 'Kokoro Connect: Michi Random' },
  ];
  const plan = planLetterRebuild({ letter: 'K', currentPosts, intakeWorks: [], complete: true });
  assert.deepEqual(plan.groups.map(group => group.title), ['Kokoro Connect', 'Kokoro Connect: Michi Random']);
  assert.deepEqual(plan.groups[1].posts.map(post => post.episode), [1, 2, 3, 4]);
  assert.deepEqual(plan.order, [20, 21, 26, 22, 23, 24, 25]);
  assert.deepEqual(plan.blockIds, [20, 26]);
});

test('an established N film stays in the origin when reconstructing K, with its cover', async () => {
  const { filenameReference } = await import('../src/rhea/library/forum-names.mjs');
  const reference = filenameReference('## Movies\n### Standalone\n- `[Studio] Nausicaä of the Valley of the Wind (1984) [BD] [F1C41D20]`');
  const currentPosts = [
    { id: 20, kind: 'cover', heading: 'Nausicaä of the Valley of the Wind (1984)' },
    { id: 21, kind: 'document', filename: 'Studio_Nausicaa_of_the_Valley_of_the_Wind.part1.rar' },
    { id: 22, kind: 'document', filename: 'Studio_Nausicaa_of_the_Valley_of_the_Wind.part2.rar' },
    { id: 30, kind: 'document', filename: '[Team] Kokoro Connect - 01.mkv' },
  ];
  const plan = planLetterRebuild({ letter: 'K', currentPosts, intakeWorks: [], reference, complete: true });
  assert.deepEqual(plan.order, [30]);
  assert.deepEqual(plan.excludeIds, [20, 21, 22]);
  assert.deepEqual(plan.excluded, [{ title: 'Nausicaä of the Valley of the Wind', letter: 'N' }]);
});

test('keeps the entire album in the current topic when it links two different letters', async () => {
  const { filenameReference } = await import('../src/rhea/library/forum-names.mjs');
  const reference = filenameReference('## Animes\n### Kumo\n- `[Team] Kumo - 01.mkv`\n### Nami\n- `[Team] Nami - 01.mkv`');
  const currentPosts = [
    { id: 30, kind: 'document', filename: '[Team] Kumo - 01.mkv', albumId: '42' },
    { id: 31, kind: 'document', filename: '[Team] Nami - 01.mkv', albumId: '42' },
    { id: 32, kind: 'document', filename: '[Team] Kiri - 01.mkv' },
  ];
  const plan = planLetterRebuild({ letter: 'K', currentPosts, intakeWorks: [], reference, complete: true });
  assert.deepEqual(plan.order, [32]);
  assert.deepEqual(plan.excludeIds, [30, 31]);
  assert.deepEqual(plan.excluded, [
    { title: 'Kumo', letter: 'K', sharesAlbum: true },
    { title: 'Nami', letter: 'N' },
  ]);
});

test('includes an unclassified companion file so a selected Requests album can be approved whole', () => {
  const selected = { id: 2001, kind: 'document', filename: '[Fixture] Kumo - 01.mkv', albumId: '99' };
  const companion = { id: 2002, kind: 'document', filename: 'additional-audio.zip', albumId: '99' };
  const work = { title: 'Kumo', posts: [selected] };
  const plan = planLetterRebuild({ letter: 'K', currentPosts: [], intakeWorks: [work],
    intakePosts: [selected, companion], complete: true });
  assert.deepEqual(plan.ids, [2001, 2002]);
  assert.deepEqual(plan.order, [2001, 2002]);
  assert.deepEqual(plan.includedAlbumPosts, [2002]);
  assert.deepEqual(plan.blockIds, [2001]);
  assert.deepEqual(work.posts, [selected]);
});

test('leaves a whole Requests album in place if a companion belongs to another letter or cannot be copied', () => {
  const selected = { id: 2001, kind: 'document', filename: '[Fixture] Kumo - 01.mkv', albumId: '99' };
  const otherLetter = { id: 2002, kind: 'document', filename: '[Fixture] Nami - 01.mkv', albumId: '99' };
  const kumo = { title: 'Kumo', posts: [selected] };
  const nami = { title: 'Nami', posts: [otherLetter] };
  const kiri = { title: 'Kiri', posts: [{ id: 2003, filename: '[Fixture] Kiri - 01.mkv' }] };
  const base = { letter: 'K', currentPosts: [], complete: true };
  const mixed = planLetterRebuild({ ...base, intakeWorks: [kumo, nami, kiri], intakePosts: [selected, otherLetter] });
  assert.deepEqual(mixed.ids, [2003]);
  assert.deepEqual(mixed.heldAlbums, [{ ids: [2001, 2002], blockedBy: 2002, reason: 'other_letter' }]);
  const incompatible = planLetterRebuild({ ...base, intakeWorks: [kumo, kiri],
    intakePosts: [selected, { ...otherLetter, protected: true }] });
  assert.deepEqual(incompatible.ids, [2003]);
  assert.deepEqual(incompatible.heldAlbums, [{ ids: [2001, 2002], blockedBy: 2002, reason: 'unsupported' }]);
});

test('routes only numeric titles into # and recognizes the existing numeric topic labels', () => {
  const posts = [10, 11].map(id => ({ id, kind: 'document', filename: 'Fixture ' + id + '.mkv' }));
  const intakeWorks = [
    { title: '★ 3 Horizons', posts: [posts[0]] },
    { title: '霧', posts: [posts[1]] },
  ];
  const plan = planLetterRebuild({ letter: '#', currentPosts: [], intakePosts: posts, intakeWorks, complete: true });
  assert.deepEqual(plan.ids, [10]);
  const current = { id: 11, title: 'Números', closed: true };
  const replacement = { id: 12, title: 'Letter 0–9 [NEW]' };
  assert.deepEqual(letterRebuildTopics('#', [current, replacement], 1), {
    current: { state: 'closed', topic: current }, replacement: { state: 'found', topic: replacement },
  });
});

test('includes matching closed and open topics for automatic inventory checks', () => {
  const a = { id: 11, title: 'Letter A' };
  const b = { id: 12, title: 'Letra A', closed: true };
  const replacement = { id: 13, title: 'Letter A [NEW]' };
  assert.deepEqual(letterRebuildTopics('A', [a, b, replacement], 1), {
    current: { state: 'ambiguous', candidates: [a, b] }, replacement: { state: 'found', topic: replacement },
  });
});
