import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest } from '../functions/api/rhea/[action].js';
import { folderType } from '../src/rhea/drive-files.mjs';
import { duplicateGroups, isLowResolution, rankImages } from '../src/rhea/image-catalog.mjs';
import { characterScore, imageSequences, parseTagList, summarizeTags } from '../src/rhea/image-catalog-analysis.mjs';
import { findCharacterReferences, loadCharacterReference } from '../src/rhea/character-reference.mjs';

const root = 'image-catalog-root';
const bundle = 'image-catalog-bundle';
const original = 'image-catalog-original';
const outside = 'other-image';
const owner = 'access-owner';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const base = 'https://rhea.test/api/rhea/';
const thumbnail = 'https://lh3.googleusercontent.com/drive-storage/thumb=s220';

function call(env, action, query = '', { sub = owner, method = 'GET', body } = {}) {
  return onRequest({ env, params: { action }, request: new Request(base + action + query, {
    method, ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  }),
    data: { cloudflareAccess: { JWT: { payload: { sub } } } } });
}

const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const keyPair = crypto.subtle.generateKey({
  ...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]),
}, true, ['sign', 'verify']);

async function fixture(t) {
  const { publicKey, privateKey } = await keyPair;
  const key = Buffer.from(await crypto.subtle.exportKey('pkcs8', privateKey)).toString('base64');
  const email = 'catalog@synthetic-project.iam.gserviceaccount.com';
  const env = {
    RHEA_IMAGE_CATALOG_FOLDER_ID: root,
    RHEA_IMAGE_CATALOG_OWNER_SUB: owner,
    RHEA_IMAGE_CATALOG_SERVICE_ACCOUNT: JSON.stringify({ client_email: email,
      private_key: '-----BEGIN PRIVATE KEY-----\n' + key + '\n-----END PRIVATE KEY-----\n' }),
  };
  const make = (id, parent, options = {}) => ({ id, name: id, parents: [parent], trashed: false, mimeType: folderType, ...options });
  const photo = { mimeType: 'image/png', size: '1234', md5Checksum: 'a'.repeat(32),
    imageMediaMetadata: { width: 800, height: 600 }, hasThumbnail: true,
    capabilities: { canDownload: true }, thumbnailLink: thumbnail };
  const items = new Map([
    [root, make(root, 'personal-drive', { name: 'Illustration fixture' })],
    [bundle, make(bundle, root)],
    [original, make(original, bundle, photo)],
    [outside, make(outside, 'other-folder', photo)],
    ['other-folder', make('other-folder', 'personal-drive')],
    ['outside-shortcut', make('outside-shortcut', bundle, { mimeType: 'application/vnd.google-apps.shortcut' })],
    ['gone-image', make('gone-image', bundle, { ...photo, trashed: true })],
    ['multiple-parents', { ...make('multiple-parents', bundle, photo), parents: [bundle, root] }],
    ['blocked-image', make('blocked-image', bundle, { ...photo, capabilities: { canDownload: false } })],
  ]);
  const calls = [];
  const writes = [];
  const state = { moveDuringList: false };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    calls.push(url);
    assert.equal(options.redirect, 'manual');
    if (url.href === tokenEndpoint) {
      assert.equal(options.method, 'POST');
      assert.equal(options.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [header, payload, signature] = options.body.get('assertion').split('.');
      const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
      assert.deepEqual(decode(header), { alg: 'RS256', typ: 'JWT' });
      const { iat, exp, ...claims } = decode(payload);
      assert.equal(exp - iat, 300);
      const write = claims.scope === 'https://www.googleapis.com/auth/drive';
      assert.deepEqual(claims, { iss: email, aud: tokenEndpoint, scope: 'https://www.googleapis.com/auth/drive' +
        (write ? '' : '.readonly') });
      if (write) assert.ok(env.RHEA_IMAGE_CATALOG_WRITE_SERVICE_ACCOUNT);
      assert.ok(await crypto.subtle.verify(algorithm, publicKey, Buffer.from(signature, 'base64url'),
        Buffer.from(header + '.' + payload)));
      return Response.json({ access_token: write ? 'synthetic-writer' : 'synthetic-token', expires_in: 3600, token_type: 'Bearer' });
    }
    if (options.method === 'PATCH') {
      assert.equal(options.headers.Authorization, 'Bearer synthetic-writer');
      const file = items.get(url.pathname.split('/').at(-1));
      assert.ok(file);
      file.name = JSON.parse(options.body).name;
      writes.push(file.id);
      return Response.json({ id: file.id });
    }
    assert.equal(options.method, undefined);
    assert.match(options.headers.Authorization, /^Bearer synthetic-(token|writer)$/);
    if (url.pathname.endsWith('/export')) {
      assert.equal(url.searchParams.get('mimeType'), 'text/plain');
      return new Response('<b>texto sem HTML ativo</b>' + 'x'.repeat(65_536));
    }
    if (url.href === thumbnail || url.searchParams.get('alt') === 'media') {
      return new Response('simulated PNG', { headers: { 'Content-Type': 'image/png' } });
    }
    assert.equal(url.origin, 'https://www.googleapis.com');
    const id = url.pathname.split('/').at(-1);
    if (id === 'files') {
      if (state.moveDuringList) items.get(bundle).parents = ['other-folder'];
      if (url.searchParams.get('pageToken')) return Response.json({ files: [items.get('blocked-image')] });
      return Response.json({ files: [...items.values()], nextPageToken: 'another page' });
    }
    return items.has(id) ? Response.json(items.get(id)) : Response.json({}, { status: 404 });
  });
  return { env, calls, state, items, writes, make };
}

