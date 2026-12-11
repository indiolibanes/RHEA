import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mobileDrive, sortOrder } from '../src/rhea/mobile-drive.mjs';
import { folderType } from '../src/rhea/drive-files.mjs';

const can = { canAddChildren: true, canMoveItemWithinDrive: true, canRename: true, canTrash: true, canUntrash: true, canCopy: true, canDownload: true };
const folder = { id: 'folder-main', name: 'PIXIV', mimeType: folderType, parents: ['drive-root'], version: '3', capabilities: can };
const photo = { id: 'photo-0001', name: '12345678_p0.png', mimeType: 'image/png', size: '2048', parents: [folder.id], version: '10',
  starred: false, ownedByMe: true, hasThumbnail: true, imageMediaMetadata: { width: 900, height: 1200 }, capabilities: can,
  thumbnailLink: 'https://lh3.googleusercontent.com/fixture=s220' };

// A tiny in-memory Drive: files by id, a record of writes and the queries it saw.
function fixture(items = [folder, photo], { children = [], manifests = {}, rejectDescription = false } = {}) {
  const files = new Map(items.map(item => [item.id, { ...item }]));
  const writes = [];
  const queries = [];
  const drive = mobileDrive('fixture-token', async (url, options = {}) => {
    const path = new URL(url);
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    if (path.origin === 'https://lh3.googleusercontent.com') {
      queries.push(path.href);
      return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png', 'Content-Length': '4' } });
    }
    const [, id, action] = /\/files\/([^/]+)(?:\/(copy))?$/.exec(path.pathname) ?? [];
    if (options.method === 'POST' && path.pathname.endsWith('/files')) {
      const body = JSON.parse(options.body);
      writes.push({ create: body });
      const created = { id: 'created-' + writes.length, version: '1', capabilities: can, ...body };
      files.set(created.id, created);
      return Response.json(created);
    }
    if (options.method === 'POST' && action === 'copy') {
      const body = JSON.parse(options.body);
      writes.push({ copy: id, ...body });
      return Response.json({ ...files.get(id), id: 'copy-' + id, ...body, version: '1' });
    }
    if (options.method === 'PATCH') {
      const body = JSON.parse(options.body);
      writes.push({ patch: id, ...body });
      if (Object.hasOwn(body, 'description') && rejectDescription) return Response.json({}, { status: 403 });
      const item = files.get(id);
      if (Object.hasOwn(body, 'description')) item.version = String(Number(item.version) + 1);
      const add = path.searchParams.get('addParents');
      if (add) item.parents = [...item.parents.filter(parent => parent !== path.searchParams.get('removeParents')), add];
      Object.assign(item, body);
      return Response.json(files.get(id));
    }
    if (id && path.searchParams.get('alt') === 'media' && manifests[id]) return Response.json(manifests[id]);
    if (id) return files.has(id) ? Response.json(files.get(id)) : Response.json({}, { status: 404 });
    const match = /^trashed = false and '([^']+)' in parents and name = 'origens.json'$/.exec(path.searchParams.get('q'));
    if (match) return Response.json({ files: [...files.values()].filter(item => item.name === 'origens.json' && item.parents[0] === match[1]) });
    queries.push(path.searchParams.get('q'), path.searchParams.get('orderBy'));
    return Response.json({ files: children });
  });
  return { drive, writes, queries, files };
}

test('sort orders keep folders first and use natural names', () => {
  assert.equal(sortOrder(), 'folder,name_natural');
  assert.equal(sortOrder('name', 'desc'), 'folder,name_natural desc');
  assert.equal(sortOrder('modified'), 'folder,modifiedTime desc');
  assert.equal(sortOrder('size', 'asc'), 'folder,quotaBytesUsed');
  assert.throws(() => sortOrder('owner'), { status: 400 });
  assert.throws(() => sortOrder('name', 'sideways'), { status: 400 });
});

test('views translate to Drive queries and the trash is the only place that lists trashed items', async () => {
  const seen = fixture([{ ...folder, id: 'drive-root' }], { children: [photo] });
  for (const view of ['starred', 'recent', 'trash', 'shared']) await seen.drive.children({ view });
  await seen.drive.children({ search: 'kaguya', kind: 'image', order: 'modified' });
  assert.deepEqual(seen.queries, [
    'trashed = false and starred = true', 'folder,name_natural',
    "trashed = false and viewedByMeTime > '2000-01-01T00:00:00'", 'viewedByMeTime desc',
    'trashed = true and trashed = true', 'folder,name_natural',
    'trashed = false and sharedWithMe = true', 'folder,name_natural',
    "trashed = false and name contains 'kaguya' and mimeType contains 'image/'", 'folder,modifiedTime desc',
  ]);
  await assert.rejects(() => seen.drive.children({ view: 'everything' }), { status: 400 });
  await assert.rejects(() => seen.drive.children({ kind: 'bogus' }), { status: 400 });
});

