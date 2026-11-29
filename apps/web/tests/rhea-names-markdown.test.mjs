import assert from 'node:assert/strict';
import test from 'node:test';
import { filenameReference } from '../src/rhea/library/forum-names.mjs';
import { groupTopicDocuments } from '../src/rhea/library/anime-enrichment.mjs';
import { planLetterRebuild } from '../src/rhea/library/letter-rebuild.mjs';

const longTitle = 'Tenkou Fixture Series With A Very Long Title Used To Test Names That A Client Cut Short';
const markdown = [
  '# Library', '## Animes',
  `### ${longTitle}`, '',
  `- \`[Fixture] ${longTitle} - 01 [1080p][WEB-DL][AVC][AAC][AAAA1111]\``,
  `- \`[Fixture] ${longTitle} - 02 [1080p][WEB-DL][AVC][AAC][BBBB2222]\``,
  '### Old Show', '', '- `[Fixture] Old Show Complete [DVD]`',
  '## Movies', '### Standalone', '',
  '- `[Alpha] Quero Comer Seu Pâncreas [BD 1080p FLAC]`',
  '- `[Alpha] A Film With A Long Unique Title That The Client Cut Before The Tags [BD][1080p][FLAC][CCCC3333]`',
  '- `[Alpha] Another Film With A Long Unique Title That The Client Cut Before The Tags [BD][1080p][FLAC][DDDD4444]`',
  '## Missing', '',
].join('\n');
const reference = filenameReference(markdown);

test('reads a name whose brackets were flattened into underscores', () => {
  const name = `Fixture_${longTitle.replaceAll(' ', '_')}_-_01__1080p__WEB-DL__AVC__AAC__AAAA1111_.mkv`;
  assert.equal(reference.match(name).reason, 'exact');
  assert.match(reference.match(name).name, /- 01 \[1080p\]/);
  assert.equal(reference.match('_Fixture_ Old Show Complete _DVD_.rar').reason, 'exact');
});

test('films listed at the end of the Markdown are found, also when a client dropped the accents', () => {
  const found = reference.match('Alpha_Quero_Comer_Seu_Pancreas_BD_1080p_FLAC_.mkv');
  assert.equal(found.reason, 'exact');
  assert.equal(found.film, true);
  assert.equal(found.series, 'Quero Comer Seu Pâncreas');
});

test('a shortened name is read as the start of one reference name and never of several', () => {
  const film = 'Alpha_A_Film_With_A_Long_Unique_Title_That_The_Client_Cut.mkv';
  assert.deepEqual([reference.match(film).reason, reference.match(film).truncated], ['exact', true]);
  const both = 'Alpha_Another_Film_With_A_Long_Unique_Title_That_The_Client_Cut.mkv';
  assert.equal(reference.match(both).reason, 'exact');
  const shared = `Fixture_${longTitle.replaceAll(' ', '_')}_-.mkv`.slice(0, 90) + '.mkv';
  assert.deepEqual([reference.match(shared).reason, reference.match(shared).truncated], ['ambiguous', true]);
  assert.equal(reference.match('Alpha_A_Film.mkv').reason, 'unmatched');
});

test('a name that lost only a few characters is not stretched into another release', () => {
  const short = filenameReference('## Animes\n### Fixture Work\n- `[Fixture] Fixture Work With A Name That Is Long Enough To Test - 01v2 [1080p]`\n');
  assert.equal(short.match('[Fixture] Fixture Work With A Name That Is Long Enough To Test - 01.mkv').reason, 'unmatched');
});

test('the plan says why a file has no name in the Markdown', () => {
  const missing = groupTopicDocuments([{ id: 1, kind: 'document', filename: `[Fixture] ${longTitle} - 03 [1080p].mkv` }], reference);
  assert.equal(missing.groups[0].posts[0].referenceReason, 'unmatched');
  const known = groupTopicDocuments([{ id: 2, kind: 'document', filename: '[Alpha] Quero Comer Seu Pâncreas [BD 1080p FLAC].mkv' }], reference);
  assert.equal(known.groups[0].posts[0].referenceReason, undefined);
});

const doc = (id, filename) => ({ id, kind: 'document', filename });
const note = (id, caption) => ({ id, kind: 'note', caption });

test('the "fansub [size]" line stays ahead of its fansub, not at the end of the topic', () => {
  const posts = [
    note(10, 'Alpha [1.2 GB]'), doc(11, '[Alpha] Kokoro - 01.mkv'), doc(12, '[Alpha] Kokoro - 02.mkv'),
    note(13, 'Beta [1.1 GB]'), doc(14, '[Beta] Kokoro - 01.mkv'), doc(15, '[Beta] Kokoro - 02.mkv'),
  ];
  const plan = planLetterRebuild({ letter: 'K', currentPosts: posts, intakeWorks: [], complete: true });
  assert.deepEqual(plan.order, [10, 11, 12, 13, 14, 15]);
  assert.equal(plan.checks.unclassified, 0);
});

test('a size line after the last file stays behind it, and other notes keep going to the end', () => {
  const posts = [doc(11, '[Alpha] Kokoro - 01.mkv'), note(12, 'Alpha [1.2 GB]'), note(13, 'Anotação sem tamanho'), doc(14, '[Alpha] Kyou - 01.mkv')];
  const plan = planLetterRebuild({ letter: 'K', currentPosts: posts, intakeWorks: [], complete: true });
  assert.deepEqual(plan.order, [11, 12, 14, 13]);
  assert.equal(plan.checks.unclassified, 1);
});
