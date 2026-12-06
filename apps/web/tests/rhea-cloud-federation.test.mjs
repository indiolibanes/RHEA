import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudCatalog } from '../telegram-mtproto/cloud-catalog.mjs';
import { cloudControl } from '../telegram-mtproto/cloud.mjs';
import { bindCloudForward, planCloudSample, runCloudSample } from '../telegram-mtproto/cloud-transfer-plan.mjs';
import { cloudInput, cloudPageSize, cloudResult } from '../src/rhea/cloud/contract.mjs';
import { catalogLetter, catalogMedia, catalogQueries, catalogTopicLabel, catalogWorks, compareCatalogCopies } from '../src/rhea/cloud/catalog.mjs';
import { Api, fakeForum } from './support/fake-telegram-cloud.mjs';

const config = { key: 'f'.repeat(43), cloudViewOnly: true, forum: { channelId: '701' },
  backupForum: { channelId: '702' }, cloud: { channelId: '703' } };

test('consultation searches written seasons and filenames without changing fansub queries', () => {
  assert.deepEqual(catalogQueries('Aurora temporada 1'), ['Aurora temporada 1', 'Aurora S01']);
  assert.deepEqual(catalogQueries('season 107'), ['season 107', 'S107']);
  assert.deepEqual(catalogQueries('Tadaima'), ['Tadaima']);
});

test('the cloud displays compact alphabetical labels without changing unrelated names', () => {
  assert.equal(catalogTopicLabel('Letter β'), 'β');
  assert.equal(catalogTopicLabel('Letter Β [NEW]'), 'β');
  assert.equal(catalogTopicLabel('Letter B'), 'B');
  assert.equal(catalogTopicLabel('Letter K [NEW]'), 'K');
  assert.equal(catalogTopicLabel('Letra A'), 'A');
  assert.equal(catalogTopicLabel('Numbers 0-9 [NEW]'), '#');
  assert.equal(catalogTopicLabel('K'), 'K');
  assert.equal(catalogTopicLabel('Letter βeta'), 'Letter βeta');
  assert.equal(catalogTopicLabel('Letter K [NEW] [REPAIR 32]'), 'Letter K [NEW] [REPAIR 32]');
});

test('organized locations take precedence without hiding copies or media versions', () => {
  const common = { media: 'media-1', size: 100, mime: 'video/x-matroska', title: 'Aurora', season: 1, episode: 1 };
  const pending = { ...common, source: 'archive', role: 'requests', id: 4 };
  const backup = { ...common, source: 'backup', role: 'backup', id: 4 };
  const organized = { ...common, source: 'archive', role: 'organized', id: 5 };
  const variant = { ...organized, media: 'media-2', id: 6 };
  const rows = catalogMedia([pending, backup, organized, variant]);
  assert.equal(rows.length, 2);
  const grouped = rows.find(row => row.file.media === 'media-1');
  assert.equal(grouped.file, organized);
  assert.deepEqual(grouped.locations, [organized, backup, pending]);
  assert.ok(rows.every(row => row.variant));
});

function fixture({ backupUnavailable = false } = {}) {
  const archive = fakeForum({ topics: [[1, 'Requests'], [2, 'Letter A'], [3, 'Letter A [NEW]']] });
  const backup = fakeForum({ topics: [[2, 'Letter A']] });
  const hosting = fakeForum({ topics: [[2, 'Álbuns']] });
  const forums = new Map([['701', archive], ['702', backup], ['703', hosting]]);
  const bytes = Buffer.from('metadata fixture');
  const f = (forum, id, folder, prefix) => forum.add({
    id, folder, name: '[' + prefix + '] Aurora S01E01.mkv', mime: 'video/x-matroska', bytes,
  });
  f(archive, 11, 2, 'EA');
  f(backup, 11, 2, 'EA');
  f(backup, 12, 2, 'Tadaima');
  f(archive, 14, 1, 'EA');
  f(archive, 15, 1, 'EA');
  archive.state.messages.get(15).noforwards = true;
  const provider = cloudCatalog(config, {
    Api, now: () => 1_700_000_000, privateChat: async ({ channelId }) => backupUnavailable && channelId === '702' ?
      null : { ...forums.get(channelId).channel, id: BigInt(channelId) },
    invoke: query => forums.get(String(query.peer.channelId)).invoke(query),
  });
  const route = cloudControl(config, { saved: async () => 'fixture',
    withClient: async (_, run) => run({ cloudCatalog: async () => provider }), exclusive: async (_, run) => run() });
  const call = (op, q = '', method = 'GET') => {
    const url = new URL('https://fixture.invalid/v1/cloud/' + op + q);
    return route(new Request(url, { method }), url);
  };
  return { archive, backup, hosting, call };
}

