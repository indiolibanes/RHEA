import { Api } from 'teleproto';
import { forumId, forumPageSize, previousTopicSuffix, repairTopicTitle } from '../src/rhea/library/forum-contract.mjs';
import { mirrorLimit, mirrorTestTopic } from '../src/rhea/library/mirror-contract.mjs';
import { insertedCovers, rebuildIntakeScan, rebuildLimit, rebuildPublicationLimit } from '../src/rhea/library/organization-contract.mjs';
import { captionWithReleaseName, hasReleaseCaption } from '../src/rhea/library/catalog-caption-contract.mjs';
import { alphabeticDestination } from '../src/rhea/library/anime-enrichment.mjs';
import { belongsToGeneral, topicEmptiness, topicPageRows } from './forum.mjs';

export class MirrorPreflightError extends Error {
  constructor(side, code, postId, detail, context = {}) {
    super('Mirror preflight could not be verified.');
    this.issue = postId === undefined ? { side, code, ...(detail && { detail }) } : { side, code, postId, detail };
    Object.assign(this.issue, context);
  }
}

const albumMargin = 10; // An album holds at most ten posts, so one starting below the oldest selected file fits in this margin.
const unavailablePeer = new Set(['CHANNEL_PRIVATE', 'CHANNEL_INVALID', 'INVITE_HASH_INVALID', 'INVITE_HASH_EXPIRED']);
const fixtureBytes = 25 * 1024 ** 2;
const largeFixtureBytes = 4 * 1024 ** 3;
const reusable = media => /^-?[0-9]{1,20}$/.test(media?.id?.toString() ?? '') &&
  media.fileReference?.length > 0 && Boolean(media.accessHash);
const copyableEntities = new Set(['MessageEntityBold', 'MessageEntityItalic', 'MessageEntityUnderline',
  'MessageEntityStrike', 'MessageEntitySpoiler', 'MessageEntityCode', 'MessageEntityPre',
  'MessageEntityUrl', 'MessageEntityTextUrl', 'MessageEntityBlockquote', 'MessageEntityCustomEmoji',
  'MessageEntityFormattedDate', 'MessageEntityMention', 'MessageEntityHashtag', 'MessageEntityCashtag',
  'MessageEntityEmail', 'MessageEntityPhone', 'MessageEntityBotCommand']);

function entitySignature(text, entities, reject) {
  if (!Array.isArray(entities)) return reject('text_entity');
  // Telegram expresses ranges in UTF-16 units. A range cannot split a surrogate pair.
  const splitsCharacter = index => text.charCodeAt(index - 1) >= 0xD800 && text.charCodeAt(index - 1) <= 0xDBFF &&
    text.charCodeAt(index) >= 0xDC00 && text.charCodeAt(index) <= 0xDFFF;
  const signature = [];
  for (const entity of entities) {
    if (entity?.className === 'MessageEntityMentionName') return reject('text_mention');
    if (!copyableEntities.has(entity?.className)) return reject('text_entity');
    const { offset, length } = entity;
    const end = offset + length;
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 1 ||
        end > text.length || splitsCharacter(offset) || splitsCharacter(end)) return reject('text_bounds');
    try {
      signature.push(Buffer.from(entity.getBytes()).toString('hex'));
    } catch {
      return reject('text_entity');
    }
  }
  return signature;
}

// Telegram can add a hashtag to a caption that was sent with the very same text.
const hashtagCharacter = '[\\p{L}\\p{M}\\p{Nd}_\\u00b7\\u200c\\u0d80-\\u0dff]';
const hashtag = new RegExp('^#(?=' + hashtagCharacter + '*\\p{L})' + hashtagCharacter + '{1,256}(?:@[A-Za-z0-9_]{3,32})?$', 'u');
const beforeHashtag = new RegExp(hashtagCharacter + '$', 'u');
const afterHashtag = new RegExp('^(?:' + hashtagCharacter + '|[@#])', 'u');
const linkStyles = new Set(['MessageEntityBold', 'MessageEntityItalic', 'MessageEntityUnderline',
  'MessageEntityStrike', 'MessageEntitySpoiler', 'MessageEntityBlockquote']);
