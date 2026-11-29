import { Api } from 'teleproto';
import { captionWithCoverDetails, captionWithReleaseName, hasCoverDetails, hasReleaseCaption } from '../src/rhea/library/catalog-caption-contract.mjs';
import { belongsToGeneral } from './forum.mjs';

const refused = new Set(['CHAT_ADMIN_REQUIRED', 'CHAT_WRITE_FORBIDDEN', 'MESSAGE_EDIT_TIME_EXPIRED',
  'MESSAGE_AUTHOR_REQUIRED', 'MEDIA_CAPTION_TOO_LONG', 'MESSAGE_TOO_LONG', 'ENTITY_BOUNDS_INVALID']);
const coverMedia = message => message.media?.photo?.id?.toString() ??
  (message.media?.document?.mimeType?.startsWith('image/') ? message.media.document.id?.toString() : undefined);
const filenameOf = message => message.media?.document?.attributes
  ?.find(attribute => attribute.className === 'DocumentAttributeFilename')?.fileName;
const belongsTo = (message, { channelId, topicId }) => {
  if (message?.className !== 'Message' || message.id <= topicId ||
      message.peerId?.channelId?.toString() !== channelId) return false;
  return topicId === 1 ? belongsToGeneral(message) :
    (message.replyTo?.replyToTopId ?? message.replyTo?.replyToMsgId) === topicId;
};

export async function editCatalogCaptions(chat, peer, input, invoke) {
  if (!chat?.creator || !chat.megagroup || !chat.forum || chat.broadcast || chat.noforwards ||
      chat.id?.toString() !== input.channelId) return { state: 'forum_unavailable' };
  const channel = new Api.InputChannel({ channelId: chat.id, accessHash: chat.accessHash });
  async function read(ids) {
    const result = await invoke(new Api.channels.GetMessages({ channel, id: ids.map(id => new Api.InputMessageID({ id })) }));
    return new Map((result.messages ?? []).map(message => [message.id, message]));
  }
  const messages = await read(input.posts.map(post => post.id));
  const edited = [];
  const results = [];
  for (const post of input.posts) {
    const row = { id: post.id, outcome: 'changed' };
    results.push(row);
    const message = messages.get(post.id);
    if (post.kind === 'cover') {
      // A cover keeps its own caption and entities; the technical sheet is appended below it, once.
      const mediaId = belongsTo(message, input) ? coverMedia(message) : undefined;
      if (!mediaId) continue;
      if (hasCoverDetails(message.message)) { row.outcome = 'current'; continue; }
      if ((message.message ?? '') !== post.caption) continue;
      const caption = captionWithCoverDetails(post.caption, post.details);
      if (caption.length > 1024 || message.noforwards || message.ttlPeriod || message.fwdFrom || message.viaBotId || message.replyMarkup) {
        row.outcome = 'ineligible';
        continue;
      }
      try {
        await invoke(new Api.messages.EditMessage({ peer, id: post.id, message: caption, entities: message.entities ?? [] }), { maxRetryCount: 1 });
        edited.push({ post, row, caption, mediaId, cover: true });
      } catch (error) {
        if (error?.errorMessage === 'MESSAGE_NOT_MODIFIED') { edited.push({ post, row, caption, mediaId, cover: true }); continue; }
        if (!refused.has(error?.errorMessage)) throw error;
        row.outcome = 'ineligible';
      }
      continue;
    }
    if (!belongsTo(message, input) || filenameOf(message) !== post.filename) continue;
    const caption = captionWithReleaseName(post.name, post.caption);
    if (hasReleaseCaption(message.message, post.name)) {
      if (message.message === caption) row.outcome = 'current';
      continue;
    }
    if ((message.message ?? '') !== post.caption) continue;
    if (caption.length > 1024 || message.noforwards || message.ttlPeriod || message.media?.ttlSeconds ||
        message.fwdFrom || message.viaBotId || message.replyMarkup) {
      row.outcome = 'ineligible';
      continue;
    }
    try {
      const prefix = caption.length - post.caption.length;
      const entities = (message.entities ?? []).map(entity =>
        Object.assign(Object.create(Object.getPrototypeOf(entity)), entity, { offset: entity.offset + prefix }));
      await invoke(new Api.messages.EditMessage({ peer, id: post.id, message: caption, entities }), { maxRetryCount: 1 });
      edited.push({ post, row, caption, mediaId: message.media.document.id?.toString() });
    } catch (error) {
      if (error?.errorMessage === 'MESSAGE_NOT_MODIFIED') {
        edited.push({ post, row, caption, mediaId: message.media.document.id?.toString() });
        continue;
      }
      if (!refused.has(error?.errorMessage)) throw error;
      row.outcome = 'ineligible';
    }
  }
  if (edited.length) {
    const updated = await read(edited.map(({ post }) => post.id));
    for (const { post, row, caption, mediaId, cover } of edited) {
      const message = updated.get(post.id);
      if (!belongsTo(message, input) || message.message !== caption) continue;
      if (cover ? coverMedia(message) === mediaId :
        filenameOf(message) === post.filename && message.media.document.id?.toString() === mediaId) row.outcome = 'updated';
    }
  }
  return { state: 'catalog_captions', results };
}
