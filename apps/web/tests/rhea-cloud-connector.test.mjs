import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudControl } from '../telegram-mtproto/cloud.mjs';
import { cloudChunk, cloudPart } from '../src/rhea/cloud/contract.mjs';
import { fakeForum, pattern } from './support/fake-telegram-cloud.mjs';

const config = { cloud: { channelId: '77', inviteHash: 'fixture-invite-abc' } };
const jsonRequest = (operation, body) => new Request('https://connector.test/v1/cloud/' + operation, {
  method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const get = (operation, query = '') => new Request('https://connector.test/v1/cloud/' + operation + query);

function connector(forum = fakeForum(), overrides = {}) {
  let tokens = 0;
  const route = cloudControl(config, {
    saved: async () => 'saved-session', now: () => 1_700_000_000_000,
    newToken: () => String(++tokens).padStart(22, 'T'),
    withClient: async (_, task) => task({ cloud: async () => forum.session() }),
    exclusive: async (_scopes, task) => task(),
    ...overrides,
  });
  return { forum, call: request => route(request, new URL(request.url)) };
}

test('folders are the forum topics, without the General topic', async () => {
  const { call } = connector();
  const body = await (await call(get('folders'))).json();
  assert.equal(body.state, 'cloud_folders');
  assert.deepEqual(body.folders.map(item => item.title), ['Fotos', 'Documentos']);
});

test('consultation mode lists dedicated folders and metadata but never transfers bytes or writes', async () => {
  const forum = fakeForum();
  const id = forum.add({ folder: 3, name: 'arquivo.txt', bytes: Buffer.from('fixture') });
  for (const readOnly of [false, true]) {
    const route = cloudControl({ cloud: { ...config.cloud, readOnly }, cloudViewOnly: true }, {
      saved: async () => 'saved', withClient: async (_, run) => run({ cloud: async () => forum.session({ readOnly }) }),
      exclusive: async (_, run) => run(),
    });
    const call = request => route(request, new URL(request.url));
    const folders = await (await call(get('folders'))).json();
    assert.equal(folders.viewOnly, true);
    assert.equal(folders.readOnly, readOnly || undefined);
    if (!readOnly) {
      assert.deepEqual(folders.folders.map(folder => folder.title), ['Fotos', 'Documentos']);
      const files = await (await call(get('files', '?folder=3'))).json();
      assert.deepEqual(files.files.map(file => [file.id, file.name]), [[id, 'arquivo.txt']]);
    }

    const before = forum.state.log.length;
    const download = await call(get('download', `?id=${id}&offset=0&length=4096`));
    assert.equal((await download.json()).state, 'cloud_forbidden');
    for (const operation of ['newfolder', 'remove', 'uploadstart', 'uploadpart', 'uploadfinish', 'uploadcancel']) {
      const response = await call(jsonRequest(operation, {}));
      assert.equal((await response.json()).state, 'cloud_forbidden');
    }
    assert.equal(forum.state.log.length, before);
  }
});

test('the library fallback lists only organized topics and cannot write or download protected or unlisted files', async () => {
  const forum = fakeForum({ topics: [[2, 'Letter C [NEW]'], [3, 'Letter C'], [4, 'Letter C [NEW] [REPAIR 2]']] });
  const file = forum.add({ folder: 2, name: 'episode.mkv', bytes: Buffer.from('episode') });
  const original = forum.add({ folder: 3, name: 'original.mkv', bytes: Buffer.from('original') });
  const protectedFile = forum.add({ folder: 2, name: 'protected.mkv', bytes: Buffer.from('protected') });
  forum.state.messages.get(protectedFile).noforwards = true;
  const route = cloudControl({ cloud: { ...config.cloud, readOnly: true } }, { saved: async () => 'saved',
    withClient: async (_, run) => run({ cloud: async () => forum.session({ readOnly: true }) }),
    exclusive: async (_, run) => run() });
  const call = request => route(request, new URL(request.url));
  const download = id => get('download', '?id=' + id + '&offset=0&length=4096');
  assert.deepEqual(await (await call(get('folders'))).json(), {
    state: 'cloud_folders', readOnly: true, folders: [{ id: 2, title: 'Letter C [NEW]' }],
  });
  assert.deepEqual((await (await call(get('files', '?folder=2'))).json()).files.map(item => item.id), [file]);
  assert.equal((await call(get('files', '?folder=3'))).status, 404);
  assert.equal((await call(get('files', '?q=original'))).status, 404);
  assert.equal((await call(download(original))).status, 404);
  assert.equal((await call(download(protectedFile))).status, 404);
  assert.equal(await (await call(download(file))).text(), 'episode');
  const previous = forum.state.log.length;
  for (const operation of ['newfolder', 'remove', 'uploadstart', 'uploadpart', 'uploadfinish', 'uploadcancel']) {
    const result = await call(jsonRequest(operation, {}));
    assert.equal((await result.json()).state, 'cloud_forbidden');
  }
  assert.equal(forum.state.log.length, previous);
});

test('a folder lists its files newest first and pages with a message cursor', async () => {
  const forum = fakeForum();
  for (let index = 0; index < 45; index++) forum.add({ folder: 2, name: 'f' + index + '.txt', bytes: Buffer.from('x'.repeat(index + 1)), mime: 'text/plain' });
  forum.add({ folder: 3, name: 'outra.pdf', bytes: Buffer.from('pdf'), mime: 'application/pdf' });
  const { call } = connector(forum);
  const first = await (await call(get('files', '?folder=2'))).json();
  assert.equal(first.files.length, 40);
  assert.equal(first.files[0].name, 'f44.txt');
  assert.equal(first.files[0].kind, 'text');
  assert.ok(first.files.every(file => file.folder === 2));
  const second = await (await call(get('files', '?folder=2&before=' + first.next))).json();
  assert.deepEqual(second.files.map(file => file.name), ['f4.txt', 'f3.txt', 'f2.txt', 'f1.txt', 'f0.txt']);
  assert.equal(second.next, null);
  assert.equal((await call(get('files', '?folder=99'))).status, 404);
});

test('search runs on the server, inside a folder or across all of them', async () => {
  const forum = fakeForum();
  forum.add({ folder: 2, name: 'praia.jpg', bytes: Buffer.from('a'), mime: 'image/jpeg' });
  forum.add({ folder: 3, name: 'Praia-contrato.pdf', bytes: Buffer.from('b'), mime: 'application/pdf' });
  forum.add({ folder: 3, name: 'outro.pdf', bytes: Buffer.from('c'), mime: 'application/pdf' });
  const { call } = connector(forum);
  const all = await (await call(get('files', '?q=praia'))).json();
  assert.deepEqual(all.files.map(file => [file.name, file.folder]).sort(), [['Praia-contrato.pdf', 3], ['praia.jpg', 2]]);
  const inside = await (await call(get('files', '?folder=3&q=praia'))).json();
  assert.deepEqual(inside.files.map(file => file.name), ['Praia-contrato.pdf']);
});

test('photos and nameless documents show up as files; stickers and text do not', async () => {
  const forum = fakeForum();
  forum.add({ folder: 2, kind: 'photo', bytes: pattern(5000) });
  forum.add({ folder: 2, bytes: Buffer.from('zz'), mime: 'application/pdf' });
  forum.state.messages.set(500, { className: 'Message', id: 500, date: 1, message: 'só texto', replyTo: { replyToMsgId: 2, forumTopic: true } });
  const { call } = connector(forum);
  const { files } = await (await call(get('files', '?folder=2'))).json();
  assert.equal(files.length, 2);
  assert.ok(files.some(file => file.name.startsWith('foto-') && file.kind === 'image' && file.size === 4200));
  assert.ok(files.some(file => /^arquivo-\d+\.pdf$/.test(file.name)));
});

test('downloads return exact byte ranges, even across Telegram’s 1 MiB boundaries', async () => {
  const bytes = pattern(3 * 1024 * 1024 + 123);
  const forum = fakeForum();
  const id = forum.add({ folder: 2, name: 'grande.bin', bytes });
  const { call } = connector(forum);
  const ask = (offset, length) => call(get('download', `?id=${id}&offset=${offset}&length=${length}`));
  const middle = await ask(1048576 + 4096, cloudChunk);
  assert.equal(middle.headers.get('X-Cloud-Size'), String(bytes.length));
  assert.ok(Buffer.from(await middle.arrayBuffer()).equals(bytes.subarray(1048576 + 4096, 1048576 + 4096 + cloudChunk)));
  const tail = await ask(2 * cloudChunk, cloudChunk);
  assert.ok(Buffer.from(await tail.arrayBuffer()).equals(bytes.subarray(2 * cloudChunk)));
  const beyond = await ask(4 * cloudChunk, cloudChunk);
  assert.equal((await beyond.arrayBuffer()).byteLength, 0);
  assert.equal((await call(get('download', `?id=999&offset=0&length=4096`))).status, 404);
  assert.equal((await call(get('download', `?id=${id}&offset=100&length=4096`))).status, 400);
});

async function upload(call, { name, bytes, folder = 2, mime = 'application/pdf', perRequest = 4 }) {
  const started = await (await call(jsonRequest('uploadstart', { name, size: bytes.length, mime, folder }))).json();
  assert.equal(started.state, 'cloud_upload');
  const { id, parts } = started.upload;
  for (let index = 0; index < parts; index += perRequest) {
    const chunk = bytes.subarray(index * cloudPart, Math.min(bytes.length, (index + perRequest) * cloudPart));
    const response = await call(new Request('https://connector.test/v1/cloud/uploadpart?id=' + id + '&index=' + index, { method: 'POST', body: chunk }));
    assert.equal(response.status, 200);
  }
  return { id, parts, finish: () => call(jsonRequest('uploadfinish', { id, caption: 'enviado' })) };
}

for (const [label, size, big] of [['small', 700 * 1024 + 17, false], ['large', 11 * 1024 * 1024 + 5, true]]) {
  test('a ' + label + ' upload goes up in parts and arrives intact in the chosen topic', async () => {
    const bytes = pattern(size);
    const { call, forum } = connector();
    const sent = await upload(call, { name: 'relatório: final?.pdf', bytes });
    const response = await sent.finish();
    const body = await response.json();
    assert.equal(body.state, 'cloud_uploaded');
    assert.deepEqual([body.file.name, body.file.folder, body.file.size, body.file.kind], ['relatório final .pdf', 2, size, 'pdf']);
    const stored = forum.state.messages.get(body.file.id);
    assert.ok(stored.bytes.equals(bytes));
    assert.equal(stored.message, 'enviado');
    assert.equal([...forum.state.parts.values()][0].big, big);
    assert.ok(forum.state.log.includes(big ? 'upload.SaveBigFilePart' : 'upload.SaveFilePart'));
    assert.equal((await call(jsonRequest('uploadfinish', { id: sent.id }))).status, 409, 'a finished upload cannot be finished twice');
  });
}

test('upload parts are validated before Telegram sees them', async () => {
  const { call, forum } = connector();
  const started = await (await call(jsonRequest('uploadstart', { name: 'a.bin', size: cloudPart * 2 + 10, mime: 'x/y', folder: 2 }))).json();
  const { id } = started.upload;
  const part = (index, length) => call(new Request('https://connector.test/v1/cloud/uploadpart?id=' + id + '&index=' + index, { method: 'POST', body: pattern(length) }));
  assert.equal((await part(0, cloudPart - 1)).status, 400, 'a short part that is not the last one');
  assert.equal((await part(2, cloudPart)).status, 400, 'the last part must be exactly the remainder');
  assert.equal((await part(3, 10)).status, 400, 'beyond the last part');
  assert.equal((await part(0, cloudPart * 5)).status, 400, 'more than four parts at once');
  assert.equal(forum.state.log.filter(item => item.startsWith('upload.Save')).length, 0);
  assert.equal((await call(jsonRequest('uploadfinish', { id }))).status, 409, 'cannot finish with parts missing');
  const unknown = await call(new Request('https://connector.test/v1/cloud/uploadpart?id=' + 'Z'.repeat(22) + '&index=0', { method: 'POST', body: pattern(10) }));
  assert.equal(unknown.status, 409);
});

test('an upload to a missing or closed folder never starts, and only three can be open at once', async () => {
  const { call } = connector();
  assert.equal((await call(jsonRequest('uploadstart', { name: 'a.bin', size: 5, mime: 'a/b', folder: 99 }))).status, 404);
  assert.equal((await call(jsonRequest('uploadstart', { name: 'a.bin', size: 5, mime: 'a/b', folder: 1 }))).status, 400, 'General is not a folder');
  const ids = [];
  for (let index = 0; index < 4; index++) ids.push((await (await call(jsonRequest('uploadstart', { name: 'a' + index + '.bin', size: 5, mime: 'a/b', folder: 2 }))).json()).upload.id);
  const oldest = await call(new Request('https://connector.test/v1/cloud/uploadpart?id=' + ids[0] + '&index=0', { method: 'POST', body: pattern(5) }));
  assert.equal(oldest.status, 409, 'the oldest slot was recycled');
  assert.equal((await call(jsonRequest('uploadcancel', { id: ids[3] }))).status, 200);
});

test('new folders create a topic once and reuse an existing title', async () => {
  const { call, forum } = connector();
  const created = await (await call(jsonRequest('newfolder', { name: '  Livros  ' }))).json();
  assert.equal(created.folder.title, 'Livros');
  assert.equal(forum.state.topics.get(created.folder.id), 'Livros');
  const again = await (await call(jsonRequest('newfolder', { name: 'Livros' }))).json();
  assert.deepEqual([again.folder.id, again.existing], [created.folder.id, true]);
  const viewer = connector(fakeForum({ creator: false }));
  assert.equal((await viewer.call(jsonRequest('newfolder', { name: 'X' }))).status, 409);
});

test('removing a file needs its folder, confirmation and delete rights', async () => {
  const forum = fakeForum();
  const id = forum.add({ folder: 2, name: 'a.txt', bytes: Buffer.from('a') });
  const { call } = connector(forum);
  assert.equal((await call(jsonRequest('remove', { id, folder: 3, confirm: true }))).status, 404, 'wrong folder');
  assert.equal((await call(jsonRequest('remove', { id, folder: 2 }))).status, 400, 'no confirmation');
  assert.equal((await call(jsonRequest('remove', { id, folder: 2, confirm: true }))).status, 200);
  assert.deepEqual(forum.state.deleted, [id]);
  const other = fakeForum({ creator: false });
  const kept = other.add({ folder: 2, name: 'b.txt', bytes: Buffer.from('b') });
  assert.equal((await connector(other).call(jsonRequest('remove', { id: kept, folder: 2, confirm: true }))).status, 409);
  assert.deepEqual(other.state.deleted, []);
});

test('the route refuses what is not configured, connected or serialized', async () => {
  const disabled = cloudControl({}, { saved: async () => 'x', withClient: async () => ({}), exclusive: async task => task() });
  assert.equal((await disabled(get('folders'), new URL('https://c.test/v1/cloud/folders'))).status, 409);
  const loggedOut = connector(fakeForum(), { saved: async () => null });
  assert.equal((await (await loggedOut.call(get('folders'))).json()).state, 'disconnected');
  const busy = connector(fakeForum(), { exclusive: async () => ({ state: 'busy' }) });
  assert.equal((await busy.call(get('folders'))).status, 409);
  const throttled = connector(fakeForum(), { exclusive: async () => ({ state: 'rate_limited', retryAfter: 12 }) });
  const response = await throttled.call(get('folders'));
  assert.deepEqual([response.status, response.headers.get('Retry-After')], [429, '12']);
  const wrongMethod = connector();
  assert.equal((await wrongMethod.call(new Request('https://c.test/v1/cloud/folders', { method: 'POST', body: '{}' }))).status, 400);
  assert.equal((await wrongMethod.call(get('files', '?folder=2&extra=1'))).status, 400);
});

test('a connector that cannot reach a verified forum reports it instead of guessing', async () => {
  const { call } = connector(fakeForum(), { withClient: async (_, task) => task({ cloud: async () => null }) });
  assert.equal((await (await call(get('folders'))).json()).state, 'cloud_unavailable');
});
