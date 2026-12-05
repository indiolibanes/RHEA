import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Api } from 'teleproto';
import { boundedBytes, cloudMaxBytes, cloudPart, cloudStandardMaxBytes } from '../src/rhea/cloud/contract.mjs';
import { cloudSession } from './cloud.mjs';
import { mtprotoControl } from './control.mjs';
import { telegramClient } from './telegram.mjs';
import { fakeForum } from '../tests/support/fake-telegram-cloud.mjs';

const config = { actor: 'actor', key: 'a'.repeat(43), ownerId: '1', channelId: '9', cloud: { channelId: '77', inviteHash: 'abc' } };
const request = (path, { method = 'GET', body, headers = {} } = {}) => new Request('https://mtproto.test' + path, {
  method, body: body && JSON.stringify(body),
  headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': config.actor, ...headers } });
const rpcError = errorMessage => Object.assign(new Error('provider detail'), { errorMessage });

function setup({ forum = fakeForum(), clientChanges = {}, withClient } = {}) {
  let time = 1_700_000_000_000;
  const store = { read: async () => 'saved', write: async () => {}, clear: async () => {} };
  const calls = [];
  const client = { cloud: async () => forum.session(), ...clientChanges };
  const handle = mtprotoControl({ ...config }, store, withClient ?? (async (_saved, task) => { calls.push('client'); return task(client); }), () => time);
  return { handle, forum, calls, advance: ms => { time += ms; } };
}

test('the cloud route needs the connector secret and the Access subject', async () => {
  const { handle, calls } = setup();
  assert.equal((await handle(request('/v1/cloud/folders', { headers: { Authorization: 'Bearer wrong' } }))).status, 403);
  assert.equal((await handle(request('/v1/cloud/folders', { headers: { 'X-Rhea-Access-Subject': 'someone' } }))).status, 403);
  assert.equal(calls.length, 0);
  const ok = await handle(request('/v1/cloud/folders'));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).folders.length, 2);
});

test('a cloud request shares the connector lane: it is refused while another operation runs', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const forum = fakeForum();
  const { handle } = setup({ forum, withClient: async (_saved, task) => { await gate; return task({ cloud: async () => forum.session() }); } });
  const first = handle(request('/v1/cloud/folders'));
  await new Promise(resolve => setImmediate(resolve));
  const second = await handle(request('/v1/cloud/folders'));
  assert.deepEqual([second.status, (await second.json()).state], [409, 'busy']);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await handle(request('/v1/cloud/folders'))).status, 200, 'the lane is free again');
});

test('a Telegram flood wait pauses the cloud and tells the browser how long', async () => {
  let attempts = 0;
  const { handle, advance } = setup({ clientChanges: { cloud: async () => { attempts++; throw rpcError('FLOOD_WAIT_20'); } } });
  const first = await handle(request('/v1/cloud/folders'));
  assert.deepEqual([first.status, (await first.json()).retryAfter], [429, 20]);
  const during = await handle(request('/v1/cloud/folders'));
  assert.equal(during.status, 429);
  assert.equal(attempts, 1, 'no new Telegram call while the wait lasts');
  advance(21_000);
  await handle(request('/v1/cloud/folders'));
  assert.equal(attempts, 2);
});

test('the MTProto serializer accepts the body bytes for small and large upload parts', async () => {
  const fixture = Buffer.from('Telegram upload fixture');
  const body = new Request('https://mtproto.test/part', { method: 'POST', body: fixture });
  const bytes = await boundedBytes(body, fixture.length);
  const methods = [];
  const cloud = cloudSession({
    Api,
    channel: { id: 77n, accessHash: 23n },
    async invoke(rpc) {
      assert.ok(rpc.getBytes().length > fixture.length);
      assert.deepEqual(rpc.bytes, fixture);
      methods.push(rpc.className);
      return true;
    },
  });

  assert.equal(await cloud.savePart({ fileId: 1n, big: false, index: 0, total: 1, bytes }), true);
  assert.equal(await cloud.savePart({ fileId: 2n, big: true, index: 0, total: 2, bytes }), true);
  assert.deepEqual(methods, ['upload.SaveFilePart', 'upload.SaveBigFilePart']);
});

