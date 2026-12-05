// An in-memory forum supergroup that answers the MTProto requests the cloud drive makes, and nothing else.
import { cloudSession } from '../../telegram-mtproto/cloud.mjs';

const make = path => new Proxy(function () {}, {
  get: (_, key) => (typeof key === 'string' ? make(path ? path + '.' + key : key) : undefined),
  construct: (_, [args]) => ({ className: path, ...args }),
});
export const Api = make('');

export function fakeForum({ creator = true, topics = [[2, 'Fotos'], [3, 'Documentos']] } = {}) {
  const state = { topics: new Map(topics), messages: new Map(), parts: new Map(), next: 100, log: [], deleted: [] };
  const photo = id => ({ className: 'Photo', id: BigInt(id), accessHash: 5n, fileReference: Buffer.from('ref'),
    sizes: [{ className: 'PhotoSize', type: 'm', size: 900 }, { className: 'PhotoSizeProgressive', type: 'y', sizes: [1000, 4200] }] });
  const add = ({ folder, name, bytes, mime = 'application/octet-stream', caption = '', date = 1_700_000_000, kind = 'document', id }) => {
    id ??= state.next++;
    const media = kind === 'photo' ? { photo: photo(id) } : { document: { className: 'Document', id: BigInt(id), accessHash: 9n,
      fileReference: Buffer.from('ref'), size: bytes.length, mimeType: mime,
      attributes: name ? [{ className: 'DocumentAttributeFilename', fileName: name }] : [] } };
    state.messages.set(id, { className: 'Message', id, date, message: caption, media, bytes, replyTo: { replyToMsgId: folder, forumTopic: true } });
    return id;
  };
  const sorted = filter => [...state.messages.values()].filter(filter).sort((a, b) => b.id - a.id);

  async function invoke(query) {
    state.log.push(query.className);
    switch (query.className) {
      case 'messages.GetForumTopics':
        return { topics: [{ className: 'ForumTopic', id: 1, title: 'General', date: 1, topMessage: 1 },
          ...[...state.topics].map(([id, title]) => ({ className: 'ForumTopic', id, title, date: 2, topMessage: id }))] };
      case 'messages.GetForumTopicsByID':
        return { topics: query.topics.filter(id => state.topics.has(id)).map(id => ({ className: 'ForumTopic', id, title: state.topics.get(id) })) };
      case 'messages.GetReplies': {
        if (!state.topics.has(query.msgId)) throw Object.assign(new Error('x'), { errorMessage: 'MSG_ID_INVALID' });
        const rows = sorted(item => item.replyTo.replyToMsgId === query.msgId && (!query.offsetId || item.id < query.offsetId));
        return { messages: rows.slice(0, query.limit) };
      }
      case 'messages.Search': {
        const needle = query.q.toLowerCase();
        const rows = sorted(item => (!query.topMsgId || item.replyTo.replyToMsgId === query.topMsgId) && (!query.offsetId || item.id < query.offsetId) &&
          ((item.media.document?.attributes[0]?.fileName ?? '') + ' ' + item.message).toLowerCase().includes(needle));
        return { messages: rows.slice(0, query.limit) };
      }
      case 'channels.GetMessages':
        return { messages: query.id.map(item => state.messages.get(item.id)).filter(Boolean) };
      case 'upload.GetFile': {
        const position = Number(query.offset);
        if (position % 4096 || query.limit % 4096 || query.limit > 1048576 || (position % 1048576) + query.limit > 1048576) {
          throw Object.assign(new Error('x'), { errorMessage: 'OFFSET_INVALID' });
        }
        const item = [...state.messages.values()].find(message => (message.media.document?.id ?? message.media.photo?.id) === query.location.id);
        return { className: 'upload.File', bytes: item.bytes.subarray(position, position + query.limit) };
      }
      case 'upload.SaveBigFilePart': case 'upload.SaveFilePart': {
        const key = query.fileId.toString();
        const entry = state.parts.get(key) ?? { big: query.className.includes('Big'), total: query.fileTotalParts, parts: new Map() };
        entry.parts.set(query.filePart, Buffer.from(query.bytes));
        state.parts.set(key, entry);
        return true;
      }
      case 'messages.SendMedia': {
        if (query.media.className !== 'InputMediaUploadedDocument' || query.media.forceFile !== true) {
          throw new Error('Cloud uploads must be sent as files.');
        }
        const file = query.media.file;
        const entry = state.parts.get(file.id.toString());
        if (!entry || entry.big !== (file.className === 'InputFileBig') || file.parts !== entry.parts.size) {
          throw Object.assign(new Error('x'), { errorMessage: 'FILE_PARTS_INVALID' });
        }
        const bytes = Buffer.concat([...entry.parts.keys()].sort((a, b) => a - b).map(index => entry.parts.get(index)));
        const id = add({ folder: query.replyTo.replyToMsgId, name: query.media.attributes[0].fileName, bytes, mime: query.media.mimeType, caption: query.message });
        return { updates: [{ className: 'UpdateMessageID', id, randomId: query.randomId }] };
      }
      case 'messages.CreateForumTopic': {
        const id = state.next++;
        state.topics.set(id, query.title);
        return { updates: [{ className: 'UpdateMessageID', id, randomId: query.randomId }] };
      }
      case 'channels.DeleteMessages':
        for (const id of query.id) { state.messages.delete(id); state.deleted.push(id); }
        return { ptsCount: 1 };
      default: throw new Error('Unexpected request ' + query.className);
    }
  }
  const channel = { id: 77n, accessHash: 8n, megagroup: true, forum: true, creator };
  const session = options => cloudSession({ Api, invoke, channel, ...options });
  return { state, add, invoke, channel, session };
}

export const pattern = length => Buffer.from(Array.from({ length }, (_, index) => (index * 31 + (index >> 8)) & 255));