test('federates only verified scopes and preserves independent topics, files and versions', async () => {
  const { archive, backup, hosting, call } = fixture();
  const index = await (await call('catalog')).json();
  assert.deepEqual(index.sources.map(row => row.key), ['archive', 'backup', 'hosting']);
  assert.deepEqual(index.sources[0].topics.map(topic => topic.role), ['requests', 'original', 'organized']);
  const original = await (await call('entries', '?source=archive&folder=2')).json();
  const copy = await (await call('entries', '?source=backup&folder=2')).json();
  assert.equal(original.files.length, 1);
  assert.equal(copy.files.length, 2);
  const grouped = catalogMedia([...original.files, ...copy.files]);
  assert.equal(grouped.length, 2);
  assert.deepEqual(grouped.find(row => row.locations.length === 2).locations.map(row => row.source), ['archive', 'backup']);
  assert.equal(grouped.every(row => row.variant), true);
  assert.equal(catalogLetter('Álbuns'), 'A');
  const originalFile = original.files[0];
  assert.match(originalFile.link, /\/701\/11$/);
  assert.equal(Object.hasOwn(originalFile, 'accessHash'), false);
  const requests = await (await call('entries', '?source=archive&folder=1')).json();
  assert.deepEqual(requests.files.map(file => file.id), [14]);
  assert.equal(requests.status, 'partial');
  const global = await (await call('entries', '?source=archive&q=Aurora')).json();
  assert.equal(global.status, 'partial');
  assert.deepEqual(global.files.map(file => file.id), [14, 11]);
  const before = [archive, backup, hosting].flatMap(f => f.state.log).length;
  assert.equal((await call('download', '?id=11&offset=0&length=4096')).status, 409);
  assert.equal((await call('uploadstart', '', 'POST')).status, 409);
  assert.equal([archive, backup, hosting].flatMap(f => f.state.log).length, before);
});

test('organized Nuvem advertises and reads only organized topics, even across filtered pages', async () => {
  const { archive, backup, hosting, call } = fixture();
  const add = (id, folder) => archive.add({ id, folder, name: 'Aurora S01E01.mkv',
    mime: 'video/x-matroska', bytes: Buffer.from('episode') });
  add(16, 3);
  for (let i = 0; i < cloudPageSize; i++) add(100 + i, 2);

  const catalog = await (await call('catalog', '?role=organized')).json();
  assert.deepEqual(catalog.sources.map(source => [source.key, source.topics.map(topic => topic.id)]), [['archive', [3]]]);
  assert.equal((await call('catalog', '?role=original')).status, 400);
  assert.equal((await call('entries', '?source=hosting&role=organized&q=Aurora')).status, 400);
  for (const folder of [1, 2]) {
    const before = archive.state.log.length;
    const denied = await (await call('entries', '?source=archive&role=organized&folder=' + folder)).json();
    assert.equal(denied.status, 'unavailable');
    assert.deepEqual(denied.files, []);
    assert.equal(archive.state.log.slice(before).includes('messages.GetReplies'), false);
  }

  const topic = await (await call('entries', '?source=archive&role=organized&folder=3')).json();
  assert.deepEqual(topic.files.map(file => [file.id, file.role]), [[16, 'organized']]);
  const first = await (await call('entries', '?source=archive&role=organized&q=Aurora')).json();
  assert.deepEqual(first.files, []);
  assert.equal(first.next, 100);
  const next = await (await call('entries', '?source=archive&role=organized&q=Aurora&before=100')).json();
  assert.deepEqual(next.files.map(file => file.id), [16]);
  assert.deepEqual(backup.state.log, []);
  assert.deepEqual(hosting.state.log, []);
});

test('organized works keep numeric seasons and episodes, variants, standalone films and editions', async () => {
  const { archive, call } = fixture();
  const names = [
    '[EA] Aurora S02E10.mkv',
    '[EA] Aurora S01E02.mkv',
    '[EA] Aurora S01E01.mkv',
    '[Tadaima] Aurora S01E01.mkv',
    '[EA] Aurora Movie 2 [1080p].mkv',
    '[EA] Aurora OVA 01.mkv',
    '[EA] Aurora Special 02.mkv',
    '[EA] Beyond (2024) [1080p].mkv',
    '[EA] A Special Day S01E01.mkv',
    '[EA] Aurora S02E02.mkv.002',
    '[EA] Aurora S02E02.mkv.001',
  ];
  names.forEach((name, i) => archive.add({ id: 50 + i, folder: 3, name,
    mime: 'video/x-matroska', bytes: Buffer.from('episode') }));
  const page = await (await call('entries', '?source=archive&role=organized&folder=3')).json();
  const { series } = catalogWorks(catalogMedia(page.files));
  const aurora = series.find(work => work.title === 'Aurora');
  assert.deepEqual(aurora.sections.map(section => [section.type, section.season, section.edition]), [
    ['episode', 1, undefined], ['episode', 2, undefined], ['film', undefined, 'Filme 2'], ['ova', undefined, undefined],
    ['special', undefined, undefined],
  ]);
  assert.deepEqual(aurora.sections[0].entries.map(entry => entry.episode), [1, 2]);
  assert.equal(aurora.sections[0].entries[0].items.length, 2);
  assert.deepEqual(aurora.sections[1].entries.map(entry => entry.episode), [2, 10]);
  assert.deepEqual(aurora.sections[1].entries[0].items.map(({ file }) => file.part), [1, 2]);
  assert.deepEqual(aurora.sections.slice(2).map(section => section.entries[0].items[0].file.link), [
    'https://t.me/c/701/54', 'https://t.me/c/701/55', 'https://t.me/c/701/56',
  ]);
  assert.equal(series.find(work => work.title === 'Beyond').sections[0].type, 'film');
  assert.equal(series.find(work => work.title === 'A Special Day').sections[0].type, 'episode');
});

