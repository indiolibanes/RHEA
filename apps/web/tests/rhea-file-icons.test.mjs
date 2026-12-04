import assert from 'node:assert/strict';
import test from 'node:test';
import { fileKind, kindLabel, shortDate } from '../src/rhea/file-icons.mjs';

test('the kind follows the MIME type first and the extension second', () => {
  const kind = (mimeType, name = '') => fileKind({ mimeType, name });
  assert.equal(kind('application/vnd.google-apps.folder'), 'folder');
  assert.equal(kind('application/vnd.google-apps.shortcut'), 'shortcut');
  assert.equal(kind('application/vnd.google-apps.document'), 'doc');
  assert.equal(kind('image/png'), 'image');
  assert.equal(kind('video/x-matroska'), 'video');
  assert.equal(kind('audio/flac'), 'audio');
  assert.equal(kind('application/pdf'), 'pdf');
  assert.equal(kind('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'doc');
  assert.equal(kind('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), 'sheet');
  assert.equal(kind('application/zip'), 'archive');
  assert.equal(kind('text/markdown'), 'text');
  assert.equal(kind('application/octet-stream', 'Relatório.PDF'), 'pdf');
  assert.equal(kind('application/octet-stream', 'sem-extensao'), 'other');
  assert.equal(fileKind(undefined), 'other');
});

test('every kind has a Portuguese label and dates stay short', () => {
  for (const kind of ['folder', 'image', 'video', 'audio', 'pdf', 'doc', 'sheet', 'slides', 'archive', 'text', 'code', 'shortcut', 'other']) {
    assert.ok(kindLabel(kind).length > 2, kind);
  }
  assert.equal(kindLabel('unknown'), 'Arquivo');
  assert.match(shortDate('2026-12-04T10:05:00Z'), /2026/);
  assert.equal(shortDate(undefined), '');
  assert.equal(shortDate('not a date'), '');
});
