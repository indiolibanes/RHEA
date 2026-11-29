import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTelegramReference } from '../src/rhea/telegram-reference.mjs';

const name = 'RHEA - Referência de nomes.md';
const text = '## Aurora\n- `[Fixture] Aurora - 01.mkv`\n';
const bytes = new TextEncoder().encode(text);
const root = { id: 'rhea-root' };
const file = { id: 'reference-file', name, mimeType: 'text/markdown', size: String(bytes.length), parents: [root.id] };

const fixture = (overrides = {}) => ({
  root: async () => root,
  matches: async (folder, filename) => {
    assert.deepEqual([folder, filename], [root.id, name]);
    return [file];
  },
  authorize: async id => {
    assert.equal(id, file.id);
    return { file };
  },
  media: async id => {
    assert.equal(id, file.id);
    return new Response(bytes);
  },
  ...overrides,
});

test('loads the complete reference from the authorized root', async () => {
  assert.deepEqual(await readTelegramReference(fixture()), bytes);
});

test('fails closed before reading files for missing, ambiguous, moved, or unsupported references', async () => {
  const noRead = () => assert.fail('The media must not be fetched');
  for (const [changes, code] of [
    [{ root: async () => null }, 'reference_missing'],
    [{ matches: async () => [] }, 'reference_missing'],
    [{ matches: async () => [file, file] }, 'reference_ambiguous'],
    [{ authorize: async () => ({ file: { ...file, parents: ['other-root'] } }) }, 'reference_missing'],
    [{ authorize: async () => ({ file: { ...file, mimeType: 'text/html' } }) }, 'reference_format'],
    [{ authorize: async () => ({ file: { ...file, size: String(2 * 1024 ** 2 + 1) } }) }, 'reference_size'],
  ]) {
    await assert.rejects(readTelegramReference(fixture({ ...changes, media: noRead })), { code });
  }
});

test('rejects a partial or size-inconsistent Drive response', async () => {
  for (const reply of [
    () => new Response(bytes, { status: 206 }),
    () => new Response(bytes.slice(1)),
    () => new Response(new Uint8Array(bytes.length + 1)),
    () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.enqueue(Uint8Array.of(10));
        controller.close();
      },
    })),
  ]) {
    await assert.rejects(readTelegramReference(fixture({ media: reply })), { code: 'reference_incomplete' });
  }
});

test('finds the Markdown kept in the authorized root under another name', async () => {
  const other = { ...file, id: 'other-file', name: 'File_Names_Restructured.md' };
  const notes = { ...file, id: 'notes-file', name: 'Notas.md' };
  const withFiles = files => fixture({
    matches: async () => [],
    listing: async options => {
      assert.deepEqual([options.id, options.kind], [root.id, 'file']);
      return { files };
    },
    authorize: async id => ({ file: [other, notes].find(item => item.id === id) }),
    media: async id => {
      assert.equal(id, 'other-file');
      return new Response(bytes);
    },
  });
  let seen;
  assert.deepEqual(await readTelegramReference(withFiles([other]), version => { seen = version; }), bytes);
  assert.equal(seen.name, 'File_Names_Restructured.md');
  assert.deepEqual(await readTelegramReference(withFiles([notes, other])), bytes, 'the name that lists names wins');
  await assert.rejects(readTelegramReference(withFiles([])), { code: 'reference_missing' });
  await assert.rejects(readTelegramReference(withFiles([{ ...notes, name: 'Notas.txt', mimeType: 'text/plain' }])), { code: 'reference_missing' });
});
