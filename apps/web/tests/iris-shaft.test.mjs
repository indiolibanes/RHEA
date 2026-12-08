import test from 'node:test';
import assert from 'node:assert/strict';
import { colorProfile, colorSimilarity, matchShaft, shaftLabels } from '../src/rhea/iris/shaft-match.mjs';
import { parseWorkTags } from '../src/rhea/pixiv.mjs';
import { embeddedKeywords } from '../src/rhea/iris/metadata.mjs';

// Synthetic, labelled vectors: each character has its own direction plus noise.
const dims = 32;
const unit = values => { const n = Math.hypot(...values); return Float32Array.from(values, v => v / n); };
let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const around = (axis, noise) => unit(Array.from({ length: dims }, (_, i) => (i === axis ? 1 : 0) + (random() - 0.5) * noise));
const palette = hot => { const bins = new Float32Array(52); bins[hot] = 0.7; bins[48] = 0.3; return bins; };
const tag = (tagName, en) => ({ tag: tagName, ...(en && { en }) });
let serial = 0;
const entry = (id, axis, hot, tags, noise = 0.5) => ({ id, vector: around(axis, noise), color: palette(hot),
  labels: shaftLabels(String(100000 + ++serial) + '_p0.png', { tags }) });

test('labels come from descriptive names, metadata and Pixiv tags, without generic tags', () => {
  assert.deepEqual(shaftLabels('Kafka sunset 12345678_p0.png').map(l => [l.text, l.source]), [['Kafka sunset', 'nome']]);
  assert.deepEqual(shaftLabels('12345678_p0.png'), []);
  const labels = shaftLabels('12345678_p0.png', { title: 'Phrolova', keywords: ['fanart', 'Wuthering Waves'],
    tags: [tag('フロロ(鳴潮)', 'Phrolova (Wuthering Waves)'), tag('女の子'), tag('鳴潮1000users入り'), tag('鳴潮', 'Wuthering Waves')] });
  assert.deepEqual(labels.map(l => [l.text, l.weight]), [['Phrolova', 3], ['Wuthering Waves', 1.5], ['Phrolova (Wuthering Waves)', 3]]);
});

test('reads Pixiv tags with translations', () => {
  assert.deepEqual(parseWorkTags({ body: { tags: { tags: [{ tag: 'カフカ(崩壊:スターレイル)', translation: { en: 'Kafka (Honkai: Star Rail)' } }, { tag: '女の子' }, { tag: 5 }] } } }),
    [{ tag: 'カフカ(崩壊:スターレイル)', en: 'Kafka (Honkai: Star Rail)' }, { tag: '女の子' }]);
  assert.deepEqual(parseWorkTags({ body: {} }), []);
});

test('reads XMP subject keywords', async () => {
  const xmp = '<dc:subject><rdf:Bag><rdf:li>Kafka</rdf:li><rdf:li>Honkai &amp; Star Rail</rdf:li></rdf:Bag></dc:subject>';
  assert.deepEqual(await embeddedKeywords(new Blob([xmp])), ['Kafka', 'Honkai & Star Rail']);
});

test('colour profiles weigh saturated colours over white background', () => {
  const pixels = new Uint8ClampedArray(4 * 100);
  for (let i = 0; i < 100; i++) pixels.set(i < 30 ? [220, 40, 60, 255] : [255, 255, 255, 255], i * 4);
  const profile = colorProfile(pixels);
  assert.ok(Math.abs(profile.reduce((a, b) => a + b, 0) - 1) < 1e-6);
  const red = profile.indexOf(Math.max(...profile));
  assert.ok(red < 48, 'the red figure dominates the white background');
  assert.equal(colorSimilarity(profile, profile).toFixed(4), '1.0000');
});

test('names a character only when several close neighbours agree, and ignores tags on every image', () => {
  const kafka = [tag('カフカ(崩壊:スターレイル)', 'Kafka (Honkai: Star Rail)'), tag('崩壊:スターレイル', 'Honkai: Star Rail')];
  const phrolova = [tag('フロロ(鳴潮)', 'Phrolova (Wuthering Waves)'), tag('鳴潮', 'Wuthering Waves')];
  const shared = tag('美少女', 'beautiful girl');
  const entries = [
    ...Array.from({ length: 12 }, (_, i) => entry('k' + i, 0, 40, [...kafka, shared])),
    ...Array.from({ length: 12 }, (_, i) => entry('p' + i, 1, 36, [...phrolova, shared])),
    ...Array.from({ length: 6 }, (_, i) => entry('o' + i, 2 + i, 8, [shared])),
  ];
  const kafkaQuery = { vector: around(0, 0.6), color: palette(40) };
  assert.equal(matchShaft(kafkaQuery, entries).name, 'Kafka (Honkai Star Rail)');
  assert.equal(matchShaft({ vector: around(1, 0.6), color: palette(36) }, entries).name, 'Phrolova (Wuthering Waves)');
  // Far from every labelled image: no guess.
  assert.equal(matchShaft({ vector: around(20, 0.1), color: palette(12) }, entries), null);
  // Same artwork: the exact entry wins regardless of votes.
  const exact = matchShaft(kafkaQuery, entries, { exact: item => item.id === 'p3' });
  assert.deepEqual([exact.name, exact.kind], ['Phrolova (Wuthering Waves)', 'Shaft · mesma arte']);
});

test('stays silent when two characters are equally close', () => {
  const a = Array.from({ length: 5 }, (_, i) => entry('a' + i, 0, 40, [tag('A(X)', 'A (X)')], 0.05));
  const b = Array.from({ length: 5 }, (_, i) => entry('b' + i, 0, 40, [tag('B(X)', 'B (X)')], 0.05));
  assert.equal(matchShaft({ vector: around(0, 0.05), color: palette(40) }, [...a, ...b]), null);
});

test('lists only items changed after a given time', async () => {
  const { mobileDrive } = await import('../src/rhea/mobile-drive.mjs');
  const asked = [];
  const fetcher = async url => { asked.push(new URL(url).searchParams.get('q')); return Response.json({ files: [] }); };
  const drive = mobileDrive('token', fetcher);
  await drive.children({ since: '2026-12-08T20:00:00Z', kind: 'image' });
  assert.equal(asked[0], "trashed = false and modifiedTime > '2026-12-08T20:00:00Z' and mimeType contains 'image/'");
  await assert.rejects(drive.children({ since: "2026' or '1" }), { status: 400 });
});
