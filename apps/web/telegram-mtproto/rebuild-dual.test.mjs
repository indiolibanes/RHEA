import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { Api } from 'teleproto';
import { FloodWaitError, RPCMessageToError } from 'teleproto/errors';
import { mtprotoControl } from './control.mjs';
import { cloudRebuildQueue } from './cloud-rebuild.mjs';
import { hostingApproval, markRebuildCancellation } from './mirror.mjs';
import { telegramClient } from './telegram.mjs';
import { recognizeUnorderedTopic } from '../src/rhea/library/unordered-recognition.mjs';
import { planLetterRebuild } from '../src/rhea/library/letter-rebuild.mjs';
import { rebuildJournalLimit } from '../src/rhea/library/organization-contract.mjs';

// Synthetic case K with two destinations: Letter K [NEW] in the titular group and Letter K in the backup group.
const base = { actor: 'test-access-subject', ownerId: '700', key: 'x'.repeat(43), rebuildEnabled: true,
  forum: { channelId: '11111', inviteHash: 'test-titular' }, backupForum: { channelId: '22222', inviteHash: 'test-backup' } };
const doc = (id, name, parent, channel = 11111n, extra = {}) => ({ className: 'Message', id, message: 'Caption ' + id, peerId: { channelId: channel },
  replyTo: { replyToMsgId: parent }, ...extra,
  media: { className: 'MessageMediaDocument', document: { className: 'Document', id: BigInt(id + 5000), accessHash: 34n,
    fileReference: Buffer.from([1]), mimeType: 'video/x-matroska', size: 1000n,
    attributes: [{ className: 'DocumentAttributeFilename', fileName: name }] } } });

