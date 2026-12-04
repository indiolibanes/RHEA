import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Api } from 'teleproto';
import { destinationDifference } from './mirror.mjs';
import { topicSnapshot } from './mirror-messages.mjs';

// Synthetic posts only. Each side is read back through the same parser the reader uses for Telegram history.
const topic = 9;
const message = (id, text, { entities = [], name = 'fixture.mkv', mediaId = 1n, album, parent = topic } = {}) => ({
  className: 'Message', id, message: text, entities, peerId: { channelId: 11111n }, replyTo: { replyToMsgId: parent, replyToTopId: topic },
  ...(album && { groupedId: album }),
  media: { className: 'MessageMediaDocument', document: { className: 'Document', id: mediaId, accessHash: 34n,
    fileReference: Buffer.from([1]), mimeType: 'video/x-matroska', size: 1000n,
    attributes: [{ className: 'DocumentAttributeFilename', fileName: name }] } } });
const read = messages => topicSnapshot({ className: 'messages.Messages', messages: [...messages].reverse() }, '11111', topic);
const compare = (original, copy) => destinationDifference(read(original), read(copy),
  original.map((item, index) => ({ sourceId: item.id, destinationId: copy[index].id })));
const range = (text, token, className = 'MessageEntityHashtag') =>
  new Api[className]({ offset: text.indexOf(token), length: token.length });

test('accepts whole hashtags added to unchanged captions', () => {
  const hashtags = [
    ['[#AnimeNSK]_Fixture_-_01\nCaption', '#AnimeNSK'],
    ['😀#Fixture_2 caption', '#Fixture_2'],
    ['#Ação e #Épico', '#Ação'],
    ['see [#AnimeNSK@Fixture_channel]', '#AnimeNSK@Fixture_channel'],
  ];
  for (const [text, token] of hashtags) {
    assert.equal(compare([message(100, text)], [message(200, text, { entities: [range(text, token)] })]), undefined, token);
  }
  const text = '[#AnimeNSK] Fixture';
  const bold = new Api.MessageEntityBold({ offset: 12, length: 7 });
  assert.equal(compare([message(100, text, { entities: [bold] })],
    [message(200, text, { entities: [range(text, '#AnimeNSK'), bold] })]), undefined);
});

test('accepts Telegram phone ranges in unchanged captions and rejects conflicting links', () => {
  const text = 'Fixture +1 (202) 555-0100';
  const phone = range(text, '+1 (202) 555-0100', 'MessageEntityPhone');
  const partial = range(text, '555-0100', 'MessageEntityPhone');
  const code = range(text, '+1 (202) 555-0100', 'MessageEntityCode');
  const original = [message(100, text)];
  assert.equal(compare(original, [message(200, text, { entities: [phone] })]), undefined);
  assert.equal(compare(original, [message(200, text, { entities: [partial] })]), undefined);
  assert.deepEqual(compare(original, [message(200, text, { entities: [phone, phone] })]).fields, ['format']);
  const release = '😀 [Fixture]_+1\u00a0(202)\u00a0555-0100';
  const linked = range(release, '+1\u00a0(202)\u00a0555-0100', 'MessageEntityPhone');
  assert.equal(compare([message(100, release)], [message(200, release, { entities: [linked] })]), undefined);
  const word = range(text, 'Fixture', 'MessageEntityPhone');
  assert.deepEqual(compare(original, [message(200, text, { entities: [word] })]).fields, ['format']);
  assert.deepEqual(compare(original, [message(200, text + '!', { entities: [phone] })]).fields, ['text', 'format']);
  assert.deepEqual(compare([message(100, text, { entities: [code] })],
    [message(200, text, { entities: [phone, code] })]).fields, ['format']);
});

test('accepts only a complete standalone plain mention in an unchanged caption', () => {
  const text = '😀 [@fixture_user]';
  const mention = range(text, '@fixture_user', 'MessageEntityMention');
  const original = [message(100, text)];
  const copy = entities => [message(200, text, { entities })];
  assert.equal(compare(original, copy([mention])), undefined);
  for (const entities of [[mention, mention], [range(text, '@fixture', 'MessageEntityMention')],
    [mention, range(text, '@fixture_user', 'MessageEntityCode')]]) {
    assert.deepEqual(compare(original, copy(entities)).fields, ['format']);
  }
  const email = 'mail@fixture_user';
  assert.deepEqual(compare([message(100, email)], [message(200, email, {
    entities: [range(email, '@fixture_user', 'MessageEntityMention')] })]).fields, ['format']);
});

