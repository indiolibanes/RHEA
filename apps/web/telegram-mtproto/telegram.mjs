import { Api, TelegramClient } from 'teleproto';
import { Logger, LogLevel } from 'teleproto/extensions/Logger';
import { computeCheck } from 'teleproto/Password';
import { StringSession } from 'teleproto/sessions';
import { readInventory } from './inventory.mjs';
import { forumReader } from './forum.mjs';
import { editCatalogCaptions } from './catalog-captions.mjs';
import { openMirror } from './mirror-messages.mjs';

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
const writeMethods = new Set(['messages.SendMedia', 'messages.SendMultiMedia', 'messages.SendMessage', 'messages.ForwardMessages', 'messages.EditMessage']);

// With keepAliveMs, one authorized connection serves consecutive operations instead of reconnecting for each
// request, and the owner check and the invite resolution (messages.CheckChatInvite, which Telegram rate-limits
// hard) are reused for peerCacheMs. Every later RPC on a cached peer still fails closed if access is lost, and
// that failure drops the cache. Both default to 0: one connection and fresh checks per operation.
export function telegramClient(config, makeClient = (session, options) =>
  new TelegramClient(session, config.apiId, config.apiHash, options)) {
  const keepAliveMs = config.keepAliveMs ?? 0;
  const peerCacheMs = config.peerCacheMs ?? 0;
  let pool;

  function close(entry) {
    if (!entry) return;
    clearTimeout(entry.idle);
    if (pool === entry) pool = undefined;
    void entry.client.destroy().catch(() => {});
  }

  async function open(saved) {
    if (pool && pool.saved === saved && !pool.broken) {
      clearTimeout(pool.idle);
      return pool;
    }
    close(pool);
    const session = new StringSession(saved);
    const client = makeClient(session, {
      baseLogger: new Logger(LogLevel.NONE), connectionRetries: 1, requestRetries: 1,
      autoReconnect: false, catchUp: false, floodSleepThreshold: 0, timeout: 8,
      deviceModel: 'RHEA Telegram Sandbox',
    });
    const entry = { saved, client, session, chats: new Map(), owner: undefined, rpc: 0 };
    await client.connect();
    // The adapter has no subscriptions. Prevent the client from repairing or polling account-wide updates.
    client.updateManager.stop();
    entry.api = api(entry);
    // Enrollment (no saved session) always gets its own short-lived connection.
    if (keepAliveMs > 0 && saved) pool = entry;
    return entry;
  }

  function api(entry) {
    const { client, session } = entry;
    const invoke = async (query, options) => {
      entry.rpc++;
      const kind = writeMethods.has(query.className) ? 'write' : 'read';
      entry.onRpc?.(kind);
      try {
        return await client.invoke(new Api.InvokeWithoutUpdates({ query }), undefined, options);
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
    const isOwner = async () => {
      if (entry.owner && fresh(entry.owner.at)) return entry.owner.value;
      const [me] = await invoke(new Api.users.GetUsers({ id: [new Api.InputUserSelf()] }));
      const value = Boolean(me && !me.bot && me.id?.toString() === config.ownerId);
      entry.owner = { value, at: Date.now() };
      return value;
    };
    const privateChat = async ({ inviteHash, channelId }) => {
      const cached = entry.chats.get(inviteHash);
      if (cached && fresh(cached.at) && cached.channel.id?.toString() === channelId) return cached.channel;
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
    return build({ client, session, invoke, isOwner, privateChat });
  }

  function build({ client, session, invoke, isOwner, privateChat }) {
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
              posts: (msgId, offsetId, limit) => invoke(new Api.messages.GetReplies({
                peer, msgId, offsetId, limit, offsetDate: 0, addOffset: 0, maxId: 0, minId: 0, hash: 0,
              })),
            });
            const result = await read(operation, input);
            if (backup && result.state === 'forum_topics') result.forum.scope = 'backup';
            return result;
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

  // One operation at a time (the control serializes them). The deadline bounds the whole operation; a background
  // batch may ask for a longer one. A timed-out or failed connection is never reused.
  return async function withClient(saved, operation, { deadline = 22_000, onRpc } = {}) {
    let timer;
    let entry;
    // Only a Telegram RPC error (it carries errorMessage) leaves the connection usable.
    let reusable = true;
    try {
      const task = (async () => {
        entry = await open(saved);
        entry.onRpc = onRpc;
        return operation(entry.api);
      })();
      return await Promise.race([task, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Provider deadline exceeded.')), deadline);
      })]);
    } catch (error) {
      reusable = typeof error?.errorMessage === 'string';
      throw error;
    } finally {
      clearTimeout(timer);
      if (entry) {
        entry.onRpc = undefined;
        if (pool !== entry || entry.broken || !reusable) close(entry);
        else {
          entry.idle = setTimeout(() => close(entry), keepAliveMs);
          entry.idle.unref?.();
        }
      }
    }
  };
}