async function world(t, { current = 206, selected = 37, requests = 120, backupConfigured = true, titles = {}, closed = {}, withAlbum = false, hosting = false, checks = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-dual-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { ...base, file: join(directory, 'session.enc'), ...(backupConfigured ? {} : { backupForum: undefined }),
    ...(checks && { encryptionKey: Buffer.alloc(32, 7) }),
    ...(hosting && { cloudMirror: true, cloudViewOnly: true, cloud: { channelId: '33333', inviteHash: 'test-hosting' } }) };
  const old = Array.from({ length: current }, (_, i) => doc(1000 + i, '[Fixture] Kestrel ' + String(i).padStart(3, '0') + '.mkv', 8));
  if (withAlbum) { old[100].groupedId = old[101].groupedId = 55n; }
  const intake = Array.from({ length: requests }, (_, i) => doc(2000 + i, '[Fixture] Kumo Archive - ' + String(i).padStart(3, '0') + '.mkv', 1));
  const picked = Array.from({ length: selected }, (_, i) => intake[Math.floor(i * requests / selected)].id);
  // Topic stores: 9 = [NEW] (titular), 18 = backup Letter K.
  const store = { 8: old, 1: intake, 9: [], 18: [], ...(hosting && { 27: [] }) };
  const sends = { 9: [], 18: [], ...(hosting && { 27: [] }) };
  const reads = { count: 0 };
  const attempts = [];
  const telegramReceipts = new Map();
  const fault = { sendFlood: 0, backupSendFlood: 0, accessRevoked: false, pauseAfter: -1, loseReceipt: false, readFlood: 0, omitReceipt: false, hidePublicationReads: 0, shortReceipt: false };
  const names = { 8: 'Letter K', 9: 'Letter K [NEW]', 18: 'Letter K', ...titles };
  const provider = () => ({ connect: async () => {}, destroy: async () => {}, updateManager: { stop() {} },
    async invoke({ query }, _dc, options) {
      if (query instanceof Api.users.GetUsers) return [{ id: 700n }];
      if (query instanceof Api.messages.CheckChatInvite) {
        if (fault.accessRevoked && query.hash === 'test-backup') throw Object.assign(Error('private'), { errorMessage: 'CHANNEL_PRIVATE' });
        const titular = query.hash === 'test-titular';
        const host = query.hash === 'test-hosting';
        return { className: 'ChatInviteAlready', chat: { className: 'Channel', id: host ? 33333n : titular ? 11111n : 22222n, accessHash: 4n,
          title: titular ? 'Fixture titular' : 'Fixture backup', forum: true, megagroup: true, creator: !fault.adminRights, adminRights: fault.adminRights } };
      }
      if (query instanceof Api.messages.GetForumTopics) {
        const peer = query.peer.channelId.toString();
        const ids = Object.keys(names).map(Number).filter(id => peer === '33333' ? id === 27 : peer === '22222' ? id === 18 : id !== 18 && id !== 27);
        return { count: ids.length, topics: ids.map(id => ({ className: 'ForumTopic', id, title: names[id], closed: Boolean(closed[id]) })) };
      }
      if (query instanceof Api.messages.CreateForumTopic) {
        const repair = /\[REPAIR \d+\]$/.test(query.title);
        const peer = query.peer.channelId.toString();
        const id = peer === '33333' ? 27 : peer === '22222' ? 18 : repair ? 10 : 9;
        assert.equal(names[id], undefined);
        names[id] = query.title;
        if (repair) {
          store[id] = [];
          sends[id] = [];
        }
        return { updates: [{ className: 'UpdateMessageID', randomId: query.randomId, id }] };
      }
      if (query instanceof Api.messages.EditForumTopic) {
        const id = query.peer.channelId.toString() === '22222' ? 18 : query.topicId;
        if (query.title !== undefined) {
          if (fault.promotionFailsOnce && id === 10) {
            fault.promotionFailsOnce = false;
            throw new Error('Connection dropped before promoting the repair');
          }
          names[id] = query.title;
        }
        if (query.closed !== undefined) closed[id] = query.closed;
        return { updates: [] };
      }
      if (query instanceof Api.channels.DeleteMessages) {
        assert.equal(query.channel.channelId.toString(), '11111');
        for (const topic of [1, 8]) store[topic].splice(0, store[topic].length, ...store[topic].filter(post => !query.id.includes(post.id)));
        return {};
      }
      if (query instanceof Api.channels.GetMessages) {
        assert.equal(query.channel.channelId.toString(), '11111');
        const posts = [...store[1], ...store[8]];
        return { messages: query.id.map(({ id }) => posts.find(post => post.id === id) ?? { className: 'MessageEmpty', id }) };
      }
      if (query instanceof Api.messages.GetForumTopicsByID) {
        const [id] = query.topics;
        const backup = query.peer.channelId.toString() === '22222';
        const key = backup ? 18 : id;
        return { topics: [{ className: 'ForumTopic', id, closed: Boolean(closed[key]), title: backup ? names[18] : names[id] }] };
      }
      if (query instanceof Api.messages.GetReplies) {
        reads.count++;
        if (query.msgId === 8 && fault.holdLetter) await fault.holdLetter(options?.abortSignal);
        if (fault.readFlood) { const seconds = fault.readFlood; fault.readFlood = 0; throw new FloodWaitError({ capture: seconds, request: query }); }
        const backup = query.peer.channelId.toString() === '22222';
        const all = store[backup ? 18 : query.msgId];
        if (!backup && query.msgId === 9 && all.length >= (fault.hidePublicationReadsAfter ?? 1) &&
            fault.hidePublicationReads > 0) {
          fault.hidePublicationReads--;
          return { className: 'messages.ChannelMessages', count: 0, messages: [] };
        }
        const sorted = [...all].reverse().filter(item => !query.offsetId || item.id < query.offsetId);
        return { className: 'messages.ChannelMessages', count: all.length, offsetIdOffset: all.length - sorted.length, messages: sorted.slice(0, query.limit) };
      }
      const backup = query.peer.channelId.toString() === '22222';
      const topic = backup ? 18 : query.replyTo?.topMsgId ?? query.replyTo?.replyToMsgId;
      if (topic === 27) {
        assert.ok(hosting && query.peer.channelId.toString() === '33333');
        assert.ok(query instanceof Api.messages.SendMedia || query instanceof Api.messages.SendMultiMedia || query instanceof Api.messages.SendMessage);
      }
      const flood = backup ? 'backupSendFlood' : 'sendFlood';
      const items = query instanceof Api.messages.SendMultiMedia ? query.multiMedia : [query];
      const ids = items.map(item => item.randomId.toString());
      attempts.push({ topic, ids });
      if (attempts.length === fault.dropBeforeSendAt) throw new Error('Connection dropped before send');
      const sendError = fault.sendError?.(topic, sends[topic].length, query);
      if (sendError) throw sendError;
      const previous = telegramReceipts.get(topic + ':' + ids.join(','));
      if (previous) return { updates: previous };
      if (!backup && sends[9].length === fault.pauseAfter) {
        fault.pauseAfter = -1;
        throw new FloodWaitError({ capture: 1800, request: query });
      }
      if (fault[flood]) { const seconds = fault[flood]; fault[flood] = 0; throw new FloodWaitError({ capture: seconds, request: query }); }
      const everything = [...old.filter(post => !post.out), ...intake];
      const updates = [];
      const targetAlbum = items.length > 1 ? 777n + BigInt(store[topic].length) : undefined;
      for (const item of items) {
        if (fault.holdSend) await fault.holdSend;
        const external = item.media instanceof Api.InputMediaPhotoExternal;
        const original = external ? { id: 2_147_483_647, className: 'Message',
          media: { className: 'MessageMediaPhoto', photo: { className: 'Photo', id: BigInt(store[topic].length + topic),
            accessHash: 1n, fileReference: Buffer.from([1]) } } } : item.media ?
          everything.find(post => (post.media?.document ?? post.media?.photo)?.id.toString() === item.media.id.id.toString()) :
          everything.find(post => !post.media && post.message === item.message);
        const parent = query.replyTo.replyToMsgId === topic ? null : query.replyTo.replyToMsgId;
        const id = 300 + store[topic].length + (backup ? 5000 : 0);
        store[topic].push({ ...original, id, message: item.message, out: true, peerId: { channelId: BigInt(query.peer.channelId) }, replyTo: { replyToMsgId: parent ?? topic, replyToTopId: query.replyTo.topMsgId },
          groupedId: targetAlbum, entities: fault.entitiesFor ? fault.entitiesFor(item, topic) : item.entities });
        sends[topic].push(original.id);
        updates.push({ className: 'UpdateMessageID', randomId: item.randomId, id });
      }
      telegramReceipts.set(topic + ':' + ids.join(','), updates);
      if (fault.loseReceipt) { fault.loseReceipt = false; throw new Error('Connection dropped after send'); }
      if (fault.omitReceipt) { fault.omitReceipt = false; return { updates: [] }; }
      if (fault.shortReceipt && updates.length === 1) return { className: 'UpdateShortSentMessage', id: updates[0].id };
      return { updates };
    } });
  const transport = telegramClient(config, provider);
  let clock = 1_000_000;
  let boot = 0;
  const start = () => {
    const generation = ++boot;
    return mtprotoControl(config, { read: async () => generation === boot ? 'test' : null },
      (_s, fn, options) => transport(null, fn, options), () => clock);
  };
  let adapter = start();
  const call = async (operation, body) => (await adapter(new Request('https://adapter.example/v1/rebuild' + operation, { method: 'POST',
    headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': config.actor }, body: JSON.stringify(body) }))).json();
  const queue = async () => (await adapter(new Request('https://adapter.example/v1/rebuildqueue', { method: 'GET',
    headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': config.actor } }))).json();
  const forum = async (operation, input) => (await adapter(new Request('https://adapter.example/v1/' + operation, {
    method: 'POST', headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': config.actor },
    body: JSON.stringify(input),
  }))).json();
  const operations = async (query, command) => (await adapter(new Request(
    'https://adapter.example/v1/operations?' + new URLSearchParams(query), {
      method: command ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': config.actor,
        'Content-Type': 'application/json' },
      ...(command && { body: JSON.stringify(command) }),
    }))).json();
  const checkStatus = async (actor = config.actor) => (await adapter(new Request('https://adapter.example/v1/rebuildcheckstatus', {
    headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': actor } }))).json();
  const plan = { sourceTopicId: 1, currentTopicId: 8, replacementTopicId: 9, backupTopicId: 18, beforeId: null, letter: 'K', ids: picked };
  const cancel = async (job, { subject = config.actor, confirm = true } = {}) => (await adapter(new Request(
    'https://adapter.example/v1/rebuildcancel', { method: 'POST',
      headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': subject },
      body: JSON.stringify({ job, confirm }) }))).json();
  return { plan, call, queue, forum, operations, checkStatus, cancel, config, store, sends, reads, fault, names, closed, picked, restart: () => { adapter = start(); }, enableQueue: () => adapter.resumeRebuilds(), advance: ms => { clock += ms; },
    attempts, journal: join(directory, 'letter-rebuild-pilot.jsonl') };
}

async function awaitCheck(world, phase) {
  const until = Date.now() + 6000;
  let response;
  do {
    response = await world.checkStatus();
    if (response.check?.phase === phase) return response;
    await delay(25);
  } while (Date.now() < until);
  assert.fail('Check did not reach phase ' + phase + ': ' + JSON.stringify(response));
}

test('a saved destination check completes without a connected browser and does not authorize the reconstruction', async t => {
  const w = await world(t, { checks: true, current: 2, selected: 2, requests: 2 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  await w.enableQueue();
  assert.equal((await w.checkStatus()).state, 'rebuild_check_idle');
  const started = await w.call('check', { selection: plan });
  assert.equal(started.state, 'rebuild_check');
  assert.equal((await w.checkStatus('other-subject')).state, 'not_allowed');
  // No connected browser or status polling is needed to run the Telegram reads.
  const until = Date.now() + 6000;
  while (w.reads.count === 0 && Date.now() < until) await delay(25);
  assert.ok(w.reads.count > 0);
  const finished = await awaitCheck(w, 'ready');
  assert.equal(finished.check.id, started.check.id);
  assert.deepEqual(w.sends, { 9: [], 18: [] });
  await assert.rejects(stat(w.journal), { code: 'ENOENT' });
  const sealed = await readFile(join(w.journal, '..', 'letter-rebuild-check.sealed'));
  assert.equal(sealed.includes(Buffer.from('replacementTopicId')), false);
  const result = await w.call('check', { selection: plan });
  assert.equal(result.state, 'mirror_preview');
  assert.deepEqual(result.mirror.posts.map(post => post.id), plan.order);
  assert.equal((await w.call('approve', { ...plan, approval: result.mirror.approval, confirm: true })).state, 'mirror_progress');
  assert.equal((await w.checkStatus()).state, 'rebuild_check_idle');
});

test('a reader restart restores a check and honors the saved Telegram cooldown', async t => {
  const w = await world(t, { checks: true, current: 2, selected: 2, requests: 2 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  await w.enableQueue();
  w.fault.readFlood = 30;
  const started = await w.call('check', { selection: plan });
  const waiting = await awaitCheck(w, 'waiting');
  const reads = w.reads.count;
  w.restart();
  await w.enableQueue();
  assert.deepEqual((await w.checkStatus()).check, waiting.check);
  assert.equal(w.reads.count, reads);
  assert.equal((await w.call('check', { selection: plan })).check.id, started.check.id);
  assert.equal((await w.call('check', { selection: { ...plan, order: plan.order.toReversed() } })).state, 'rebuild_check_conflict');
  w.advance(30_001);
  // Start with a fresh process after the saved deadline, without a browser submission.
  w.restart();
  await w.enableQueue();
  const ready = await awaitCheck(w, 'ready');
  const finalReads = w.reads.count;
  w.restart();
  await w.enableQueue();
  assert.deepEqual(await w.checkStatus(), ready);
  assert.equal(w.reads.count, finalReads, 'the saved outcome is available without a new Telegram read');
  assert.deepEqual(w.sends, { 9: [], 18: [] });
  await assert.rejects(stat(w.journal), { code: 'ENOENT' });
});

test('cancelling a live preflight stops the read, persists across restart and protects a fresh run', async t => {
  const w = await world(t, { checks: true, current: 2, selected: 2, requests: 2 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const halted = Promise.withResolvers();
  w.fault.holdLetter = signal => {
    delete w.fault.holdLetter;
    return new Promise((_, reject) => signal.addEventListener('abort', () => {
      halted.resolve();
      reject(signal.reason);
    }, { once: true }));
  };
  await w.enableQueue();
  const started = await w.call('check', { selection: plan });
  assert.equal((await awaitCheck(w, 'checking')).check.run, started.check.run);
  assert.equal((await w.call('checkcancel', { run: 'b'.repeat(64), confirm: true })).state, 'rebuild_check_cancel_conflict');
  const cancel = { run: started.check.run, confirm: true };
  const cancelled = await w.call('checkcancel', cancel);
  assert.equal(cancelled.state, 'rebuild_check_cancelled');
  await halted.promise;
  assert.equal(cancelled.check.phase, 'cancelled');
  assert.deepEqual(await w.call('checkcancel', cancel), cancelled, 'a repeated request is harmless');
  w.restart();
  await w.enableQueue();
  assert.deepEqual((await w.checkStatus()).check, cancelled.check);
  assert.deepEqual(await w.call('check', { selection: plan }), cancelled, 'a stale polling tab cannot restart the cancelled run');
  const next = await w.call('check', { selection: plan, retry: true });
  assert.equal(next.check.id, cancelled.check.id);
  assert.notEqual(next.check.run, cancelled.check.run);
  assert.equal((await w.call('checkcancel', cancel)).state, 'rebuild_check_cancel_conflict');
  assert.equal((await awaitCheck(w, 'ready')).check.run, next.check.run);
  assert.deepEqual(w.sends, { 9: [], 18: [] });
  await assert.rejects(stat(w.journal), { code: 'ENOENT' });
});

test('inventory preempts a restored preflight after FloodWait and reads the forum without changing the saved check', async t => {
  const w = await world(t, { checks: true, current: 2, selected: 2, requests: 2, titles: { 1: 'Requests' } });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  await w.enableQueue();
  w.fault.readFlood = 30;
  await w.call('check', { selection: plan });
  const waiting = await awaitCheck(w, 'waiting');
  const checkPath = join(w.journal, '..', 'letter-rebuild-check.sealed');
  const saved = await readFile(checkPath);
  w.restart();
  await w.enableQueue();
  const reads = w.reads.count;
  const paused = await w.forum('forumtopics', { cursor: null });
  assert.equal(paused.state, 'rate_limited');
  assert.equal(paused.retryAfter, 30);
  assert.equal(w.reads.count, reads);
  w.advance(30_001);

  const started = Promise.withResolvers();
  w.fault.holdLetter = signal => {
    delete w.fault.holdLetter;
    started.resolve();
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  w.restart();
  await w.enableQueue();
  // Startup can defer its first check while the reconstruction journal is being restored.
  const deadline = setTimeout(() => started.reject(new Error('Restored check never entered Telegram.')), 6000);
  try {
    await started.promise;
    assert.equal((await w.checkStatus()).check.phase, 'checking');
    const topics = await w.forum('forumtopics', { cursor: null });
    assert.equal(topics.state, 'forum_topics');
    assert.ok(topics.forum.topics.some(topic => topic.title === 'Requests'));
    const page = await w.forum('forumpage', { topicId: 1, cursor: null });
    assert.equal(page.state, 'forum_page');
    assert.deepEqual(page.forum.posts.map(post => post.id), w.picked.toReversed());
    assert.deepEqual(await readFile(checkPath), saved);
    assert.equal((await w.checkStatus()).check.id, waiting.check.id);
    assert.deepEqual(w.sends, { 9: [], 18: [] });
    await assert.rejects(stat(w.journal), { code: 'ENOENT' });
  } finally {
    clearTimeout(deadline);
    w.advance(4001);
  }
  assert.equal((await awaitCheck(w, 'ready')).check.id, waiting.check.id);
});

test('inventory reads beside a slow background send instead of waiting for the whole batch', async t => {
  const w = await world(t, { checks: true, current: 2, selected: 2, requests: 2, titles: { 1: 'Requests' } });
  await w.enableQueue();
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  let release;
  w.fault.holdSend = new Promise(resolve => { release = resolve; });
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).queued, true);
  const until = Date.now() + 8000;
  while (w.attempts.length === 0 && Date.now() < until) await delay(25);
  assert.equal(w.attempts.length, 1, 'the background batch is inside a Telegram send');
  // The read-only inventory proceeds; anything else still waits for the lane.
  const started = Date.now();
  const topics = await w.forum('forumtopics', { cursor: null });
  assert.equal(topics.state, 'forum_topics');
  const page = await w.forum('forumpage', { topicId: 1, cursor: null });
  assert.equal(page.state, 'forum_page');
  assert.deepEqual(page.forum.posts.map(post => post.id), w.picked.toReversed());
  const { operation: inventory } = await w.operations({}, {
    action: 'start', key: randomUUID(), origin: 'primary', topicId: 1,
  });
  assert.equal(inventory.state, 'queued');
  let observed;
  do {
    await delay(25);
    ({ operation: observed } = await w.operations({ id: inventory.id }));
  } while (observed.state !== 'completed' && Date.now() - started < 2500);
  assert.equal(observed.state, 'completed');
  assert.equal(observed.processed, w.picked.length);
  assert.ok(Date.now() - started < 2500, 'no read waited for the send');
  assert.equal((await w.call('preview', plan)).state, 'busy');
  assert.equal(w.attempts.length, 1, 'the inventory caused no extra send');
  release();
  delete w.fault.holdSend;
  w.advance(4001);
  const done = Date.now() + 12_000;
  let status;
  do { await delay(100); status = await w.call('status', plan); } while (status.state !== 'mirror_done' && Date.now() < done);
  assert.equal(status.state, 'mirror_done');
  assert.deepEqual(w.sends[9], plan.order, 'each publication was sent once');
  assert.deepEqual(w.sends[18], plan.order);
});

test('inventory owns the first turn after a shared read cooldown', async t => {
  const w = await world(t, { checks: true, current: 2, selected: 2, requests: 2, titles: { 1: 'Requests' } });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  w.fault.readFlood = 1;
  await w.enableQueue();
  await w.call('check', { selection: plan });
  const waiting = await awaitCheck(w, 'waiting');
  const reads = w.reads.count;
  assert.equal((await w.forum('forumtopics', { cursor: null })).retryAfter, 1);
  w.advance(1001);
  // Allow the background timer to run before the browser sends its next request across the network.
  await delay(1100);
  assert.equal(w.reads.count, reads);
  assert.equal((await w.forum('forumtopics', { cursor: null })).state, 'forum_topics');
  assert.equal((await w.forum('forumpage', { topicId: 1, cursor: null })).state, 'forum_page');
  w.advance(4001);
  assert.equal((await awaitCheck(w, 'ready')).check.id, waiting.check.id);
});

test('the completed dual reconstruction automatically copies to its hosting topic through Telegram references', async t => {
  const w = await world(t, { current: 2, selected: 2, requests: 2, hosting: true });
  await w.enableQueue();
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview');
  assert.deepEqual(w.sends[27], []);
  const approved = await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  assert.equal(approved.queued, true);
  const until = Date.now() + 12_000;
  while (w.sends[27].length < plan.order.length && Date.now() < until) await delay(100);
  assert.deepEqual(w.sends[9], plan.order);
  assert.deepEqual(w.sends[18], plan.order);
  assert.deepEqual(w.sends[27], plan.order);
  assert.equal(w.names[27], 'Letter K');
  assert.equal((await w.call('status', plan)).state, 'mirror_done');
});

test('hosting resumes across internal batches and reconciles a publication sent before its receipt', async t => {
  const { config } = await world(t, { hosting: true });
  const source = Array.from({ length: 121 }, (_, index) => ({
    id: 300 + index, parent: null, album: null, message: { entities: [] },
    contents: { kind: 'document', mediaId: String(1 + index), text: '', entities: [] },
  }));
  const target = [{ ...source[0], id: 700 }];
  const units = source.map(post => [post.id + 1000]);
  const verified = { scope: 'fixture', evidence: 'fixture', hosting: hostingApproval(config), at: 1, units, total: units.length,
    selection: { letter: 'K', replacementTopicId: 9, backupTopicId: 18 },
    copies: units.map(([id]) => ({ sourceId: id, destinationId: id + 2000 })),
    localCopies: source.map(post => ({ sourceId: post.id + 1000, destinationId: post.id })), validated: units.length * 2 };
  let loseReceipt = true;
  let rateLimited = false;
  let calls = 0;
  let clock = 8000;
  const client = { hostingMirror: async () => ({
    destinationTopic: 27, readSource: async () => source, readDestination: async () => target,
    copy: async unit => {
      if (!rateLimited && target.length === 2) {
        rateLimited = true;
        throw Object.assign(new Error('Send throttled'), { errorMessage: 'FLOOD_WAIT_15' });
      }
      calls++;
      const id = 700 + target.length;
      target.push({ ...unit[0], id });
      if (loseReceipt) {
        loseReceipt = false;
        throw new Error('Connection dropped after publication');
      }
      return [id];
    },
  }) };
  let worker = cloudRebuildQueue(config, () => clock);
  assert.equal(await worker.release({ ...verified, hosting: undefined }), false);
  assert.equal(await worker.release({ ...verified, validated: verified.validated - 1 }), false);
  assert.equal(await worker.next(), undefined);
  assert.equal(await worker.release(verified), true);
  await assert.rejects(worker.run(await worker.next(), client), /Connection dropped/);
  worker = cloudRebuildQueue(config, () => clock);
  await assert.rejects(worker.run(await worker.next(), client), /Send throttled/);
  assert.equal((await worker.next()).retryAt, 23_000);
  worker = cloudRebuildQueue(config, () => clock);
  assert.equal((await worker.run(await worker.next(), client)).state, 'pending');
  assert.equal(calls, 1);
  clock = 23_000;
  let result;
  let iterations = 0;
  while (await worker.next()) {
    assert.ok(++iterations < 20);
    result = await worker.run(await worker.next(), client);
  }
  assert.equal(result.state, 'done');
  assert.equal(calls, 120);
  assert.deepEqual(target.map(post => post.contents.mediaId), source.map(post => post.contents.mediaId));
  // A separate approved rebuild of the same media must reuse the verified copies in the letter.
  assert.equal(await worker.release({ ...verified, at: 2 }), true);
  while (await worker.next()) {
    assert.ok(++iterations < 35);
    result = await worker.run(await worker.next(), client);
  }
  assert.equal(result.state, 'done');
  assert.equal(calls, 120);
});

test('case K, 243 publications: one approval and one run complete both destinations in order with zero duplicates', async t => {
  const w = await world(t);
  const later = w.store[8].slice(103).reverse().map(post => post.id);
  const earlier = w.store[8].slice(0, 103).map(post => post.id);
  const plan = { ...w.plan, order: [...later, ...w.picked, ...earlier] };
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  assert.equal(preview.mirror.total, 243);
  assert.match(preview.mirror.destination, /Fixture backup \/ Letter K$/);
  assert.match(preview.mirror.localDestination, /Fixture titular \/ Letter K \[NEW\]$/);
  assert.deepEqual(w.store[9], []);
  assert.deepEqual(w.store[18], []);
  const approval = await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  assert.equal(approval.state, 'mirror_progress');
  assert.equal(approval.mirror.total, 243);
  const sequence = preview.mirror.posts.map(post => post.id);
  assert.deepEqual(sequence, plan.order);
  let result;
  let steps = 0;
  let restarted = false;
  do {
    result = await w.call('next', plan);
    steps++;
    // The tab can close at any point: a fresh adapter process continues from the durable journal.
    if (steps === 12 && !restarted) { restarted = true; w.restart(); }
  } while (result.state === 'mirror_progress' && steps < 1200);
  assert.equal(result.state, 'mirror_done', JSON.stringify(result));
  assert.ok(restarted && steps < 70 && w.reads.count < 1800, JSON.stringify({ restarted, steps, reads: w.reads.count }));
  assert.deepEqual(w.sends[9], sequence);
  assert.deepEqual(w.sends[18], sequence);
  assert.equal(new Set(w.sends[9]).size, 243);
  assert.equal(w.store[9].length, 243);
  assert.equal(w.store[18].length, 243);
  assert.deepEqual(result.mirror.localCopies.map(copy => copy.sourceId), sequence);
  assert.deepEqual(result.mirror.copies.map(copy => copy.sourceId), sequence);
  assert.equal((await w.call('status', plan)).state, 'mirror_done');
  assert.equal((await w.call('next', plan)).state, 'mirror_done');
  assert.equal(w.sends[9].length + w.sends[18].length, 486);
  const { size } = await stat(w.journal);
  assert.ok(size * 1.5 < rebuildJournalLimit, size + ' bytes against ' + rebuildJournalLimit);
  console.log('# measured: ' + steps + ' next calls, ' + w.reads.count + ' topic reads (' + (w.reads.count / steps).toFixed(1) + ' per call), journal ' + size + ' bytes');
});

test('resumes a 721-publication reconstruction past the old limit and verifies both destinations', async t => {
  const w = await world(t, { current: 720, selected: 0, requests: 0 });
  const order = w.store[8].map(post => post.id);
  const text = 'Kestrel [1 GiB]';
  const plan = { ...w.plan, order, publications: [{ id: order[0], kind: 'insert', text, bold: 'Kestrel'.length,
    url: 'https://cdn.myanimelist.net/images/anime/1/2.jpg' }] };
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  assert.equal(preview.mirror.total, 721);
  let result = await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  let restarted = false;
  for (let step = 0; result.state === 'mirror_progress' && step < 200; step++) {
    if (!restarted && result.mirror.localCopies.length > 480) {
      w.restart();
      const restored = await w.call('status', plan);
      assert.equal(restored.state, 'mirror_progress', JSON.stringify(restored.issue));
      assert.equal(restored.mirror.localCopies.length, result.mirror.localCopies.length);
      restarted = true;
    }
    result = await w.call('next', plan);
  }
  assert.ok(restarted);
  assert.equal(result.state, 'mirror_done', JSON.stringify(result.issue));
  const sequence = preview.mirror.posts.map(post => post.id);
  for (const topic of [9, 18]) {
    assert.deepEqual(w.sends[topic], sequence);
    assert.equal(w.store[topic][0].message, text);
  }
});

test('the preview verifies both destinations without writing and reports each blocker on its own side', async t => {
  const w = await world(t, { current: 20, selected: 3, requests: 20 });
  const ok = await w.call('preview', w.plan);
  assert.equal(ok.state, 'mirror_preview');
  w.store[18].push({ id: 9000 });
  assert.deepEqual((await w.call('preview', w.plan)).issue, { side: 'destination', code: 'destination_not_empty' });
  w.store[18].pop();
  w.store[9].push({ id: 9001 });
  assert.deepEqual((await w.call('preview', w.plan)).issue, { side: 'local', code: 'destination_not_empty' });
  w.store[9].pop();
  w.closed[18] = true;
  assert.deepEqual((await w.call('preview', w.plan)).issue, { side: 'destination', code: 'topic_closed' });
  w.closed[18] = false;
  w.closed[9] = true;
  assert.deepEqual((await w.call('preview', w.plan)).issue, { side: 'local', code: 'topic_closed' });
  w.closed[9] = false;
  w.names[18] = 'Letter T';
  assert.deepEqual((await w.call('preview', w.plan)).issue, { side: 'destination', code: 'topic_name' });
  w.names[18] = 'Letter K [NEW]';
  assert.deepEqual((await w.call('preview', w.plan)).issue, { side: 'destination', code: 'topic_name' });
  w.names[18] = 'Letter K';
  w.fault.accessRevoked = true;
  assert.deepEqual((await w.call('preview', w.plan)).issue, { side: 'destination', code: 'group_unavailable' });
  assert.deepEqual(w.sends, { 9: [], 18: [] });
});

test('a missing backup configuration is its own state and never starts a titular-only copy', async t => {
  const w = await world(t, { current: 5, selected: 2, requests: 10, backupConfigured: false });
  for (const operation of ['preview', 'approve', 'next', 'status']) {
    const result = await w.call(operation, operation === 'approve' ? { ...w.plan, confirm: true, approval: 'a'.repeat(43) } : w.plan);
    assert.deepEqual([result.state, result.issue], ['mirror_ineligible', { side: 'destination', code: 'backup_unconfigured' }], operation);
  }
  assert.deepEqual(w.sends, { 9: [], 18: [] });
});

test('requests without a backup keep the previous single-destination behavior', async t => {
  const w = await world(t, { current: 5, selected: 2, requests: 10 });
  const { backupTopicId, ...legacy } = w.plan;
  const preview = await w.call('preview', legacy);
  assert.equal(preview.state, 'mirror_preview');
  assert.equal(preview.mirror.localDestination, undefined);
  assert.match(preview.mirror.destination, /Letter K \[NEW\]$/);
});

test('reorders a populated letter with no Requests selection or backup and preserves captions', async t => {
  const w = await world(t, { current: 3, selected: 0, requests: 8, backupConfigured: false,
    titles: { 8: 'Letter X', 9: 'Letter X [NEW]' } });
  const { backupTopicId, ...base } = w.plan;
  const order = [1002, 1000, 1001];
  const plan = { ...base, letter: 'X', order };
  const result = await runToEnd(w, plan, { restartAt: 1 });
  assert.equal(result.state, 'mirror_done', JSON.stringify(result));
  assert.deepEqual(w.sends, { 9: order, 18: [] });
  assert.deepEqual(w.store[9].map(post => post.message), order.map(id => 'Caption ' + id));
  assert.equal(w.store[8].length, 3);
  assert.equal(w.store[1].length, 8);
});

test('a backup that fails after the titular copy finished keeps the titular receipts and resumes only the backup', async t => {
  const w = await world(t, { current: 12, selected: 4, requests: 20 });
  const preview = await w.call('preview', w.plan);
  await w.call('approve', { ...w.plan, confirm: true, approval: preview.mirror.approval });
  const total = preview.mirror.mirror?.total ?? preview.mirror.total;
  // Titular first: 2 calls per publication (send, verify).
  for (let i = 0; i < 2 * total; i++) assert.equal((await w.call('next', w.plan)).state, 'mirror_progress');
  assert.equal(w.store[9].length, total);
  assert.equal(w.store[18].length, 0);
  w.fault.backupSendFlood = 90;
  const paused = await w.call('next', w.plan);
  assert.equal(paused.state, 'rate_limited');
  const status = await w.call('status', w.plan);
  assert.equal(status.state, 'rate_limited');
  w.advance(91_000);
  w.restart();
  let result;
  let guard = 0;
  do { result = await w.call('next', w.plan); } while (result.state === 'mirror_progress' && ++guard < 200);
  assert.equal(result.state, 'mirror_done');
  assert.equal(w.store[9].length, total);
  assert.equal(w.store[18].length, total);
  assert.equal(new Set(w.sends[18]).size, total);
  assert.equal(result.mirror.localCopies.length, total);
});

test('an album at a unit boundary stays whole in both destinations', async t => {
  const w = await world(t, { current: 130, selected: 3, requests: 20, withAlbum: true });
  const preview = await w.call('preview', { ...w.plan, beforeId: null });
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  const bad = await w.call('preview', { ...w.plan, beforeId: 1101 });
  assert.deepEqual(bad.issue, { side: 'source', code: 'insertion_splits_album', postId: 1101 });
});

test('copies an intake cover before an existing file and rejects a reply that would invert that order', async t => {
  const w = await world(t, { current: 1, selected: 1, requests: 1 });
  const coverId = 2001;
  w.store[1].push({ ...doc(coverId, 'unused', 1), message: 'Kestrel [1 GB]',
    media: { className: 'MessageMediaPhoto', photo: { className: 'Photo', id: 42n, accessHash: 34n, fileReference: Buffer.from([1]) } } });
  const plan = { ...w.plan, ids: [coverId], order: [coverId, 1000], coverIds: [coverId] };
  const post = await w.call('preview', plan);
  assert.equal(post.state, 'mirror_preview', JSON.stringify(post.issue));
  assert.equal((await w.call('approve', { ...plan, approval: post.mirror.approval, confirm: true })).state, 'mirror_progress');
  let completed;
  for (let attempt = 0; attempt < 8 && completed?.state !== 'mirror_done'; attempt++) completed = await w.call('next', plan);
  assert.equal(completed.state, 'mirror_done', JSON.stringify(completed.issue));
  assert.deepEqual(w.sends, { 9: [coverId, 1000], 18: [coverId, 1000] });

  const blocked = await world(t, { current: 2, selected: 1, requests: 1 });
  Object.assign(blocked.store[8][1], { replyTo: { replyToTopId: 8, replyToMsgId: 1000 } });
  const result = await blocked.call('preview', { ...blocked.plan, ids: [], order: [1001, 1000], coverIds: [1001] });
  assert.deepEqual(result.issue, { side: 'source', code: 'cover_order', postId: 1001, detail: 'reply',
    relatedPostId: 1001, movedPostId: 1000, sourceTopicId: 8 });
  assert.deepEqual(blocked.sends, { 9: [], 18: [] });
});

test('names the post and the reply that pull an earlier message in front of a later cover', async t => {
  // 1002 replies to 1000. The plan puts 1002 first, then the cover 1001, then 1000, so 1000 must move ahead of the cover.
  const w = await world(t, { current: 3, selected: 1, requests: 1 });
  Object.assign(w.store[8][2], { replyTo: { replyToTopId: 8, replyToMsgId: 1000 } });
  const result = await w.call('preview', { ...w.plan, ids: [], order: [1002, 1001, 1000], coverIds: [1001] });
  assert.deepEqual(result.issue, { side: 'source', code: 'cover_order', postId: 1001, detail: 'reply',
    relatedPostId: 1002, movedPostId: 1000, sourceTopicId: 8 });
  assert.deepEqual(w.sends, { 9: [], 18: [] });
});

test('names the direct reply when a chain pulls its parent across a cover', async t => {
  const w = await world(t, { current: 4, selected: 1, requests: 1 });
  w.store[8][2].replyTo = { replyToTopId: 8, replyToMsgId: 1000 };
  w.store[8][3].replyTo = { replyToTopId: 8, replyToMsgId: 1002 };
  const result = await w.call('preview', { ...w.plan, ids: [], order: [1003, 1001, 1000, 1002], coverIds: [1001] });
  assert.deepEqual(result.issue, { side: 'source', code: 'cover_order', postId: 1001, detail: 'reply',
    relatedPostId: 1002, movedPostId: 1000, sourceTopicId: 8 });
  assert.deepEqual(w.sends, { 9: [], 18: [] });
});

test('identifies the cover itself when a reply pulls the cover ahead of its planned position', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 1 });
  w.store[8][2].replyTo = { replyToTopId: 8, replyToMsgId: 1000 };
  const result = await w.call('preview', { ...w.plan, ids: [], order: [1002, 1001, 1000], coverIds: [1000] });
  assert.deepEqual(result.issue, { side: 'source', code: 'cover_order', postId: 1000, detail: 'reply',
    relatedPostId: 1002, movedPostId: 1000, sourceTopicId: 8 });
});

test('keeps the planned cover position when a file from an earlier work replies to it', async t => {
  const w = await world(t, { current: 4, selected: 0, requests: 0 });
  const [cover, file, otherCover, sameWorkReply] = w.store[8];
  file.replyTo = { replyToTopId: 8, replyToMsgId: cover.id };
  sameWorkReply.replyTo = { replyToTopId: 8, replyToMsgId: cover.id };
  const order = [otherCover.id, file.id, cover.id, sameWorkReply.id];
  const plan = { ...w.plan, order, coverIds: [otherCover.id, cover.id], blockIds: [otherCover.id, cover.id] };
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  assert.deepEqual(preview.mirror.posts.filter(post => post.detachedReplyTo).map(({ id, detachedReplyTo }) => [id, detachedReplyTo]),
    [[file.id, cover.id]]);
  assert.deepEqual(w.sends, { 9: [], 18: [] });

  const completed = await runToEnd(w, plan, { restartAt: 1 });
  assert.equal(completed.state, 'mirror_done', JSON.stringify(completed.issue));
  assert.deepEqual(w.sends, { 9: order, 18: order });
  for (const topic of [9, 18]) {
    assert.equal(w.store[topic][1].replyTo.replyToMsgId, topic);
    assert.equal(w.store[topic][3].replyTo.replyToMsgId, w.store[topic][2].id);
  }
  assert.equal(file.replyTo.replyToMsgId, cover.id);
});

test('names the member that pulls an album across a cover', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 1 });
  w.store[8][0].groupedId = w.store[8][2].groupedId = 77n;
  const result = await w.call('preview', { ...w.plan, ids: [], order: [1000, 1001, 1002], coverIds: [1001] });
  assert.deepEqual(result.issue, { side: 'source', code: 'cover_order', postId: 1001, detail: 'album',
    relatedPostId: 1000, movedPostId: 1002, sourceTopicId: 8 });
});

test('does not report a cover conflict when each reply already follows its parent', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 1 });
  Object.assign(w.store[8][2], { replyTo: { replyToTopId: 8, replyToMsgId: 1000 } });
  const result = await w.call('preview', { ...w.plan, ids: [], order: [1000, 1001, 1002], coverIds: [1001] });
  assert.equal(result.state, 'mirror_preview', JSON.stringify(result.issue));
});

test('keeps work blocks distinct, preserves the fansub spoiler, and leaves foreign posts in the origin', async t => {
  const w = await world(t, { current: 7, selected: 1, requests: 1 });
  for (const index of [1, 2, 4, 5, 6]) w.store[8][index].groupedId = 44n;
  const spoiler = new Api.MessageEntitySpoiler({ offset: 0, length: 6 });
  Object.assign(w.store[8][3], { media: undefined, message: 'Fansub [2 GB]', entities: [spoiler] });
  const order = [1000, 1002, 1001, 1003, 1005, 1004];
  const plan = { ...w.plan, ids: [], order, coverIds: [1000], blockIds: [1000, 1003], excludeIds: [1006] };
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  assert.equal((await w.call('approve', { ...plan, approval: preview.mirror.approval, confirm: true })).state, 'mirror_progress');
  let done;
  for (let attempt = 0; attempt < 18 && done?.state !== 'mirror_done'; attempt++) done = await w.call('next', plan);
  assert.equal(done.state, 'mirror_done', JSON.stringify(done.issue));
  assert.deepEqual(w.sends, { 9: order, 18: order });
  assert.ok(w.store[8].some(post => post.id === 1006));
  for (const topic of [9, 18]) {
    const [, first, second, heading, third, fourth] = w.store[topic];
    assert.deepEqual(heading.entities, [spoiler]);
    assert.equal(first.groupedId, second.groupedId);
    assert.equal(third.groupedId, fourth.groupedId);
    assert.notEqual(first.groupedId, third.groupedId);
  }
});

test('publishes a missing MAL cover and corrected file caption to both destinations without editing the source', async t => {
  const w = await world(t, { current: 1, selected: 1, requests: 1 });
  const original = w.store[8][0];
  const caption = original.message;
  const title = 'Tsuki ga Kirei';
  const text = title + ' [2,5 GiB]\n\nFicha técnica\nhttps://myanimelist.net/anime/34822';
  const name = 'Tsuki ga Kirei - 01.mkv';
  const plan = { ...w.plan, ids: [], order: [1000], publications: [
    { id: 1000, kind: 'insert', text, bold: title.length, url: 'https://cdn.myanimelist.net/images/anime/9/3.jpg' },
    { id: 1000, kind: 'name', text: name },
  ] };
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  assert.deepEqual(preview.mirror.posts.map(post => post.kind), ['photo', 'document']);
  const approved = await w.call('approve', { ...plan, approval: preview.mirror.approval, confirm: true });
  assert.equal(approved.state, 'mirror_progress');
  w.restart();
  let done;
  for (let attempt = 0; attempt < 10 && done?.state !== 'mirror_done'; attempt++) done = await w.call('next', plan);
  assert.equal(done.state, 'mirror_done', JSON.stringify(done.issue));
  assert.equal(original.message, caption);
  for (const topic of [9, 18]) {
    assert.equal(w.store[topic][0].message, text);
    assert.equal(w.store[topic][0].entities[0].length, title.length);
    assert.equal(w.store[topic][1].message, name + '\n' + caption);
  }
});


test('one authorization starts the server queue, verifies a partial batch after a wait and resumes after restart', async t => {
  const w = await world(t, { current: 8, selected: 1, requests: 20 });
  await w.enableQueue();
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  w.fault.pauseAfter = 3;
  const approval = await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  assert.equal(approval.queued, true);
  const waitFor = async expected => {
    for (let i = 0; i < 100; i++) {
      const result = await w.call('status', plan);
      if (result.state === expected) return result;
      await delay(60);
    }
    assert.fail('The queued rebuild never reported ' + expected);
  };
  const wait = await waitFor('rate_limited');
  assert.equal(wait.retryAfter, 1800);
  const { io, job, ...paused } = (await w.queue()).activity;
  assert.deepEqual(paused, { phase: 'waiting', letter: 'K', total: 9, local: 0, backup: 0, retryAt: wait.retryAt });
  assert.match(job, /^[a-f0-9]{64}$/);
  assert.equal(io.write, 4, 'write calls include the request rejected by Telegram');
  assert.deepEqual(w.sends[9], plan.order.slice(0, 3));
  assert.deepEqual(w.sends[18], []);
  w.restart();
  await w.enableQueue();
  assert.equal((await w.call('status', plan)).state, 'rate_limited');
  w.advance(1_801_000);
  const done = await waitFor('mirror_done');
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
  assert.equal(done.mirror.localCopies.length, plan.order.length);
  assert.equal(done.mirror.copies.length, plan.order.length);
});

test('a lost send receipt is reconciled against matching outgoing history without sending a duplicate', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 20 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  w.fault.loseReceipt = true;
  assert.equal((await w.call('next', plan)).state, 'unavailable');
  w.restart();
  assert.equal((await w.call('status', plan)).state, 'mirror_recovery');
  assert.equal((await w.call('next', plan)).state, 'mirror_progress');
  assert.equal((await w.call('next', plan)).state, 'mirror_done');
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
});

test('a rejected backup cover names its source anchor, survives a restart, and resumes with the same IDs', async t => {
  const w = await world(t, { current: 3, selected: 0, requests: 0 });
  const sourceOrder = w.store[8].map(post => post.id);
  const anchor = sourceOrder[1];
  const plan = { ...w.plan, order: sourceOrder, publications: [
    { id: anchor, kind: 'insert', text: 'Kestrel Archive [1 GiB]', bold: 15, url: 'https://cdn.myanimelist.net/images/anime/9/3.jpg' },
  ] };
  const waitFor = async phase => {
    for (let i = 0; i < 120; i++) {
      const { activity } = await w.queue();
      if (activity?.phase === phase) return activity;
      await delay(30);
    }
    assert.fail('The queue did not reach ' + phase);
  };
  await w.enableQueue();
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview');
  const order = preview.mirror.posts.map(post => post.id);
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).queued, true);
  w.fault.sendError = (topic, sent, query) => topic === 18 && sent === 1 &&
    RPCMessageToError({ errorCode: 400, errorMessage: 'WEBPAGE_CURL_FAILED' }, query);
  const stopped = await waitFor('stopped');
  assert.equal(stopped.local, order.length);
  assert.equal(stopped.canResume, true);
  assert.deepEqual(stopped.issue, { side: 'destination', code: 'telegram_rejected', postId: anchor,
    telegramCode: 'WEBPAGE_CURL_FAILED', detail: 'inserted_cover' });
  assert.deepEqual(w.sends, { 9: order, 18: order.slice(0, 1) });
  const rejected = w.attempts.at(-1);
  w.restart();
  // The live reader can still report in-memory RPC counters while its last batch unwinds.
  const { io, estimate, ...checkpoint } = stopped;
  assert.deepEqual((await w.queue()).activity, checkpoint);
  w.fault.sendError = undefined;
  assert.equal((await w.call('resume', { job: stopped.job, confirm: true })).state, 'rebuild_resume_requested');
  const done = await waitFor('done');
  assert.deepEqual(w.attempts[order.length + 2], rejected);
  assert.deepEqual([done.local, done.backup], [order.length, order.length]);
  assert.deepEqual(w.sends, { 9: order, 18: order });
});

test('the queue outlasts repeated network failures and reuses the saved intent without a browser', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await world(t, { current: 3, selected: 0, requests: 0 });
  const order = w.store[8].map(post => post.id);
  const plan = { ...w.plan, order };
  await w.enableQueue();
  const preview = await w.call('preview', plan);
  w.fault.sendError = () => new Error('Connection dropped before send');
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).queued, true);
  async function tick(ms) {
    t.mock.timers.tick(ms);
    while ((await w.call('status', plan)).state === 'busy') await nextTurn();
  }
  for (const wait of [1000, 2000, 4000, 8000, 16000, 32000]) await tick(wait);
  const { activity } = await w.queue();
  assert.equal(activity.phase, 'running');
  assert.deepEqual(w.sends, { 9: [], 18: [] });
  assert.equal(w.attempts.length, 6);
  assert.deepEqual(w.attempts, Array(6).fill(w.attempts[0]));
  w.restart();
  await w.enableQueue();
  assert.equal((await w.queue()).activity.job, activity.job);
  w.fault.sendError = undefined;
  await tick(1000);
  await tick(1000);
  assert.equal((await w.queue()).activity.phase, 'done');
  assert.deepEqual(w.attempts[6], w.attempts[0]);
  assert.deepEqual(w.sends, { 9: order, 18: order });
});

test('after restarting, the queue rechecks a saved URL-only block and resumes both topics', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await world(t, { current: 3, selected: 0, requests: 0 });
  const [first] = w.store[8];
  const url = 'https://fixture.example/archive?version=1';
  first.message = 'Arquivo: ' + url;
  const order = w.store[8].map(post => post.id);
  const plan = { ...w.plan, order };
  await w.enableQueue();
  const preview = await w.call('preview', plan);
  w.fault.pauseAfter = 2;
  const approval = await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  assert.equal(approval.queued, true);
  async function tick(ms) {
    t.mock.timers.tick(ms);
    while ((await w.call('status', plan)).state === 'busy') await nextTurn();
  }
  await tick(1000);
  assert.deepEqual(w.sends, { 9: order.slice(0, 2), 18: [] });
  const { activity } = await w.queue();
  assert.equal(activity.phase, 'waiting');
  const extraUrl = new Api.MessageEntityUrl({ offset: first.message.indexOf(url), length: url.length });
  const [copied] = w.store[9];
  copied.entities = [extraUrl];
  await appendFile(w.journal, JSON.stringify({ type: 'blocked', step: 2, issue: {
    side: 'local', code: 'destination_changed', detail: 'different_post', postId: copied.id,
    fields: ['format'], formatKinds: ['Url'], formatExtra: 1, formatMissing: 0,
  } }) + '\n');
  w.restart();
  w.advance(1_801_000);
  assert.equal((await w.queue()).activity.phase, 'stopped');
  await w.enableQueue();
  await tick(1000);
  await tick(1000);
  const done = (await w.queue()).activity;
  assert.deepEqual([done.phase, done.local, done.backup], ['done', 3, 3]);
  assert.deepEqual(w.sends, { 9: order, 18: order });
  assert.deepEqual(w.attempts[2], w.attempts[3]);
});

test('rechecks a stopped queue and resumes only after the saved source and both destinations match', async t => {
  const w = await world(t, { current: 75, selected: 0, requests: 0 });
  await w.enableQueue();
  const plan = { ...w.plan, order: w.store[8].map(post => post.id) };
  const preview = await w.call('preview', plan);
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).queued, true);
  const waitFor = async predicate => {
    for (let i = 0; i < 160; i++) {
      const { activity } = await w.queue();
      if (activity && predicate(activity)) return activity;
      await delay(30);
    }
    assert.fail('The queue did not reach the expected state');
  };
  await waitFor(activity => activity.local === 36);
  w.fault.hidePublicationReads = 1;
  w.fault.hidePublicationReadsAfter = 72;
  const stopped = await waitFor(activity => activity.phase === 'stopped');
  assert.equal(stopped.local, 36);
  assert.equal(stopped.canResume, true);
  assert.deepEqual(stopped.issue, { side: 'local', code: 'destination_changed', detail: 'different_ids',
    missingCount: 72, postId: w.store[9][0].id });
  assert.equal(w.sends[9].length, 72, 'the last batch has receipts but is not verified yet');
  w.restart();
  const { job } = stopped;
  // Older readers stopped at this same boundary without recording the cause.
  const events = (await readFile(w.journal, 'utf8')).trimEnd().split('\n');
  const { issue, ...olderStop } = JSON.parse(events.at(-1));
  assert.equal(olderStop.type, 'blocked');
  events[events.length - 1] = JSON.stringify(olderStop);
  await writeFile(w.journal, events.join('\n') + '\n');
  assert.equal((await w.queue()).activity.issue, undefined);
  assert.equal((await w.call('resume', { job: '0'.repeat(64), confirm: true })).state, 'rebuild_resume_conflict');
  assert.equal((await w.call('resume', { job, confirm: false })).state, 'invalid_request');
  const first = w.store[8][0];
  const originalCaption = first.message;
  first.message += ' changed';
  assert.deepEqual(await w.call('resume', { job, confirm: true }), { state: 'rebuild_resume_conflict',
    issue: { side: 'source', code: 'selection_changed' } });
  first.message = originalCaption;
  const removed = w.store[9].pop();
  assert.deepEqual(await w.call('resume', { job, confirm: true }), { state: 'rebuild_resume_conflict',
    issue: { side: 'local', code: 'destination_changed', detail: 'different_ids', missingCount: 1, postId: removed.id } });
  assert.equal(w.sends[9].length, 72);
  w.store[9].push(removed);
  const imported = { ...removed, id: 900 };
  w.store[9].push(imported);
  assert.deepEqual(await w.call('resume', { job, confirm: true }), { state: 'rebuild_resume_conflict',
    issue: { side: 'local', code: 'destination_changed', detail: 'different_ids', unexpectedCount: 1, postId: imported.id } });
  assert.equal(w.sends[9].length, 72);
  w.store[9].pop();
  const savedCaption = removed.message;
  removed.message += ' edited';
  assert.deepEqual(await w.call('resume', { job, confirm: true }), { state: 'rebuild_resume_conflict',
    issue: { side: 'local', code: 'destination_changed', detail: 'different_post', postId: removed.id,
      fields: ['text'], textAt: savedCaption.length, textDelta: 7, textFrom: 'end', textTo: 'space' } });
  removed.message = savedCaption;
  assert.equal((await w.call('resume', { job, confirm: true })).state, 'rebuild_resume_requested');
  assert.equal((await w.call('resume', { job, confirm: true })).state, 'rebuild_resume_conflict');
  await waitFor(activity => activity.local === 75);
  await waitFor(activity => activity.backup >= 24);
  w.restart();
  await w.enableQueue();
  const done = await waitFor(activity => activity.phase === 'done');
  assert.deepEqual([done.local, done.backup], [75, 75]);
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
});