test('Image catalog routes require the configured Access owner and expose no write method', async t => {
  const { env, calls } = await fixture(t);
  assert.equal((await call(env, 'image-catalog-files', '', { sub: 'other-user' })).status, 404);
  assert.equal((await call({}, 'image-catalog-files')).status, 404);
  assert.equal((await call(env, 'image-catalog-image', '?id=' + original, { method: 'POST' })).status, 405);
  assert.equal((await (await call(env, 'status')).json()).imageCatalog, true);
  assert.equal((await (await call(env, 'status', '', { sub: 'other-user' })).json()).imageCatalog, false);
  assert.equal(calls.length, 0);
});

test('catalog pages are rooted in the configured folder and drop unrelated, trashed, shortcut and multi-parent records', async t => {
  const { env, calls, state } = await fixture(t);
  const [response, rootResponse] = await Promise.all([call(env, 'image-catalog-files', '?folder=' + bundle), call(env, 'image-catalog-files')]);
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.deepEqual(page.breadcrumbs.map(crumb => crumb.id), [root, bundle]);
  assert.deepEqual(page.files.map(file => file.id), [original, 'blocked-image']);
  assert.equal(page.files[0].width, 800);
  assert.equal(page.files[0].height, 600);
  assert.equal(page.files[1].preview, false);
  assert.equal(page.files[0].thumbnailLink, undefined);
  assert.equal(page.page, 'another page');
  assert.deepEqual((await rootResponse.json()).files.map(file => file.id), [bundle]);
  const next = await call(env, 'image-catalog-files', '?folder=' + bundle + '&page=' + encodeURIComponent(page.page));
  assert.equal((await next.json()).page, '');
  assert.ok(calls.some(url => url.searchParams.get('pageToken') === page.page));
  assert.equal(calls.filter(url => url.href === tokenEndpoint).length, 1);
  assert.equal((await call(env, 'image-catalog-files', '?folder=other-folder')).status, 404);
  state.moveDuringList = true;
  assert.equal((await call(env, 'image-catalog-files', '?folder=' + bundle)).status, 404);
});

