// Telegram as a cloud drive: a private forum supergroup whose topics are folders and whose documents are files.
// `cloudSession` talks MTProto for one verified supergroup (the `Api` constructors are injected, so the tests need no
// Telegram client). `cloudControl` is the HTTP surface the Pages Function reaches; it serializes with the rest of the
// connector through `exclusive`, so a cloud request never overlaps a library batch.
import { createHmac, randomBytes } from 'node:crypto';
import { boundedBytes, cloudBigFile, cloudFile, cloudOperations, cloudPageSize, cloudPart, cloudPartCount,
  cloudPartsPerRequest, cloudInput, cloudMaxBytes, cloudResult, cloudName, cloudStandardMaxBytes } from '../src/rhea/cloud/contract.mjs';
import { boundedTelegramJson } from '../src/rhea/library/telegram-contract.mjs';
import { alphabeticDestination } from '../src/rhea/library/anime-enrichment.mjs';
import { forumLetters } from '../src/rhea/library/forum-contract.mjs';
import { belongsToGeneral } from './forum.mjs';

const oneMiB = 1024 * 1024;
const uploadTtl = 60 * 60_000;
const maxUploads = 3;
const photoName = id => 'foto-' + id + '.jpg';
const extensionOf = mime => ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'video/mp4': '.mp4',
  'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'application/pdf': '.pdf' })[mime] ?? '';
const ceil4096 = value => Math.ceil(value / 4096) * 4096;
const photoSize = photo => (photo?.sizes ?? []).flatMap(item => {
  const bytes = item.size ?? Math.max(0, ...(item.sizes ?? []));
  return item.type && Number.isSafeInteger(bytes) && bytes > 0 ? [{ type: item.type, bytes }] : [];
}).sort((a, b) => b.bytes - a.bytes)[0];