test('the connected account controls the upload ceiling before any bytes reach Telegram', async () => {
  const topic = { className: 'ForumTopic', id: 2, title: 'Fotos' };
  const physicalParts = [];
  const reader = premium => {
    const withClient = telegramClient(config, () => ({
      connect: async () => {}, destroy: async () => {}, updateManager: { stop() {} },
      async invoke({ query }) {
        switch (query.className) {
          case 'users.GetUsers': return [{ id: 1n, premium }];
          case 'messages.CheckChatInvite':
            return { className: 'ChatInviteAlready', chat: { className: 'Channel', id: 77n,
              accessHash: 23n, megagroup: true, forum: true } };
          case 'messages.GetForumTopics': case 'messages.GetForumTopicsByID': return { topics: [topic] };
          case 'upload.SaveBigFilePart':
            physicalParts.push([query.filePart, query.fileTotalParts, query.bytes.length]);
            return true;
          default: assert.fail('Unexpected Telegram request: ' + query.className);
        }
      },
    }));
    return setup({ withClient: (_saved, task) => withClient(null, task) }).handle;
  };
  const folders = request('/v1/cloud/folders');
  const start = size => request('/v1/cloud/uploadstart', { method: 'POST', body: { name: 'video.mkv', size, folder: 2 } });
  const standard = reader(false);
  assert.equal((await (await standard(folders)).json()).uploadMaxBytes, cloudStandardMaxBytes);
  const rejected = await standard(start(cloudStandardMaxBytes + 1));
  assert.equal(rejected.status, 413);
  assert.equal((await rejected.json()).state, 'cloud_too_large');
  assert.deepEqual(physicalParts, []);

  const premium = reader(true);
  assert.equal((await (await premium(folders)).json()).uploadMaxBytes, cloudMaxBytes);
  assert.equal((await premium(start(cloudMaxBytes + 1))).status, 400);
  const started = await (await premium(start(cloudMaxBytes))).json();
  assert.equal(started.upload.parts, 8000);
  const part = new Request('https://mtproto.test/v1/cloud/uploadpart?id=' + started.upload.id + '&index=7999', {
    method: 'POST', body: Buffer.alloc(cloudPart),
    headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': config.actor },
  });
  assert.equal((await premium(part)).status, 200);
  assert.deepEqual(physicalParts, [[7999, 8000, cloudPart]]);
});

test('provider errors never leak and an unconfigured cloud says so', async () => {
  const { handle } = setup({ clientChanges: { cloud: async () => { throw rpcError('CHANNEL_PRIVATE'); } } });
  const failed = await handle(request('/v1/cloud/folders'));
  const text = await failed.text();
  assert.equal(failed.status, 503);
  assert.doesNotMatch(text, /CHANNEL_PRIVATE|provider detail/);
  const store = { read: async () => 'saved', write: async () => {}, clear: async () => {} };
  const off = mtprotoControl({ ...config, cloud: undefined }, store, async () => assert.fail(), () => 1);
  assert.equal((await off(request('/v1/cloud/folders'))).status, 409);
  assert.equal((await off(request('/v1/cloud/unknown'))).status, 400);
});

test('the cloud forum must be its own private supergroup', async () => {
  const { configuration } = await import('./server.mjs');
  const env = { RHEA_TELEGRAM_MTPROTO_MODE: 'sandbox', RHEA_TELEGRAM_API_ID: '12345', RHEA_TELEGRAM_API_HASH: 'a'.repeat(32),
    RHEA_TELEGRAM_CHANNEL_ID: '9876543210', RHEA_TELEGRAM_CHANNEL_INVITE: 'https://t.me/+fixture-invite-abc', RHEA_TELEGRAM_OWNER_ID: '100001',
    RHEA_TELEGRAM_ACCESS_SUB: 'test-actor', RHEA_TELEGRAM_PHONE: '+12345678901', RHEA_TELEGRAM_MTPROTO_KEY: 'a'.repeat(43),
    RHEA_TELEGRAM_SESSION_FILE: '/isolated/telegram/session', RHEA_TELEGRAM_SESSION_KEY: 'b'.repeat(43) };
  const cloud = { RHEA_TELEGRAM_CLOUD_ID: '5551234567', RHEA_TELEGRAM_CLOUD_INVITE: 'https://t.me/+CloudInviteHash12' };
  assert.equal(configuration(env).cloud, undefined);
  assert.deepEqual(configuration({ ...env, ...cloud }).cloud, { channelId: '5551234567', inviteHash: 'CloudInviteHash12' });
  const consultation = configuration({ ...env, ...cloud, RHEA_TELEGRAM_CLOUD_VIEW_ONLY: 'true' });
  assert.equal(consultation.cloudViewOnly, true);
  assert.deepEqual(consultation.cloud, configuration({ ...env, ...cloud }).cloud);
  assert.deepEqual(configuration({ ...env, RHEA_TELEGRAM_CLOUD_ID: '-1005551234567',
    RHEA_TELEGRAM_CLOUD_INVITE: 'CloudInviteHash12' }).cloud, configuration({ ...env, ...cloud }).cloud);
  assert.equal(configuration({ ...env, RHEA_TELEGRAM_CLOUD_ID: cloud.RHEA_TELEGRAM_CLOUD_ID }).invalidCloud, true);
  assert.equal(configuration({ ...env, ...cloud, RHEA_TELEGRAM_CLOUD_ID: env.RHEA_TELEGRAM_CHANNEL_ID }).cloud, undefined);
  assert.equal(configuration({ ...env, ...cloud, RHEA_TELEGRAM_CLOUD_INVITE: env.RHEA_TELEGRAM_CHANNEL_INVITE }).cloud, undefined);
  const library = { RHEA_TELEGRAM_FORUM_ID: cloud.RHEA_TELEGRAM_CLOUD_ID, RHEA_TELEGRAM_FORUM_INVITE: 'https://t.me/+AnotherForumHash1' };
  const expected = { channelId: cloud.RHEA_TELEGRAM_CLOUD_ID, inviteHash: 'AnotherForumHash1', readOnly: true };
  assert.deepEqual(configuration({ ...env, ...library }).cloud, expected);
  assert.deepEqual(configuration({ ...env, ...library, ...cloud }).cloud, expected);
  assert.equal(configuration({ ...env, ...library, ...cloud }).invalidCloud, true);
});
