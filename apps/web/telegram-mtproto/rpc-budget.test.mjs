import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Api } from 'teleproto';
import { FloodWaitError } from 'teleproto/errors';
import { mtprotoControl } from './control.mjs';
import { telegramClient } from './telegram.mjs';
import { rebuildJournalLimit } from '../src/rhea/library/organization-contract.mjs';

// Synthetic case K with two destinations: Letter K [NEW] in the titular group and Letter K in the backup group.
// A synthetic StringSession for the fake client; the real constructor still parses its binary format.
const session = '1' + Buffer.concat([
  Buffer.from([2, 0, 9]), Buffer.from('127.0.0.1'), Buffer.from([1, 187]), Buffer.alloc(256),
]).toString('base64');
const base = { actor: 'test-access-subject', ownerId: '700', key: 'x'.repeat(43), rebuildEnabled: true,
  forum: { channelId: '11111', inviteHash: 'test-titular' }, backupForum: { channelId: '22222', inviteHash: 'test-backup' } };
const doc = (id, name, parent, channel = 11111n, extra = {}) => ({ className: 'Message', id, message: 'Caption ' + id, peerId: { channelId: channel },
  replyTo: { replyToMsgId: parent }, ...extra,
  media: { className: 'MessageMediaDocument', document: { className: 'Document', id: BigInt(id + 5000), accessHash: 34n,
    fileReference: Buffer.from([1]), mimeType: 'video/x-matroska', size: 1000n,
    attributes: [{ className: 'DocumentAttributeFilename', fileName: name }] } } });