test('resumes an existing album copy with Telegram hashtag and phone entities in the corrected release names', async t => {
  const w = await world(t, { current: 2, selected: 0, requests: 0 });
  const order = w.store[8].map(post => post.id);
  for (const post of w.store[8]) post.groupedId = 55n;
  w.store[8][0].entities = [new Api.MessageEntityBold({ offset: 0, length: 7 })];
  const number = '+1\u00a0(202)\u00a0555-0100';
  const names = order.map((id, index) => ({ id, kind: 'name', text: '[#AnimeNSK]_Fixture_-_0' + (index + 1) + '_' + number }));
  const phone = new Api.MessageEntityPhone({ offset: names[0].text.indexOf(number), length: number.length });
  const plan = { ...w.plan, order, publications: names };
  const hashtag = new Api.MessageEntityHashtag({ offset: 1, length: '#AnimeNSK'.length });
  let changedBold = true;
  w.fault.entitiesFor = (item, topic) => {
    const received = [hashtag, ...item.entities];
    if (changedBold && topic === 9 && item.entities.length) {
      received[1] = new Api.MessageEntityBold({ offset: item.entities[0].offset, length: 3 });
    }
    return changedBold ? received : [...received, phone];
  };
  await w.enableQueue();
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).queued, true);
  const waitFor = async phase => {
    for (let i = 0; i < 80; i++) {
      const { activity } = await w.queue();
      if (activity?.phase === phase) return activity;
      await delay(50);
    }
    assert.fail('The queue did not reach ' + phase);
  };
  const stopped = await waitFor('stopped');
  const [first] = w.store[9];
  const conflictOf = difference => ({ state: 'rebuild_resume_conflict',
    issue: { side: 'local', code: 'destination_changed', detail: 'different_post', postId: first.id, ...difference } });
  // The hashtag Telegram linked is accepted; the bold range it changed is not, and only that is reported.
  const conflict = conflictOf({ fields: ['format'], formatExtra: 1, formatMissing: 1, formatKinds: ['Bold'] });
  assert.deepEqual(stopped.issue, conflict.issue);
  assert.deepEqual([stopped.local, stopped.backup], [0, 0]);
  assert.deepEqual(w.sends, { 9: order, 18: [] });
  w.restart();
  const resume = () => w.call('resume', { job: stopped.job, confirm: true });
  assert.deepEqual(await resume(), conflict);
  first.entities[1] = new Api.MessageEntityBold({ offset: names[0].text.length + 1, length: 7 });
  first.entities[0] = new Api.MessageEntityHashtag({ offset: 1, length: 6 });
  assert.deepEqual(await resume(), conflictOf({ fields: ['format'], formatExtra: 1, formatMissing: 0, formatKinds: ['Hashtag'] }),
    'a range that covers only part of the hashtag is rejected');
  first.entities[0] = hashtag;
  const caption = first.message;
  first.message += ' edited';
  assert.deepEqual(await resume(), conflictOf({ fields: ['text'], textAt: caption.length, textDelta: 7, textFrom: 'end', textTo: 'space' }));
  first.message = caption;
  const media = first.media;
  first.media = { ...media, document: { ...media.document, id: 444n } };
  assert.deepEqual(await resume(), conflictOf({ fields: ['attachment'] }));
  w.restart();
  assert.deepEqual((await w.queue()).activity.issue, conflictOf({ fields: ['attachment'] }).issue);
  first.media = media;
  first.entities.push(phone);
  changedBold = false;
  assert.equal((await resume()).state, 'rebuild_resume_requested');
  const done = await waitFor('done');
  assert.deepEqual([done.local, done.backup], [2, 2]);
  assert.deepEqual(w.sends, { 9: order, 18: order });
  assert.equal(w.store[8][0].message, 'Caption 1000');
});

