import { randomBytes } from 'node:crypto';
import { alphabeticDestination } from '../src/rhea/library/anime-enrichment.mjs';
import { forumId, forumLetter, letterTopicTitle, repairTopicTitle } from '../src/rhea/library/forum-contract.mjs';
import { Api, TelegramClient } from 'teleproto';
import { Logger, LogLevel } from 'teleproto/extensions/Logger';
import { computeCheck } from 'teleproto/Password';
import { StringSession } from 'teleproto/sessions';
import { readInventory } from './inventory.mjs';
import { forumReader, topicEmptiness } from './forum.mjs';
import { editCatalogCaptions } from './catalog-captions.mjs';
import { openMirror } from './mirror-messages.mjs';
import { cloudSession } from './cloud.mjs';
import { cloudCatalog } from './cloud-catalog.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';

function stagePost(post) {
  const document = post.media?.document;
  const mediaId = document?.id?.toString();
  const filename = document?.attributes?.find(attribute => attribute.className === 'DocumentAttributeFilename')?.fileName;
  const size = Number(document?.size);
  if (post.className !== 'Message' || !Number.isInteger(post.id) || post.id <= 0 ||
      post.noforwards || post.groupedId != null || post.ttlPeriod || document?.className !== 'Document' ||
      !/^-?[0-9]{1,20}$/.test(mediaId ?? '') || !Number.isSafeInteger(size) || size <= 0 || size > 25 * 1024 * 1024 ||
      typeof post.message !== 'string' || post.message.length > 448 || (filename?.length ?? 0) > 192) return null;
  return { id: post.id, caption: post.message, mediaId, size, filename, mimeType: document.mimeType,
    entities: post.entities?.map(entity => Buffer.from(entity.getBytes()).toString('hex')) ?? [] };
}

async function stageHistory(history, limit) {
  const result = await history(0, limit);
  if (!Number.isInteger(result.pts) || !Array.isArray(result.messages)) return null;
  const posts = result.messages.filter(post => post.className !== 'MessageService').reverse().map(stagePost);
  if (posts.some(post => !post) || posts.some((post, index) => index && post.id <= posts[index - 1].id)) return null;
  return { head: result.messages[0]?.id ?? 0, pts: result.pts, posts };
}

// Errors that mean a cached peer or session can no longer be trusted.
const peerErrors = new Set(['CHANNEL_PRIVATE', 'CHANNEL_INVALID', 'INVITE_HASH_INVALID', 'INVITE_HASH_EXPIRED',
  'CHAT_ADMIN_REQUIRED', 'CHAT_WRITE_FORBIDDEN', 'USER_BANNED_IN_CHANNEL']);