test('items describe what the account may do and which Pixiv-style image can be previewed', async () => {
  const seen = fixture([photo]);
  const described = await seen.drive.info(photo.id);
  assert.equal(described.parent, folder.id);
  assert.equal(described.preview, true);
  assert.equal(described.image, true);
  assert.deepEqual([described.width, described.height], [900, 1200]);
  assert.equal(described.can.copy, true);
  assert.equal(described.can.download, true);
  assert.equal(described.shared, false);
});

test('trash is reversible, revision-checked and never deletes', async () => {
  const seen = fixture();
  const trashed = await seen.drive.trash({ fileId: photo.id, version: '10' });
  assert.equal(trashed.trashed, true);
  assert.deepEqual(seen.writes, [{ patch: photo.id, trashed: true }]);
  const restored = await seen.drive.trash({ fileId: photo.id, version: '10', trashed: false });
  assert.equal(restored.trashed, false);
  await assert.rejects(() => fixture().drive.trash({ fileId: photo.id, version: '11' }), { status: 409 });
  const locked = fixture([{ ...photo, capabilities: { ...can, canTrash: false } }]);
  await assert.rejects(() => locked.drive.trash({ fileId: photo.id, version: '10' }), { status: 403 });
  assert.equal(locked.writes.length, 0);
  await assert.rejects(() => seen.drive.trash({ fileId: photo.id, version: '10', trashed: 'yes' }), { status: 400 });
});

test('creating a folder checks the parent, the permission and name collisions', async () => {
  const seen = fixture();
  const created = await seen.drive.createFolder({ parent: folder.id, name: 'Artista (42)' });
  assert.equal(created.mimeType, folderType);
  assert.deepEqual(seen.writes[0].create, { name: 'Artista (42)', mimeType: folderType, parents: [folder.id] });
  const readOnly = fixture([{ ...folder, capabilities: { canAddChildren: false } }]);
  await assert.rejects(() => readOnly.drive.createFolder({ parent: folder.id, name: 'X' }), { status: 403 });
  const duplicate = fixture([folder], { children: [{ ...folder, id: 'other-folder' }] });
  await assert.rejects(() => duplicate.drive.createFolder({ parent: folder.id, name: 'PIXIV' }), { status: 409 });
  await assert.rejects(() => seen.drive.createFolder({ parent: folder.id, name: '  ' }), { status: 400 });
});

test('copy stays beside the original, refuses folders and name collisions', async () => {
  const seen = fixture();
  const copied = await seen.drive.copy({ fileId: photo.id, version: '10' });
  assert.equal(copied.name, 'Cópia de 12345678_p0.png');
  assert.deepEqual(seen.writes[0], { copy: photo.id, name: 'Cópia de 12345678_p0.png', parents: [folder.id] });
  await assert.rejects(() => seen.drive.copy({ fileId: folder.id, version: '3' }), { status: 409 });
  await assert.rejects(() => seen.drive.copy({ fileId: photo.id, version: '9' }), { status: 409 });
  const collision = fixture([folder, photo], { children: [photo] });
  await assert.rejects(() => collision.drive.copy({ fileId: photo.id, version: '10' }), { status: 409 });
});

test('starring needs a boolean and skips a write when nothing changes', async () => {
  const seen = fixture();
  assert.equal((await seen.drive.star({ fileId: photo.id, starred: true })).starred, true);
  assert.equal((await seen.drive.star({ fileId: photo.id, starred: true })).starred, true);
  assert.equal(seen.writes.length, 1);
  await assert.rejects(() => seen.drive.star({ fileId: photo.id, starred: 1 }), { status: 400 });
});

test('folders can move, but never into themselves or their own descendants', async () => {
  const child = { id: 'folder-child', name: 'Dentro', mimeType: folderType, parents: [folder.id], version: '1', capabilities: can };
  const sibling = { id: 'folder-side', name: 'Lado', mimeType: folderType, parents: ['drive-root'], version: '1', capabilities: can };
  const seen = fixture([{ ...folder, id: 'drive-root', parents: undefined }, folder, child, sibling]);
  await assert.rejects(() => seen.drive.move({ folder: 'drive-root', fileId: folder.id, version: '3', destination: child.id }), { status: 409 });
  assert.equal(seen.writes.length, 0);
  const moved = await seen.drive.move({ folder: 'drive-root', fileId: folder.id, version: '3', destination: sibling.id });
  assert.equal(moved.id, folder.id);
});