test('the cloud queue resumes a torn checkpoint and replays the unsent unit with the original IDs', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 20 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  await w.enableQueue();
  const preview = await w.call('preview', plan);
  w.fault.dropBeforeSendAt = 2;
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).queued, true);
  for (let i = 0; i < 100 && w.attempts.length < 2; i++) await delay(25);
  assert.equal(w.attempts.length, 2);
  assert.deepEqual(w.sends, { 9: plan.order.slice(0, 1), 18: [] });
  const { job } = (await w.queue()).activity;
  // An abrupt termination can leave the last event unfinished. Earlier synced lines must survive.
  await appendFile(w.journal, '{"type":"receipt","step":1');
  w.restart();
  await w.enableQueue();
  assert.equal((await w.queue()).activity.job, job);

  // After restart the only progress reads here are observational. No browser advances the queue.
  let activity;
  for (let i = 0; i < 160; i++) {
    activity = (await w.queue()).activity;
    if (activity?.phase === 'done') break;
    await delay(25);
  }
  assert.equal(activity?.phase, 'done');
  assert.deepEqual(w.attempts[2], w.attempts[1]);
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
});

test('a missing Telegram response is replayed with the same IDs if history has not caught up', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 20 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  w.fault.loseReceipt = true;
  assert.equal((await w.call('next', plan)).state, 'unavailable');
  w.restart();
  w.fault.hidePublicationReads = 1;
  assert.equal((await w.call('next', plan)).state, 'mirror_progress');
  assert.deepEqual(w.attempts[1], w.attempts[0]);
  assert.equal((await w.call('next', plan)).state, 'mirror_done');
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
});