test('unavailable sources remain explicit and scope or link spoofing is rejected', async () => {
  const { call } = fixture({ backupUnavailable: true });
  const index = await (await call('catalog')).json();
  assert.deepEqual(index.sources.map(row => row.status), ['ready', 'unavailable', 'ready']);
  assert.equal(cloudInput('entries', new URLSearchParams('source=unknown&q=x')), null);
  assert.equal(cloudInput('entries', new URLSearchParams('source=archive&group=701&q=x')), null);
  const denied = await (await call('entries', '?source=hosting&folder=1')).json();
  assert.equal(denied.status, 'unavailable');
  assert.equal(cloudResult('cloud_catalog', { ...index, sources: [{
    key: 'hosting', status: 'ready', topics: [{ id: 2, role: 'hosting', title: 'x', link: 'https://outside.invalid/c/1/2' }],
  }] }, 'catalog').status, 503);
  assert.deepEqual(compareCatalogCopies({ complete: true, files: [] }, { complete: false }, { sameEdition: true }),
    { state: 'inconclusive', missing: [] });
});

const sampleFile = (id, media, album) => ({ id, media, album, name: 'Aurora ' + id + '.mkv', mime: 'video/x-matroska', size: 14 });
const origin = { source: 'archive', group: 'fixture-source', topic: 2, complete: true, canRead: true,
  files: [sampleFile(11, 'first', 'album'), sampleFile(12, 'second', 'album')] };
const destination = { source: 'hosting', group: 'fixture-target', topic: 2, complete: true, canSendDocuments: true, files: [] };

test('the isolated migration sample keeps albums, waits, resumes and verifies without duplicate forwarding', async () => {
  assert.equal(planCloudSample({ origin, destination, sameEdition: true, selected: [11] }).state, 'needs_review');
  const plan = planCloudSample({ origin, destination, sameEdition: true, selected: [12, 11] });
  assert.deepEqual(plan.batches.map(batch => batch.messages), [[11, 12]]);
  let now = 100;
  const records = new Map();
  const sends = [];
  let sent = false;
  const deps = { approved: true, key: 'local-fixture', now: () => now,
    journal: { read: async id => records.get(id), write: async (id, value) => records.set(id, value) },
    inspect: async () => sent ? { state: 'confirmed', receipt: [21, 22] } : { state: 'absent' },
    forward: async input => {
      sends.push(input);
      if (sends.length === 1) throw Object.assign(new Error('fixture'), { errorMessage: 'FLOOD_WAIT_10' });
      sent = true;
    },
  };
  assert.equal((await runCloudSample(plan, { ...deps, approved: false })).state, 'awaiting_approval');
  const abort = AbortSignal.abort();
  assert.equal((await runCloudSample(plan, { ...deps, signal: abort })).state, 'cancelled');
  assert.deepEqual(await runCloudSample(plan, deps), { state: 'waiting', retryAt: 10100 });
  assert.equal((await runCloudSample(plan, deps)).state, 'waiting');
  assert.equal(sends.length, 1);
  now = 10100;
  assert.equal((await runCloudSample(plan, deps)).state, 'complete');
  assert.deepEqual(sends[0].randomIds, sends[1].randomIds);
  assert.equal((await runCloudSample(plan, deps)).state, 'complete');
  assert.equal(sends.length, 2);
});

test('the transfer adapter issues only a forward to the verified topic', async () => {
  const calls = [];
  const forward = bindCloudForward({ Api, origin: { ...origin, peer: 'source-fixture' },
    destination: { ...destination, peer: 'destination-fixture' }, invoke: async (...input) => calls.push(input) });
  const input = { origin, destination, messages: [11, 12], randomIds: [4n, 5n] };
  assert.throws(() => forward({ ...input, destination: { ...destination, topic: 3 } }), /scope/);
  await forward(input);
  assert.deepEqual(calls, [[{ className: 'messages.ForwardMessages', fromPeer: 'source-fixture', toPeer: 'destination-fixture',
    id: [11, 12], randomId: [4n, 5n], topMsgId: 2, silent: true }, { maxRetryCount: 0 }]]);
});

test('the sample sorts work titles, skips exact repeats, and never inserts before existing posts', () => {
  const zulu = { ...sampleFile(19, 'third'), title: 'Zulu' };
  const aurora = { ...sampleFile(24, 'fourth'), title: 'Aurora' };
  const input = { origin: { ...origin, files: [zulu, aurora, { ...aurora, id: 25 }] },
    destination, sameEdition: true, selected: [19, 24, 25] };
  assert.deepEqual(planCloudSample(input).batches.map(batch => batch.messages), [[24], [19]]);
  assert.deepEqual(planCloudSample({ ...input, destination: { ...destination, files: [{ ...zulu, id: 102 }] } }),
    { state: 'needs_review', reason: 'destination_order' });
});
