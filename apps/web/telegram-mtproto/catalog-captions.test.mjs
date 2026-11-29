import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Api } from 'teleproto';
import { editCatalogCaptions } from './catalog-captions.mjs';
import { inputFor, mtprotoResult } from '../src/rhea/library/mtproto-contract.mjs';

const chat = { id: 100n, accessHash: 25n, creator: true, megagroup: true, forum: true };
const peer = new Api.InputPeerChannel({ channelId: chat.id, accessHash: chat.accessHash });
const filename = 'file_19.mkv';
const name = '[Group] Example - 19 [BD]';
const caption = 'Texto original';
const input = { channelId: '100', topicId: 5, confirm: true, posts: [{ id: 10, filename, name, caption }] };

test('edits only caption text, preserves entities and media ID, and recognizes a verified retry', async () => {
  const document = { id: 99n, attributes: [{ className: 'DocumentAttributeFilename', fileName: filename }] };
  const message = { id: 10, className: 'Message', peerId: peer, replyTo: { replyToTopId: 5 },
    media: { document }, message: caption, entities: [new Api.MessageEntityBold({ offset: 0, length: 5 })] };
  let writes = 0;
  const transport = async query => {
    if (query instanceof Api.channels.GetMessages) return { messages: [message] };
    assert.ok(query instanceof Api.messages.EditMessage);
    assert.equal(query.media, undefined);
    assert.equal(query.message, name + '\n' + caption);
    assert.equal(query.entities[0].offset, name.length + 1);
    message.message = query.message;
    writes++;
  };

  assert.deepEqual(await editCatalogCaptions(chat, peer, input, transport),
    { state: 'catalog_captions', results: [{ id: 10, outcome: 'updated' }] });
  assert.deepEqual(await editCatalogCaptions(chat, peer, input, transport),
    { state: 'catalog_captions', results: [{ id: 10, outcome: 'current' }] });
  assert.equal(writes, 1);
  assert.equal(message.media.document.id, 99n);
});

test('leaves stale captions and posts from another topic untouched', async () => {
  const message = { id: 10, className: 'Message', peerId: peer, replyTo: { replyToTopId: 9 },
    message: 'Alterada fora da RHEA', media: { document: { attributes: [{ className: 'DocumentAttributeFilename', fileName: filename }] } } };
  const transport = async query => {
    assert.ok(query instanceof Api.channels.GetMessages);
    return { messages: [message] };
  };
  for (const topicId of [5, 9]) {
    const result = await editCatalogCaptions(chat, peer, { ...input, topicId }, transport);
    assert.equal(result.results[0].outcome, 'changed');
  }
  assert.equal(inputFor('catalogcaptions', { ...input, confirm: false }), null);
  assert.equal(mtprotoResult('catalog_captions', { results: [{ id: 10, outcome: 'updated' }] }, 'forumpage').status, 503);
});

test('an omitted original caption on an album attachment can be filled and read back', async () => {
  const message = { id: 10, className: 'Message', peerId: peer, replyTo: { replyToTopId: 5 }, groupedId: 77n,
    media: { document: { id: 99n, attributes: [{ className: 'DocumentAttributeFilename', fileName: filename }] } } };
  const transport = async query => {
    if (query instanceof Api.channels.GetMessages) return { messages: [message] };
    assert.ok(query instanceof Api.messages.EditMessage);
    assert.equal(query.message, name);
    message.message = query.message;
  };
  const result = await editCatalogCaptions(chat, peer, { ...input, posts: [{ ...input.posts[0], caption: '' }] }, transport);
  assert.deepEqual(result.results, [{ id: 10, outcome: 'updated' }]);
});

test('appends the MyAnimeList sheet below a cover caption once, keeping its entities and photo', async () => {
  const { coverDetails } = await import('../src/rhea/library/catalog-caption-contract.mjs');
  const heading = 'Kestrel Fixture [19.26GB]';
  const details = coverDetails({ id: 7791, provider: 'mal', titles: ['Kestrel Fixture'], format: 'TV', year: 2010, episodes: 26,
    studios: ['Fixture Studio'], genres: ['Comedy'] }, { caption: heading, fansub: 'Fixture Subs' });
  assert.match(details, /^Ficha técnica · Kestrel Fixture\nSérie de TV · 2010 · 26 episódios\nEstúdio: Fixture Studio\nGêneros: Comedy\nFansub: Fixture Subs\nhttps:\/\/myanimelist\.net\/anime\/7791$/u);
  const cover = { id: 11, className: 'Message', peerId: peer, replyTo: { replyToTopId: 5 }, media: { photo: { id: 77n } },
    message: heading, entities: [new Api.MessageEntityBold({ offset: 0, length: 15 })] };
  const request = inputFor('catalogcaptions', { channelId: '100', topicId: 5, confirm: true,
    posts: [{ id: 11, kind: 'cover', details, caption: heading }] });
  assert.ok(request);
  let writes = 0;
  const transport = async query => {
    if (query instanceof Api.channels.GetMessages) return { messages: [cover] };
    assert.ok(query instanceof Api.messages.EditMessage);
    assert.equal(query.message, heading + '\n\n' + details);
    assert.equal(query.entities[0].offset, 0);
    cover.message = query.message;
    writes++;
  };
  assert.deepEqual((await editCatalogCaptions(chat, peer, request, transport)).results, [{ id: 11, outcome: 'updated' }]);
  assert.deepEqual((await editCatalogCaptions(chat, peer, request, transport)).results, [{ id: 11, outcome: 'current' }]);
  assert.equal(writes, 1);
  // A sheet without the entry link, or one that would pass 1024 characters, is refused before Telegram.
  assert.equal(inputFor('catalogcaptions', { ...request, posts: [{ id: 11, kind: 'cover', details: 'Ficha', caption: heading }] }), null);
  assert.equal(inputFor('catalogcaptions', { ...request, posts: [{ id: 11, kind: 'cover', details, caption: 'x'.repeat(1000) }] }), null);
});