test('an authorization accepted before the Telegram read wait survives beyond the original preview expiry', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 20 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  const approval = { ...plan, confirm: true, approval: preview.mirror.approval };
  w.fault.readFlood = 600;
  assert.equal((await w.call('approve', approval)).state, 'rate_limited');
  w.advance(601_000);
  assert.equal((await w.call('approve', approval)).state, 'mirror_progress');
  assert.deepEqual(w.sends, { 9: [], 18: [] });
});


test('an incomplete receipt stays queued and recovers after Telegram shows the outgoing post', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 20 });
  await w.enableQueue();
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  w.fault.omitReceipt = true;
  w.fault.hidePublicationReads = 1;
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).queued, true);
  const tracked = await w.call('preview', plan);
  assert.equal(tracked.state, 'mirror_progress');
  assert.equal(tracked.queued, true);
  const changed = await w.call('preview', { ...plan, order: [...plan.order].reverse() });
  assert.deepEqual(changed.issue, { side: 'journal', code: 'rebuild_pending' });
  let status;
  for (let attempt = 0; attempt < 160; attempt++) {
    status = await w.call('status', plan);
    if (status.state === 'mirror_done') break;
    assert.ok(['mirror_progress', 'busy'].includes(status.state), JSON.stringify(status));
    await delay(50);
  }
  assert.equal(status.state, 'mirror_done');
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
});

