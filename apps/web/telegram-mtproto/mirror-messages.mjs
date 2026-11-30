import { Api } from 'teleproto';
import { forumId, forumPageSize } from '../src/rhea/library/forum-contract.mjs';
import { mirrorLimit, mirrorTestTopic } from '../src/rhea/library/mirror-contract.mjs';
import { insertedCovers, rebuildIntakeScan, rebuildLimit, rebuildPublicationLimit } from '../src/rhea/library/organization-contract.mjs';
import { captionWithReleaseName, hasReleaseCaption } from '../src/rhea/library/catalog-caption-contract.mjs';
import { alphabeticDestination } from '../src/rhea/library/anime-enrichment.mjs';
import { belongsToGeneral } from './forum.mjs';

export class MirrorPreflightError extends Error {
  constructor(side, code, postId, detail) {
    super('Mirror preflight could not be verified.');
    this.issue = postId === undefined ? { side, code, ...(detail && { detail }) } : { side, code, postId, detail };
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

// Telegram links plain-text tokens when a message is sent, even when explicit entities came with it. A link of
// these kinds carries nothing beyond its own range: the text it covers is the whole payload. A copy may therefore
// return one that the approved source does not hold, provided its range is a whole token of that kind. Any other
// entity, such as bold, a link with its own address, a mention of a person or a custom emoji, is intentional
// formatting and is never accepted here.
const word = '[\\p{L}\\p{M}\\p{N}_]';
const username = '[A-Za-z][A-Za-z0-9_]{2,31}';
const autoLinks = new Map([
  ['MessageEntityHashtag', { shape: new RegExp('^#' + word + '+(?:@' + username + ')?$', 'u'), before: new RegExp(word + '$', 'u'), after: new RegExp('^' + word, 'u') }],
  ['MessageEntityCashtag', { shape: new RegExp('^\\$[A-Za-z]{1,8}(?:@' + username + ')?$', 'u'), before: new RegExp(word + '$', 'u'), after: new RegExp('^' + word, 'u') }],
  ['MessageEntityMention', { shape: new RegExp('^@' + username + '$', 'u'), before: new RegExp(word + '$', 'u'), after: new RegExp('^' + word, 'u') }],
  ['MessageEntityBotCommand', { shape: new RegExp('^/[A-Za-z0-9_]{1,32}(?:@' + username + ')?$', 'u'), before: /\S$/u, after: new RegExp('^' + word, 'u') }],
  ['MessageEntityEmail', { shape: /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u, before: /[A-Za-z0-9._%+@-]$/u, after: /^[A-Za-z0-9_@-]/u }],
  ['MessageEntityUrl', { shape: new RegExp('^(?:[A-Za-z][A-Za-z0-9+.-]*://)?[^\\s/?#@]+\\.[\\p{L}\\p{N}-]{2,}(?::\\d+)?(?:[/?#]\\S*)?(?<![.,;:!?\'")\\]}])$', 'u'),
    before: new RegExp('[\\p{L}\\p{M}\\p{N}_@/.-]$', 'u'), after: new RegExp('^[\\p{L}\\p{M}\\p{N}_@/-]', 'u') }],
  ['MessageEntityPhone', { shape: /^\+?\d[\d\s().-]{3,}\d$/u, before: /[\d+]$/u, after: /^\d/u }],
]);

function autoLink(entity, text) {
  const rule = autoLinks.get(entity?.className);
  if (!rule) return false;
  const { offset, length } = entity;
  return rule.shape.test(text.slice(offset, offset + length)) && !rule.before.test(text.slice(0, offset)) &&
    !rule.after.test(text.slice(offset + length));
}

// Positions of the copy's entities that count against the approved source: every one except a whole-token link
// that Telegram added on its own.
function comparedEntities(original, copy) {
  const { contents } = copy;
  const all = contents.entities.map((_, index) => index);
  const entities = copy.message?.entities;
  if (contents.entities.length <= original.contents.entities.length || !Array.isArray(entities) || entities.length !== contents.entities.length) return all;
  const approved = new Map();
  for (const signature of original.contents.entities) approved.set(signature, (approved.get(signature) ?? 0) + 1);
  return all.filter(index => {
    const left = approved.get(contents.entities[index]) ?? 0;
    if (left) approved.set(contents.entities[index], left - 1);
    return left > 0 || !autoLink(entities[index], contents.text);
  });
}

// What a copy holds, reduced to what the approved source can be compared with.
export function destinationContents(original, copy) {
  const contents = original.coverUrl ? { ...copy.contents, mediaId: undefined } : copy.contents;
  return { ...contents, entities: comparedEntities(original, copy).map(index => copy.contents.entities[index]) };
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
  const received = destinationContents(original, copy);
  const expected = original.contents;
  const difference = {};
  const fields = [];
  if (received.text !== expected.text) {
    fields.push('text');
    let at = 0;
    while (at < received.text.length && received.text[at] === expected.text[at]) at++;
    // Never split a surrogate pair when naming the first character that differs.
    const code = (text, index) => String.fromCodePoint(text.codePointAt(index));
    Object.assign(difference, { textAt: at, textDelta: received.text.length - expected.text.length,
      textFrom: characterClass(at < expected.text.length ? code(expected.text, at) : ''),
      textTo: characterClass(at < received.text.length ? code(received.text, at) : '') });
  }
  if (JSON.stringify(received.entities) !== JSON.stringify(expected.entities)) {
    fields.push('format');
    const approved = new Map();
    for (const signature of expected.entities) approved.set(signature, (approved.get(signature) ?? 0) + 1);
    const approvedKinds = entityKinds(original);
    const receivedKinds = entityKinds(copy);
    const kinds = new Set();
    let extra = 0;
    for (const index of comparedEntities(original, copy)) {
      const left = approved.get(copy.contents.entities[index]) ?? 0;
      if (left) { approved.set(copy.contents.entities[index], left - 1); continue; }
      extra++;
      if (receivedKinds?.[index]) kinds.add(receivedKinds[index]);
    }
    const missing = [...approved.values()].reduce((sum, count) => sum + count, 0);
    for (const [index, signature] of original.contents.entities.entries()) {
      if (approved.get(signature) > 0 && approvedKinds?.[index]) kinds.add(approvedKinds[index]);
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

export function mirrorUnits(posts) {
  const ids = new Set();
  const albums = new Set();
  const units = [];
  for (const post of posts) {
    if (ids.has(post.id) || (post.parent !== null && !ids.has(post.parent))) return null;
    ids.add(post.id);
    const previous = units.at(-1);
    if (post.album !== null && previous?.[0].album === post.album) {
      if (previous.length === 10 || previous[0].parent !== post.parent ||
          previous[0].contents.kind !== post.contents.kind ||
          previous.some(item => item.id === post.parent)) return null;
      previous.push(post);
    } else {
      if (albums.has(post.album) || (post.album !== null && post.contents.kind === 'text')) return null;
      if (post.album !== null) albums.add(post.album);
      units.push([post]);
    }
  }
  return units.some(unit => unit[0].album !== null && unit.length < 2) ? null : units;
}

// Use the planned title order as a priority. An album is a single unit and each reply follows its parent.
function rebuildTimeline(current, incoming, { order, coverIds = [], blockIds, excludeIds = [] }) {
  const excluded = new Set(excludeIds);
  const kept = current.filter(post => !excluded.has(post.id));
  if (kept.length + excluded.size !== current.length) throw new MirrorPreflightError('source', 'selection_changed');
  const posts = [...kept, ...incoming];
  const byId = new Map(posts.map(post => [post.id, post]));
  if (order.length !== posts.length || byId.size !== posts.length || order.some(id => !byId.has(id))) {
    throw new MirrorPreflightError('source', 'selection_changed');
  }
  const albums = new Map();
  const units = new Map();
  const starts = new Set(blockIds);
  let block = 0;
  // A single original album can contain more than one edition or fansub. Each planned block gets its own
  // output album, with its own cover or release label first and archive parts in the approved order.
  for (const post of blockIds ? order.map(id => byId.get(id)) : posts) {
    if (starts.has(post.id)) block++;
    const album = post.album !== null && blockIds ? post.album + ':' + block : post.album;
    if (album !== null && !albums.has(album)) albums.set(album, []);
    const unit = album === null ? [] : albums.get(album);
    unit.push(post);
    units.set(post.id, unit);
  }
  if (blockIds) {
    for (const [album, unit] of albums) {
      for (const [index, post] of unit.entries()) unit[index] = { ...post, album: unit.length === 1 ? null : album };
    }
  }
  const visiting = new Set();
  const done = new Set();
  const timeline = [];
  function append(unit) {
    if (done.has(unit)) return;
    if (!unit || visiting.has(unit)) throw new MirrorPreflightError('source', 'album_or_reply');
    visiting.add(unit);
    for (const post of unit) if (post.parent !== null) append(units.get(post.parent));
    visiting.delete(unit);
    done.add(unit);
    timeline.push(...unit);
  }
  for (const id of order) append(units.get(id));
  const positions = new Map(timeline.map((post, index) => [post.id, index]));
  for (const coverId of coverIds) {
    const planned = order.indexOf(coverId);
    const actual = positions.get(coverId);
    const movedAcrossCover = order.some((id, index) => (index < planned) !== (positions.get(id) < actual));
    if (movedAcrossCover) throw new MirrorPreflightError('source', 'cover_order', coverId);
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
      result.push(withCaption({ id: cover.id, album: null, parent: null, contents, message: {},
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
function organizedSource(result, channelId, topicId, orderedIds, reject, paged = false, coverIds = []) {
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
    const cover = covers.has(id) && message.media?.photo && album == null && message.message?.trim();
    if (message.className !== 'Message' || (!message.media?.document && !cover) || id === topicId) return reject('selection_changed');
    const post = describe(message, topicId, detail => reject('unsupported_post', id, detail), largeFixtureBytes);
    posts.set(id, post);
  }
  if (posts.size !== selected.size) return reject('selection_changed');
  const ordered = orderedIds.map(id => posts.get(id));
  const units = mirrorUnits(ordered);
  if (!units || units.some(unit => unit[0].album !== null &&
      JSON.stringify(unit.map(post => post.id)) !== JSON.stringify(albums.get(unit[0].album)))) {
    return reject('album_or_reply');
  }
  // A multi-page revision covers only the selected files and their albums, so unrelated new Requests posts
  // do not invalidate a run that can last several minutes. Single-page runs keep the original whole-history revision.
  const selectedAlbums = new Set(ordered.map(post => post.album).filter(album => album !== null));
  const covered = paged ? history.filter(item => selected.has(item.id) ||
    (item.groupedId != null && selectedAlbums.has(item.groupedId.toString()))) : history;
  return { posts: ordered, revision: covered.map(item => [item.id, item.editDate ?? null]) };
}

// Reads a topic newest-first in pages of forumPageSize and verifies each page: strictly descending ids,
// consistent offsets, a stable total and no inexact results. `stop` decides when enough was read.
async function verifiedPages(page, topicId, { budget, countLimit, stop }, reject) {
  const rows = [];
  let count;
  for (let offset = 0, pages = 0; pages < Math.ceil(budget / forumPageSize) + 1; pages++) {
    const result = await page(offset, forumPageSize);
    const messages = result?.messages;
    if (!Array.isArray(messages) || messages.length > forumPageSize || result.inexact ||
        (messages.length && result.offsetIdOffset != null &&
          (!Number.isInteger(result.offsetIdOffset) || result.offsetIdOffset < 0 ||
            Math.abs(result.offsetIdOffset - rows.length) > 1)) ||
        messages.some((item, i) => !forumId(item?.id) || (i ? item.id >= messages[i - 1].id : offset && item.id >= offset))) {
      return reject('history_unverified');
    }
    if (Number.isInteger(result.count)) {
      if (countLimit !== undefined && result.count > countLimit) return reject('history_limit');
      if (count !== undefined && count !== result.count) return reject('history_unverified');
      count = result.count;
    } else if (result.className !== 'messages.Messages') return reject('history_unverified');
    rows.push(...messages);
    if (countLimit !== undefined && rows.length > countLimit) return reject('history_limit');
    // A short page is the last one: Telegram returns fewer than the requested limit only at the end of the history.
    const end = messages.length < forumPageSize || messages.at(-1).id <= topicId;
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
  const organization = config.organization;
  const rebuild = config.rebuild;
  let sourceRevision = null;
  const byteLimit = dual || rebuild ? largeFixtureBytes : fixtureBytes;
  const names = { source: mirrorTestTopic, local: 'RHEA Organized Test',
    destination: dual ? 'RHEA Backup Test' : mirrorTestTopic };

  const chats = new Map();
  async function topic(side) {
    const scope = config[side];
    const reject = (code, postId, detail) => { throw new MirrorPreflightError(side === 'intake' ? 'source' : side, code, postId, detail); };
    let chat;
    try {
      chat = chats.get(scope.channelId) ?? await privateChat(scope);
    } catch (error) {
      if (unavailablePeer.has(error?.errorMessage)) reject('group_unavailable');
      throw error;
    }
    if (!chat) reject('group_unavailable');
    if (!chat.megagroup || !chat.forum || chat.broadcast) reject('group_not_forum');
    if (!chat.creator) reject('group_not_owned');
    if (chat.noforwards) reject('group_protected');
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
    if (entry.hidden || (entry.closed && !(rebuild && (side === 'source' || side === 'intake')))) reject('topic_closed');
    if (rebuild) {
      // With a backup, `local` is the [NEW] topic in the titular group and `destination` is the backup's Letter topic.
      const role = side === 'local' || (side === 'destination' && !dual) ? 'replacement' : 'letter';
      if (side !== 'intake' && alphabeticDestination(rebuild.letter, [{ ...entry, closed: false }], undefined, role).state !== 'found') {
        reject('topic_name');
      }
    } else if (organization) {
      if (side !== 'source' && alphabeticDestination(organization.letter, [entry]).state !== 'found') reject('topic_name');
    } else if (entry.title !== names[side]) reject(dual && side !== 'source' ? 'dual_topic_name' : 'topic_name');
    return {
      peer, topicId, title: chat.title + ' / ' + entry.title,
      async read({ requireEmpty = false } = {}) {
        const ordered = (organization && side === 'source') || (rebuild && side === 'intake');
        const page = (offsetId, limit) => resolve(new Api.messages.GetReplies({
          peer, msgId: topicId, offsetId, limit, offsetDate: 0, addOffset: 0, maxId: 0, minId: 0, hash: 0,
        }), 'history_unverified');
        if (rebuild && !ordered && !requireEmpty) {
          const limit = side === 'source' ? rebuildLimit : rebuildPublicationLimit;
          const { rows } = await verifiedPages(page, topicId, { budget: limit + 1, countLimit: limit + 1,
            stop: () => false }, reject);
          return topicSnapshot({ className: 'messages.Messages', messages: rows }, scope.channelId, topicId,
            (code, id, detail) => reject(code, id, detail === 'file_size' ? 'large_file_size' : detail), byteLimit, limit);
        }
        if (ordered && (rebuild ?? organization).ids.length) {
          // Selected files can sit anywhere in a long Requests history. Read newest-first until the oldest
          // selected file plus a margin for an album that starts below it, within an explicit scan budget.
          const floor = Math.min(...(rebuild ?? organization).ids);
          const stop = rows => rows.filter(item => item.id < floor).length > albumMargin;
          const { rows, count, complete } = await verifiedPages(page, topicId, { budget: rebuildIntakeScan, stop }, reject);
          const ids = rebuild?.order ? [...rebuild.ids].sort((a, b) => a - b) : (rebuild ?? organization).ids;
          const snapshot = organizedSource({ className: 'messages.ChannelMessages', count: count ?? rows.length, messages: rows },
            scope.channelId, topicId, ids, reject, !complete || rows.length > forumPageSize, rebuild?.coverIds);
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

  const from = await topic('source');
  const backup = await topic('destination');
  const local = dual ? await topic('local') : undefined;
  const intake = rebuild ? await topic('intake') : undefined;

  async function readSource() {
    const current = await from.read();
    if (!rebuild) return current;
    const incoming = rebuild.order && !rebuild.ids.length ? [] : await intake.read();
    if (current.length + incoming.length > rebuildLimit) throw new MirrorPreflightError('source', 'history_limit');
    if (rebuild.order) return enrichTimeline(rebuildTimeline(current, incoming, rebuild), rebuild);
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
        request = new Api.messages.SendMultiMedia({ ...options, multiMedia: unit.map((post, i) =>
          new Api.InputSingleMedia({ ...content(post), media: inputMedia(post), randomId: randomIds[i] })) });
      } else {
        const [post] = unit;
        const single = { ...options, ...content(post), randomId: randomIds[0] };
        request = post.contents.kind === 'text' ? new Api.messages.SendMessage({ ...single, noWebpage: true }) :
          new Api.messages.SendMedia({ ...single, media: inputMedia(post) });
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
    sourceTitle: intake ? from.title + ' + ' + intake.title : from.title, destinationTitle: target.title,
    readSource, readDestination: target.read, copy: target.copy,
    get sourceRevision() { return sourceRevision; },
    ...(dual && { local: destinationTransport(local) }),
    async verifyMedia(posts) {
      if (dual || rebuild) return true;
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