async function world(t, { pooled = false, current = 206, selected = 37, requests = 120, backupConfigured = true, titles = {}, closed = {}, withAlbum = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-dual-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { ...base, file: join(directory, 'session.enc'), ...(backupConfigured ? {} : { backupForum: undefined }) };
  const old = Array.from({ length: current }, (_, i) => doc(1000 + i, '[Fixture] Kestrel ' + String(i).padStart(3, '0') + '.mkv', 8));
  if (withAlbum) { old[100].groupedId = old[101].groupedId = 55n; }
  const intake = Array.from({ length: requests }, (_, i) => doc(2000 + i, '[Fixture] Kumo Archive - ' + String(i).padStart(3, '0') + '.mkv', 1));
  const picked = Array.from({ length: selected }, (_, i) => intake[Math.floor(i * requests / selected)].id);
  // Topic stores: 9 = [NEW] (titular), 18 = backup Letter K.
  const store = { 8: old, 1: intake, 9: [], 18: [] };
  const sends = { 9: [], 18: [] };
  const reads = { count: 0 };
  const fault = { sendFlood: 0, backupSendFlood: 0, accessRevoked: false, pauseAfter: -1, loseReceipt: false, readFlood: 0 };
  const names = { 8: 'Letter K', 9: 'Letter K [NEW]', 18: 'Letter K', ...titles };
  const rpc = { connect: 0 };
  const provider = () => ({ connect: async () => { rpc.connect++; }, destroy: async () => {}, updateManager: { stop() {} },
    async invoke({ query }) {
      rpc[query.className] = (rpc[query.className] ?? 0) + 1;
      if (query instanceof Api.users.GetUsers) return [{ id: 700n }];
      if (query instanceof Api.messages.CheckChatInvite) {
        if (fault.accessRevoked && query.hash === 'test-backup') throw Object.assign(Error('private'), { errorMessage: 'CHANNEL_PRIVATE' });
        const titular = query.hash === 'test-titular';
        return { className: 'ChatInviteAlready', chat: { className: 'Channel', id: titular ? 11111n : 22222n, accessHash: 4n,
          title: titular ? 'Fixture titular' : 'Fixture backup', forum: true, megagroup: true, creator: true } };
      }
      if (query instanceof Api.messages.GetForumTopicsByID) {
        const [id] = query.topics;
        const backup = query.peer.channelId.toString() === '22222';
        const key = backup ? 18 : id;
        return { topics: [{ className: 'ForumTopic', id, closed: Boolean(closed[key]), title: backup ? names[18] : names[id] }] };
      }
      if (query instanceof Api.messages.GetReplies) {
        reads.count++;
        fault.beforeRead?.(query);
        if (fault.readFlood) { const seconds = fault.readFlood; fault.readFlood = 0; throw new FloodWaitError({ capture: seconds, request: query }); }
        const backup = query.peer.channelId.toString() === '22222';
        const all = store[backup ? 18 : query.msgId];
        const sorted = [...all].reverse().filter(item => !query.offsetId || item.id < query.offsetId);
        return { className: 'messages.ChannelMessages', count: all.length, offsetIdOffset: all.length - sorted.length, messages: sorted.slice(0, query.limit) };
      }
      const backup = query.peer.channelId.toString() === '22222';
      const topic = backup ? 18 : 9;
      const flood = backup ? 'backupSendFlood' : 'sendFlood';
      if (!backup && sends[9].length === fault.pauseAfter) {
        fault.pauseAfter = -1;
        throw new FloodWaitError({ capture: 1800, request: query });
      }
      if (fault[flood]) { const seconds = fault[flood]; fault[flood] = 0; throw new FloodWaitError({ capture: seconds, request: query }); }
      const items = query instanceof Api.messages.SendMultiMedia ? query.multiMedia : [query];
      const everything = [...old, ...intake];
      const updates = [];
      for (const item of items) {
        const original = everything.find(post => post.media.document.id.toString() === (item.media.id.id).toString());
        const parent = query.replyTo.replyToMsgId === topic ? null : query.replyTo.replyToMsgId;
        const id = 300 + store[topic].length + (backup ? 5000 : 0);
        store[topic].push({ ...original, id, out: true, peerId: { channelId: BigInt(query.peer.channelId) }, replyTo: { replyToMsgId: parent ?? topic },
          ...(items.length > 1 ? { groupedId: 777n + BigInt(store[topic].length > 0 ? 0 : 0) } : { groupedId: undefined }) });
        sends[topic].push(original.id);
        updates.push({ className: 'UpdateMessageID', randomId: item.randomId, id });
      }
      if (fault.loseReceipt) { fault.loseReceipt = false; throw new Error('Connection dropped after send'); }
      return { updates };
    } });
  const transport = telegramClient(pooled ? { ...config, keepAliveMs: 60_000, peerCacheMs: 900_000 } : config, provider);
  let clock = 1_000_000;
  const start = () => mtprotoControl(config, { read: async () => session }, (saved, fn, options) => transport(saved, fn, options), () => clock);
  let adapter = start();
  const call = async (operation, body) => (await adapter(new Request('https://adapter.example/v1/rebuild' + operation, { method: 'POST',
    headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': config.actor }, body: JSON.stringify(body) }))).json();
  const plan = { sourceTopicId: 1, currentTopicId: 8, replacementTopicId: 9, backupTopicId: 18, beforeId: null, letter: 'K', ids: picked };
  const queue = async () => (await adapter(new Request('https://adapter.example/v1/rebuildqueue', { method: 'GET',
    headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': config.actor } }))).json();
  const raw = async (operation, body) => (await adapter(new Request('https://adapter.example/v1/' + operation, { method: 'POST',
    headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': config.actor }, body: JSON.stringify(body) }))).json();
  return { raw, queue, rpc, plan, call, store, sends, reads, fault, names, closed, picked, restart: () => { adapter = start(); }, enableQueue: () => adapter.resumeRebuilds(), advance: ms => { clock += ms; },
    journal: join(directory, 'letter-rebuild-pilot.jsonl') };
}


const sends = rpc => (rpc['messages.SendMedia'] ?? 0) + (rpc['messages.SendMultiMedia'] ?? 0) + (rpc['messages.SendMessage'] ?? 0);
const count = rpc => {
  const total = Object.entries(rpc).filter(([name]) => name !== 'connect').reduce((sum, [, n]) => sum + n, 0);
  return { ...rpc, reads: total - sends(rpc), total };
};

// Case K, 243 publications per destination, with the approved plan advanced by the background queue.
async function measure(t, options) {
  const w = await world(t, options);
  const later = w.store[8].slice(103).reverse().map(post => post.id);
  const earlier = w.store[8].slice(0, 103).map(post => post.id);
  const plan = { ...w.plan, order: [...later, ...w.picked, ...earlier] };
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview');
  const afterPreview = count(w.rpc);
  const approval = await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  assert.equal(approval.state, 'mirror_progress');
  const beforeRun = count(w.rpc);
  let result;
  let calls = 0;
  do { result = await w.call('next', plan); calls++; } while (result.state === 'mirror_progress' && calls < 400);
  assert.equal(result.state, 'mirror_done', JSON.stringify(result));
  assert.deepEqual(w.sends[9], plan.order);
  assert.deepEqual(w.sends[18], plan.order);
  return { calls, preview: afterPreview, approve: { reads: beforeRun.reads - afterPreview.reads }, end: count(w.rpc) };
}

test('case K: the pooled reader resolves each group once and reads far less per published post', async t => {
  const before = await measure(t, { requests: 600 });
  const after = await measure(t, { requests: 600, pooled: true });
  console.log('# rpc per-request connection ' + JSON.stringify(before));
  console.log('# rpc pooled connection ' + JSON.stringify(after));
  assert.equal(after.end['messages.CheckChatInvite'], 2);
  assert.equal(after.end['users.GetUsers'], 1);
  assert.equal(after.end.connect, 1);
  assert.equal(after.approve.reads, 2, 'the approval reuses its preview and only re-checks that both destinations are empty');
  assert.equal(sends(after.end), 486);
  assert.ok(after.end.reads * 3 < before.end.reads, JSON.stringify({ before: before.end.reads, after: after.end.reads }));
});

test('case K through the background queue: larger batches, one pause of 30 min honoured, nothing sent before the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await world(t, { requests: 600, pooled: true });
  await w.enableQueue();
  const later = w.store[8].slice(103).reverse().map(post => post.id);
  const earlier = w.store[8].slice(0, 103).map(post => post.id);
  const plan = { ...w.plan, order: [...later, ...w.picked, ...earlier] };
  const preview = await w.call('preview', plan);
  w.fault.pauseAfter = 100;
  const approval = await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  assert.equal(approval.queued, true);
  // Journal writes use real file I/O: let the event loop run until the queue is idle again.
  const settle = async () => {
    for (let i = 0; i < 5000; i++) {
      await new Promise(resolve => setImmediate(resolve));
      if (i % 50 === 49 && (await w.call('status', plan)).state !== 'busy') return;
    }
  };
  const run = async (ms, steps = 400) => {
    for (let i = 0; i < steps; i++) { w.advance(ms); t.mock.timers.tick(ms); await settle(); }
  };
  await run(1000, 60);
  const paused = await w.call('status', plan);
  assert.equal(paused.state, 'rate_limited');
  assert.ok(paused.retryAfter > 1700 && paused.retryAfter <= 1800, String(paused.retryAfter));
  const atPause = count(w.rpc).total;
  const atPauseSends = count(w.rpc)['messages.SendMedia'];
  // Until one second before the deadline: no Telegram call at all, the queue only waits.
  await run(1000, paused.retryAfter - 1);
  assert.equal(count(w.rpc).total, atPause);
  assert.equal((await w.call('status', plan)).state, 'rate_limited');
  // The wait came from sending: opening the Telegram tab can still read topics in the meantime.
  const topics = await w.raw('forumtopics', { cursor: null });
  assert.notEqual(topics.state, 'rate_limited');
  assert.equal(count(w.rpc)['messages.SendMedia'], atPauseSends);
  await run(1000, 120);
  const done = await w.call('status', plan);
  assert.equal(done.state, 'mirror_done', JSON.stringify(done.state));
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
  console.log('# rpc queue ' + JSON.stringify(count(w.rpc)));
  assert.ok(count(w.rpc).reads < 200, JSON.stringify(count(w.rpc)));
});

test('a clean browser session finds the approved reconstruction on the reader, before and after a restart', async t => {
  const w = await world(t, { current: 8, selected: 1, requests: 20, pooled: true });
  assert.deepEqual(await w.queue(), { state: 'mirror_idle', activity: { phase: 'idle' } });
  await w.enableQueue();
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  w.fault.pauseAfter = 2;
  await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  const before = count(w.rpc).total;
  const found = await w.queue();
  assert.equal(found.state, 'rebuild_queue');
  assert.deepEqual(found.selection, plan);
  w.restart();
  assert.deepEqual((await w.queue()).selection, plan, 'the journal on the volume is the source of truth');
  assert.equal(count(w.rpc).total, before, 'asking for the queue never calls Telegram');
});

test('a rate limit at final backup verification resumes from the last successful check', async t => {
  const w = await world(t, { pooled: true, current: 413, selected: 0, requests: 0 });
  const plan = { ...w.plan, order: w.store[8].map(post => post.id) };
  const preview = await w.call('preview', plan);
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).state,
    'mirror_progress');

  // Telegram first pauses the primary read, then pauses the final check of the source.
  // Each retry must keep the completed 413-item backup check.
  const pausedTopics = [9, 8];
  let backupScans = 0;
  w.fault.beforeRead = query => {
    if (w.sends[18].length !== plan.order.length) return;
    if (query.peer.channelId.toString() === '22222' && query.offsetId === 0) backupScans++;
    if (query.msgId === pausedTopics[0]) {
      pausedTopics.shift();
      throw new FloodWaitError({ capture: 30, request: query });
    }
  };
  let wait;
  for (let batch = 0; batch < 120; batch++) {
    wait = await w.call('next', plan);
    if (wait.state !== 'mirror_progress') break;
  }
  for (let i = 0; i < 2; i++) {
    assert.equal(wait.state, 'rate_limited');
    assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
    assert.equal((await w.call('next', plan)).state, 'rate_limited');
    w.advance(30_001);
    wait = await w.call('next', plan);
  }
  assert.equal(wait.state, 'mirror_done');
  assert.equal(wait.mirror.copies.length, 413);
  assert.equal(backupScans, 1);
});