test('short Telegram receipts are verified and a broken journal reports its own cause', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 20 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  w.fault.shortReceipt = true;
  await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  const local = await w.call('next', plan);
  assert.equal(local.state, 'mirror_progress');
  assert.deepEqual(local.mirror.localCopies.map(copy => copy.sourceId), plan.order);
  await writeFile(w.journal, 'invalid journal');
  const result = await w.call('preview', plan);
  assert.deepEqual(result, { state: 'mirror_recovery', issue: { side: 'journal', code: 'checkpoint_invalid' } });
  assert.deepEqual(w.sends, { 9: plan.order, 18: [] });
});


test('queue progress stays readable during a Telegram write and distinguishes old and damaged records', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 20 });
  await w.enableQueue();
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  let release;
  w.fault.holdSend = new Promise(resolve => { release = resolve; });
  t.after(release);
  // Busy also covers the source reads before the send. Snapshot the counter only once the write is held.
  for (let i = 0; i < 100; i++) {
    if ((await w.queue()).activity?.io?.write === 1) break;
    await delay(30);
  }
  assert.equal((await w.call('status', plan)).state, 'busy');
  const reads = w.reads.count;
  const { job, io, ...running } = (await w.queue()).activity;
  assert.equal(io.write, 1);
  assert.deepEqual(running, { phase: 'running', letter: 'K', total: 4, local: 0, backup: 0 });
  assert.match(job, /^[a-f0-9]{64}$/);
  assert.ok(io.read > 0);
  w.advance(1600);
  assert.equal(w.reads.count, reads, 'opening the progress panel makes no Telegram request');
  assert.deepEqual(w.sends, { 9: [], 18: [] });
  release();

  let measured;
  for (let i = 0; i < 30; i++) {
    measured = (await w.queue()).activity;
    if (measured?.estimate) break;
    await delay(25);
  }
  assert.equal(measured.estimate, 2);
  assert.equal(measured.io.write, 4);
  for (let i = 0; i < 110 && (await w.queue()).activity?.phase !== 'done'; i++) await delay(30);
  assert.deepEqual((await w.queue()).activity, { phase: 'done', letter: 'K', total: 4, local: 4, backup: 4,
    destination: { channelId: '11111', topicId: 9 } });
  const [header, ...events] = (await readFile(w.journal, 'utf8')).split('\n');
  const { selection, ...legacy } = JSON.parse(header);
  await writeFile(w.journal, [JSON.stringify(legacy), ...events].join('\n'));
  assert.deepEqual(await w.queue(), { state: 'rebuild_queue', activity: { phase: 'legacy', job } });
  await writeFile(w.journal, 'unreadable');
  assert.deepEqual(await w.queue(), { state: 'rebuild_queue', activity: { phase: 'unreadable', job } });
});


test('an operator suspension keeps the journal and resumes the same job after restart', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 4 });
  await w.enableQueue();
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  let release;
  w.fault.holdSend = new Promise(resolve => { release = resolve; });
  t.after(release);
  await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  for (let i = 0; i < 100 && !(await w.queue()).activity?.io?.write; i++) await delay(30);
  const { job, io } = (await w.queue()).activity;
  assert.equal(io.write, 1);
  assert.equal((await w.call('suspend', { job, confirm: false })).state, 'invalid_request');
  assert.equal((await w.call('suspend', { job: '0'.repeat(64), confirm: true })).state, 'rebuild_suspend_conflict');
  assert.equal((await w.call('suspend', { job, confirm: true })).state, 'rebuild_suspend_requested');
  assert.equal((await w.queue()).activity.phase, 'suspending');
  release();
  for (let i = 0; i < 100 && (await w.queue()).activity.phase !== 'suspended'; i++) await delay(25);
  assert.equal((await w.queue()).activity.phase, 'suspended');
  assert.deepEqual(w.sends, { 9: plan.order.slice(0, 1), 18: [] });
  assert.match(await readFile(w.journal, 'utf8'), /"type":"receipt"/);
  w.restart();
  await w.enableQueue();
  assert.equal((await w.queue()).activity.job, job);
  assert.equal((await w.queue()).activity.phase, 'suspended');
  assert.equal((await w.call('next', plan)).state, 'rebuild_suspended');
  assert.equal((await w.call('resume', { job, confirm: true })).state, 'rebuild_resume_requested');
  for (let i = 0; i < 150 && (await w.queue()).activity.phase !== 'done'; i++) await delay(25);
  assert.equal((await w.queue()).activity.phase, 'done');
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
});

test('auditing the saved letter checks both copies even after the originals are gone', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 4 });
  await w.enableQueue();
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  for (let i = 0; i < 150 && (await w.queue()).activity.phase !== 'done'; i++) await delay(25);
  assert.equal((await w.queue()).activity.phase, 'done');
  const originalJournal = await readFile(w.journal, 'utf8');
  const sends = structuredClone(w.sends);
  w.store[8].length = w.store[1].length = 0;
  w.store[9].splice(1, 1);
  assert.equal((await w.call('inspect', { letter: 'T', topicId: 9 })).state, 'rebuild_inspect_missing');
  assert.deepEqual(await w.call('inspect', { letter: 'K', topicId: 9 }), { state: 'rebuild_inspect',
    report: { expected: 4, local: { recorded: 4, present: 3, missing: [plan.order[1]], extra: 0 },
      backup: { recorded: 4, present: 4, missing: [], extra: 0 } } });
  w.fault.accessRevoked = true;
  const partial = await w.call('inspect', { letter: 'K', topicId: 9 });
  assert.equal(partial.report.local.present, 3);
  assert.equal(partial.report.backupIssue.code, 'group_unavailable');
  assert.deepEqual(w.sends, sends);
  assert.equal(await readFile(w.journal, 'utf8'), originalJournal);
});

test('cancelling a live reconstruction finishes only the current send, archives it, and unlocks a new destination', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 20 });
  await w.enableQueue();
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const preview = await w.call('preview', plan);
  await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval });
  let release;
  w.fault.holdSend = new Promise(resolve => { release = resolve; });
  t.after(release);
  for (let i = 0; i < 100; i++) {
    const activity = (await w.queue()).activity;
    if (activity?.io?.write === 1) break;
    await delay(30);
  }
  const { job, io } = (await w.queue()).activity;
  assert.equal(io.write, 1);
  assert.equal((await w.cancel(job, { subject: 'other-user' })).state, 'not_allowed');
  assert.equal((await w.cancel(job, { confirm: false })).state, 'invalid_request');
  assert.equal((await w.cancel('0'.repeat(64))).state, 'rebuild_cancel_conflict');
  assert.equal((await w.cancel(job)).state, 'rebuild_cancel_requested');
  assert.equal((await w.queue()).activity.phase, 'cancelling');
  release();
  for (let i = 0; i < 100 && (await w.queue()).activity?.phase !== 'idle'; i++) await delay(25);
  assert.equal((await w.queue()).activity.phase, 'idle');
  assert.deepEqual(w.sends, { 9: plan.order.slice(0, 1), 18: [] });
  const archive = join(w.journal, '..', 'letter-rebuild-cancelled-' + job + '.jsonl');
  const saved = await readFile(archive, 'utf8');
  assert.match(saved, /"type":"receipt"/);
  const audited = await w.call('inspect', { letter: 'K', topicId: 9 });
  assert.equal(audited.state, 'rebuild_inspect');
  assert.equal(audited.job, job);
  assert.equal(audited.report.local.present, 1);
  assert.equal(audited.report.backup.recorded, 0);
  assert.equal((await w.cancel(job)).state, 'rebuild_cancel_requested');
  const occupied = { state: 'mirror_ineligible',
    issue: { side: 'local', code: 'destination_not_empty', detail: 'archived_rebuild' }, occupied: ['local'] };
  assert.deepEqual(await w.call('preview', plan), occupied);
  const found = (await w.queue()).activity;
  assert.equal(found.job, job);
  assert.equal(found.phase, 'archived');
  assert.equal(found.canResume, true);
  w.names[19] = 'Letter K [NEW]';
  w.store[19] = [];
  const fresh = { ...plan, replacementTopicId: 19 };
  const freshPreview = await w.call('preview', fresh);
  assert.equal(freshPreview.state, 'mirror_preview');
  const accepted = await w.call('approve', { ...fresh, confirm: true, approval: freshPreview.mirror.approval });
  assert.equal(accepted.state, 'mirror_progress');
  const newActivity = (await w.queue()).activity;
  assert.notEqual(newActivity.job, job);
  await w.cancel(newActivity.job);

  w.restart();
  assert.deepEqual(await w.call('preview', plan), occupied);
  assert.equal((await w.queue()).activity.job, job);
  const caption = w.store[9][0].message;
  w.store[9][0].message += ' edited';
  assert.equal((await w.call('resume', { job, confirm: true })).issue?.detail, 'different_post');
  assert.deepEqual(w.sends, { 9: plan.order.slice(0, 1), 18: [] });
  w.store[9][0].message = caption;
  assert.equal((await w.call('resume', { job, confirm: true })).state, 'rebuild_resume_requested');
  for (let i = 0; i < 160 && (await w.queue()).activity?.phase !== 'done'; i++) await delay(30);
  assert.equal((await w.queue()).activity.phase, 'done');
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
  assert.equal(await readFile(archive, 'utf8'), saved);
});

test('a durable archive request is honoured after restart, including for a damaged legacy record', async t => {
  const w = await world(t, { current: 3, selected: 1, requests: 20 });
  const original = 'old record without a plan';
  await writeFile(w.journal, original);
  const activity = (await w.queue()).activity;
  assert.equal(activity.phase, 'unreadable');
  assert.equal(await markRebuildCancellation(w.config, activity.job), true);
  w.restart();
  await w.enableQueue();
  assert.equal((await w.queue()).activity.phase, 'idle');
  assert.deepEqual(w.sends, { 9: [], 18: [] });
  assert.equal(await readFile(join(w.journal, '..', 'letter-rebuild-cancelled-' + activity.job + '.jsonl'), 'utf8'), original);
});

test('a finished letter runs again once both destinations were emptied, and stays finished while one still holds posts', async t => {
  const w = await world(t, { current: 12, selected: 4, requests: 8 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  const finish = async () => {
    const preview = await w.call('preview', plan);
    assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview));
    assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).state, 'mirror_progress');
    let result;
    for (let step = 0; step < 50 && result?.state !== 'mirror_done'; step++) result = await w.call('next', plan);
    assert.equal(result.state, 'mirror_done', JSON.stringify(result));
  };
  await finish();
  assert.equal(w.store[9].length, 16);
  const reopened = await w.call('preview', plan);
  assert.equal(reopened.state, 'mirror_done', JSON.stringify(reopened));
  assert.equal(reopened.mirror.copies.length, 16);
  assert.equal(reopened.mirror.localCopies.length, 16);
  // Only [NEW] was cleared: the backup is named.
  w.store[9].length = 0;
  const partial = await w.call('preview', plan);
  assert.equal(partial.state, 'mirror_ineligible');
  assert.deepEqual(partial.occupied, ['destination']);
  assert.equal(w.sends[9].length, 16, 'nothing is sent while a destination is occupied');
  // Both histories cleared: the same plan is offered again and runs to the end without a second record conflict.
  w.store[18].length = 0;
  const completedJournal = await readFile(w.journal, 'utf8');
  assert.equal((await w.call('preview', plan)).state, 'mirror_preview');
  assert.equal(await readFile(w.journal, 'utf8'), completedJournal, 'a preview never archives the completed journal');
  await finish();
  assert.equal(w.store[9].length, 16);
  assert.equal(w.store[18].length, 16);
  assert.deepEqual(w.sends[9].slice(16), w.sends[9].slice(0, 16));
  // The first finished record is kept under a dated name for the audit trail.
  const { readdir } = await import('node:fs/promises');
  const files = await readdir(join(w.journal, '..'));
  assert.equal(files.filter(name => /^letter-rebuild-[a-f0-9]{64}-redone-\d+\.jsonl$/.test(name)).length, 1, files.join(','));
  assert.equal((await w.call('status', plan)).state, 'mirror_done');
});