test('image previews enforce ancestry and download rights and restrict upstream URLs', async t => {
  const { env, calls, items } = await fixture(t);
  for (const id of [outside, root, 'outside-shortcut', 'gone-image', 'multiple-parents', 'blocked-image']) {
    assert.equal((await call(env, 'image-catalog-image', '?id=' + id)).status, 404, id);
  }
  assert.ok(calls.every(url => url.href !== thumbnail && !url.searchParams.has('alt')));
  const image = await call(env, 'image-catalog-image', '?id=' + original);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('cache-control'), 'no-store');
  assert.equal(await image.text(), 'simulated PNG');
  assert.ok(calls.some(url => url.href === thumbnail));
  const callsBeforeAnalysis = calls.length;
  const analysis = await call(env, 'image-catalog-image', '?id=' + original + '&quality=analysis');
  assert.equal(analysis.status, 200);
  assert.ok(calls.slice(callsBeforeAnalysis).some(url => url.searchParams.get('alt') === 'media'));
  assert.ok(calls.slice(callsBeforeAnalysis).every(url => url.href !== thumbnail));
  items.get(original).thumbnailLink = 'https://untrusted.example/thumb';
  assert.equal((await call(env, 'image-catalog-image', '?id=' + original)).status, 200);
  assert.ok(calls.some(url => url.searchParams.get('alt') === 'media'));
  assert.ok(calls.every(url => url.hostname !== 'untrusted.example'));
  items.get(original).size = String(20 * 1024 ** 2);
  assert.equal((await call(env, 'image-catalog-image', '?id=' + original)).status, 415);
});

test('collections isolate nested roots, use a separate writer, and export documents under the read grant', async t => {
  const { env, calls, items, writes, make } = await fixture(t);
  env.RHEA_IMAGE_CATALOG_WRITE_SERVICE_ACCOUNT = env.RHEA_IMAGE_CATALOG_SERVICE_ACCOUNT;
  env.RHEA_IMAGE_CATALOG_COLLECTIONS = JSON.stringify([
    { key: 'work', folderId: root, name: 'Work', mode: 'rw' },
    { key: 'archive', folderId: bundle, name: 'Archive', mode: 'read' },
  ]);
  const doc = make('native-doc', bundle, { mimeType: 'application/vnd.google-apps.document',
    capabilities: { canDownload: true, canRename: true } });
  const asset = make('other-asset', root, { mimeType: 'model/gltf-binary', capabilities: { canRename: true } });
  items.set(doc.id, doc);
  items.set(asset.id, asset);
  const reply = await (await call(env, 'image-catalog-files')).json();
  assert.deepEqual(reply.collections, [{ key: 'work', name: 'Work', mode: 'rw' }, { key: 'archive', name: 'Archive', mode: 'read' }]);
  assert.deepEqual(reply.files.map(file => file.id), [asset.id]);
  assert.equal((await call(env, 'image-catalog-files', '?collection=missing')).status, 404);
  assert.equal((await call(env, 'image-catalog-document', '?collection=work&id=' + doc.id)).status, 404);
  assert.equal((await call(env, 'image-catalog-image', '?collection=archive&id=' + doc.id)).status, 404);
  const exported = await (await call(env, 'image-catalog-document', '?collection=archive&id=' + doc.id)).json();
  assert.equal(exported.text.length, 65_536);
  assert.ok(exported.text.startsWith('<b>texto'));
  assert.equal(exported.truncated, true);
  const rename = (key, id, previousName = id) => call(env, 'image-catalog-rename',
    key ? '?collection=' + key : '', { method: 'POST', body: { id, name: 'changed.glb', previousName } });
  assert.equal((await rename(null, asset.id)).status, 400);
  const previousRequests = calls.length;
  assert.equal((await rename('archive', doc.id)).status, 403);
  assert.equal(calls.length, previousRequests);
  assert.equal((await rename('work', doc.id)).status, 404);
  assert.equal((await rename('work', root)).status, 403);
  assert.equal((await rename('work', asset.id, 'stale-name')).status, 409);
  assert.equal((await rename('work', asset.id)).status, 200);
  assert.equal((await rename('work', asset.id)).status, 200);
  assert.deepEqual(writes, [asset.id]);
});

