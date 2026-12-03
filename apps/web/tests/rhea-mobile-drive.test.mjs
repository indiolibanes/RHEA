import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mobileDrive } from '../src/rhea/mobile-drive.mjs';
import { mobileDriveConfiguration } from '../src/rhea/mcp/full-drive-config.mjs';
import { folderType } from '../src/rhea/drive-files.mjs';
import { driveLinks, fullDriveLinks } from '../src/rhea/mcp/drive-link.mjs';

const root = { id: 'real-root', name: 'Meu Drive', mimeType: folderType, capabilities: { canAddChildren: true } };
const source = { id: 'pixiv-folder', name: 'PIXIV', mimeType: folderType, capabilities: { canAddChildren: true } };
const artist = { id: 'artist-folder', name: 'Artista (42)', mimeType: folderType, parents: [source.id],
  capabilities: { canAddChildren: true } };
const artwork = { id: 'artwork-22', name: 'Obra 12345678.jpg', version: '10', mimeType: 'image/jpeg',
  parents: [source.id], capabilities: { canMoveItemWithinDrive: true } };

test('native Drive browses the actual root, named searches and shared drives', async () => {
  const queries = [];
  const drive = mobileDrive('fixture-token', async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    const path = new URL(url);
    if (path.pathname.endsWith('/files/root')) return Response.json(root);
    if (path.pathname.endsWith('/drives')) return Response.json({ drives: [{ id: 'shared-drive', name: 'Equipe' }] });
    queries.push(path.searchParams.get('q'));
    return Response.json({ files: [source], nextPageToken: 'cursor-2' });
  });
  const home = await drive.children();
  assert.equal(home.folder.id, root.id);
  assert.equal(home.files[0].id, source.id);
  assert.equal(home.next, 'cursor-2');
  await drive.children({ search: "L'auteur" });
  await drive.children({ view: 'shared' });
  assert.deepEqual(queries, ["trashed = false and 'real-root' in parents",
    "trashed = false and name contains 'L\\'auteur'", 'trashed = false and sharedWithMe = true']);
  assert.equal((await drive.children({ view: 'drives' })).files[0].mimeType, folderType);
});

function organization(original, collision = false) {
  const writes = [];
  const drive = mobileDrive('fixture-token', async (url, options) => {
    const path = new URL(url);
    if (options.method === 'PATCH') {
      writes.push(path);
      return Response.json({ ...original, parents: [artist.id] });
    }
    if (path.pathname.endsWith('/' + source.id)) return Response.json(source);
    if (path.pathname.endsWith('/' + artist.id)) return Response.json(artist);
    if (path.pathname.endsWith('/' + artwork.id)) return Response.json(original);
    const q = path.searchParams.get('q');
    assert.ok(q);
    return Response.json({ files: q.includes(source.id) ? [artist] : collision ? [artwork] : [] });
  });
  const move = () => drive.organize({ folder: source.id, items: [{
    id: artwork.id, name: artwork.name, version: artwork.version, destination: artist.name,
  }] });
  return { writes, move };
}

test('organizer moves a confirmed image only under a sibling artist folder and recognizes a retry', async () => {
  const original = organization(artwork);
  assert.equal((await original.move())[0].state, 'moved');
  assert.equal(original.writes.length, 1);
  assert.equal(original.writes[0].searchParams.get('removeParents'), source.id);
  assert.equal(original.writes[0].searchParams.get('addParents'), artist.id);

  const retry = organization({ ...artwork, parents: [artist.id], version: '11' });
  assert.equal((await retry.move())[0].state, 'already_moved');
  assert.equal(retry.writes.length, 0);
});

test('organizer does not move a changed revision, an unrelated file or a name collision', async () => {
  for (const scenario of [
    organization({ ...artwork, version: '11' }),
    organization({ ...artwork, parents: [] }),
    organization(artwork, true),
  ]) {
    assert.equal((await scenario.move())[0].state, 'skipped');
    assert.equal(scenario.writes.length, 0);
  }
});

test('full-scope links are stored separately and do not mutate MCP grants', async () => {
  const writes = [];
  const stmt = sql => ({
    bind: () => ({ first: async () => { writes.push(sql); return null; }, run: async () => { writes.push(sql); }, sql }),
  });
  const cfg = { persistent: true, google: {}, secret: 'A'.repeat(43), names: { namespace: 'rhea' },
    db: { prepare: stmt, batch: async statements => {
      writes.push(...statements.map(statement => statement.sql));
      return [{ meta: { changes: 1 } }];
    } } };
  await fullDriveLinks(cfg).connect('actor', { account: 'user', token: 'mock-token', exp: 3600 }, 'mock-refresh');
  await fullDriveLinks(cfg).disconnect('actor');
  assert.ok(writes.every(sql => sql.includes('rhea_full_drive_links')));
  assert.ok(writes.every(sql => !sql.includes('oauth_grants')));
  writes.length = 0;
  await driveLinks(cfg).session('actor');
  assert.ok(writes[0].includes('rhea_drive_links'));

  assert.equal(mobileDriveConfiguration({ RHEA_FULL_DRIVE: 'true', RHEA_MCP_TENANT_ONLY: 'true' }), null);
  assert.equal(mobileDriveConfiguration({ RHEA_FULL_DRIVE: 'true' }), null);
});

test('web move validates the selected parent, revision and destination before writing', async () => {
  for (const [version, collision, expectedStatus] of [['10', false, 200], ['11', false, 409], ['10', true, 409]]) {
    let writes = 0;
    const service = mobileDrive('fixture-token', async (url, options) => {
      const path = new URL(url);
      if (options.method === 'PATCH') {
        writes++;
        assert.equal(path.searchParams.get('addParents'), artist.id);
        assert.equal(path.searchParams.get('removeParents'), source.id);
        return Response.json({ ...artwork, parents: [artist.id] });
      }
      if (path.pathname.endsWith('/' + artist.id)) return Response.json(artist);
      if (path.pathname.endsWith('/' + artwork.id)) return Response.json(artwork);
      return Response.json({ files: collision ? [artwork] : [] });
    });
    const move = () => service.move({ folder: source.id, fileId: artwork.id, version, destination: artist.id });
    if (expectedStatus === 200) assert.equal((await move()).id, artwork.id);
    else await assert.rejects(move, { status: expectedStatus });
    assert.equal(writes, Number(expectedStatus === 200));
  }
});