test('accepts Telegram linking a whole visible URL in an unchanged caption', () => {
  for (const [text, token] of [
    ['😀 see https://fixture.example/a?b=1#part now', 'https://fixture.example/a?b=1#part'],
    ['see [fixture.example]', 'fixture.example'],
    ['see https://fixture.example:443/path, now', 'https://fixture.example:443/path'],
    ['see https://exemplo.рф.', 'https://exemplo.рф'],
  ]) {
    const entity = range(text, token, 'MessageEntityUrl');
    const original = [message(100, text)];
    assert.equal(compare(original, [message(200, text, { entities: [entity] })]), undefined, token);
    assert.deepEqual(compare(original, [message(200, text, { entities: [entity, entity] })]).fields, ['format']);
    assert.deepEqual(compare(original, [message(200, text + '!', { entities: [entity] })]).fields, ['text', 'format']);
    const code = range(text, token, 'MessageEntityCode');
    assert.deepEqual(compare([message(100, text, { entities: [code] })],
      [message(200, text, { entities: [code, entity] })]).fields, ['format']);
    assert.deepEqual(compare([message(100, text, { entities: [entity] })], [message(200, text)]).fields, ['format']);
  }
});

test('rejects partial or conflicting URL ranges and still verifies other links exactly', () => {
  const links = [
    ['see https://fixture.example?b=1 now', 'https://fixture.example', 'MessageEntityUrl'],
    ['see https://fixture.example/path now', 'fixture.example', 'MessageEntityUrl'],
    ['see https://fixture.example:8080 now', 'https://fixture.example', 'MessageEntityUrl'],
    ['write to a.b@fixture.example now', 'fixture.example', 'MessageEntityUrl'],
    ['see javascript://fixture.example now', 'fixture.example', 'MessageEntityUrl'],
    ['write to a.b@fixture.example now', 'a.b@fixture.example', 'MessageEntityEmail'],
    ['price $USD', '$USD', 'MessageEntityCashtag'],
    ['/start now', '/start', 'MessageEntityBotCommand'],
  ];
  for (const [text, token, className] of links) {
    const entities = [range(text, token, className)];
    assert.deepEqual(compare([message(100, text)], [message(200, text, { entities })]).fields, ['format'], token);
    assert.equal(compare([message(100, text, { entities })], [message(200, text, { entities })]), undefined, token);
  }
});

test('rejects any other entity and any range that is not a whole token', () => {
  const text = '[#AnimeNSK] Fixture by @fixture_user';
  const copy = entities => [message(200, text, { entities })];
  const original = [message(100, text)];
  const cases = {
    'part of a hashtag': [range(text, '#Anime'), { formatExtra: 1, formatKinds: ['Hashtag'] }],
    'a hashtag over plain words': [range(text, 'Fixture', 'MessageEntityHashtag'), { formatExtra: 1, formatKinds: ['Hashtag'] }],
    'a mention over a word': [range(text, 'Fixture', 'MessageEntityMention'), { formatExtra: 1, formatKinds: ['Mention'] }],
    'bold': [range(text, 'Fixture', 'MessageEntityBold'), { formatExtra: 1, formatKinds: ['Bold'] }],
    'a link with its own address': [new Api.MessageEntityTextUrl({ offset: 12, length: 7, url: 'https://fixture.example' }),
      { formatExtra: 1, formatKinds: ['TextUrl'] }],
    'a spoiler': [range(text, 'Fixture', 'MessageEntitySpoiler'), { formatExtra: 1, formatKinds: ['Spoiler'] }],
    'a quote': [range(text, 'Fixture', 'MessageEntityBlockquote'), { formatExtra: 1, formatKinds: ['Blockquote'] }],
  };
  for (const [name, [entity, expected]] of Object.entries(cases)) {
    assert.deepEqual(compare(original, copy([entity])),
      { detail: 'different_post', postId: 200, fields: ['format'], formatMissing: 0, ...expected }, name);
  }
  // A token glued to a word is not a link: Telegram would not have produced it.
  const glued = 'abc#tag';
  assert.equal(compare([message(100, glued)], [message(200, glued, { entities: [range(glued, '#tag')] })]).fields[0], 'format');
});

test('rejects incomplete, repeated and conflicting hashtag entities', () => {
  for (const [text, token] of [['#AnimeNSK@Fixture_channel', '#AnimeNSK'], ['#AnimeNSK#other', '#AnimeNSK'], ['#1234', '#1234']]) {
    assert.deepEqual(compare([message(100, text)], [message(200, text, { entities: [range(text, token)] })]).fields, ['format'], token);
  }
  const text = '[#AnimeNSK] Fixture';
  const hashtag = range(text, '#AnimeNSK');
  const duplicate = [message(200, text, { entities: [hashtag, hashtag] })];
  for (const entities of [[], [hashtag]]) {
    assert.deepEqual(compare([message(100, text, { entities })], duplicate).fields, ['format']);
  }
  const code = range(text, '#AnimeNSK', 'MessageEntityCode');
  assert.deepEqual(compare([message(100, text, { entities: [code] })],
    [message(200, text, { entities: [code, hashtag] })]).fields, ['format']);
  assert.deepEqual(compare([message(100, text)], [message(200, text.replace('AnimeNSK', 'AnimeABC'), { entities: [hashtag] })]).fields,
    ['text', 'format']);
});