export function cloudSession({ Api, invoke, channel, readOnly = false, premium = false, catalogKey, includeRequests = false, includeHidden = false,
  random = () => randomBytes(8).readBigInt64LE(), now = () => Math.floor(Date.now() / 1000) }) {
  const peer = new Api.InputPeerChannel({ channelId: channel.id, accessHash: channel.accessHash });
  const inputChannel = new Api.InputChannel({ channelId: channel.id, accessHash: channel.accessHash });
  const uploadMaxBytes = premium ? cloudMaxBytes : cloudStandardMaxBytes;
  const admin = right => Boolean(channel.creator || channel.adminRights?.[right]);
  const visibleTopic = topic => topic.className === 'ForumTopic' && (includeHidden || !topic.hidden) && (topic.id > 1 ||
    includeRequests && topic.id === 1 && topic.title?.normalize('NFKC').trim().toLowerCase() === 'requests') &&
    (!readOnly || [...forumLetters].some(letter => alphabeticDestination(letter, [topic], undefined, 'replacement').topic));
  const protectedMedia = item => Boolean(channel.noforwards || item?.noforwards);

  function folderOf(message) {
    if (catalogKey && belongsToGeneral(message)) return 1;
    const reply = message.replyTo;
    return reply ? (reply.replyToTopId ?? reply.replyToMsgId) : 1;
  }

  function indexedFile(file, media, message) {
    if (!file || !catalogKey) return file;
    const id = media.id?.toString();
    if (!/^-?\d{1,20}$/.test(id ?? '')) return null;
    const fingerprint = value => createHmac('sha256', catalogKey).update(value).digest('base64url').slice(0, 22);
    const group = message.groupedId?.toString();
    return { ...file, media: fingerprint(`telegram-catalog:${media.className}:${id}:${file.size}`),
      ...(group && { album: fingerprint(`telegram-album:${channel.id}:${file.folder}:${group}`) }) };
  }

  // The file a message carries, or null for text, polls, stickers and anything the cloud does not manage.
  function project(message) {
    if (message?.className !== 'Message' || !message.media || message.media.ttlSeconds || protectedMedia(message)) return null;
    const document = message.media.document;
    const photo = message.media.photo;
    const folder = folderOf(message);
    const caption = typeof message.message === 'string' ? message.message : '';
    if (document?.className === 'Document') {
      const attributes = document.attributes ?? [];
      const fileName = attributes.find(item => item.className === 'DocumentAttributeFilename')?.fileName;
      if (attributes.some(item => item.className === 'DocumentAttributeSticker' || item.className === 'DocumentAttributeCustomEmoji')) return null;
      const mime = document.mimeType;
      const name = fileName || 'arquivo-' + message.id + extensionOf(mime);
      return indexedFile(cloudFile({ id: message.id, folder, name, size: Number(document.size), mime, date: message.date, caption }), document, message);
    }
    if (photo?.className === 'Photo') {
      const size = photoSize(photo);
      return size && indexedFile(cloudFile({ id: message.id, folder, name: photoName(photo.id), size: size.bytes,
        mime: 'image/jpeg', date: message.date, caption }), photo, message);
    }
    return null;
  }

  async function message(id) {
    const result = await invoke(new Api.channels.GetMessages({ channel: inputChannel, id: [new Api.InputMessageID({ id })] }));
    return result.messages?.find(item => item.id === id && item.className === 'Message') ?? null;
  }

  async function topicById(id) {
    const result = await invoke(new Api.messages.GetForumTopicsByID({ peer, topics: [id] }));
    return result.topics?.find(topic => topic.id === id && visibleTopic(topic));
  }

  async function scanTopics(limit = Infinity, maxPages = 6) {
    const list = [];
    let offset = { date: 0, id: 0, topic: 0 };
    for (let page = 0; page < maxPages; page++) {
      const result = await invoke(new Api.messages.GetForumTopics({ peer, offsetDate: offset.date, offsetId: offset.id,
        offsetTopic: offset.topic, limit: 100 }));
      const batch = (result.topics ?? []).filter(topic => topic.className === 'ForumTopic');
      for (const topic of batch) if (visibleTopic(topic) && !list.some(item => item.id === topic.id)) {
        list.push({ id: topic.id, title: topic.title, closed: topic.closed === true || Boolean(topic.hidden) });
        if (list.length > limit) return { topics: list.slice(0, limit), partial: true };
      }
      const last = batch.at(-1);
      if (!last || (batch.length < 100 && !(result.count > (page + 1) * 100))) return { topics: list, partial: false };
      const date = catalogKey && !result.orderByCreateDate ? result.messages?.find(row => row.id === last.topMessage)?.date : last.date;
      if (!Number.isInteger(date) || !Number.isInteger(last.topMessage) || last.id === offset.topic) return { topics: list, partial: true };
      offset = { date, id: last.topMessage, topic: last.id };
    }
    return { topics: list, partial: true };
  }
  const topics = async () => (await scanTopics()).topics;

  return {
    topics,
    scanTopics,
    topicById,
    uploadMaxBytes,
    async folders() {
      return { state: 'cloud_folders', folders: await topics(), uploadMaxBytes };
    },
    async hasFolder(id) {
      const topic = await topicById(id);
      return Boolean(topic && !topic.closed);
    },
    async files({ folder, before, q }) {
      let result;
      try {
        if (readOnly && (!folder || !await topicById(folder))) return { state: 'cloud_not_found' };
        result = q ? await invoke(new Api.messages.Search({ peer, q, filter: new Api.InputMessagesFilterEmpty(),
          minDate: 0, maxDate: 0, offsetId: before, addOffset: 0, limit: cloudPageSize, maxId: 0, minId: 0, hash: 0,
          ...(folder && { topMsgId: folder }) })) :
          await invoke(new Api.messages.GetReplies({ peer, msgId: folder, offsetId: before, limit: cloudPageSize,
            offsetDate: 0, addOffset: 0, maxId: 0, minId: 0, hash: 0 }));
      } catch (error) {
        if (['MSG_ID_INVALID', 'TOPIC_ID_INVALID', 'TOPIC_DELETED'].includes(error?.errorMessage)) return { state: 'cloud_not_found' };
        throw error;
      }
      const raw = Array.isArray(result.messages) ? result.messages : [];
      const files = raw.map(project).filter(file => file && (!folder || file.folder === folder))
        .filter((file, index, all) => all.findIndex(item => item.id === file.id) === index);
      const last = raw.at(-1);
      const next = raw.length >= cloudPageSize && last && (!catalogKey || !before || last.id < before) ? last.id : null;
      return { state: 'cloud_files', files, next, ...(catalogKey && { partial: raw.length >= cloudPageSize || raw.some(protectedMedia) }) };
    },
    // Reads [offset, offset + length) of one file in Telegram's own request sizes (1 MiB, never across a 1 MiB boundary).
    async read({ id, offset, length }) {
      const item = await message(id);
      const file = project(item);
      if (!file) return { state: 'cloud_not_found' };
      if (readOnly && !await topicById(file.folder)) return { state: 'cloud_not_found' };
      const document = item.media.document;
      const photo = item.media.photo;
      const location = document ?
        new Api.InputDocumentFileLocation({ id: document.id, accessHash: document.accessHash, fileReference: document.fileReference, thumbSize: '' }) :
        new Api.InputPhotoFileLocation({ id: photo.id, accessHash: photo.accessHash, fileReference: photo.fileReference,
          thumbSize: photoSize(photo).type });
      const wanted = Math.max(0, Math.min(length, file.size - offset));
      const chunks = [];
      let have = 0;
      while (have < wanted) {
        const position = offset + have;
        const limit = Math.min(oneMiB - (position % oneMiB), ceil4096(wanted - have));
        const part = await invoke(new Api.upload.GetFile({ location, offset: BigInt(position), limit, precise: false, cdnSupported: false }));
        if (part.className !== 'upload.File' || !part.bytes?.length) break;
        chunks.push(part.bytes);
        have += part.bytes.length;
      }
      const bytes = Buffer.concat(chunks).subarray(0, wanted);
      if (bytes.length !== wanted) return { state: 'unavailable' };
      return { state: 'cloud_bytes', size: file.size, bytes };
    },
    async createFolder({ name }) {
      if (!admin('manageTopics')) return { state: 'cloud_forbidden' };
      const existing = (await topics()).find(topic => topic.title === name);
      if (existing) return { state: 'cloud_folder', folder: existing, existing: true };
      const randomId = random();
      const result = await invoke(new Api.messages.CreateForumTopic({ peer, title: name, randomId }), { maxRetryCount: 0 });
      const id = result?.updates?.find(update => update.className === 'UpdateMessageID' && update.randomId?.toString() === randomId.toString())?.id ??
        result?.updates?.find(update => update.message?.action?.className === 'MessageActionTopicCreate' && update.message.action.title === name)?.message.id;
      if (!Number.isInteger(id) || id <= 1) return { state: 'unavailable' };
      return { state: 'cloud_folder', folder: { id, title: name } };
    },
    async savePart({ fileId, big, index, total, bytes }) {
      const payload = Buffer.from(bytes);
      const request = big ?
        new Api.upload.SaveBigFilePart({ fileId, filePart: index, fileTotalParts: total, bytes: payload }) :
        new Api.upload.SaveFilePart({ fileId, filePart: index, bytes: payload });
      return (await invoke(request)) === true;
    },
    async send({ fileId, big, parts, name, mime, folder, caption, size }) {
      const file = big ? new Api.InputFileBig({ id: fileId, parts, name }) :
        new Api.InputFile({ id: fileId, parts, name, md5Checksum: '' });
      const randomId = random();
      const result = await invoke(new Api.messages.SendMedia({
        peer, silent: true, randomId, message: caption ?? '',
        replyTo: new Api.InputReplyToMessage({ replyToMsgId: folder, topMsgId: folder }),
        media: new Api.InputMediaUploadedDocument({ file, mimeType: mime, forceFile: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: name })] }),
      }), { maxRetryCount: 0 });
      const id = result?.updates?.find(update => update.className === 'UpdateMessageID' && update.randomId?.toString() === randomId.toString())?.id;
      if (!Number.isInteger(id)) return { state: 'unavailable' };
      const stored = project(await message(id).catch(() => null)) ?? cloudFile({ id, folder, name, size, mime, date: now(), caption });
      return stored ? { state: 'cloud_uploaded', file: stored } : { state: 'unavailable' };
    },
    async remove({ id, folder }) {
      const file = project(await message(id));
      if (!file || file.folder !== folder) return { state: 'cloud_not_found' };
      if (!admin('deleteMessages')) return { state: 'cloud_forbidden' };
      await invoke(new Api.channels.DeleteMessages({ channel: inputChannel, id: [id] }), { maxRetryCount: 0 });
      return { state: 'cloud_removed', id };
    },
  };
}