test('a first preview names every destination that already holds posts', async t => {
  const w = await world(t, { current: 6, selected: 2, requests: 4 });
  const plan = { ...w.plan, order: [...w.store[8].map(post => post.id), ...w.picked] };
  w.store[9].push(doc(900, '[Fixture] Leftover.mkv', 9));
  w.store[18].push(doc(901, '[Fixture] Leftover.mkv', 18, 22222n));
  const both = await w.call('preview', plan);
  assert.equal(both.state, 'mirror_ineligible', JSON.stringify(both));
  assert.deepEqual(both.occupied, ['destination', 'local']);
  w.store[18].length = 0;
  assert.deepEqual((await w.call('preview', plan)).occupied, ['local']);
  w.store[9].length = 0;
  assert.equal((await w.call('preview', plan)).state, 'mirror_preview');
  assert.deepEqual(w.sends, { 9: [], 18: [] });
});

// The source captions were corrected earlier (catalog-captions), so the reader has no release name to insert and
// copies each caption as it is. Telegram still links the hashtag in the plain text when the copy is sent.
async function correctedWorld(t, { current = 2, album = false } = {}) {
  const w = await world(t, { current, selected: 0, requests: 0 });
  const order = w.store[8].map(post => post.id);
  for (const [index, post] of w.store[8].entries()) {
    post.message = '[#AnimeNSK]_Fixture_-_0' + (index + 1) + '\nCaption ' + post.id;
    post.entities = [];
    if (album) post.groupedId = 55n;
  }
  return { w, order, plan: { ...w.plan, order } };
}

async function runToEnd(w, plan, { restartAt } = {}) {
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).state, 'mirror_progress');
  let result;
  for (let step = 1; step < 40; step++) {
    result = await w.call('next', plan);
    if (step === restartAt) w.restart();
    if (result.state !== 'mirror_progress') break;
  }
  return result;
}

test('copies the only surviving document of a Requests album after approval', async t => {
  const w = await world(t, { current: 1, selected: 1, requests: 1 });
  const [survivor] = w.store[1];
  survivor.groupedId = 55n;
  const order = [w.store[8][0].id, survivor.id];
  const plan = { ...w.plan, order, blockIds: order };
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  assert.deepEqual(w.sends, { 9: [], 18: [] });
  const result = await runToEnd(w, plan, { restartAt: 1 });
  assert.equal(result.state, 'mirror_done', JSON.stringify(result.issue));
  assert.deepEqual(w.sends, { 9: order, 18: order });
  for (const topic of [9, 18]) assert.equal(w.store[topic][1].groupedId, undefined);
  assert.equal(survivor.groupedId, 55n);
});

test('copies a completed Requests album into both empty destinations after explicit approval', async t => {
  const w = await world(t, { current: 1, selected: 1, requests: 2 });
  for (const post of w.store[1]) post.groupedId = 55n;
  const asDocument = post => ({ id: post.id, kind: 'document', albumId: post.groupedId?.toString(),
    filename: post.media.document.attributes[0].fileName });
  const intakePosts = w.store[1].map(asDocument);
  const currentPosts = [{ ...asDocument(w.store[8][0]), filename: '[Fixture] Kiri - 01.mkv' }];
  const [selected] = intakePosts;
  const { ids, order, blockIds } = planLetterRebuild({ letter: 'K', currentPosts, intakePosts,
    intakeWorks: [{ title: 'Kumo Archive', posts: [selected] }], complete: true });
  const oldSelection = await w.call('preview', { ...w.plan, order: [...currentPosts.map(post => post.id), selected.id] });
  assert.equal(oldSelection.issue.detail, 'partial_album');
  assert.deepEqual(w.sends, { 9: [], 18: [] });
  assert.deepEqual(ids, intakePosts.map(post => post.id));
  const result = await runToEnd(w, { ...w.plan, ids, order, blockIds });
  assert.equal(result.state, 'mirror_done', JSON.stringify(result.issue));
  assert.deepEqual(w.sends, { 9: order, 18: order });
  for (const topic of [9, 18]) {
    assert.ok(w.store[topic][1].groupedId);
    assert.equal(w.store[topic][1].groupedId, w.store[topic][2].groupedId);
  }
});

test('copies archives with corrected captions when Telegram links the hashtag on send', async t => {
  const { w, order, plan } = await correctedWorld(t);
  const archives = [['Fixture.zip', 'application/zip'], ['Fixture.rar', 'application/vnd.rar']];
  for (const [index, [fileName, mimeType]] of archives.entries()) {
    const { document } = w.store[8][index].media;
    document.mimeType = mimeType;
    document.attributes[0].fileName = fileName;
  }
  const hashtag = new Api.MessageEntityHashtag({ offset: 1, length: '#AnimeNSK'.length });
  w.fault.entitiesFor = item => [hashtag, ...item.entities];
  const result = await runToEnd(w, plan);
  assert.equal(result.state, 'mirror_done', JSON.stringify(result.issue));
  assert.deepEqual(w.sends, { 9: order, 18: order });
  for (const topic of [9, 18]) {
    assert.deepEqual(w.store[topic].map(({ media: { document } }) =>
      [document.attributes[0].fileName, document.mimeType]), archives);
  }
});

test('copies an album of corrected captions across a reader restart without sending any post twice', async t => {
  const { w, order, plan } = await correctedWorld(t, { current: 3, album: true });
  const hashtag = new Api.MessageEntityHashtag({ offset: 1, length: '#AnimeNSK'.length });
  w.fault.entitiesFor = item => [hashtag, ...item.entities];
  const result = await runToEnd(w, plan, { restartAt: 1 });
  assert.equal(result.state, 'mirror_done', JSON.stringify(result.issue));
  assert.deepEqual(w.sends, { 9: order, 18: order });
  for (const topic of [9, 18]) {
    assert.deepEqual(w.store[topic].map(post => post.groupedId?.toString()).filter((id, i, all) => all.indexOf(id) === i).length, 1);
    assert.equal(w.store[topic].length, 3);
  }
  assert.equal((await w.call('status', plan)).state, 'mirror_done');
  assert.equal((await w.call('next', plan)).state, 'mirror_done');
  assert.deepEqual(w.sends, { 9: order, 18: order }, 'a finished run publishes nothing more');
});

test('a complete phone entity added on send survives restart without publishing twice', async t => {
  const { w, order, plan } = await correctedWorld(t, { current: 2, album: true });
  const token = '+55 (11) 00000-0000';
  for (const post of w.store[8]) post.message += '\n' + token;
  w.fault.entitiesFor = item => [new Api.MessageEntityPhone({ offset: item.message.lastIndexOf(token), length: token.length }), ...item.entities];
  const result = await runToEnd(w, plan, { restartAt: 1 });
  assert.equal(result.state, 'mirror_done', JSON.stringify(result.issue));
  assert.deepEqual(w.sends, { 9: order, 18: order });
});

test('identifies a reply in the current letter whose target was excluded', async t => {
  const { w, order, plan } = await correctedWorld(t);
  w.store[8][1].replyTo = { replyToMsgId: order[0], replyToTopId: plan.currentTopicId, forumTopic: true };
  const result = await w.call('preview', { ...plan, order: [order[1]], excludeIds: [order[0]] });
  assert.equal(result.state, 'mirror_ineligible');
  assert.deepEqual(result.issue, {
    side: 'source', code: 'album_or_reply', detail: 'reply_target_missing',
    postId: order[1], relatedPostId: order[0], sourceTopicId: plan.currentTopicId,
  });
  assert.deepEqual(w.sends, { 9: [], 18: [] });
});

test('a corrected-caption copy stops on a real formatting change, names it, and resumes without republishing', async t => {
  const { w, order, plan } = await correctedWorld(t, { current: 2, album: true });
  w.store[8][0].entities = [new Api.MessageEntityBold({ offset: 25, length: 7 })];
  const hashtag = new Api.MessageEntityHashtag({ offset: 1, length: '#AnimeNSK'.length });
  let changed = true;
  w.fault.entitiesFor = (item, topic) => {
    const received = [hashtag, ...item.entities];
    if (changed && topic === 9 && item.entities.length) received[1] = new Api.MessageEntityBold({ offset: item.entities[0].offset, length: 3 });
    return received;
  };
  await w.enableQueue();
  const preview = await w.call('preview', plan);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview.issue));
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: preview.mirror.approval })).queued, true);
  const waitFor = async phase => {
    for (let i = 0; i < 80; i++) {
      const { activity } = await w.queue();
      if (activity?.phase === phase) return activity;
      await delay(50);
    }
    assert.fail('The queue did not reach ' + phase);
  };
  const stopped = await waitFor('stopped');
  // The linked hashtag is not what stopped it: only the changed bold range is named.
  assert.deepEqual(stopped.issue, { side: 'local', code: 'destination_changed', detail: 'different_post', postId: w.store[9][0].id,
    fields: ['format'], formatExtra: 1, formatMissing: 1, formatKinds: ['Bold'] });
  assert.deepEqual(w.sends, { 9: order, 18: [] });
  w.restart();
  changed = false;
  w.store[9][0].entities = [hashtag, w.store[8][0].entities[0]];
  assert.equal((await w.call('resume', { job: stopped.job, confirm: true })).state, 'rebuild_resume_requested');
  const done = await waitFor('done');
  assert.deepEqual([done.local, done.backup], [2, 2]);
  assert.deepEqual(w.sends, { 9: order, 18: order }, 'the already sent posts were recognised and not published again');
});

test('creates missing letter destinations, reuses them, and reopens only a verified empty topic', async t => {
  const w = await world(t, { current: 2, selected: 1, requests: 2 });
  delete w.names[9];
  delete w.names[18];
  const local = await w.call('destinations', { letter: 'K', target: 'replacement' });
  const backup = await w.call('destinations', { letter: 'K', target: 'backup' });
  assert.deepEqual(local.topic, { id: 9, title: 'Letter K [NEW]' });
  assert.deepEqual(backup.topic, { id: 18, title: 'Letter K' });
  assert.deepEqual(await w.call('destinations', { letter: 'K', target: 'replacement' }), local);
  w.closed[9] = true;
  assert.deepEqual(await w.call('destinations', { letter: 'K', target: 'replacement' }), local);
  assert.equal(w.closed[9], false);
  w.closed[18] = true;
  w.store[18].push(doc(500, 'Occupied', 18, 22222n));
  assert.deepEqual(await w.call('destinations', { letter: 'K', target: 'backup' }),
    { state: 'rebuild_topic_blocked', reason: 'occupied' });
  assert.equal(w.closed[18], true);
});

test('only deletes publications from the approved letter and closes the empty original topic by request', async t => {
  const w = await world(t, { current: 2, selected: 2, requests: 4 });
  const original = w.store[8].map(post => post.id);
  const unselected = w.store[1].map(post => post.id).filter(id => !w.plan.ids.includes(id));
  const plan = { ...w.plan, order: [...original, ...w.plan.ids] };
  await w.enableQueue();
  const copyPreview = await w.call('preview', plan);
  assert.equal((await w.call('approve', { ...plan, confirm: true, approval: copyPreview.mirror.approval })).queued, true);
  for (let i = 0; i < 100 && (await w.queue()).activity.phase !== 'done'; i++) await delay(50);
  assert.equal((await w.queue()).activity.phase, 'done');
  assert.equal((await w.call('cleanuppreview', { letter: 'K', source: 'requests', closeOriginal: true })).state, 'invalid_request');
  const preview = await w.call('cleanuppreview', { letter: 'K', source: 'both', closeOriginal: true });
  assert.equal(preview.state, 'rebuild_cleanup_preview');
  assert.equal(preview.closeOriginal, true);
  assert.deepEqual(preview.topics.map(({ id, ids }) => [id, ids]), [[1, w.plan.ids], [8, original]]);
  assert.equal(w.store[8].length, 2);
  assert.equal(w.store[1].length, 4);

  const copy = w.store[18].pop();
  assert.equal((await w.call('cleanup', { approval: preview.approval, confirm: true })).state, 'rebuild_cleanup_blocked');
  assert.equal(w.store[8].length, 2);
  assert.equal(w.store[1].length, 4);
  w.store[18].push(copy);
  const fresh = await w.call('cleanuppreview', { letter: 'K', source: 'both', closeOriginal: true });
  assert.deepEqual(await w.call('cleanup', { approval: fresh.approval, confirm: true }),
    { state: 'rebuild_cleanup_done', deleted: 4, total: 4, originalTopic: 'closed' });
  assert.equal(w.closed[8], true);
  assert.equal(w.closed[1], undefined);
  assert.equal(w.store[8].length, 0);
  assert.deepEqual(w.store[1].map(post => post.id), unselected);
  assert.equal(w.store[9].length, 4);
  assert.equal(w.store[18].length, 4);
});