test('named lookups use MAL and approved wiki references, with IMDb as an external link', async () => {
  const requests = [];
  const allowed = 'https://cdn.myanimelist.net/images/characters/7.png';
  let sourceUrl = allowed;
  const fetcher = async (input, options) => {
    const url = new URL(input);
    requests.push(url);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, undefined);
    if (url.origin === 'https://api.jikan.moe') {
      const row = { mal_id: 7, name: 'Known Hero', nicknames: ['Alternate Name'], images: { jpg: { image_url: sourceUrl } } };
      const lookup = url.pathname.endsWith('/characters');
      if (lookup) assert.ok(['Known Hero', 'Alternate Name'].includes(url.searchParams.get('q')));
      return Response.json({ data: lookup ? [row] : row });
    }
    if (url.origin === 'https://fixture-wiki.fandom.com') return new Response(null, { status: 429 });
    assert.equal(url.href, allowed);
    return new Response('synthetic PNG', { headers: { 'Content-Type': 'image/png' } });
  };
  const env = { RHEA_CHARACTER_FANDOM_WIKIS: 'fixture-wiki' };
  const matches = await findCharacterReferences('Known Hero | Alternate Name', { env, fetcher });
  assert.equal(matches.partial, true);
  assert.equal(matches.matches.length, 1);
  assert.equal(matches.matches[0].reference, true);
  assert.ok(!JSON.stringify(matches).includes(allowed));
  assert.equal(new URL(matches.imdbUrl).origin, 'https://www.imdb.com');
  assert.ok(!requests.some(url => url.hostname.endsWith('imdb.com') || url.hostname.endsWith('wikipedia.org')));
  assert.equal((await loadCharacterReference('mal', '7', { fetcher })).status, 200);
  sourceUrl = 'https://untrusted.invalid/private.png';
  await assert.rejects(loadCharacterReference('mal', '7', { fetcher }), { status: 404 });
  assert.ok(requests.every(url => url.hostname !== 'untrusted.invalid'));
  await assert.rejects(findCharacterReferences('AA | BB | CC | DD', { fetcher }), { status: 400 });
});

test('blind lookups send only allowed visual traits, retry with fewer terms, and recover a wiki image', async () => {
  const requests = [];
  const image = 'https://static.wikia.nocookie.net/fixture/images/7.png';
  const env = { RHEA_CHARACTER_SEARCH_KEY: 'fixture-key' };
  const fetcher = async (input, options) => {
    const url = new URL(input);
    requests.push(url);
    if (url.hostname === 'api.search.brave.com') {
      assert.equal(options.headers['X-Subscription-Token'], 'fixture-key');
      const query = url.searchParams.get('q');
      assert.match(query, /^"white hair" "pointed ears"/);
      assert.ok(query.endsWith('site:fandom.com'));
      if (query.includes('blue eyes')) return Response.json({ web: { results: [] } });
      return Response.json({ web: { results: [
        { url: 'https://fixture-wiki.fandom.com/wiki/Uncatalogued_Hero', description: 'Known for his <strong>white hair</strong>.' },
        { url: 'https://fixture-wiki.fandom.com.evil.example/wiki/Uncatalogued_Hero' },
      ] } });
    }
    assert.equal(options.headers['X-Subscription-Token'], undefined);
    if (url.hostname === 'fixture-wiki.fandom.com') {
      assert.equal(url.searchParams.get('titles'), 'Uncatalogued Hero');
      return Response.json({ query: { pages: [{ title: 'Uncatalogued Hero', thumbnail: { source: image } }] } });
    }
    assert.equal(url.href, image);
    return new Response('synthetic PNG', { headers: { 'Content-Type': 'image/png' } });
  };
  const result = await findCharacterReferences('white hair | pointed ears | blue eyes', { env, fetcher, mode: 'traits' });
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].id, 'Uncatalogued Hero');
  assert.deepEqual(result.matches[0].evidence, ['white hair']);
  assert.equal(result.imdbUrl, null);
  assert.equal(requests.length, 2);
  assert.equal((await loadCharacterReference('fandom', result.matches[0].id, { community: 'fixture-wiki', env, fetcher })).status, 200);
  await assert.rejects(findCharacterReferences('white hair | private asset name', { env, fetcher, mode: 'traits' }), { status: 400 });
  await assert.rejects(loadCharacterReference('fandom', 'Uncatalogued Hero', { community: 'evil.example', env, fetcher }), { status: 400 });
});