const sessionErrors = new Set(['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'AUTH_KEY_DUPLICATED']);
const writeMethods = new Set(['messages.SendMedia', 'messages.SendMultiMedia', 'messages.SendMessage', 'messages.ForwardMessages', 'messages.EditMessage',
  'messages.CreateForumTopic', 'messages.EditForumTopic', 'channels.DeleteMessages', 'upload.SaveFilePart', 'upload.SaveBigFilePart']);

// With keepAliveMs, one authorized connection serves consecutive operations instead of reconnecting for each
// request, and the owner check and the invite resolution (messages.CheckChatInvite, which Telegram rate-limits
// hard) are reused for peerCacheMs. Every later RPC on a cached peer still fails closed if access is lost, and
// that failure drops the cache. Both default to 0: one connection and fresh checks per operation.
const operationContext = new AsyncLocalStorage();

export function telegramClient(config, makeClient = (session, options) =>
  new TelegramClient(session, config.apiId, config.apiHash, options)) {
  const keepAliveMs = config.keepAliveMs ?? 0;
  const peerCacheMs = config.peerCacheMs ?? 0;
  let pool;
  // The connection attempt in progress for the pooled session. Operations that start while it connects wait for
  // it instead of opening a second connection; it is abandoned only when every waiting operation has gone.
  let connecting;

  function close(entry) {
    if (!entry || entry.closed) return;
    entry.closed = true;
    clearTimeout(entry.idle);
    if (pool === entry) pool = undefined;
    void entry.client.destroy().catch(() => {});
  }

  // A connection that failed or timed out is never handed out again, but operations already running on it keep it
  // until the last one ends: one operation's deadline does not cut a read that runs beside it.
  function retire(entry) {
    entry.broken = true;
    if (pool === entry) pool = undefined;
    if (!entry.users) close(entry);
  }

  // A healthy pooled connection that no operation uses closes after keepAliveMs.
  function idle(entry) {
    clearTimeout(entry.idle);
    entry.idle = setTimeout(() => close(entry), keepAliveMs);
    entry.idle.unref?.();
  }

  // Hands a connection to an operation. `slot.entry` is set in the same step that counts the user, so a
  // cancellation at any later point releases exactly what was claimed.
  function claim(entry, slot) {
    clearTimeout(entry.idle);
    entry.users++;
    slot.entry = entry;
    return entry;
  }

  function join(attempt, signal, slot) {
    attempt.waiters++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = () => {
        if (settled) return false;
        settled = true;
        attempt.waiters--;
        signal.removeEventListener('abort', abort);
        return true;
      };
      const abort = () => {
        if (!settle()) return;
        reject(signal.reason);
        if (attempt.waiters) return;
        // The last waiter left: stop a pending attempt, or let a finished one idle like any pooled connection.
        if (!attempt.ready) {
          if (connecting === attempt) connecting = undefined;
          close(attempt.entry);
        } else if (!attempt.entry.users) pool === attempt.entry ? idle(attempt.entry) : close(attempt.entry);
      };
      signal.addEventListener('abort', abort, { once: true });
      attempt.promise.then(entry => {
        if (settle()) resolve(claim(entry, slot));
      }, error => {
        if (settle()) reject(error);
      });
    });
  }

  async function open(saved, signal, slot) {
    signal.throwIfAborted();
    if (pool && pool.saved === saved && !pool.broken) return claim(pool, slot);
    // Enrollment (no saved session) always gets its own short-lived connection.
    const shared = keepAliveMs > 0 && Boolean(saved);
    if (shared && connecting?.saved === saved && !connecting.entry.closed) return join(connecting, signal, slot);
    if (pool) retire(pool);
    const session = new StringSession(saved);
    const client = makeClient(session, {
      baseLogger: new Logger(LogLevel.NONE), connectionRetries: 1, requestRetries: 1,
      autoReconnect: false, catchUp: false, floodSleepThreshold: 0, timeout: 8,
      deviceModel: 'RHEA Telegram Sandbox',
    });
    const entry = { saved, client, session, chats: new Map(), owner: undefined, rpc: 0, users: 0 };
    const attempt = { saved, entry, waiters: 0, ready: false };
    attempt.promise = (async () => {
      try {
        await client.connect();
      } catch (error) {
        close(entry);
        throw error;
      }
      if (entry.closed) throw new Error('The reader connection closed while connecting.');
      // The adapter has no subscriptions. Prevent the client from repairing or polling account-wide updates.
      client.updateManager.stop();
      entry.api = api(entry);
      attempt.ready = true;
      if (shared) pool = entry;
      return entry;
    })();
    if (shared) {
      connecting = attempt;
      attempt.promise.catch(() => {}).finally(() => { if (connecting === attempt) connecting = undefined; });
    } else attempt.promise.catch(() => {});
    return join(attempt, signal, slot);
  }

  // One API per connection keeps its peer, owner and catalog caches. The signal and RPC counter of each call come
  // from the operation that made it (an async context), so two operations sharing the pooled connection never
  // abort or count each other's RPCs.
  function api(entry) {
    const { client, session } = entry;
    const invoke = async (query, options) => {
      const operation = operationContext.getStore();
      if (!operation) throw new Error('Telegram RPC outside an operation.');
      operation.signal.throwIfAborted();
      operation.sent++;
      entry.rpc++;
      const kind = writeMethods.has(query.className) ? 'write' : 'read';
      operation.onRpc?.(kind);
      try {
        return await client.invoke(new Api.InvokeWithoutUpdates({ query }), undefined, { ...options, abortSignal: operation.signal });
      } catch (error) {
        const code = error?.errorMessage;
        if (peerErrors.has(code)) entry.chats.clear();
        if (sessionErrors.has(code)) { entry.broken = true; entry.owner = undefined; }
        // Writes and reads are throttled separately by Telegram; the caller keeps the scope of the wait.
        if (error && typeof error === 'object') error.rheaScope = kind;
        throw error;
      }
    };
    const fresh = at => peerCacheMs > 0 && Date.now() - at < peerCacheMs;
    const owner = async () => {
      if (entry.owner && fresh(entry.owner.at)) return entry.owner;
      const [me] = await invoke(new Api.users.GetUsers({ id: [new Api.InputUserSelf()] }));
      entry.owner = { verified: Boolean(me && !me.bot && me.id?.toString() === config.ownerId),
        premium: me?.premium === true, at: Date.now() };
      return entry.owner;
    };
    const privateChat = async ({ inviteHash, channelId }, { refresh = false } = {}) => {
      const cached = entry.chats.get(inviteHash);
      if (!refresh && cached && fresh(cached.at) && cached.channel.id?.toString() === channelId) return cached.channel;
      const invite = await invoke(new Api.messages.CheckChatInvite({ hash: inviteHash }));
      const channel = invite.chat;
      if (invite.className !== 'ChatInviteAlready' || channel?.className !== 'Channel' ||
          channel.id?.toString() !== channelId || channel.left ||
          channel.username || channel.usernames?.some(item => item.active) || !channel.accessHash) {
        entry.chats.delete(inviteHash);
        return null;
      }
      entry.chats.set(inviteHash, { channel, at: Date.now() });
      return channel;
    };
    return build({ client, session, invoke, owner, privateChat });
  }

  function build({ client, session, invoke, owner, privateChat }) {
        const isOwner = async () => (await owner()).verified;
        const catalog = cloudCatalog(config, { Api, invoke, privateChat });
        const privateChannel = async scope => {
          const channel = await privateChat(scope);
          return channel?.broadcast === true && !channel.megagroup ? channel : null;
        };
        const peerFor = channel => new Api.InputPeerChannel({ channelId: channel.id, accessHash: channel.accessHash });
        const historyFor = peer => (offsetId, limit) => invoke(new Api.messages.GetHistory({
          peer, offsetId, limit, offsetDate: 0, addOffset: 0, maxId: 0, minId: 0, hash: 0,
        }));
        return {
          save: () => session.save(),
          sendCode: () => invoke(new Api.auth.SendCode({
            phoneNumber: config.phone, apiId: config.apiId, apiHash: config.apiHash, settings: new Api.CodeSettings({}),
          }), { maxRetryCount: 1 }),
          signIn: (code, hash) => invoke(new Api.auth.SignIn({
            phoneNumber: config.phone, phoneCodeHash: hash, phoneCode: code,
          })),
          async checkPassword(password) {
            const challenge = await invoke(new Api.account.GetPassword());
            return invoke(new Api.auth.CheckPassword({ password: await computeCheck(challenge, password) }));
          },
          logout: () => invoke(new Api.auth.LogOut()),
          async inventory() {
            if (!await isOwner()) return { state: 'account_mismatch' };
            const channel = await privateChannel(config);
            if (!channel) return { state: 'channel_unavailable' };
            return readInventory({
              channelId: config.channelId, protectedChannel: channel.noforwards,
              page: historyFor(peerFor(channel)),
            });
          },
          async canReadForum(scope) {
            if (!await isOwner()) return false;
            const channel = await privateChat(scope, { refresh: true });
            return Boolean(channel?.megagroup && channel.forum && !channel.broadcast);
          },
          async forumInventory(operation, input) {
            const backup = operation === 'forumtopics' && input.scope === 'backup';
            const forum = backup ? config.backupForum : config.forum;
            if (!forum) return { state: 'forum_disabled' };
            if (!await isOwner()) return { state: 'forum_unavailable' };
            const channel = await privateChat(forum);
            if (!channel?.megagroup || !channel.forum || channel.broadcast) return { state: 'forum_unavailable' };
            const peer = peerFor(channel);
            const read = forumReader({ ...config, forum }, {
              protected: channel.noforwards,
              topics: (offset, limit) => invoke(new Api.messages.GetForumTopics({
                peer, offsetDate: offset.date, offsetId: offset.id, offsetTopic: offset.topic, limit,
              })),
              async hasTopic(topicId) {
                const result = await invoke(new Api.messages.GetForumTopicsByID({ peer, topics: [topicId] }));
                return result.topics?.some(topic => topic.className === 'ForumTopic' && topic.id === topicId);
              },
              posts: (msgId, offsetId, limit, maxId = 0) => invoke(new Api.messages.GetReplies({
                peer, msgId, offsetId, limit, offsetDate: 0, addOffset: 0, maxId, minId: 0, hash: 0,
              })),
            });
            const result = await read(operation, input);
            if (backup && result.state === 'forum_topics') {
              result.forum.scope = 'backup';
              result.forum.topics = result.forum.topics.map(topic => ({ ...topic,
                ...(Number.isInteger(topic.topMessage) && topic.topMessage >= topic.id &&
                  { hasPublications: topic.topMessage > topic.id }),
              }));
            }
            return result;
          },
          async ensureLetterDestination({ letter, target, repairOfTopicId }) {
            const backup = target === 'backup';
            const forum = backup ? config.backupForum : config.forum;
            const blocked = reason => ({ state: 'rebuild_topic_blocked', reason });
            if (!forum) return blocked('unconfigured');
            if (!await isOwner()) return blocked('permission');
            const chat = await privateChat(forum, { refresh: true });
            if (!(chat?.creator || chat?.adminRights?.manageTopics) || !chat.megagroup || !chat.forum || chat.broadcast || chat.noforwards) return blocked('permission');
            const topics = new Map();
            let cursor = null;
            for (let page = 0; page < 12; page++) {
              const result = await this.forumInventory('forumtopics', { cursor, ...(backup && { scope: 'backup' }) });
              if (result.state !== 'forum_topics' || result.forum.channelId !== forum.channelId) return blocked('unverified');
              for (const topic of result.forum.topics) {
                if (topics.has(topic.id)) return blocked('incomplete');
                topics.set(topic.id, topic);
              }
              cursor = result.forum.next;
              if (cursor === null) break;
            }
            if (cursor !== null) return blocked('incomplete');
            const ready = topic => ({ state: 'rebuild_topic_ready', topic, channelId: forum.channelId });
            const candidates = [...topics.values()].map(topic => topic.hidden ? { ...topic, hidden: false, closed: true } : topic);
            const original = alphabeticDestination(letter, candidates, undefined, backup ? 'letter' : 'replacement');
            const title = repairOfTopicId ? repairTopicTitle(letter, repairOfTopicId) : letterTopicTitle(letter, !backup);
            if (repairOfTopicId && (original.topic?.id !== repairOfTopicId || topics.get(repairOfTopicId)?.hidden ||
                !['found', 'closed'].includes(original.state))) {
              return blocked('unverified');
            }
            const drafts = repairOfTopicId ? candidates.filter(topic => topic.title === title) : [];
            const existing = !repairOfTopicId ? original : drafts.length > 1 ? { state: 'ambiguous' } :
              drafts.length === 1 ? { state: drafts[0].closed ? 'closed' : 'found', topic: drafts[0] } : { state: 'missing' };
            if (existing.state === 'found') return ready(existing.topic);
            const peer = peerFor(chat);
            const verifyOpen = async (id, title) => {
              const result = await invoke(new Api.messages.GetForumTopicsByID({ peer, topics: [id] }));
              const topic = result?.topics?.find(item => item.className === 'ForumTopic' && item.id === id &&
                item.title === title && !item.closed && !item.hidden);
              return topic ? ready(topic) : blocked('unverified');
            };
            if (existing.state === 'closed') {
              const topic = existing.topic && topics.get(existing.topic.id);
              if (!topic || topic.hidden) return blocked(topic ? 'closed' : 'ambiguous');
              const { id, title } = topic;
              const history = await invoke(new Api.messages.GetReplies({ peer, msgId: id, offsetId: 0, limit: 2,
                offsetDate: 0, addOffset: 0, maxId: 0, minId: 0, hash: 0 }));
              const empty = topicEmptiness(history, id, forum.channelId);
              if (empty !== 'empty') return blocked(empty);
              await invoke(new Api.messages.EditForumTopic({ peer, topicId: id, closed: false }), { maxRetryCount: 0 });
              return verifyOpen(id, title);
            }
            if (existing.state !== 'missing') return blocked('ambiguous');
            const randomId = randomBytes(8).readBigInt64LE();
            const result = await invoke(new Api.messages.CreateForumTopic({ peer, title, randomId }), { maxRetryCount: 0 });
            const id = result?.updates?.find(update => update.className === 'UpdateMessageID' &&
              update.randomId?.toString() === randomId.toString())?.id ??
              result?.updates?.find(update => update.message?.action?.className === 'MessageActionTopicCreate' &&
                update.message.action.title === title && update.message.peerId?.channelId?.toString() === forum.channelId)?.message.id;
            if (!Number.isInteger(id) || id <= 1) return blocked('unverified');
            return verifyOpen(id, title);
          },
          // A dedicated forum accepts writes. The library forum serves organized topics in read-only mode.
          async cloud() {
            if (!config.cloud) return null;
            const account = await owner();
            if (!account.verified) return null;
            const channel = await privateChat(config.cloud);
            if (!channel?.megagroup || !channel.forum || channel.broadcast) return null;
            return cloudSession({ Api, invoke, channel, readOnly: config.cloud.readOnly, premium: account.premium });
          },
          async cloudCatalog() {
            return config.cloudViewOnly && await isOwner() ? catalog : null;
          },
          async hostingMirror({ letter, topic, destinationTopic }) {
            if (!config.cloudMirror || !forumLetter(letter) || !forumId(topic) ||
                !config.cloud || config.cloud.readOnly || !config.forum ||
                config.cloud.channelId === config.forum.channelId || !await isOwner()) return null;
            const channel = await privateChat(config.cloud);
            if (!channel?.megagroup || !channel.forum || channel.noforwards ||
                !(channel.creator || channel.adminRights?.manageTopics)) return null;
            const session = cloudSession({ Api, invoke, channel, catalogKey: config.key, includeHidden: true });
            const title = letterTopicTitle(letter);
            if (destinationTopic === undefined) {
              const snapshot = await session.scanTopics(120, 3);
              const sameTitle = snapshot.topics.filter(row => row.title === title);
              if (snapshot.partial || sameTitle.length > 1 || sameTitle[0]?.closed) return null;
              destinationTopic = sameTitle[0]?.id;
              if (destinationTopic === undefined) {
                destinationTopic = (await session.createFolder({ name: title })).folder?.id;
              }
            }
            if (!forumId(destinationTopic) || destinationTopic <= 1) return null;
            const transport = await openMirror({ source: { ...config.forum, topicId: topic },
              destination: { ...config.cloud, topicId: destinationTopic }, hosting: { title } }, privateChat, peerFor, invoke);
            return { ...transport, destinationTopic };
          },
          async catalogCaptions(input) {
            if (!config.rebuildEnabled || input.channelId !== config.forum?.channelId || !await isOwner()) {
              return { state: 'not_allowed' };
            }
            const channel = await privateChat(config.forum);
            return editCatalogCaptions(channel, channel && peerFor(channel), input, invoke);
          },
          async mirror() {
            if (!config.mirror || !await isOwner()) return null;
            return openMirror(config.mirror, privateChat, peerFor, invoke, (media, options) => client.iterDownload(media, options));
          },
          async organize(scope) {
            if (!(scope.rebuild ? config.rebuildEnabled : config.organizationEnabled) || !await isOwner()) return null;
            return openMirror(scope, privateChat, peerFor, invoke);
          },
          async staging() {
            if (!config.staging || !await isOwner()) return null;
            const source = await privateChannel(config);
            const destination = await privateChannel(config.staging);
            if (!source || !destination || source.noforwards || destination.noforwards ||
                (!destination.creator && !destination.adminRights?.postMessages)) return null;
            const fromPeer = peerFor(source);
            const toPeer = peerFor(destination);
            return {
              sourceTitle: source.title,
              destinationTitle: destination.title,
              readSource: () => stageHistory(historyFor(fromPeer), 3),
              readDestination: () => stageHistory(historyFor(toPeer), 8),
              async copy(id, randomId) {
                const result = await invoke(new Api.messages.ForwardMessages({
                  fromPeer, toPeer, id: [id], randomId: [randomId], dropAuthor: true, silent: true,
                }), { maxRetryCount: 1 });
                return result.updates?.find(update => update.className === 'UpdateMessageID' &&
                  update.randomId?.toString() === randomId.toString())?.id;
              },
              async verifyMedia(id) {
                const result = await invoke(new Api.channels.GetMessages({
                  channel: new Api.InputChannel({ channelId: destination.id, accessHash: destination.accessHash }),
                  id: [new Api.InputMessageID({ id })],
                }));
                const post = result.messages?.find(message => message.id === id);
                if (!post || !stagePost(post)) return false;
                for await (const bytes of client.iterDownload(post.media, { limit: 1, requestSize: 4096 })) {
                  return bytes.length > 0;
                }
                return false;
              },
            };
          },
        };
  }

  // The control decides which operations may overlap (a read-only inventory beside a background batch). The deadline
  // bounds each operation; a background batch may ask for a longer one. A timed-out or failed connection is never
  // reused, and it closes when its last operation ends.
  return async function withClient(saved, operation, { deadline = 22_000, onRpc, signal } = {}) {
    const controller = new AbortController();
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let abort;
    const slot = {};
    const context = { signal: active, onRpc, sent: 0 };
    let reusable = true;
    const timer = setTimeout(() => controller.abort(new Error('Provider deadline exceeded.')), deadline);
    try {
      active.throwIfAborted();
      const interrupted = new Promise((_, reject) => {
        abort = () => reject(active.reason);
        active.addEventListener('abort', abort, { once: true });
      });
      const task = (async () => {
        const entry = await open(saved, active, slot);
        active.throwIfAborted();
        return operationContext.run(context, () => operation(entry.api));
      })();
      return await Promise.race([task, interrupted]);
    } catch (error) {
      // An operation that never sent an RPC leaves the connection as it found it (for example, one cancelled while
      // it waited for the connection). After an RPC, only a Telegram answer proves the connection is still sound.
      reusable = context.sent === 0 || (!active.aborted && typeof error?.errorMessage === 'string');
      throw error;
    } finally {
      clearTimeout(timer);
      if (abort) active.removeEventListener('abort', abort);
      const { entry } = slot;
      if (entry) {
        entry.users--;
        if (pool !== entry || entry.broken || !reusable) retire(entry);
        else if (!entry.users) idle(entry);
      }
    }
  };
}
