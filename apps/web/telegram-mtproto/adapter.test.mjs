import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, glob, mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Api } from 'teleproto';
import { mtprotoPage } from '../functions/api/rhea/telegram-mtproto.js';
import { catalogSnapshot } from '../src/rhea/library/live-catalog.mjs';
import { planReflow } from '../src/rhea/library/planner.mjs';
import { mtprotoControl } from './control.mjs';
import { readInventory } from './inventory.mjs';
import { configuration } from './server.mjs';
import { sessionStore } from './session-store.mjs';
import { telegramClient } from './telegram.mjs';

for (const dockerfile of ['Dockerfile', 'Dockerfile.railway']) {
  test(dockerfile + ' includes the reader’s runtime imports', async () => {
    const context = fileURLToPath(new URL('../', import.meta.url));
    const root = await mkdtemp(join(tmpdir(), 'rhea-reader-image-'));
    try {
      const manifest = await readFile(new URL('./deploy/' + dockerfile, import.meta.url), 'utf8');
      for (const line of manifest.split('\n').filter(value => value.startsWith('COPY '))) {
        const sources = line.trim().split(/\s+/).slice(1);
        const destination = join(root, sources.pop());
        await mkdir(destination, { recursive: true });
        for (const pattern of sources) {
          for await (const file of glob(pattern, { cwd: context })) {
            await copyFile(join(context, file), join(destination, basename(file)));
          }
        }
      }
      await symlink(fileURLToPath(new URL('./node_modules', import.meta.url)), join(root, 'telegram-mtproto/node_modules'), 'dir');
      await import(pathToFileURL(join(root, 'telegram-mtproto/server.mjs')));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

const testConfig = { actor: 'test-actor', key: 'a'.repeat(43), ownerId: '100001',
  channelId: '9876543210', inviteHash: 'fixture-invite-abc', apiId: 12345,
  apiHash: 'a'.repeat(32), phone: '+12345678901' };
const auth = { className: 'auth.Authorization', user: { id: testConfig.ownerId } };
const codeDelivery = { className: 'auth.SentCode', type: { className: 'auth.SentCodeTypeApp' }, phoneCodeHash: 'fixture-private-hash' };
const revision = 'a'.repeat(64);
const request = (operation, input, extra = {}) => new Request('https://mtproto.example.test/v1/' + operation, {
  method: operation === 'status' ? 'GET' : 'POST',
  headers: { Authorization: 'Bearer ' + testConfig.key, 'X-Rhea-Access-Subject': testConfig.actor },
  ...(input ? { body: JSON.stringify(input) } : {}), ...extra,
});
const browserRequest = (operation, input, extra = {}) => new Request('https://rhea.example.test/api/rhea/telegram-mtproto?op=' + operation, {
  method: operation === 'status' ? 'GET' : 'POST', headers: { Authorization: 'forged', 'X-Rhea-Access-Subject': 'forged' },
  ...(input ? { body: JSON.stringify(input) } : {}), ...extra,
});
const rpcError = errorMessage => Object.assign(new Error('private raw provider error'), { errorMessage });
const state = async (response, expected) => assert.deepEqual(await (await response).json(), { state: expected });

function setup(clientChanges = {}) {
  let session = null;
  let time = 1;
  const calls = [];
  const store = { read: async () => session, write: async value => { session = value; }, clear: async () => { session = null; } };
  const client = {
    async sendCode() { calls.push('code'); return codeDelivery; },
    async signIn(entered, hash) {
      assert.equal(hash, codeDelivery.phoneCodeHash);
      if (entered === '00000') throw rpcError('PHONE_CODE_INVALID');
      if (entered === '11111') throw rpcError('SESSION_PASSWORD_NEEDED');
      return auth;
    },
    async checkPassword(entered) {
      if (entered !== 'mock password') throw rpcError('PASSWORD_HASH_INVALID');
      return auth;
    },
    save: () => 'synthetic session',
    async logout() { calls.push('logout'); },
    async inventory() { return { state: 'inventory', inventory: { channelId: testConfig.channelId, messages: [],
      revision, complete: true }, session: 'must not be returned' }; },
    ...clientChanges,
  };
  const handle = mtprotoControl(testConfig, store, async (saved, run) => run(client), () => time);
  return { handle, store, calls, advance: ms => { time += ms; } };
}

test('adapter supports app-code and 2FA, saves only the authenticated owner, and revokes on disconnect', async () => {
  const { handle, store, calls } = setup();
  await state(handle(request('status')), 'disconnected');
  await state(handle(request('start')), 'code');
  await state(handle(request('start')), 'code');
  assert.equal(await store.read(), null);
  await state(handle(request('code', { code: '00000' })), 'invalid_code');
  await state(handle(request('code', { code: '11111' })), 'password');
  await state(handle(request('password', { password: 'wrong' })), 'invalid_password');
  await state(handle(request('password', { password: 'mock password' })), 'connected');
  assert.equal(await store.read(), 'synthetic session');
  const answer = await handle(request('inventory'));
  assert.equal(answer.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await answer.json(), { state: 'inventory', inventory: {
    channelId: testConfig.channelId, messages: [], revision, complete: true,
  } });
  await state(handle(request('disconnect')), 'disconnected');
  assert.equal(await store.read(), null);
  assert.deepEqual(calls, ['code', 'logout']);
});

test('adapter refuses other accounts, expired challenges, writes, and wrong service identity', async () => {
  const mismatch = setup({ async signIn() { return { ...auth, user: { id: '100002' } }; } });
  await state(mismatch.handle(request('start')), 'code');
  await state(mismatch.handle(request('code', { code: '12345' })), 'account_mismatch');
  assert.equal(await mismatch.store.read(), null);
  assert.deepEqual(mismatch.calls, ['code', 'logout']);
  const { handle, advance } = setup();
  for (const operation of ['copy', 'delete', 'publish']) await state(handle(request(operation)), 'invalid_request');
  await state(handle(request('inventory', null, { headers: { Authorization: 'Bearer forged' } })), 'not_allowed');
  await state(handle(request('start')), 'code');
  advance(301_000);
  await state(handle(request('code', { code: '12345' })), 'expired');
});

test('adapter respects provider flood wait and expires incomplete enrollment', async () => {
  let requests = 0;
  const { handle, advance } = setup({ async sendCode() { requests++; throw rpcError('FLOOD_WAIT_80'); } });
  const a = await handle(request('start'));
  assert.equal(a.status, 429);
  assert.equal(a.headers.get('Retry-After'), '80');
  advance(61_000);
  assert.equal((await handle(request('start'))).status, 429);
  assert.equal(requests, 1);
  advance(20_000);
  assert.equal((await handle(request('start'))).status, 429);
  assert.equal(requests, 2);
});

test('Pages uses only verified identity, a fixed service origin, redacted state, and strict request shapes', async () => {
  const data = { cloudflareAccess: { JWT: { payload: { sub: testConfig.actor } } } };
  const env = { RHEA_TELEGRAM_MTPROTO_ORIGIN: 'https://mtproto.example.test', RHEA_TELEGRAM_MTPROTO_KEY: testConfig.key,
    RHEA_TELEGRAM_CF_CLIENT_ID: 'service-id', RHEA_TELEGRAM_CF_CLIENT_SECRET: 'service-secret' };
  let calls = 0;
  const fetcher = async (url, options) => {
    calls++;
    assert.equal(url, env.RHEA_TELEGRAM_MTPROTO_ORIGIN + '/v1/code');
    assert.equal(options.headers['X-Rhea-Access-Subject'], testConfig.actor);
    assert.equal(options.headers.Authorization, 'Bearer ' + testConfig.key);
    assert.equal(options.redirect, 'manual');
    assert.deepEqual(JSON.parse(options.body), { code: '12345' });
    return Response.json({ state: 'connected', password: 'never forward', session: 'private' });
  };
  await state(mtprotoPage({ request: browserRequest('code', { code: '12345' }), data: {}, env }, fetcher), 'access_required');
  await state(mtprotoPage({ request: browserRequest('publish'), data, env }, fetcher), 'invalid_request');
  await state(mtprotoPage({ request: browserRequest('code', { code: '12345', channel: 'another-peer' }), data, env }, fetcher), 'invalid_request');
  await state(mtprotoPage({ request: browserRequest('code', { code: '12345' }), data, env: {} }, fetcher), 'unconfigured');
  await state(mtprotoPage({ request: browserRequest('code', { code: '12345' }), data, env }, fetcher), 'connected');
  assert.equal(calls, 1);
});

test('Pages forwards a durable check only from the authenticated interface and redacts the status payload', async () => {
  const data = { cloudflareAccess: { JWT: { payload: { sub: testConfig.actor } } } };
  const env = { RHEA_TELEGRAM_MTPROTO_ORIGIN: 'https://mtproto.example.test', RHEA_TELEGRAM_MTPROTO_KEY: testConfig.key,
    RHEA_TELEGRAM_CF_CLIENT_ID: 'service-id', RHEA_TELEGRAM_CF_CLIENT_SECRET: 'service-secret' };
  const selection = { currentTopicId: 8, sourceTopicId: 1, replacementTopicId: 9, beforeId: null, letter: 'T', ids: [32], order: [32] };
  const check = { id: 'f'.repeat(64), letter: 'T', phase: 'queued' };
  const headers = { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' };
  const relay = (request, fetcher) => mtprotoPage({ request, data, env }, fetcher);
  const submit = (value, origin = 'https://rhea.example.test') => browserRequest('rebuildcheck', value, { headers: { ...headers, Origin: origin } });
  const unexpected = () => assert.fail('invalid request reached the reader');
  await state(relay(submit({ selection }, 'https://other.example.test'), unexpected), 'not_allowed');
  await state(relay(submit({ selection: { ...selection, confirm: true } }), unexpected), 'invalid_request');
  const submitted = await relay(submit({ selection }), async (url, options) => {
    assert.ok(url.endsWith('/v1/rebuildcheck'));
    assert.equal(options.headers['X-Rhea-Access-Subject'], testConfig.actor);
    assert.deepEqual(JSON.parse(options.body), { selection });
    return Response.json({ state: 'rebuild_check', check }, { status: 202 });
  });
  assert.equal(submitted.status, 202);
  assert.deepEqual(await submitted.json(), { state: 'rebuild_check', check });
  const status = { ...check, phase: 'blocked', reason: { side: 'local', code: 'topic_missing' } };
  const read = await relay(browserRequest('rebuildcheckstatus', undefined, { method: 'GET', headers }), async (_url, options) => {
    assert.equal(options.method, 'GET');
    assert.equal(options.body, undefined);
    return Response.json({ state: 'rebuild_check_status', check: { ...status, selection, private: 'fixture' } });
  });
  assert.deepEqual(await read.json(), { state: 'rebuild_check_status', check: status });
});

test('Pages restricts check cancellation to a confirmed same-origin request for the exact run', async () => {
  const data = { cloudflareAccess: { JWT: { payload: { sub: testConfig.actor } } } };
  const env = { RHEA_TELEGRAM_MTPROTO_ORIGIN: 'https://mtproto.example.test', RHEA_TELEGRAM_MTPROTO_KEY: testConfig.key,
    RHEA_TELEGRAM_CF_CLIENT_ID: 'service-id', RHEA_TELEGRAM_CF_CLIENT_SECRET: 'service-secret' };
  const run = 'a'.repeat(64);
  const payload = { run, confirm: true };
  const request = (value, origin = 'https://rhea.example.test') => browserRequest('rebuildcheckcancel', value,
    { headers: { 'Content-Type': 'application/json', Origin: origin } });
  const forbidden = () => assert.fail('unconfirmed or cross-origin cancellation reached the reader');
  await state(mtprotoPage({ request: request(payload, 'https://other.example.test'), data, env }, forbidden), 'not_allowed');
  await state(mtprotoPage({ request: request({ run }), data, env }, forbidden), 'invalid_request');
  const check = { id: 'c'.repeat(64), run, letter: 'K', phase: 'cancelled' };
  const response = await mtprotoPage({ request: request(payload), data, env }, async (url, options) => {
    assert.ok(url.endsWith('/v1/rebuildcheckcancel'));
    assert.deepEqual(JSON.parse(options.body), payload);
    return Response.json({ state: 'rebuild_check_cancelled', check: { ...check, private: 'fixture' } });
  });
  assert.deepEqual(await response.json(), { state: 'rebuild_check_cancelled', check });
});

test('session envelope is encrypted, private on disk, and pinned to its configured identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-session-test-'));
  try {
    const file = join(directory, 'sealed');
    const key = randomBytes(32);
    const store = sessionStore(file, key, [testConfig.actor, testConfig.channelId]);
    await store.write('a pretend auth key');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await readFile(file)).includes('a pretend auth key'), false);
    assert.equal(await store.read(), 'a pretend auth key');
    await assert.rejects(sessionStore(file, key, [testConfig.actor, 'other']).read());
    await assert.rejects(sessionStore(file, randomBytes(32), [testConfig.actor, testConfig.channelId]).read());
    await store.clear();
    assert.equal(await store.read(), null);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test('teleproto invokes only read operations on the exact enrolled private channel', async () => {
  const calls = [];
  let stopCount = 0;
  let destroyCount = 0;
  const channel = { className: 'Channel', id: BigInt(testConfig.channelId), broadcast: true, accessHash: 555n };
  function provider(peer) {
    return () => ({
      connect: async () => {},
      updateManager: { stop() { stopCount++; } },
      destroy: async () => { destroyCount++; },
      async invoke(request) {
        assert.ok(request instanceof Api.InvokeWithoutUpdates);
        const rpc = request.query;
        calls.push(rpc.className);
        if (rpc instanceof Api.users.GetUsers) return [{ id: BigInt(testConfig.ownerId) }];
        if (rpc instanceof Api.messages.CheckChatInvite) return { className: 'ChatInviteAlready', chat: peer };
        assert.ok(rpc instanceof Api.messages.GetHistory);
        assert.equal(rpc.peer.channelId.toString(), testConfig.channelId);
        assert.ok(rpc.getBytes().length > 0);
        if (rpc.offsetId) return { pts: 40, messages: [] };
        const posts = [{ id: 3, message: 'Series: Solar Talon | S01E01' }, { id: 1, message: 'Series: Kestrel Flight | S01E01' }];
        return { pts: 40, messages: posts.slice(0, rpc.limit) };
      },
    });
  }
  const read = (factory) => telegramClient(testConfig, factory)(null, client => client.inventory());
  const result = await read(provider(channel));
  assert.equal(result.state, 'inventory');
  const snapshot = catalogSnapshot(result.inventory);
  assert.deepEqual(snapshot.messages.map(item => item.id), [1, 3]);
  assert.equal(snapshot.messages[0].link, 'https://t.me/c/' + testConfig.channelId + '/1');
  const plan = await planReflow(snapshot);
  assert.deepEqual(plan.targetIds, [1, 3]);
  assert.ok(plan.blockers.includes('copy_permission_unverified'));
  assert.deepEqual(calls.slice(0, 2), ['users.GetUsers', 'messages.CheckChatInvite']);
  calls.length = 0;
  await assert.deepEqual(await read(provider({ ...channel, username: 'public' })), { state: 'channel_unavailable' });
  assert.deepEqual(calls, ['users.GetUsers', 'messages.CheckChatInvite']);
  assert.equal(stopCount, 2);
  assert.equal(destroyCount, 2);
});

test('an interrupted connection attempt cannot occupy or replace the next reader connection', async () => {
  const opening = Promise.withResolvers();
  const controller = new AbortController();
  const interrupted = Error('Inventory took priority.');
  let connections = 0;
  let closed = 0;
  const withClient = telegramClient(testConfig, () => {
    const sequence = ++connections;
    return { connect: () => sequence === 1 ? opening.promise : Promise.resolve(),
      destroy: async () => { if (sequence === 1) closed++; }, updateManager: { stop() {} } };
  });
  const first = withClient(null, () => assert.fail('late connection ran the interrupted operation'), { signal: controller.signal });
  controller.abort(interrupted);
  await assert.rejects(first, error => error === interrupted);
  assert.equal(closed, 1);
  assert.equal(await withClient(null, () => 'reader available'), 'reader available');
  opening.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connections, 2);
  assert.equal(closed, 1);
});

test('inventory rejects inconsistent pagination and exposes capped coverage without trusted copy rights', async () => {
  const channelId = testConfig.channelId;
  const page = async (offset, limit) => ({ pts: 42, messages: [5, 3, 1].filter(id => !offset || id < offset)
    .slice(0, limit).map(id => ({ id, noforwards: true })) });
  const partial = await readInventory({ channelId, page, max: 2 });
  assert.equal(partial.inventory.complete, false);
  assert.deepEqual(partial.inventory.messages.map(m => [m.id, m.copyPolicy]), [[3, 'protected'], [5, 'protected']]);
  const stale = await readInventory({ channelId, page: async () => ({ pts: 42, messages: [{ id: 3 }, { id: 4 }] }) });
  assert.equal(stale.state, 'stale_inventory');
});

test('teleproto staging validates the destination and uses one pinned forwarding RPC', async () => {
  const config = { ...testConfig, staging: { channelId: '9876543211', inviteHash: 'fixture-staging' } };
  const source = { className: 'Channel', title: 'Disposable source', id: BigInt(config.channelId),
    broadcast: true, accessHash: 555n };
  const destination = { ...source, title: 'Disposable destination', id: BigInt(config.staging.channelId),
    creator: true, accessHash: 556n };
  const sent = [];
  let filesRead = 0;
  const post = { className: 'Message', id: 9, message: 'Series: K | S01E01',
    media: { document: { className: 'Document', id: 21n, size: 1024n, mimeType: 'video/mp4' } } };
  const factory = (target, origin = source) => () => ({
    connect: async () => {},
    updateManager: { stop() {} },
    destroy: async () => {},
    async *iterDownload(media, options) {
      assert.equal(media, post.media);
      assert.deepEqual(options, { limit: 1, requestSize: 4096 });
      filesRead++;
      yield Buffer.from([1]);
    },
    async invoke(request, _dc, options) {
      const rpc = request.query;
      if (rpc instanceof Api.users.GetUsers) return [{ id: BigInt(config.ownerId) }];
      if (rpc instanceof Api.messages.CheckChatInvite) {
        return { className: 'ChatInviteAlready', chat: rpc.hash === config.inviteHash ? origin : target };
      }
      if (rpc instanceof Api.channels.GetMessages) {
        assert.equal(rpc.channel.channelId.toString(), config.staging.channelId);
        return { messages: [post] };
      }
      assert.ok(rpc instanceof Api.messages.ForwardMessages);
      assert.equal(rpc.fromPeer.channelId.toString(), config.channelId);
      assert.equal(rpc.toPeer.channelId.toString(), config.staging.channelId);
      assert.equal(rpc.dropAuthor, true);
      assert.notEqual(rpc.dropMediaCaptions, true);
      assert.ok(rpc.getBytes().length > 0);
      assert.equal(options.maxRetryCount, 1);
      sent.push(rpc);
      return { updates: [{ className: 'UpdateMessageID', id: 9, randomId: rpc.randomId[0] }] };
    },
  });
  const provider = (target, origin) => telegramClient(config, factory(target, origin));
  assert.equal(await provider({ ...destination, creator: false })(null, client => client.staging()), null);
  assert.equal(await provider(destination, { ...source, noforwards: true })(null, client => client.staging()), null);
  await provider(destination)(null, async client => {
    const transport = await client.staging();
    assert.equal(transport.destinationTitle, destination.title);
    assert.equal(await transport.copy(1, 42n), 9);
    assert.equal(await transport.verifyMedia(9), true);
  });
  assert.equal(sent.length, 1);
  assert.equal(filesRead, 1);
});

const runtimeEnv = { RHEA_TELEGRAM_MTPROTO_MODE: 'sandbox', RHEA_TELEGRAM_API_ID: String(testConfig.apiId),
    RHEA_TELEGRAM_API_HASH: testConfig.apiHash, RHEA_TELEGRAM_CHANNEL_ID: testConfig.channelId,
    RHEA_TELEGRAM_CHANNEL_INVITE: 'https://t.me/+' + testConfig.inviteHash, RHEA_TELEGRAM_OWNER_ID: testConfig.ownerId,
    RHEA_TELEGRAM_ACCESS_SUB: testConfig.actor, RHEA_TELEGRAM_PHONE: testConfig.phone, RHEA_TELEGRAM_MTPROTO_KEY: testConfig.key,
    RHEA_TELEGRAM_SESSION_FILE: '/isolated/telegram/session', RHEA_TELEGRAM_SESSION_KEY: randomBytes(32).toString('base64url') };

test('Node runtime refuses missing or reused secrets and accepts isolated configuration', () => {
  const env = runtimeEnv;
  assert.equal(configuration(env).encryptionKey.length, 32);
  assert.equal(configuration(env).bindHost, '127.0.0.1');
  assert.equal(configuration({ ...env, RHEA_TELEGRAM_BIND_HOST: '0.0.0.0' }).bindHost, '0.0.0.0');
  assert.throws(() => configuration({ ...env, RHEA_TELEGRAM_BIND_HOST: '1.2.3.4' }), /Invalid/);
  assert.throws(() => configuration({ ...env, RHEA_TELEGRAM_API_HASH: '' }), /Invalid/);
  assert.throws(() => configuration({ ...env, RHEA_TELEGRAM_SESSION_KEY: testConfig.key }), /Invalid/);
  const staged = { ...env, RHEA_TELEGRAM_STAGING_CHANNEL_ID: '9876543211',
    RHEA_TELEGRAM_STAGING_CHANNEL_INVITE: 'https://t.me/+fixture-destination' };
  assert.equal(configuration(env).staging, undefined);
  assert.equal(configuration(staged).staging.channelId, staged.RHEA_TELEGRAM_STAGING_CHANNEL_ID);
  assert.throws(() => configuration({ ...staged, RHEA_TELEGRAM_STAGING_CHANNEL_ID: env.RHEA_TELEGRAM_CHANNEL_ID }), /Invalid/);
  assert.throws(() => configuration({ ...staged, RHEA_TELEGRAM_STAGING_CHANNEL_INVITE: '' }), /Invalid/);
});

test('Railway reconstruction requires the persistent volume to contain its journal and session', () => {
  const railway = { ...runtimeEnv, RHEA_TELEGRAM_FORUM_ID: '52345', RHEA_TELEGRAM_FORUM_INVITE: 'https://t.me/+TestForumInviteXX',
    RHEA_TELEGRAM_ORGANIZE_MODE: 'approved-pilot', RAILWAY_ENVIRONMENT_ID: 'test-env',
    RHEA_TELEGRAM_SESSION_FILE: '/var/lib/rhea/session.enc' };
  assert.throws(() => configuration(railway), /requires the session and journal on the Railway Volume/);
  assert.throws(() => configuration({ ...railway, RAILWAY_VOLUME_MOUNT_PATH: '/var/lib/rhea-other' }), /Railway Volume/);
  assert.equal(configuration({ ...railway, RAILWAY_VOLUME_MOUNT_PATH: '/var/lib/rhea' }).rebuildEnabled, true);
});

test('a pooled reader connection serves concurrent operations with their own deadline and signal', async () => {
  // Synthetic provider: one connection; destroying it fails every RPC still pending or sent later.
  let connections = 0;
  let destroyed = 0;
  const hangs = [];
  const withClient = telegramClient({ ...testConfig, keepAliveMs: 60_000 }, () => {
    connections++;
    let closed = false;
    return {
      connect: async () => {},
      destroy: async () => { closed = true; destroyed++; for (const reject of hangs.splice(0)) reject(new Error('connection closed')); },
      updateManager: { stop() {} },
      invoke: (_request, _dc, { abortSignal } = {}) => {
        if (closed) return Promise.reject(new Error('connection closed'));
        if (abortSignal?.aborted) return Promise.reject(abortSignal.reason);
        return new Promise((resolve, reject) => {
          hangs.push(reject);
          abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
          if (!slow) setTimeout(() => resolve({ ok: true }), 5);
        });
      },
    };
  });
  let slow = true;
  // A synthetic StringSession: the real constructor parses its binary format (DC, address, port, auth key).
  const session = '1' + Buffer.concat([Buffer.from([2, 0, 9]), Buffer.from('127.0.0.1'), Buffer.from([1, 187]), Buffer.alloc(256)]).toString('base64');
  const read = client => client.sendCode();
  // A slow background operation holds the pooled connection; its deadline expires while a short read runs beside it.
  const background = withClient(session, read, { deadline: 60 });
  await new Promise(resolve => setTimeout(resolve, 10));
  slow = false;
  const inventory = withClient(session, async client => {
    const first = await read(client);
    await new Promise(resolve => setTimeout(resolve, 80));
    return [first, await read(client)];
  }, { deadline: 1000 });
  await assert.rejects(background, /deadline/);
  assert.deepEqual(await inventory, [{ ok: true }, { ok: true }]);
  assert.equal(connections, 1, 'the read reused the pooled connection');
  assert.equal(destroyed, 1, 'the timed-out connection closes once its last operation ends');
  assert.equal(await withClient(session, read, { deadline: 1000 }).then(() => connections), 2, 'a timed-out connection is not reused');
});