test('visual traits can be produced when no character label is recognized', () => {
  const tags = parseTagList('tag_id,name,category,count\n' +
    '1,general,9,3\n2,sensitive,9,3\n3,questionable,9,3\n4,explicit,9,3\n5,a_hero,4,3\n' +
    '6,white_hair,0,2\n7,black_hair,0,2\n8,pointy_ears,0,2\n9,2girls,0,2');
  const blind = summarizeTags(tags, [0.92, 0, 0, 0, 0, 0.95, 0, 0.85, 0]);
  assert.deepEqual(blind.characters, []);
  assert.deepEqual(blind.traits, ['white hair', 'pointed ears']);
  assert.deepEqual(summarizeTags(tags, [0.92, 0, 0, 0, 0, 0.95, 0.92, 0.85, 0]).traits, ['pointed ears']);
  assert.deepEqual(summarizeTags(tags, [0.92, 0, 0, 0, 0, 0.95, 0, 0.85, 0.65]).traits, []);
});

test('sequence frames stay ordered and receive independent content and character classifications', () => {
  const tags = parseTagList('tag_id,name,category,count\n' +
    '1,general,9,3\n2,sensitive,9,3\n3,questionable,9,3\n4,explicit,9,3\n5,hero_azure,4,3\n6,"cape, red",0,2');
  const images = [{ id: 'later', name: 'Study_p10.png' }, { id: 'first', name: 'study_p2.jpg' },
    { id: 'other', name: 'Different_003.jpg' }, { id: 'unknown', name: '11.jpg' }];
  const sequences = imageSequences(images);
  assert.deepEqual(sequences.get('first').sequence.map(frame => frame.id), ['first', 'later']);
  assert.equal(sequences.has('other'), false);
  assert.equal(sequences.has('unknown'), false);
  const first = summarizeTags(tags, [0.98, 0.02, 0.01, 0, 0.92, 0.2]);
  const later = summarizeTags(tags, [0.01, 0.05, 0.04, 0.99, 0.67, 0.4]);
  const ambiguous = summarizeTags(tags, [0.58, 0.52, 0, 0.01, 0.1, 0.5]);
  assert.equal(first.rating, 'general');
  assert.equal(later.rating, 'explicit');
  assert.equal(ambiguous.rating, 'uncertain');
  assert.equal(characterScore(first.characters, 'Ázure Hero | Red Knight'), 0.92);
  assert.equal(characterScore(later.characters, 'Azure Knight'), 0);
  assert.equal(characterScore(ambiguous.characters, 'Azure'), 0);
  assert.throws(() => summarizeTags(tags, [0, 1]), /quantidade/);
  assert.throws(() => parseTagList('tag_id,name,category,count\n1,general,9,3'), /quatro classes/);
});

test('triage and visual ranking do not rely on a matching filename or invent missing dimensions', () => {
  const images = [
    { id: 'a', name: 'random001.png', md5: 'checksum', size: 4, width: 600, height: 1200 },
    { id: 'b', name: 'random002.png', md5: 'checksum', size: 4, width: 600, height: 1200 },
    { id: 'c', name: 'reference.png', md5: 'checksum', size: 5, width: 720, height: 720 },
    { id: 'd', name: 'reference.png', width: null, height: 100 },
  ];
  assert.deepEqual([...duplicateGroups(images)], [['a', 1], ['b', 1]]);
  assert.deepEqual(images.filter(isLowResolution).map(image => image.id), ['a', 'b']);
  const vectors = new Map([['a', [0.8, 0.6]], ['b', [0.6, 0.8]], ['c', [-1, 0]]]);
  assert.deepEqual(rankImages(images, vectors, [[1, 0], [0, 1]]).map(result => result.image.id), ['a', 'b', 'c']);
});
