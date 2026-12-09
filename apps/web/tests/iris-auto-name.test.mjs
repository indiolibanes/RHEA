import test from 'node:test';
import assert from 'node:assert/strict';
import { needsImageName } from '../src/rhea/iris/naming.mjs';
import { embeddedTitle } from '../src/rhea/iris/metadata.mjs';
import { automaticName } from '../src/rhea/iris/auto-name.mjs';

const uuid = '00000000-1111-4222-8333-444444444444';
const opaque = uuid + '_rw_1920.png';
const chunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)]);
};
const png = (...chunks) => new Blob([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ...chunks]);
const xmp = title => '<x><dc:title><rdf:Alt><rdf:li xml:lang="x-default">' + title + '</rdf:li></rdf:Alt></dc:title></x>';
const tagger = { analyzeViews: async () => [{ characters: [{ name: 'test_hero_(series)', score: 0.97 }] }] };

test('treats CDN keys as unnamed and keeps descriptive names', () => {
  for (const name of [opaque, uuid + '.jpg', uuid + '_rwc_0x0x1200x800x1200.png', '12345678_p0.png']) {
    assert.equal(needsImageName(name), true, name);
  }
  assert.equal(needsImageName(uuid + ' final sketch.png'), false);
});

test('reads titles stored in PNG text chunks and XMP, at either end of a large file', async () => {
  assert.equal(await embeddedTitle(png(chunk('tEXt', Buffer.from('Title\0Blue hour')))), 'Blue hour');
  assert.equal(await embeddedTitle(png(chunk('iTXt', Buffer.from('Title\0\0\0\0\0Crepúsculo')))), 'Crepúsculo');
  assert.equal(await embeddedTitle(new Blob([xmp('Salt &amp; Sea')])), 'Salt & Sea');
  assert.equal(await embeddedTitle(new Blob([new Uint8Array(600 * 1024), xmp('At the end')])), 'At the end');
  assert.equal(await embeddedTitle(png()), '');
});

test('recognizes only when neither the page nor the file names the work', async () => {
  let loads = 0;
  const loadTagger = async () => { loads++; return tagger; };
  const titled = png(chunk('tEXt', Buffer.from('Title\0Author title')));
  assert.equal((await automaticName({ name: opaque, title: 'Page title' }, titled, { loadTagger })).name, 'Page title');
  assert.equal((await automaticName({ name: opaque, title: null }, titled, { loadTagger })).kind, 'metadados do arquivo');
  assert.equal(loads, 0);
  assert.equal((await automaticName({ name: opaque, title: null }, png(), { loadTagger })).name, 'test hero');
  assert.equal(await automaticName({ name: opaque, title: null }, png()), null);
  const identify = async () => ({ name: 'Online match', kind: 'IQDB · Danbooru' });
  assert.equal((await automaticName({ name: opaque, title: null }, png(), { identify, loadTagger })).name, 'Online match');
  assert.equal(loads, 1);
});

test('a tentative Shaft name does not stop the local model, and is only the last resort', async () => {
  const { automaticName } = await import('../src/rhea/iris/auto-name.mjs');
  const item = { name: '3f1c6a2e-1b2c-4d5e-8f90-1234567890ab_rw_1920.png' };
  const blob = new Blob([new Uint8Array(8)]);
  const shaft = async () => async () => ({ name: 'Galbrena', kind: 'Shaft · provável, confira', tentative: true, score: 0.4 });
  const last = await automaticName(item, blob, { shaft });
  assert.equal(last.tentative, true);
  const tagged = await automaticName(item, blob, { shaft, loadTagger: async () => ({ analyzeViews: async () => [] }) });
  assert.ok(tagged === null || tagged.tentative === true);
});
