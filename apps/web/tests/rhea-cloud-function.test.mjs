import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudPage } from '../functions/api/rhea/telegram-cloud.js';
import { cloudControl } from '../telegram-mtproto/cloud.mjs';
import { cloudChunk, cloudPart } from '../src/rhea/cloud/contract.mjs';
import { fakeForum, pattern } from './support/fake-telegram-cloud.mjs';

const origin = 'https://rhea.example.test';
const env = { RHEA_TELEGRAM_MTPROTO_ORIGIN: 'https://mtproto.example.test', RHEA_TELEGRAM_MTPROTO_KEY: 'k'.repeat(43),
  RHEA_TELEGRAM_CF_CLIENT_ID: 'id', RHEA_TELEGRAM_CF_CLIENT_SECRET: 'secret' };
const data = { cloudflareAccess: { JWT: { payload: { sub: 'actor' } } } };

function setup() {
  const forum = fakeForum();
  const seen = [];
  const route = cloudControl({ cloud: { channelId: '77', inviteHash: 'abc' } }, {
    saved: async () => 'session', withClient: async (_, task) => task({ cloud: async () => forum.session() }),
    exclusive: async (_s, task) => task(), newToken: (() => { let count = 0; return () => String(++count).padStart(22, 'U'); })(),
  });
  const fetcher = async (url, init) => {
    seen.push({ url, init });
    const request = new Request(url, init);
    assert.equal(request.headers.get('Authorization'), 'Bearer ' + env.RHEA_TELEGRAM_MTPROTO_KEY);
    assert.equal(request.headers.get('X-Rhea-Access-Subject'), 'actor');
    assert.equal(request.headers.get('Cookie'), null);
    return route(request, new URL(url));
  };
  const call = (query, { method = 'GET', body, headers = {}, type } = {}) => cloudPage({
    env, data, request: new Request(origin + '/api/rhea/telegram-cloud?' + query, { method, body, headers: {
      Cookie: 'private=1', 'X-Rhea-Access-Subject': 'forged', Origin: origin,
      ...(type ? { 'Content-Type': type } : {}), ...headers } }),
  }, fetcher);
  const json = (query, value) => call(query, { method: 'POST', body: JSON.stringify(value), type: 'application/json' });
  return { forum, seen, call, json };
}

test('the browser browses, uploads and downloads through the function end to end', async () => {
  const { forum, json, call, seen } = setup();
  const folder = (await (await json('op=newfolder', { name: 'Arquivos' })).json()).folder;
  const bytes = pattern(cloudPart * 5 + 77);
  const started = (await (await json('op=uploadstart', { name: 'dados.bin', size: bytes.length, mime: 'application/octet-stream', folder: folder.id })).json()).upload;
  for (let index = 0; index < started.parts; index += 4) {
    const response = await call('op=uploadpart&id=' + started.id + '&index=' + index, { method: 'POST', type: 'application/octet-stream',
      body: bytes.subarray(index * cloudPart, (index + 4) * cloudPart) });
    assert.equal(response.status, 200);
  }
  const done = await (await json('op=uploadfinish', { id: started.id })).json();
  assert.equal(done.file.size, bytes.length);
  const list = await (await call('op=files&folder=' + folder.id)).json();
  assert.deepEqual(list.files.map(file => file.name), ['dados.bin']);
  const download = await call('op=download&id=' + done.file.id + '&offset=0&length=' + cloudChunk);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('Cache-Control'), 'private, no-store');
  assert.ok(Buffer.from(await download.arrayBuffer()).equals(bytes.subarray(0, cloudChunk)));
  assert.equal((await json('op=remove', { id: done.file.id, folder: folder.id, confirm: true })).status, 200);
  assert.equal(forum.state.deleted.length, 1);
  assert.ok(seen.every(item => !item.url.includes('forged') && !item.url.includes('private')));
});

test('only the validated query is forwarded', async () => {
  const { call, seen } = setup();
  await call('op=files&folder=2&q=praia');
  assert.equal(new URL(seen[0].url).search, '?folder=2&before=0&q=praia');
  assert.equal((await call('op=files&folder=2&unexpected=1')).status, 400);
  assert.equal((await call('op=folders&folder=2')).status, 400);
  assert.equal(seen.length, 1);
});

test('the function guards identity, method, origin, content type and configuration', async () => {
  const { call, json } = setup();
  const anonymous = await cloudPage({ env, data: {}, request: new Request(origin + '/api/rhea/telegram-cloud?op=folders') }, async () => assert.fail());
  assert.equal(anonymous.status, 401);
  assert.equal((await call('op=nada')).status, 405);
  assert.equal((await call('op=newfolder')).status, 405, 'a write is never a GET');
  assert.equal((await call('op=newfolder', { method: 'POST', body: '{"name":"x"}', type: 'application/json', headers: { Origin: 'https://evil.test' } })).status, 403);
  assert.equal((await call('op=newfolder', { method: 'POST', body: '{"name":"x"}', type: 'text/plain' })).status, 400);
  assert.equal((await call('op=uploadpart&id=' + 'A'.repeat(22) + '&index=0', { method: 'POST', body: 'x', type: 'application/json' })).status, 400);
  assert.equal((await json('op=remove', { id: 5, folder: 2 })).status, 400);
  const missing = await cloudPage({ env: {}, data, request: new Request(origin + '/api/rhea/telegram-cloud?op=folders') }, async () => assert.fail());
  assert.deepEqual([missing.status, (await missing.json()).state], [200, 'unconfigured']);
});

test('a forged or oversized connector reply becomes "unavailable"', async () => {
  const reply = (body, init) => async () => new Response(body, init);
  const run = (fetcher, query = 'op=folders') => cloudPage({ env, data, request: new Request(origin + '/api/rhea/telegram-cloud?' + query, { headers: {} }) }, fetcher);
  const state = async response => (await response.json()).state;
  assert.equal(await state(await run(reply(JSON.stringify({ state: 'cloud_files', files: [], next: null })))), 'unavailable', 'a state from another route');
  assert.equal(await state(await run(reply(JSON.stringify({ state: 'cloud_folders', folders: [{ id: 1, title: 'General' }] })))), 'unavailable');
  assert.equal(await state(await run(reply('x'.repeat(300_000)))), 'unavailable');
  assert.equal(await state(await run(reply(JSON.stringify({ state: 'cloud_folders', folders: [] }), { status: 500 }))), 'unavailable');
  assert.equal(await state(await run(async () => { throw new Error('network'); })), 'unavailable');
  assert.equal(await state(await run(reply('', { status: 302, headers: { Location: 'https://evil.test' } }))), 'unavailable');
  const lies = await run(reply(Buffer.alloc(10), { headers: { 'Content-Type': 'application/octet-stream', 'X-Cloud-Size': '4096' } }), 'op=download&id=5&offset=0&length=4096');
  assert.equal(await state(lies), 'unavailable', 'a body that does not match the size it announces');
  const leak = await run(reply(JSON.stringify({ state: 'cloud_folders', folders: [{ id: 2, title: 'Fotos', secret: 'token' }], token: 'x' })));
  assert.deepEqual(await leak.json(), { state: 'cloud_folders', folders: [{ id: 2, title: 'Fotos' }] });
});

test('flood waits reach the browser with the time to wait', async () => {
  const response = await cloudPage({ env, data, request: new Request(origin + '/api/rhea/telegram-cloud?op=folders') },
    async () => Response.json({ state: 'rate_limited', retryAfter: 30 }, { status: 429 }));
  assert.deepEqual([response.status, response.headers.get('Retry-After'), (await response.json()).retryAfter], [429, '30', 30]);
});