test('rebuilds a mixed source with a distant cover and a detached Series note in both destinations', async t => {
  const w = await world(t, { current: 1, selected: 0, requests: 0 });
  const items = [
    { id: 2001, kind: 'document', filename: 'Kestrel-S01E03.mkv' },
    { id: 2003, kind: 'note', caption: 'Series: Kite | S02E01' },
    { id: 2008, kind: 'document', filename: '02.mkv', replyToId: 2003 },
    { id: 2009, kind: 'document', filename: 'Kestrel-S01E01.mkv' },
    { id: 2011, kind: 'document', filename: '01.mkv' },
    { id: 2015, kind: 'cover', caption: 'Series: Kestrel' },
  ];
  for (const post of items) {
    if (post.kind === 'document') {
      w.store[1].push(doc(post.id, post.filename, 1, 11111n, post.replyToId && {
        replyTo: { replyToTopId: 1, replyToMsgId: post.replyToId },
      }));
      continue;
    }
    const photo = post.kind === 'cover' ? { media: { className: 'MessageMediaPhoto',
      photo: { className: 'Photo', id: BigInt(post.id), accessHash: 33n, fileReference: Buffer.from([1]) } } } : {};
    w.store[1].push({ className: 'Message', id: post.id, message: post.caption, peerId: { channelId: 11111n },
      replyTo: { replyToMsgId: 1 }, ...photo });
  }
  const { groups, unassigned } = recognizeUnorderedTopic(items);
  assert.equal(unassigned, 1);
  const { ids, order, blockIds } = planLetterRebuild({ letter: 'K', intakePosts: items, intakeWorks: groups,
    currentPosts: [{ id: w.store[8][0].id, kind: 'document', filename: 'Kalmia-S01E01.mkv' }],
    unorderedIntake: true, complete: true });
  const plan = { ...w.plan, ids, order, blockIds, coverIds: [2015, 2003] };
  assert.deepEqual(order, [1000, 2015, 2009, 2001, 2003, 2008]);
  const before = await w.call('preview', plan);
  assert.equal(before.state, 'mirror_preview', JSON.stringify(before.issue));
  assert.deepEqual(w.sends, { 9: [], 18: [] });
  const result = await runToEnd(w, plan);
  assert.equal(result.state, 'mirror_done', JSON.stringify(result.issue));
  assert.deepEqual(w.sends, { 9: order, 18: order });
  assert.equal(w.store[1].length, items.length);
});

test('a 2,939-message Requests scan can publish a numeric work to both destinations', async t => {
  const w = await world(t, { current: 0, selected: 0, requests: 2939,
    titles: { 8: 'Letter #', 9: 'Letter # [NEW]', 18: 'Letter #' } });
  const source = w.store[1];
  const first = source[0].id;
  const last = source.at(-1).id;
  source[0] = doc(first, '5 Sparrows S00E02.mkv', 1);
  source[source.length - 1] = doc(last, '5 Sparrows S00E03.mkv', 1);
  const items = [{ id: last, kind: 'document', filename: '5 Sparrows S00E03.mkv' },
    { id: first, kind: 'document', filename: '5 Sparrows S00E02.mkv' }];
  const { groups } = recognizeUnorderedTopic(items);
  const { ids, order, blockIds } = planLetterRebuild({ letter: '#', currentPosts: [], intakePosts: items,
    intakeWorks: groups, unorderedIntake: true, complete: true });
  assert.deepEqual(order, [first, last]);
  const plan = { ...w.plan, letter: '#', ids, order, blockIds };
  const result = await runToEnd(w, plan);
  assert.equal(result.state, 'mirror_done', JSON.stringify(result.issue));
  assert.deepEqual(w.sends, { 9: order, 18: order });
  assert.equal(source.length, 2939);
});

test('a topic administrator can start a letter directly from Requests and clean up only with delete rights', async t => {
  const w = await world(t, { current: 0, selected: 2, requests: 4 });
  delete w.names[8];
  delete w.names[9];
  w.fault.adminRights = { manageTopics: true, deleteMessages: false };

  const local = await w.call('destinations', { letter: 'K', target: 'replacement' });
  assert.deepEqual(local.topic, { id: 9, title: 'Letter K [NEW]' });
  assert.deepEqual(await w.call('destinations', { letter: 'K', target: 'replacement' }), local);
  const plan = { ...w.plan, currentTopicId: null, order: w.plan.ids };
  await w.enableQueue();
  assert.equal((await w.call('cleanuppreview', { letter: 'K', source: 'requests' })).state, 'rebuild_cleanup_blocked');
  const review = await w.call('preview', plan);
  assert.equal(review.state, 'mirror_preview', JSON.stringify(review.issue));
  assert.equal((await w.call('approve', { ...plan, approval: review.mirror.approval, confirm: true })).queued, true);
  for (let i = 0; i < 100 && (await w.queue()).activity.phase !== 'done'; i++) await delay(50);
  assert.equal((await w.queue()).activity.phase, 'done');
  assert.equal((await w.call('cleanuppreview', { letter: 'K', source: 'requests' })).state, 'rebuild_cleanup_blocked');

  w.fault.adminRights = { manageTopics: true, deleteMessages: true };
  assert.equal((await w.call('cleanuppreview', { letter: 'K', source: 'topic' })).state, 'rebuild_cleanup_blocked');
  const cleanup = await w.call('cleanuppreview', { letter: 'K', source: 'requests' });
  assert.equal(cleanup.state, 'rebuild_cleanup_preview');
  assert.deepEqual(cleanup.topics.map(({ id, ids }) => [id, ids]), [[1, plan.ids]]);
  w.fault.adminRights = { manageTopics: true, deleteMessages: false };
  assert.equal((await w.call('cleanup', { approval: cleanup.approval, confirm: true })).state, 'rebuild_cleanup_blocked');
  assert.equal(w.store[1].length, 4);

  w.fault.adminRights = { manageTopics: true, deleteMessages: true };
  const fresh = await w.call('cleanuppreview', { letter: 'K', source: 'requests' });
  assert.deepEqual(await w.call('cleanup', { approval: fresh.approval, confirm: true }),
    { state: 'rebuild_cleanup_done', deleted: 2, total: 2 });
  assert.equal(w.store[1].length, 2);
  assert.deepEqual(w.sends, { 9: plan.order, 18: plan.order });
  assert.equal(w.store[9].length, 2);
  assert.equal(w.store[18].length, 2);
});

test('copies only Requests into an empty current letter and verifies both groups', async t => {
  const w = await world(t, { current: 0, selected: 2, requests: 4 });
  w.sends[8] = [];
  const plan = { ...w.plan, currentTopicId: null, replacementTopicId: 8, useCurrentTopic: true, order: w.plan.ids };
  const oldPost = doc(900, '[Fixture] Keep.mkv', 8);
  w.store[8].push(oldPost);
  const occupied = await w.call('preview', plan);
  assert.deepEqual(occupied.occupied, ['local']);
  w.store[8].length = 0;

  const result = await runToEnd(w, plan, { restartAt: 1 });
  assert.equal(result.state, 'mirror_done', JSON.stringify(result.issue));
  assert.deepEqual(w.sends, { 8: plan.order, 9: [], 18: plan.order });
  assert.equal(w.store[1].length, 4);
});

test('creates numeric topics once per group before any copy request', async t => {
  const w = await world(t, { current: 0, selected: 0, requests: 0 });
  for (const id of [8, 9, 18]) delete w.names[id];

  for (const [target, id, title, channelId] of [
    ['replacement', 9, 'Numbers 0-9 [NEW]', '11111'],
    ['backup', 18, 'Numbers 0-9', '22222'],
  ]) {
    const result = { state: 'rebuild_topic_ready', topic: { id, title }, channelId };
    assert.deepEqual(await w.call('destinations', { letter: '#', target }), result);
    assert.deepEqual(await w.call('destinations', { letter: '#', target }), result);
  }
  assert.deepEqual(w.sends, { 9: [], 18: [] });
});

test('audits the original and Requests against Letter β [NEW] and promotes a verified ordered repair', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await world(t, { current: 2, selected: 1, requests: 1, titles: { 8: 'Letter β', 9: 'Letter β [NEW]' } });
  const [first, second] = w.store[8];
  const [requested] = w.store[1];
  const expected = [first.id, requested.id, second.id];
  const { backupTopicId, ...basePlan } = w.plan;
  const plan = { ...basePlan, letter: 'B', order: expected, publications: [
    { id: requested.id, kind: 'insert', text: 'Fixture [1 GiB]\n\nFicha técnica · Fixture',
      bold: 'Fixture'.length, url: 'https://cdn.myanimelist.net/images/anime/9/3.jpg' },
  ] };
  w.store[9].push(...[second, first].map((post, index) => ({ ...post, id: 300 + index, replyTo: { replyToMsgId: 9 } })));
  const audit = await w.call('audit', plan);
  assert.equal(audit.state, 'rebuild_audit', JSON.stringify(audit));
  assert.deepEqual(audit.audit, { expected: 4, actual: 2, matched: 2, missing: [requested.id],
    unexpected: [], order: [300], changed: [], sources: [], sheets: [requested.id], covers: [requested.id], preserve: [] });
  assert.deepEqual(w.sends, { 9: [], 18: [] });

  const prepare = () => w.call('destinations', { letter: 'B', target: 'repair', repairOfTopicId: 9 });
  const prepared = await prepare();
  assert.equal(prepared.state, 'rebuild_topic_ready', JSON.stringify(prepared));
  assert.deepEqual(await prepare(), prepared, 'preparing again reuses the same topic');
  assert.equal(w.names[9], 'Letter β [NEW]');
  const repair = { ...plan, replacementTopicId: prepared.topic.id, repairOfTopicId: 9 };
  await w.enableQueue();
  const preview = await w.call('preview', repair);
  assert.equal(preview.state, 'mirror_preview', JSON.stringify(preview));
  assert.equal((await w.call('promote', { topicId: prepared.topic.id, confirm: true })).state, 'rebuild_promote_blocked');
  const approval = await w.call('approve', { ...repair, confirm: true, approval: preview.mirror.approval });
  assert.equal(approval.queued, true);
  t.mock.timers.tick(1000);
  while ((await w.call('status', repair)).state === 'busy') await nextTurn();
  assert.equal((await w.queue()).activity.phase, 'done');
  assert.equal((await w.queue()).activity.repairOfTopicId, 9);
  assert.deepEqual(w.sends[10], [first.id, 2_147_483_647, requested.id, second.id]);
  assert.deepEqual(w.store[9].map(post => post.id), [300, 301]);
  assert.deepEqual(w.sends[18], []);

  w.fault.promotionFailsOnce = true;
  const promote = () => w.call('promote', { topicId: prepared.topic.id, confirm: true });
  assert.equal((await promote()).state, 'unavailable');
  assert.equal(w.names[9], 'Letter β [NEW] [PREVIOUS 9]');
  w.restart();
  await w.enableQueue();
  assert.equal((await promote()).state, 'rebuild_promoted');
  assert.equal((await promote()).state, 'rebuild_promoted');
  assert.equal(w.names[10], 'Letter β [NEW]');
  assert.equal((await w.queue()).activity.repairOfTopicId, undefined);
  const verified = await w.call('audit', { ...plan, replacementTopicId: 10 });
  assert.deepEqual(verified.audit, { expected: 4, actual: 4, matched: 4, missing: [], unexpected: [], order: [],
    changed: [], sources: [], sheets: [], covers: [], preserve: [] });
});

test('stored backup page remains durable when live membership is withdrawn', async t => {
  const w = await world(t, { checks: true, current: 2, selected: 1, requests: 1 });
  const { operation } = await w.operations({}, { action: 'start', key: randomUUID(), origin: 'backup' });
  let snapshot;
  const until = Date.now() + 5000;
  do {
    await delay(20);
    ({ operation: snapshot } = await w.operations({ id: operation.id }));
  } while (snapshot.state !== 'completed' && Date.now() < until);
  assert.equal(snapshot.state, 'completed');
  const query = { id: operation.id, runId: operation.runId, page: 0 };
  assert.ok((await w.operations(query)).page);
  w.fault.accessRevoked = true;
  assert.deepEqual(await w.operations(query), { error: 'not_allowed' });
  w.fault.accessRevoked = false;
  assert.ok((await w.operations(query)).page);
});