// `exclusive(scopes, task)` serializes with the connector's other work and maps Telegram errors and flood waits;
// it returns a state object instead of running the task when the connector is busy or throttled.
export function cloudControl(config, { saved, withClient, exclusive, now = Date.now, newToken = () => randomBytes(16).toString('base64url') }) {
  const uploads = new Map();
  const purge = () => {
    for (const [id, upload] of uploads) if (upload.expires <= now()) uploads.delete(id);
  };
  const session = (scopes, task) => exclusive(scopes, async () => {
    const token = await saved();
    if (!token) return { state: 'disconnected' };
    return withClient(token, async client => {
      const cloud = await client.cloud();
      return cloud ? task(cloud) : { state: 'cloud_unavailable' };
    });
  });

  return async function route(request, url) {
    const operation = /^\/v1\/cloud\/([a-z]+)$/.exec(url.pathname)?.[1];
    if (!operation || cloudOperations[operation] !== request.method) return cloudResult('invalid_request');
    if (operation === 'catalog' || operation === 'entries') {
      if (!config.cloudViewOnly) return cloudResult('cloud_forbidden');
      const input = cloudInput(operation, url.searchParams);
      if (!input) return cloudResult('invalid_request');
      const result = await exclusive(['read'], async () => {
        const token = await saved();
        if (!token) return { state: 'disconnected' };
        return withClient(token, async client => {
          const catalog = await client.cloudCatalog?.();
          if (!catalog) return { state: 'cloud_unavailable' };
          return operation === 'catalog' ? catalog.inventory(input) : catalog.entries(input);
        });
      });
      return cloudResult(result?.state, result, operation);
    }
    if (!config.cloud) return cloudResult('cloud_disabled');
    if (config.cloudViewOnly && operation !== 'folders' && operation !== 'files') return cloudResult('cloud_forbidden');
    if (config.cloud.readOnly && request.method !== 'GET') return cloudResult('cloud_forbidden');
    let value;
    let bytes;
    try {
      if (operation === 'uploadpart') bytes = await boundedBytes(request, cloudPart * cloudPartsPerRequest);
      else if (request.method === 'POST') value = await boundedTelegramJson(request, 2048);
    } catch {
      return cloudResult('invalid_request');
    }
    const input = cloudInput(operation, url.searchParams, value);
    if (!input) return cloudResult('invalid_request');
    purge();

    if (operation === 'uploadcancel') {
      uploads.delete(input.id);
      return cloudResult('cloud_cancelled', {}, operation);
    }
    let outcome;
    if (operation === 'folders') outcome = await session(['read'], async cloud => ({
      ...await cloud.folders(), readOnly: config.cloud.readOnly, viewOnly: config.cloudViewOnly,
    }));
    else if (operation === 'files') outcome = await session(['read'], cloud => cloud.files(input));
    else if (operation === 'newfolder') outcome = await session(['read', 'write'], cloud => cloud.createFolder(input));
    else if (operation === 'remove') outcome = await session(['read', 'write'], cloud => cloud.remove(input));
    else if (operation === 'download') outcome = await session(['read'], cloud => cloud.read(input));
    else if (operation === 'uploadstart') {
      outcome = await session(['read'], async cloud => {
        if (input.size > (cloud.uploadMaxBytes ?? cloudStandardMaxBytes)) return { state: 'cloud_too_large' };
        if (!await cloud.hasFolder(input.folder)) return { state: 'cloud_not_found' };
        while (uploads.size >= maxUploads) uploads.delete(uploads.keys().next().value);
        const id = newToken();
        const parts = cloudPartCount(input.size);
        uploads.set(id, { ...input, parts, big: input.size > cloudBigFile, fileId: randomBytes(8).readBigInt64LE(),
          received: new Set(), expires: now() + uploadTtl });
        return { state: 'cloud_upload', upload: { id, parts, received: 0 } };
      });
    } else if (operation === 'uploadpart') {
      const upload = uploads.get(input.id);
      if (!upload) return cloudResult('cloud_changed');
      const count = Math.ceil(bytes.length / cloudPart);
      const last = upload.parts - 1;
      const expectedLast = upload.size - last * cloudPart;
      const fits = count >= 1 && count <= cloudPartsPerRequest && input.index + count <= upload.parts &&
        Array.from({ length: count }, (_, step) => {
          const length = Math.min(cloudPart, bytes.length - step * cloudPart);
          return input.index + step === last ? length === expectedLast : length === cloudPart;
        }).every(Boolean);
      if (!fits) return cloudResult('invalid_request');
      outcome = await session(['write'], async cloud => {
        for (let step = 0; step < count; step++) {
          const index = input.index + step;
          const stored = await cloud.savePart({ fileId: upload.fileId, big: upload.big, index, total: upload.parts,
            bytes: bytes.subarray(step * cloudPart, (step + 1) * cloudPart) });
          if (!stored) return { state: 'unavailable' };
          upload.received.add(index);
        }
        upload.expires = now() + uploadTtl;
        return { state: 'cloud_upload', upload: { id: input.id, parts: upload.parts, received: upload.received.size } };
      });
    } else if (operation === 'uploadfinish') {
      const upload = uploads.get(input.id);
      if (!upload || upload.received.size !== upload.parts) return cloudResult('cloud_changed');
      outcome = await session(['read', 'write'], async cloud => {
        const result = await cloud.send({ ...upload, caption: input.caption ?? '', name: cloudName(upload.name, 180) });
        if (result.state === 'cloud_uploaded') uploads.delete(input.id);
        return result;
      });
    }
    if (outcome?.state === 'cloud_bytes') {
      return new Response(outcome.bytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream',
        'Content-Length': String(outcome.bytes.length), 'X-Cloud-Size': String(outcome.size),
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    return cloudResult(outcome?.state, outcome ?? {}, operation);
  };
}