const visibleWebUrl = /^(?:https?:\/\/)?(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:\p{L}{2,}|xn--[a-z0-9-]+)(?::\d{1,5})?(?:[/?#][^\s<>"`\\\p{Cc}\p{Cf}]*)?$/iu;

function wholeWebUrl(text, start, end) {
  const token = text.slice(start, end);
  if (!visibleWebUrl.test(token) || /[\p{L}\p{M}\p{N}_@./-]$/u.test(text.slice(0, start)) ||
      /^(?:[\p{L}\p{M}\p{N}_@/#%&=+-]|[.?:][^\s)\]}>,;!?])/u.test(text.slice(end))) return false;
  return URL.canParse(/^https?:\/\//iu.test(token) ? token : 'https://' + token);
}

function hashtagAt(text, start, end) {
  const token = text.slice(start, end);
  if (hashtag.test(token) && !beforeHashtag.test(text.slice(0, start)) && !afterHashtag.test(text.slice(end))) return token;
}

function addedPlainLink(entity, text, original, entities) {
  const { offset, length, className } = entity;
  const end = offset + length;
  const approvedText = original.contents.text;
  const conflicts = other => !linkStyles.has(other.className) &&
    other.offset < end && other.offset + other.length > offset;

  if (className === 'MessageEntityPhone' || className === 'MessageEntityMention' || className === 'MessageEntityUrl') {
    const token = text.slice(offset, end);
    // Telegram supplies validated UTF-16 ranges for Phone with no separate dial target.
    // Its detector can link only part of a number or include local separators.
    const detectable = className === 'MessageEntityPhone' ? /\p{Nd}/u.test(token) :
      className === 'MessageEntityUrl' ? wholeWebUrl(text, offset, end) :
      /^@[A-Za-z][A-Za-z0-9_]{4,31}$/u.test(token) &&
      (offset === 0 || /[\s([{]/u.test(text[offset - 1])) &&
      (end === text.length || /[\s)\]}]/u.test(text[end]));
    return text === approvedText && detectable &&
      !(original.message?.entities ?? []).some(conflicts) && !entities.some(other => other !== entity && conflicts(other));
  }
  if (className !== 'MessageEntityHashtag') return false;
  const token = hashtagAt(text, offset, end);
  return token && (text === approvedText || token === hashtagAt(approvedText, offset, end)) &&
    !(original.message?.entities ?? []).some(conflicts);
}

// Keep the approved entities, their order and any duplicates visible to the comparison.
function comparedEntities(original, copy) {
  const { contents, message } = copy;
  const all = contents.entities.map((_, index) => index);
  const entities = message?.entities;
  if (contents.entities.length <= original.contents.entities.length || !Array.isArray(entities) || entities.length !== contents.entities.length) return all;
  const approved = new Set(original.contents.entities);
  const skipped = new Set();
  return all.filter(index => {
    const signature = contents.entities[index];
    if (approved.has(signature) || skipped.has(signature) ||
        !addedPlainLink(entities[index], contents.text, original, entities)) return true;
    skipped.add(signature);
    return false;
  });
}

const characterClass = text => /^\p{Z}/u.test(text) || /^[\t\n\r]/.test(text) ? 'space' : /^\p{Cc}/u.test(text) ? 'control' :
  /^\p{Cf}/u.test(text) ? 'format' : /^\p{L}/u.test(text) ? 'letter' : /^\p{M}/u.test(text) ? 'mark' :
    /^\p{N}/u.test(text) ? 'number' : /^\p{P}/u.test(text) ? 'punctuation' : /^\p{S}/u.test(text) ? 'symbol' : text ? 'other' : 'end';

const entityKinds = post => {
  const entities = post.message?.entities;
  if (!Array.isArray(entities) || entities.length !== post.contents.entities.length) return undefined;
  return entities.map(entity => String(entity?.className ?? '').replace(/^MessageEntity/, ''));
};

// Which parts of one copied post differ from the approved source. Only categories, positions and counts are
// reported: never caption text, file names, identifiers or credentials.
export function postDifference(original, copy, parent) {
  const indices = comparedEntities(original, copy);
  const received = { ...copy.contents, ...(original.coverUrl && { mediaId: undefined }),
    entities: indices.map(index => copy.contents.entities[index]) };
  const expected = original.contents;
  const difference = {};
  const fields = [];
  if (received.text !== expected.text) {
    fields.push('text');
    let at = 0;
    for (const character of expected.text) {
      if (character.codePointAt(0) !== received.text.codePointAt(at)) break;
      at += character.length;
    }
    const classAt = text => at < text.length ? characterClass(String.fromCodePoint(text.codePointAt(at))) : 'end';
    Object.assign(difference, { textAt: at, textDelta: received.text.length - expected.text.length,
      textFrom: classAt(expected.text), textTo: classAt(received.text) });
  }
  if (JSON.stringify(received.entities) !== JSON.stringify(expected.entities)) {
    fields.push('format');
    const approved = new Map();
    for (const signature of expected.entities) approved.set(signature, (approved.get(signature) ?? 0) + 1);
    const approvedKinds = entityKinds(original);
    const receivedKinds = entityKinds(copy);
    const kinds = new Set();
    let extra = 0;
    for (const index of indices) {
      const left = approved.get(copy.contents.entities[index]) ?? 0;
      if (left) { approved.set(copy.contents.entities[index], left - 1); continue; }
      extra++;
      if (receivedKinds?.[index]) kinds.add(receivedKinds[index]);
    }
    const missing = [...approved.values()].reduce((sum, count) => sum + count, 0);
    for (const [index, signature] of original.contents.entities.entries()) {
      if (approved.get(signature) > 0 && approvedKinds?.[index]) kinds.add(approvedKinds[index]);
    }
    if (!extra && !missing) {
      for (const [position, index] of indices.entries()) {
        if (received.entities[position] !== expected.entities[position] && receivedKinds?.[index]) kinds.add(receivedKinds[index]);
      }
    }
    Object.assign(difference, { formatExtra: extra, formatMissing: missing, ...(kinds.size && { formatKinds: [...kinds].sort() }) });
  }
  // Everything besides the text and its entities describes the attached file or photo, whatever keys it gains.
  if (Object.keys({ ...received, ...expected }).some(key => !['text', 'entities'].includes(key) && received[key] !== expected[key])) fields.push('attachment');
  if (copy.parent !== parent) fields.push('reply');
  if ((original.album === null) !== (copy.album === null)) fields.push('album');
  return fields.length ? { fields, ...difference } : undefined;
}

function describeDocument(media, reject, byteLimit) {
  const { document } = media;
  if (media.voice || media.round || document?.className !== 'Document') return reject('media_type');
  if (!reusable(document)) return reject('media_reference');
  const { mimeType } = document;
  if (typeof mimeType !== 'string') return reject('media_type');
  const video = media.video === true || (mimeType.startsWith('video/') &&
    document.attributes?.some(attribute => attribute.className === 'DocumentAttributeVideo' && !attribute.roundMessage));
  if (!video && (media.altDocuments?.length || media.videoCover || media.videoTimestamp != null)) return reject('media_type');
  const filename = document.attributes?.find(attribute => attribute.className === 'DocumentAttributeFilename')?.fileName;
  if ((!video || filename != null) && (typeof filename !== 'string' || !filename || filename.length > 512)) return reject('filename');
  const size = Number(document.size);
  if (!Number.isSafeInteger(size) || size < 1 || size > byteLimit) return reject('file_size');
  const cover = media.videoCover;
  if (cover && (cover.className !== 'Photo' || !reusable(cover))) return reject('media_reference');
  const timestamp = media.videoTimestamp ?? 0;
  if (!Number.isInteger(timestamp) || timestamp < 0 || timestamp > 2_147_483_647) return reject('media_type');
  return { kind: video ? 'video' : 'document', mediaId: document.id.toString(), filename, size, mimeType,
    spoiler: Boolean(media.spoiler), ...(cover && { videoCoverId: cover.id.toString() }),
    ...(timestamp && { videoTimestamp: timestamp }) };
}

function describe(message, topicId, reject, byteLimit) {
  const reply = topicId === 1 && belongsToGeneral(message) ?
    { ...message.replyTo, replyToTopId: 1, replyToMsgId: message.replyTo?.replyToMsgId ?? 1 } : message.replyTo;
  const parent = reply?.replyToMsgId ?? (reply?.forumTopic && reply.replyToTopId === topicId ? topicId : undefined);
  if ((reply?.replyToTopId ?? parent) !== topicId || !forumId(parent) || reply.replyToPeerId ||
      reply.replyFrom || reply.replyMedia || reply.quoteText || reply.quoteEntities?.length || reply.quote) return reject('reply');
  if (message.noforwards || message.ttlPeriod || message.media?.ttlSeconds) return reject('protected_or_temporary');
  if (message.viaBotId || message.fwdFrom || message.replyMarkup) return reject('forwarded_or_bot');
  if (typeof message.message !== 'string') return reject('text_format');
  if (message.message.length > 4096) return reject('text_length');
  const entities = entitySignature(message.message, message.entities ?? [], reject);
  if (!entities) return null;
  const contents = { text: message.message, entities, kind: 'text' };
  const media = message.media;
  if (media && media.className !== 'MessageMediaEmpty') {
    if (media.className === 'MessageMediaDocument') {
      const document = describeDocument(media, reject, byteLimit);
      if (!document) return null;
      Object.assign(contents, document);
    } else if (media.className === 'MessageMediaPhoto' && media.photo?.className === 'Photo') {
      if (!reusable(media.photo)) return reject('media_reference');
      Object.assign(contents, { kind: 'photo', mediaId: media.photo.id.toString(), spoiler: Boolean(media.spoiler) });
    } else {
      return reject('media_type');
    }
  }
  if (message.invertMedia && contents.kind !== 'text') contents.invertMedia = true;
  if (contents.kind === 'text' && !contents.text.trim()) return reject('text_format');
  const album = message.groupedId?.toString() ?? null;
  if (album !== null && !/^-?[0-9]{1,20}$/.test(album)) return reject('media_type');
  return { id: message.id, parent: parent === topicId ? null : parent, album, contents, message };
}

export function topicSnapshot(result, channelId, topicId, reject = () => null, byteLimit = fixtureBytes, limit = mirrorLimit) {
  if (result?.inexact || result?.offsetIdOffset > 0 || !Array.isArray(result?.messages)) return reject('history_unverified');
  // The unpaged MTProto constructor carries all messages and has no count.
  const count = result.className === 'messages.Messages' ? result.messages.length : result.count;
  if (!Number.isInteger(count) || count < 0) return reject('history_unverified');
  if (result.messages.length > limit + 1 || count > limit + 1) return reject('history_limit');
  if (count > result.messages.length + 1) return reject('history_unverified');
  const posts = [];
  let previous = Infinity;
  for (const message of result.messages) {
    const { id } = message;
    if (!forumId(id) || id >= previous || id < topicId || message.peerId?.channelId?.toString() !== channelId) {
      return reject('history_unverified');
    }
    previous = id;
    if (id === topicId && message.className === 'MessageService') continue;
    if (id === topicId || message.className !== 'Message') return reject('unsupported_post', id, 'service_event');
    const post = describe(message, topicId, detail => reject('unsupported_post', id, detail), byteLimit);
    if (!post) return null;
    posts.push(post);
  }
  if (posts.length > limit) return reject('history_limit');
  return posts.reverse();
}

export function mirrorUnits(posts, reject = () => null) {
  const ids = new Set();
  const albums = new Set();
  const units = [];
  for (const post of posts) {
    if (ids.has(post.id)) return reject('invalid_selection', post.id);
    if (post.parent !== null && !ids.has(post.parent)) {
      const targetIsSelected = posts.some(candidate => candidate.id === post.parent);
      return reject(targetIsSelected ? 'reply_order' : 'reply_target_missing', post.id, post.parent);
    }
    ids.add(post.id);
    const previous = units.at(-1);
    if (post.album !== null && previous?.[0].album === post.album) {
      if (previous.length === 10 || previous[0].parent !== post.parent ||
          previous[0].contents.kind !== post.contents.kind ||
          previous[0].contents.invertMedia !== post.contents.invertMedia ||
          previous.some(item => item.id === post.parent)) return reject('invalid_album', post.id, previous[0].id);
      previous.push(post);
    } else {
      if (albums.has(post.album)) return reject('album_order', post.id);
      if (post.album !== null && post.contents.kind === 'text') return reject('invalid_album', post.id);
      if (post.album !== null) albums.add(post.album);
      units.push([post]);
    }
  }
  const single = units.find(unit => unit[0].album !== null && unit.length < 2);
  return single ? reject('invalid_album', single[0].id) : units;
}

// Use the planned title order as a priority. An album is a single unit and each reply follows its parent.
function rebuildTimeline(current, incoming, { order, coverIds = [], blockIds, excludeIds = [], currentTopicId, sourceTopicId }) {
  const excluded = new Set(excludeIds);
  const kept = current.filter(post => !excluded.has(post.id));
  if (kept.length + excluded.size !== current.length) throw new MirrorPreflightError('source', 'selection_changed');
  const posts = [...kept, ...incoming];
  const byId = new Map(posts.map(post => [post.id, post]));
  if (order.length !== posts.length || byId.size !== posts.length || order.some(id => !byId.has(id))) {
    throw new MirrorPreflightError('source', 'selection_changed');
  }
  const covers = new Set(coverIds);
  const starts = new Set(blockIds);
  const blockById = new Map();
  if (blockIds) {
    let block = 0;
    for (const id of order) {
      if (starts.has(id)) block++;
      blockById.set(id, block);
    }
  }
  const albums = new Map();
  const units = new Map();
  // A single original album can contain more than one edition or fansub. Each planned block gets its own
  // output album, with its own cover or release label first and archive parts in the approved order.
  for (const post of blockIds ? order.map(id => byId.get(id)) : posts) {
    const album = post.album !== null && blockIds ? post.album + ':' + blockById.get(post.id) : post.album;
    if (album !== null && !albums.has(album)) albums.set(album, []);
    const unit = album === null ? [] : albums.get(album);
    // A later work's cover cannot precede its block just to receive a reply from an earlier work.
    const detachedReply = covers.has(post.parent) && blockById.get(post.id) < blockById.get(post.parent);
    unit.push(detachedReply ? { ...post, parent: null, detachedReplyTo: post.parent } : post);
    units.set(post.id, unit);
  }
  if (blockIds) {
    for (const [album, unit] of albums) {
      for (const [index, post] of unit.entries()) unit[index] = { ...post, album: unit.length === 1 ? null : album };
    }
  }
  const intakeIds = new Set(incoming.map(post => post.id));
  const conflict = (post, detail, relatedPostId) => {
    throw new MirrorPreflightError('source', 'album_or_reply', post.id, detail,
      { relatedPostId, sourceTopicId: intakeIds.has(post.id) ? sourceTopicId : currentTopicId });
  };
  const visiting = new Set();
  const done = new Set();
  const scheduledBy = new Map();
  const timeline = [];
  function append(unit, requestedId, replyId) {
    if (done.has(unit)) return;
    visiting.add(unit);
    for (const post of unit) {
      if (post.parent === null) continue;
      const target = units.get(post.parent);
      if (!target) conflict(post, 'reply_target_missing', post.parent);
      if (visiting.has(target)) conflict(post, target === unit ? 'invalid_album' : 'reply_cycle', post.parent);
      append(target, post.parent, post.id);
    }
    visiting.delete(unit);
    done.add(unit);
    scheduledBy.set(unit, { requestedId, replyId });
    timeline.push(...unit);
  }
  for (const id of order) append(units.get(id), id);
  const positions = new Map(timeline.map((post, index) => [post.id, index]));
  for (const coverId of coverIds) {
    const planned = order.indexOf(coverId);
    const actual = positions.get(coverId);
    const pulledForward = order.find((id, index) => index > planned && positions.get(id) < actual);
    const coverPulledForward = order.some((id, index) => index < planned && positions.get(id) > actual);
    if (pulledForward === undefined && !coverPulledForward) continue;

    // Report the dependency the traversal actually followed, even if that reply was itself pulled forward.
    const moved = pulledForward ?? coverId;
    const { requestedId, replyId } = scheduledBy.get(units.get(moved));
    const detail = requestedId !== moved ? 'album' : replyId !== undefined ? 'reply' : undefined;
    const relatedPostId = detail === 'album' ? requestedId : replyId;
    throw new MirrorPreflightError('source', 'cover_order', coverId, detail,
      detail && { relatedPostId, movedPostId: moved, sourceTopicId: intakeIds.has(moved) ? sourceTopicId : currentTopicId });
  }
  return timeline;
}

function inputPhoto({ id, accessHash, fileReference }) {
  return new Api.InputPhoto({ id, accessHash, fileReference });
}

function inputMedia(post) {
  if (post.coverUrl) return new Api.InputMediaPhotoExternal({ url: post.coverUrl });
  const { document, photo, videoCover } = post.message.media;
  const { spoiler, videoTimestamp } = post.contents;
  if (document) {
    const { id, accessHash, fileReference } = document;
    return new Api.InputMediaDocument({ spoiler, id: new Api.InputDocument({ id, accessHash, fileReference }),
      videoTimestamp, ...(videoCover && { videoCover: inputPhoto(videoCover) }) });
  }
  return new Api.InputMediaPhoto({ spoiler, id: inputPhoto(photo) });
}

function withCaption(post, text, entities) {
  const signature = entitySignature(text, entities, detail => {
    throw new MirrorPreflightError('source', 'unsupported_post', post.id, detail);
  });
  return { ...post, contents: { ...post.contents, text, entities: signature },
    message: { ...post.message, entities } };
}

function enrichTimeline(timeline, { order, excludeIds, publications }) {
  if (!publications) return timeline;
  const covers = insertedCovers(order, excludeIds, publications);
  const names = new Map(publications.filter(item => item.kind === 'name').map(item => [item.id, item]));
  const sheets = new Map(publications.filter(item => item.kind === 'sheet').map(item => [item.id, item]));
  const sheetEntities = item => {
    const entities = [new Api.MessageEntityBold({ offset: 0, length: item.bold })];
    const link = /https:\/\/myanimelist\.net\/anime\/\d+$/u.exec(item.text);
    if (link) entities.push(new Api.MessageEntityUrl({ offset: link.index, length: link[0].length }));
    return entities;
  };
  return timeline.flatMap(post => {
    const result = [];
    const cover = covers.get(post.id);
    if (cover) {
      const contents = cover.url ? { text: '', entities: [], kind: 'photo', spoiler: false } : { text: '', entities: [], kind: 'text' };
      result.push(withCaption({ id: cover.id, coverBefore: post.id, album: null, parent: null, contents, message: {},
        ...(cover.url && { coverUrl: cover.url }) }, cover.text, sheetEntities(cover)));
    }
    const sheet = sheets.get(post.id);
    const name = names.get(post.id);
    if (sheet) {
      if (post.contents.kind !== 'photo' && !post.contents.mimeType?.startsWith('image/')) {
        throw new MirrorPreflightError('source', 'selection_changed', post.id);
      }
      result.push(withCaption(post, sheet.text, sheetEntities(sheet)));
    } else if (name && !hasReleaseCaption(post.contents.text, name.text)) {
      const text = captionWithReleaseName(name.text, post.contents.text);
      if (!post.contents.filename || text.length > 1024) throw new MirrorPreflightError('source', 'unsupported_post', post.id, 'text_length');
      const offset = text.length - post.contents.text.length;
      const entities = (post.message.entities ?? []).map(entity =>
        Object.assign(Object.create(Object.getPrototypeOf(entity)), entity, { offset: entity.offset + offset }));
      result.push(withCaption(post, text, entities));
    } else result.push(post);
    return result;
  });
}

// `paged` histories were read newest-first across several verified pages and stop shortly after the oldest
// selected file, so they cannot be compared with the topic's total count. Single-page reads keep the old rules.
function organizedSource(result, channelId, topicId, orderedIds, reject, {
  paged = false, coverIds = [], completeRebuildHistory = false,
} = {}) {
  const history = result?.messages;
  const count = result?.className === 'messages.Messages' ? history?.length : result?.count;
  if (result?.inexact || result?.offsetIdOffset > 0 || !Number.isInteger(count) || count < 0 ||
      !Array.isArray(history) || (!paged && (count > forumPageSize || history.length > forumPageSize ||
        count > history.length + 1))) return reject('history_limit');
  const selected = new Set(orderedIds);
  const covers = new Set(coverIds);
  const albums = new Map();
  const posts = new Map();
  for (const [index, message] of history.entries()) {
    const id = message?.id;
    if (!forumId(id) || id < topicId || (index && id >= history[index - 1].id) ||
        (message.className !== 'MessageEmpty' && message.peerId?.channelId?.toString() !== channelId)) {
      return reject('history_unverified');
    }
    if (message.className === 'Message' && (topicId === 1 ? !belongsToGeneral(message) :
      (message.replyTo?.replyToTopId ?? message.replyTo?.replyToMsgId) !== topicId)) return reject('history_unverified');
    const album = message.groupedId?.toString();
    if (album != null) {
      if (!albums.has(album)) albums.set(album, []);
      albums.get(album).unshift(id);
    }
    if (!selected.has(id)) continue;
    // The plan may name a standalone Series header as the anchor for the cover block.
    const textHeader = (!message.media || message.media.className === 'MessageMediaEmpty') &&
      /^Series:[ \t]*\S/iu.test(message.message ?? '');
    const cover = covers.has(id) && album == null && ((message.media?.photo && message.message?.trim()) || textHeader);
    if (message.className !== 'Message' || (!message.media?.document && !cover) || id === topicId) return reject('selection_changed');
    const post = describe(message, topicId, detail => reject('unsupported_post', id, detail), largeFixtureBytes);
    posts.set(id, post);
  }
  if (posts.size !== selected.size) return reject('selection_changed');
  const ordered = orderedIds.map(id => {
    const post = posts.get(id);
    // Telegram can keep the group ID on the last surviving document of an album.
    if (completeRebuildHistory && post.album !== null && albums.get(post.album).length === 1) {
      return { ...post, album: null };
    }
    return post;
  });
  for (const post of ordered) {
    if (post.album === null) continue;
    const omitted = albums.get(post.album).find(id => !selected.has(id));
    if (omitted !== undefined) return reject('album_or_reply', post.id, 'partial_album', omitted);
  }
  const units = mirrorUnits(ordered, (detail, id, relatedId) => reject('album_or_reply', id, detail, relatedId));
  if (!units) return null;
  for (const unit of units) {
    if (unit[0].album === null) continue;
    const expected = albums.get(unit[0].album);
    const mismatch = unit.findIndex((post, index) => post.id !== expected[index]);
    if (mismatch !== -1) return reject('album_or_reply', unit[mismatch].id, 'album_order', expected[mismatch]);
  }
  // A multi-page revision covers only the selected files and their albums, so unrelated new Requests posts
  // do not invalidate a run that can last several minutes. Single-page runs keep the original whole-history revision.
  const selectedAlbums = new Set(ordered.map(post => post.album).filter(album => album !== null));
  const covered = paged ? history.filter(item => selected.has(item.id) ||
    (item.groupedId != null && selectedAlbums.has(item.groupedId.toString()))) : history;
  return { posts: ordered, revision: covered.map(item => [item.id, item.editDate ?? null]) };
}

// Reads a topic newest-first and verifies each page: strictly descending ids,
// consistent offsets, a stable total and no inexact results. `stop` decides when enough was read.
async function verifiedPages(page, topicId, { budget, countLimit, stop }, reject) {
  const limit = 100;
  const maxPages = Math.ceil(budget / forumPageSize) + 1;
  const rows = [];
  let count;
  for (let offset = 0, pages = 0; pages < maxPages && rows.length <= budget; pages++) {
    let result = await page(offset, limit);
    let slice = topicPageRows(result, offset, limit);
    if (slice?.overlap && !slice.rows.length) {
      result = await page(offset, limit, offset);
      slice = topicPageRows(result, offset, limit);
      if (slice?.overlap) return reject('history_unverified');
    }
    const messages = slice?.rows;
    if (!messages || result.inexact ||
        (messages.length && result.offsetIdOffset != null &&
          (!Number.isInteger(result.offsetIdOffset) || result.offsetIdOffset < 0 ||
            Math.abs(result.offsetIdOffset - rows.length) > 1))) {
      return reject('history_unverified');
    }
    if (Number.isInteger(result.count)) {
      if (countLimit !== undefined && result.count > countLimit) return reject('history_limit');
      if (count !== undefined && count !== result.count) return reject('history_unverified');
      count = result.count;
    } else if (result.className !== 'messages.Messages') return reject('history_unverified');
    rows.push(...messages);
    if (countLimit !== undefined && rows.length > countLimit) return reject('history_limit');
    const end = !messages.length || messages.at(-1).id <= topicId ||
      (result.messages.length < limit && (count === undefined || count === rows.length));
    if (end || stop(rows, messages)) {
      if (end && count !== undefined && Math.abs(count - rows.length) > 1) return reject('history_unverified');
      return { rows, count, complete: end };
    }
    offset = messages.at(-1).id;
  }
  return reject('history_limit', undefined, 'scan_budget');
}

export async function openMirror(config, privateChat, peerFor, invoke, download) {
  const dual = Boolean(config.local);
  const hosting = config.hosting;
  const organization = config.organization;
  const rebuild = config.rebuild;
  const repair = rebuild?.repairOfTopicId;
  const recordedAudit = config.recordedAudit === true;
  const draftTitle = repair && repairTopicTitle(rebuild.letter, repair);
  let previous;
  let sourceRevision = null;
  const byteLimit = dual || rebuild || hosting ? largeFixtureBytes : fixtureBytes;
  const names = { source: mirrorTestTopic, local: 'RHEA Organized Test',
    destination: dual ? 'RHEA Backup Test' : mirrorTestTopic };

  const chats = new Map();
  async function topic(side) {
    const scope = config[side];
    const reject = (code, postId, detail, relatedPostId) => {
      throw new MirrorPreflightError(side === 'intake' ? 'source' : side, code, postId, detail,
        code === 'album_or_reply' ? { sourceTopicId: scope.topicId, relatedPostId } : undefined);
    };
    let chat;
    try {
      chat = chats.get(scope.channelId) ?? await privateChat(scope, { refresh: Boolean(config.cleanup) });
    } catch (error) {
      if (unavailablePeer.has(error?.errorMessage)) reject('group_unavailable');
      throw error;
    }
    if (!chat) reject('group_unavailable');
    if (!chat.megagroup || !chat.forum || chat.broadcast) reject('group_not_forum');
    if (!recordedAudit && !chat.creator && !((rebuild || hosting) && chat.adminRights?.manageTopics)) reject('group_not_owned');
    if (!recordedAudit && chat.noforwards) reject('group_protected');
    chats.set(scope.channelId, chat);

    const peer = peerFor(chat);
    const topicId = scope.topicId;
    async function resolve(query, errorCode) {
      try {
        return await invoke(query);
      } catch (error) {
        if (unavailablePeer.has(error?.errorMessage) ||
            ['TOPIC_ID_INVALID', 'MSG_ID_INVALID', 'MESSAGE_ID_INVALID', 'TOPIC_DELETED'].includes(error?.errorMessage)) {
          reject(errorCode);
        }
        throw error;
      }
    }
    const entry = ((organization && side === 'source') || (rebuild && side === 'intake')) && topicId === 1 ? { title: 'General (1)' } :
      (await resolve(new Api.messages.GetForumTopicsByID({ peer, topics: [topicId] }), 'topic_missing'))
        .topics?.find(item => item.className === 'ForumTopic' && item.id === topicId);
    if (!entry) reject('topic_missing');
    // Only read-only sides of a reconstruction may be closed; every topic that receives posts must be open.
    const readOnly = side === 'source' || side === 'intake' || side === 'previous' || config.audit;
    if (entry.hidden || (entry.closed && !((rebuild || hosting) && readOnly))) reject('topic_closed');
    const suffix = repair && previousTopicSuffix(repair);
    const actualTitle = entry.title;
    const originalTitle = side === 'previous' && actualTitle.endsWith(suffix) ? actualTitle.slice(0, -suffix.length) : actualTitle;
    if (hosting) {
      if (side === 'destination' && actualTitle !== hosting.title) reject('topic_name');
    } else if (rebuild) {
      // With a backup, `local` is the [NEW] topic in the titular group and `destination` is the backup's Letter topic.
      const replacesCurrent = (side === 'local' || (side === 'destination' && !dual)) && !rebuild.useCurrentTopic;
      const role = replacesCurrent || side === 'previous' ? 'replacement' : 'letter';
      const repairDestination = repair && side === 'destination';
      const repairPublished = recordedAudit && alphabeticDestination(rebuild.letter,
        [{ ...entry, closed: false }], undefined, 'replacement').state === 'found';
      const valid = repairDestination ? actualTitle === draftTitle || repairPublished ||
        (previous?.archived && actualTitle === previous.originalTitle) :
        alphabeticDestination(rebuild.letter, [{ ...entry, title: originalTitle, closed: false }], undefined, role).state === 'found';
      if (side !== 'intake' && !valid) {
        reject('topic_name');
      }
    } else if (organization) {
      if (side !== 'source' && alphabeticDestination(organization.letter, [entry]).state !== 'found') reject('topic_name');
    } else if (entry.title !== names[side]) reject(dual && side !== 'source' ? 'dual_topic_name' : 'topic_name');
    const page = (offsetId, limit, maxId = 0) => resolve(new Api.messages.GetReplies({
      peer, msgId: topicId, offsetId, limit, offsetDate: 0, addOffset: 0, maxId, minId: 0, hash: 0,
    }), 'history_unverified');
    return {
      peer, topicId, title: chat.title + ' / ' + (repair && side === 'destination' ? draftTitle : actualTitle),
      actualTitle, originalTitle, archived: originalTitle !== actualTitle,
      canDelete: Boolean(chat.creator || chat.adminRights?.deleteMessages),
      async rename(title) {
        await invoke(new Api.messages.EditForumTopic({ peer, topicId, title }), { maxRetryCount: 0 });
        const result = await invoke(new Api.messages.GetForumTopicsByID({ peer, topics: [topicId] }));
        return result?.topics?.some(item => item.className === 'ForumTopic' && item.id === topicId && item.title === title);
      },
      async closeIfEmpty() {
        const history = await invoke(new Api.messages.GetReplies({ peer, msgId: topicId, offsetId: 0, limit: 2,
          offsetDate: 0, addOffset: 0, maxId: 0, minId: 0, hash: 0 }));
        const empty = topicEmptiness(history, topicId, scope.channelId);
        if (empty !== 'empty') return empty;
        if (!entry.closed) {
          await invoke(new Api.messages.EditForumTopic({ peer, topicId, closed: true }), { maxRetryCount: 0 });
        }
        const result = await invoke(new Api.messages.GetForumTopicsByID({ peer, topics: [topicId] }));
        return result?.topics?.some(item => item.className === 'ForumTopic' && item.id === topicId &&
          item.title === entry.title && item.closed) ? 'closed' : 'unverified';
      },
      async remove(id) {
        const channel = new Api.InputChannel({ channelId: chat.id, accessHash: chat.accessHash });
        await invoke(new Api.channels.DeleteMessages({ channel, id }), { maxRetryCount: 0 });
        const result = await invoke(new Api.channels.GetMessages({ channel, id: id.map(value => new Api.InputMessageID({ id: value })) }));
        const absent = new Set(result.messages?.filter(message => message.className === 'MessageEmpty').map(message => message.id));
        return id.filter(value => absent.has(value)).length;
      },
      async readIds() {
        const limit = rebuildPublicationLimit + 1;
        const { rows } = await verifiedPages(page, topicId, { budget: limit, countLimit: limit, stop: () => false }, reject);
        return rows.filter(message => message.id !== topicId && message.className === 'Message').map(message => message.id);
      },
      async read({ requireEmpty = false } = {}) {
        const ordered = (organization && side === 'source') || (rebuild && side === 'intake');
        if ((rebuild || hosting) && !ordered && !requireEmpty) {
          const limit = side === 'source' ? rebuildLimit : rebuildPublicationLimit;
          const readLimit = hosting ? rebuildPublicationLimit : limit;
          const { rows } = await verifiedPages(page, topicId, { budget: readLimit + 1, countLimit: readLimit + 1,
            stop: () => false }, reject);
          return topicSnapshot({ className: 'messages.Messages', messages: rows }, scope.channelId, topicId,
            (code, id, detail) => reject(code, id, detail === 'file_size' ? 'large_file_size' : detail), byteLimit, readLimit);
        }
        if (ordered && (rebuild ?? organization).ids.length) {
          // Selected files can sit anywhere in a long Requests history. Read newest-first until the oldest
          // selected file plus a margin for an album that starts below it, within an explicit scan budget.
          const selection = (rebuild ?? organization).ids;
          const floor = Math.min(...selection);
          const selected = new Set(selection);
          const stop = rows => {
            if (rows.filter(item => item.id < floor).length <= albumMargin) return false;
            if (!rebuild) return true;
            const selectedAlbums = new Set();
            const counts = new Map();
            for (const item of rows) {
              if (item.groupedId == null) continue;
              const album = item.groupedId.toString();
              counts.set(album, (counts.get(album) ?? 0) + 1);
              if (selected.has(item.id)) selectedAlbums.add(album);
            }
            // A lone member may have another file earlier in the history. Keep reading until confirmed.
            return [...selectedAlbums].every(album => counts.get(album) > 1);
          };
          const { rows, count, complete } = await verifiedPages(page, topicId, { budget: rebuildIntakeScan, stop }, reject);
          const ids = rebuild?.order ? [...selection].sort((a, b) => a - b) : selection;
          const snapshot = organizedSource({ className: 'messages.ChannelMessages', count: count ?? rows.length, messages: rows },
            scope.channelId, topicId, ids, reject, {
              paged: !complete || rows.length > forumPageSize, coverIds: rebuild?.coverIds,
              completeRebuildHistory: Boolean(rebuild && complete),
            });
          sourceRevision = snapshot.revision;
          return snapshot.posts;
        }
        const result = await page(0, ordered ? forumPageSize + 1 : mirrorLimit + 2);
        if (ordered) {
          const snapshot = organizedSource(result, scope.channelId, topicId, (rebuild ?? organization).ids, reject);
          sourceRevision = snapshot.revision;
          return snapshot.posts;
        }
        if (requireEmpty && Array.isArray(result.messages) &&
            result.messages.some(message => message.id !== topicId)) reject('destination_not_empty');
        return topicSnapshot(result, scope.channelId, topicId, (code, postId, detail) =>
          reject(code, postId, dual && detail === 'file_size' ? 'large_file_size' : detail), byteLimit);
      },
    };
  }

  if (recordedAudit) {
    return { readLocalIds: async () => (await topic(dual ? 'local' : 'destination')).readIds(),
      ...(dual && { readBackupIds: async () => (await topic('destination')).readIds() }) };
  }

  const from = rebuild && config.source.topicId === null ? null : await topic('source');
  if (repair) previous = await topic('previous');
  const backup = await topic('destination');
  const local = dual ? await topic('local') : undefined;
  const intake = rebuild ? await topic('intake') : undefined;

  async function readSource() {
    const current = from ? await from.read() : [];
    if (!rebuild) return current;
    const incoming = rebuild.order && !rebuild.ids.length ? [] : await intake.read();
    if (current.length + incoming.length > rebuildLimit) throw new MirrorPreflightError('source', 'history_limit');
    if (rebuild.order) {
      const timeline = rebuildTimeline(current, incoming, { ...rebuild, currentTopicId: from?.topicId, sourceTopicId: intake.topicId });
      return enrichTimeline(timeline, rebuild);
    }
    const byId = new Map(incoming.map(post => [post.id, post]));
    const timeline = [];
    let start = 0;
    for (const slot of rebuild.insertions ?? [{ beforeId: rebuild.beforeId, ids: rebuild.ids }]) {
      const before = slot.beforeId === null ? current.length : current.findIndex(post => post.id === slot.beforeId);
      if (before < start) throw new MirrorPreflightError('source', 'selection_changed');
      if (current[before]?.album != null && current[before].album === current[before - 1]?.album) {
        throw new MirrorPreflightError('source', 'insertion_splits_album', current[before].id);
      }
      timeline.push(...current.slice(start, before), ...slot.ids.map(id => byId.get(id)));
      start = before;
    }
    timeline.push(...current.slice(start));
    return timeline;
  }

  function destinationTransport(to) {
    async function copy(unit, randomIds, targetParent) {
      const replyTo = new Api.InputReplyToMessage({ replyToMsgId: targetParent ?? to.topicId,
        ...(targetParent !== null ? { topMsgId: to.topicId } : {}) });
      const options = { peer: to.peer, replyTo, silent: true };
      const content = post => ({ message: post.contents.text, entities: post.message.entities });
      let request;
      if (unit.length > 1) {
        request = new Api.messages.SendMultiMedia({ ...options, ...(unit[0].contents.invertMedia && { invertMedia: true }), multiMedia: unit.map((post, i) =>
          new Api.InputSingleMedia({ ...content(post), media: inputMedia(post), randomId: randomIds[i] })) });
      } else {
        const [post] = unit;
        const single = { ...options, ...content(post), randomId: randomIds[0] };
        request = post.contents.kind === 'text' ? new Api.messages.SendMessage({ ...single, noWebpage: true }) :
          new Api.messages.SendMedia({ ...single, ...(post.contents.invertMedia && { invertMedia: true }), media: inputMedia(post) });
      }
      const result = await invoke(request, { maxRetryCount: 0 });
      if (unit.length === 1 && result.className === 'UpdateShortSentMessage') return [result.id];
      const mapped = new Map(result.updates?.filter(item => item.className === 'UpdateMessageID')
        .map(item => [item.randomId?.toString(), item.id]));
      return randomIds.map(id => mapped.get(id.toString()));
    }
    return { title: to.title, read: to.read, copy };
  }
  const target = destinationTransport(backup);
  return {
    sourceTitle: [from?.title, intake?.title].filter(Boolean).join(' + '), destinationTitle: target.title,
    readSource, readDestination: target.read, copy: target.copy,
    get sourceRevision() { return sourceRevision; },
    ...(repair && {
      readPrevious: previous.read,
      async promoteRepair() {
        if (!previous.archived && !await previous.rename(previous.originalTitle + previousTopicSuffix(repair))) return false;
        return backup.actualTitle === previous.originalTitle || await backup.rename(previous.originalTitle);
      },
    }),
    ...(rebuild?.order && dual && { closeOriginal: from?.closeIfEmpty, cleanupTargets(source) {
      const incoming = new Set(rebuild.ids);
      const targets = [
        ...(source === 'requests' || source === 'both' ? [[intake, rebuild.ids]] : []),
        ...(from && (source === 'topic' || source === 'both') ? [[from, rebuild.order.filter(id => !incoming.has(id))]] : []),
      ];
      return targets.filter(([, ids]) => ids.length)
        .map(([topic, ids]) => ({ id: topic.topicId, title: topic.title, ids, canDelete: topic.canDelete, remove: topic.remove }));
    } }),
    ...(dual && { local: destinationTransport(local) }),
    async verifyMedia(posts) {
      if (dual || rebuild || hosting) return true;
      for (const post of posts) {
        if (post.contents.kind === 'text') continue;
        let readable = false;
        for await (const bytes of download(post.message.media, { limit: 1, requestSize: 4096 })) {
          readable = bytes.length > 0;
          break;
        }
        if (!readable) return false;
      }
      return true;
    },
  };
}