test('previews return the thumbnail at a usable size and refuse other types', async () => {
  const seen = fixture();
  const response = await seen.drive.preview(photo.id);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.equal(response.headers.get('Content-Disposition'), 'attachment');
  assert.match(seen.queries[0], /=s800$/);
  const document = fixture([{ ...photo, mimeType: 'application/pdf' }]);
  await assert.rejects(() => document.drive.preview(photo.id), { status: 415 });
  const noDownload = fixture([{ ...photo, capabilities: { ...can, canDownload: false } }]);
  await assert.rejects(() => noDownload.drive.preview(photo.id), { status: 415 });
});


const illustrationDrive = () => {
  const makeFolder = (id, name, parent) => ({ id, name, mimeType: folderType, parents: [parent], version: '1' });
  const illusts = makeFolder('illustrations', 'Illusts', 'drive-root');
  const portfolio = makeFolder('portfolio', 'Portfolio', illusts.id);
  const danbooru = makeFolder('danbooru', 'Danbooru', illusts.id);
  const artist = makeFolder('remote-artist', 'Artist (123)', danbooru.id);
  const shaft = makeFolder('shaft', 'Shaft', illusts.id);
  const keeper = { ...photo, id: 'keep-original', name: 'Artist version.jpg', parents: [portfolio.id], md5Checksum: 'same',
    description: 'Credit by Artist (website: https://artist.example/art/(a))', capabilities: { ...can, canEdit: true } };
  const copy = { ...photo, id: 'download-item', name: 'Renamed copy.png', parents: [artist.id],
    description: 'Cross-post https://x.com/artist/status/2718.' };
  const pixiv = { ...photo, id: 'shaft-image', name: '151314_p0.png', parents: [shaft.id] };
  const manifest = { id: 'origins-json', name: 'origens.json', mimeType: 'application/json', parents: [danbooru.id] };
  const manifests = { [manifest.id]: { arquivos: [
    { arquivo: 'Artist (123)/Renamed copy.png', pagina: 'https://danbooru.donmai.us/posts/314', fonte: 'https://artist.example/art/(a)' },
    { arquivo: 'Other/Renamed copy.png', pagina: 'https://danbooru.donmai.us/posts/9' },
  ] } };
  const input = { fileId: copy.id, version: copy.version, duplicate: {
    rootId: illusts.id, keeperId: keeper.id, keeperVersion: keeper.version, keeperParent: portfolio.id, parent: artist.id,
  } };
  return { items: [illusts, portfolio, danbooru, artist, shaft, keeper, copy, pixiv, manifest], input, manifests, keeper, copy, pixiv };
};

test('preserves descriptions and origin links from exact manifest paths before trashing copies', async () => {
  const { items, input, manifests, keeper, copy, pixiv } = illustrationDrive();
  const seen = fixture(items, { manifests });
  const first = await seen.drive.trash(input);
  assert.equal(first.keeper.version, '11');
  assert.equal(first.file.trashed, true);
  assert.equal(seen.writes[0].patch, keeper.id);
  assert.equal(seen.writes[1].patch, copy.id);
  const second = await seen.drive.trash({ fileId: pixiv.id, version: pixiv.version,
    duplicate: { ...input.duplicate, parent: pixiv.parents[0], keeperVersion: first.keeper.version } });
  assert.equal(second.file.trashed, true);
  assert.equal(second.keeper.version, '12');
  const stored = seen.files.get(keeper.id).description;
  assert.ok(stored.startsWith(keeper.description));
  assert.equal(stored.split('Origens da ilustração (RHEA)').length, 2);
  assert.deepEqual((await seen.drive.info(keeper.id)).originLinks, [
    'https://artist.example/art/(a)', 'https://x.com/artist/status/2718',
    'https://danbooru.donmai.us/posts/314', 'https://www.pixiv.net/artworks/151314',
  ]);
});

test('keeps copies live if provenance cannot be persisted or a recipient changed', async () => {
  const { items, input, manifests, copy, keeper } = illustrationDrive();
  const seen = fixture(items, { manifests, rejectDescription: true });
  await assert.rejects(() => seen.drive.trash(input), { status: 403 });
  assert.equal(seen.files.get(copy.id).trashed, undefined);
  const outside = fixture(items, { manifests });
  outside.files.get(keeper.id).parents = ['danbooru'];
  await assert.rejects(() => outside.drive.trash(input), { status: 409 });
  assert.equal(outside.writes.length, 0);
  const changed = fixture(items, { manifests });
  changed.files.get(keeper.id).version = '15';
  await assert.rejects(() => changed.drive.trash(input), { status: 409 });
  assert.equal(changed.writes.length, 0);
});
