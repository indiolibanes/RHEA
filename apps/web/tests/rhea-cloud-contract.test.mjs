import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudChunk, cloudFile, cloudFormatSize, cloudInput, cloudKind, cloudMaxBytes, cloudName, cloudResult } from '../src/rhea/cloud/contract.mjs';

test('names lose separators, control and bidi characters, and keep their extension when shortened', () => {
  assert.equal(cloudName('../../etc/passwd'), 'etc passwd');
  assert.equal(cloudName('  a‮b\u0000c  .txt '), 'a b c .txt');
  assert.equal(cloudName('.hidden'), 'hidden');
  const long = cloudName('x'.repeat(300) + '.pdf', 50);
  assert.equal(long.length, 50);
  assert.ok(long.endsWith('.pdf'));
  assert.equal(cloudName(42), '');
});

test('kinds come from the extension first, then the MIME type', () => {
  assert.equal(cloudKind('a.JPG', 'application/octet-stream'), 'image');
  assert.equal(cloudKind('x', 'video/mp4'), 'video');
  assert.equal(cloudKind('x', 'application/pdf'), 'pdf');
  assert.equal(cloudKind('x.epub', ''), 'book');
  assert.equal(cloudKind('x.unknown', 'application/zip'), 'other');
});

test('every operation validates its own input and nothing else', () => {
  const q = text => new URLSearchParams(text);
  assert.deepEqual(cloudInput('files', q('folder=2'), undefined), { folder: 2, before: 0 });
  assert.deepEqual(cloudInput('files', q('q=praia'), undefined), { before: 0, q: 'praia' });
  for (const bad of ['', 'folder=1', 'folder=0', 'folder=2&before=-1', 'folder=2&before=01', 'folder=2.5', 'folder=2&folder=3', 'before=5', 'folder=9999999999']) {
    assert.equal(cloudInput('files', q(bad), undefined), null, bad);
  }
  assert.deepEqual(cloudInput('download', q('id=5&offset=4096&length=4096'), undefined), { id: 5, offset: 4096, length: 4096 });
  assert.equal(cloudInput('download', q('id=5&offset=' + (cloudMaxBytes + 4096) + '&length=4096')).offset, cloudMaxBytes + 4096);
  for (const bad of ['id=5&offset=1&length=4096', 'id=5&offset=0&length=0', 'id=5&offset=0&length=' + (cloudChunk + 4096),
    'id=0&offset=0&length=4096', 'id=5&offset=' + (4 * 1024 ** 3 + 4096) + '&length=4096', 'id=5&offset=0&length=4096&x=1']) {
    assert.equal(cloudInput('download', q(bad), undefined), null, bad);
  }
  const start = { name: ' a/b.bin ', size: 10, mime: 'Image/PNG', folder: 2 };
  assert.deepEqual(cloudInput('uploadstart', q(''), start), { name: 'a b.bin', size: 10, mime: 'image/png', folder: 2 });
  assert.equal(cloudInput('uploadstart', q(''), { ...start, size: cloudMaxBytes + 1 }), null);
  assert.equal(cloudInput('uploadstart', q(''), { ...start, size: 0 }), null);
  assert.equal(cloudInput('uploadstart', q(''), { ...start, folder: 1 }), null);
  assert.equal(cloudInput('uploadstart', q(''), { ...start, extra: true }), null);
  assert.equal(cloudInput('uploadstart', q(''), { ...start, mime: 'nope' }).mime, 'application/octet-stream');
  assert.equal(cloudInput('remove', q(''), { id: 1, folder: 2 }), null);
  assert.equal(cloudInput('newfolder', q(''), { name: '   ' }), null);
  assert.equal(cloudInput('uploadfinish', q(''), { id: 'short' }), null);
  assert.equal(cloudInput('nope', q(''), {}), null);
});

test('responses are rebuilt field by field and pinned to the route that may produce them', async () => {
  const folders = cloudResult('cloud_folders', { folders: [{ id: 2, title: 'Fotos', closed: true, extra: 'x' }], leak: 1 }, 'folders');
  assert.deepEqual(await folders.json(), { state: 'cloud_folders', folders: [{ id: 2, title: 'Fotos', closed: true }] });
  const consultation = cloudResult('cloud_folders', { folders: [], viewOnly: true }, 'folders');
  assert.deepEqual(await consultation.json(), { state: 'cloud_folders', folders: [], viewOnly: true });
  const uploadLimit = extra => cloudResult('cloud_folders', { folders: [], ...extra }, 'folders').json();
  assert.equal((await uploadLimit({ uploadMaxBytes: cloudMaxBytes })).uploadMaxBytes, cloudMaxBytes);
  assert.equal((await uploadLimit({ uploadMaxBytes: cloudMaxBytes + 1 })).uploadMaxBytes, undefined);
  assert.equal((await uploadLimit({ uploadMaxBytes: cloudMaxBytes, readOnly: true })).uploadMaxBytes, undefined);
  assert.equal(cloudResult('cloud_folders', { folders: [] }, 'files').status, 503);
  assert.equal(cloudResult('cloud_files', { files: [], next: 'x' }, 'files').status, 503);
  assert.equal(cloudResult('cloud_files', { files: [{ id: 1, folder: 2, name: 'a', size: -1 }], next: null }, 'files').status, 503);
  assert.equal(cloudResult('made_up', {}).status, 503);
  const withHeaders = cloudResult('rate_limited', { retryAfter: 9 }, 'files');
  assert.equal(withHeaders.headers.get('Retry-After'), '9');
  assert.equal(withHeaders.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(cloudFile({ id: 1, folder: 2, name: '../x', size: 5, mime: 'text/plain' }).name, 'x');
});

test('sizes read like a person would say them', () => {
  assert.deepEqual([0, 1023, 1536, 5 * 1024 * 1024, 150 * 1024 * 1024, 3.5 * 1024 ** 3].map(cloudFormatSize),
    ['0 B', '1023 B', '1,5 KB', '5,0 MB', '150 MB', '3,5 GB']);
  assert.equal(cloudFormatSize(-1), '—');
});