test('identifies changed formatting order and supplementary Unicode characters', () => {
  const text = 'A😀';
  const bold = range(text, '😀', 'MessageEntityBold');
  const italic = range(text, '😀', 'MessageEntityItalic');
  assert.deepEqual(compare([message(100, text, { entities: [bold, italic] })], [message(200, text, { entities: [italic, bold] })]),
    { detail: 'different_post', postId: 200, fields: ['format'], formatExtra: 0, formatMissing: 0, formatKinds: ['Bold', 'Italic'] });
  assert.deepEqual(compare([message(100, text)], [message(200, 'A😁')]),
    { detail: 'different_post', postId: 200, fields: ['text'], textAt: 1, textDelta: 0, textFrom: 'symbol', textTo: 'symbol' });
});

test('names each differing field of a copied post without exposing its content', () => {
  const text = '[#AnimeNSK] Fixture';
  const bold = new Api.MessageEntityBold({ offset: 12, length: 7 });
  const original = [message(100, text, { entities: [bold] })];
  const one = copy => compare(original, [copy]);
  assert.equal(one(message(200, text, { entities: [bold] })), undefined);
  assert.deepEqual(one(message(200, text + ' x', { entities: [bold] })),
    { detail: 'different_post', postId: 200, fields: ['text'], textAt: text.length, textDelta: 2, textFrom: 'end', textTo: 'space' });
  assert.deepEqual(one(message(200, '[#AnimeNSK]​Fixture', { entities: [bold] })),
    { detail: 'different_post', postId: 200, fields: ['text'], textAt: 11, textDelta: 0, textFrom: 'space', textTo: 'format' });
  assert.deepEqual(one(message(200, text, { entities: [] })),
    { detail: 'different_post', postId: 200, fields: ['format'], formatExtra: 0, formatMissing: 1, formatKinds: ['Bold'] });
  assert.deepEqual(one(message(200, text, { entities: [bold], mediaId: 2n })),
    { detail: 'different_post', postId: 200, fields: ['attachment'] });
  assert.deepEqual(one(message(200, text, { entities: [bold], name: 'other.mkv' })),
    { detail: 'different_post', postId: 200, fields: ['attachment'] });
  // An album that the source never had: it needs two posts to be a valid layout on its own.
  assert.deepEqual(compare([message(100, 'x'), message(101, 'x')], [message(200, 'x', { album: 7n }), message(201, 'x', { album: 7n })]),
    { detail: 'different_post', postId: 200, fields: ['album'] });
  // Several differences are all named, in a fixed order.
  assert.deepEqual(one(message(200, text + '!', { entities: [], mediaId: 3n })).fields, ['text', 'format', 'attachment']);
  // Normalization is a real text change: a decomposed accent does not pass as the composed one.
  const composed = 'café';
  assert.deepEqual(compare([message(100, composed)], [message(200, 'café')]),
    { detail: 'different_post', postId: 200, fields: ['text'], textAt: 3, textDelta: 1, textFrom: 'letter', textTo: 'letter' });
  // A reply that no longer points at its copied parent.
  const parent = [message(100, 'a'), message(101, 'b', { parent: 100 })];
  const wrong = [message(200, 'a'), message(201, 'b', { parent: topic })];
  assert.deepEqual(compare(parent, wrong), { detail: 'different_post', postId: 201, fields: ['reply'] });
});

test('reports a regrouped album as an album difference', () => {
  const [a, b, c] = [100, 101, 102].map(id => message(id, 'x', { album: id === 102 ? 8n : 7n }));
  const first = [a, b, c];
  const copy = [200, 201, 202].map(id => message(id, 'x', { album: 9n }));
  assert.deepEqual(compare(first, copy), { detail: 'different_layout', postId: 202, fields: ['album'] });
});

test('identifies the post that breaks the album or reply layout', () => {
  const album = [message(100, 'a', { album: 7n }), message(101, 'b', { album: 7n })];
  const split = [message(200, 'a', { album: 8n }), message(201, 'b')];
  assert.deepEqual(compare(album, split), { detail: 'different_post', postId: 201, fields: ['album'] });

  const original = [message(100, 'a'), message(101, 'b')];
  const forwardReply = [message(200, 'a', { parent: 201 }), message(201, 'b')];
  assert.deepEqual(compare(original, forwardReply), { detail: 'different_post', postId: 200, fields: ['reply'] });
});
