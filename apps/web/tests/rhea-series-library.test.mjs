import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filenameReference } from '../src/rhea/library/forum-names.mjs';
import { annotateSeriesMarkdown, telegramFileLink } from '../src/rhea/library/series-annotations.mjs';

test('exports links on the matching Markdown lines, keeps original formatting and upgrades verified copies', () => {
  const original = '# Catálogo\r\n\r\n## Kumo\r\n- `[Fixture] Kumo - 01.mkv`  \r\n- `[Fixture] Kumo - 02.mkv`';
  const reference = filenameReference(original);
  const [entry] = reference.catalogMatch('Fixture_Kumo_-_01.mkv');
  const url = telegramFileLink('22222', 8, 11);
  const second = telegramFileLink('22222', 1, 12);
  assert.equal(reference.catalog.length, 2);
  assert.equal(entry.line, 3);
  const read = annotateSeriesMarkdown(original, reference.catalog, new Map([[entry.line, [{ url, state: 'read' }]]]));
  assert.match(read, /\[Leitura confirmada · Telegram\]\(https:\/\/t\.me\/c\/22222\/8\/11\)/u);
  assert.equal(read.replace(/ <!-- rhea:telegram -->.*? <!-- \/rhea:telegram -->/u, ''), original);
  const imported = filenameReference(read);
  assert.deepEqual(imported.match('[Fixture] Kumo - 01.mkv'), reference.match('[Fixture] Kumo - 01.mkv'));
  const evidence = new Map([[entry.line, [{ url, state: 'written' }, { url: second, state: 'read' }]]]);
  const updated = annotateSeriesMarkdown(read, imported.catalog, evidence);
  const reloaded = filenameReference(updated);
  assert.deepEqual(reloaded.catalog[0].links.map(({ url, state }) => ({ url, state })), evidence.get(entry.line));
  assert.equal(annotateSeriesMarkdown(updated, reloaded.catalog, evidence), updated);
  assert.equal(annotateSeriesMarkdown(updated, reloaded.catalog, new Map([[entry.line, [{ url, state: 'read' }]]])), updated);
  assert.deepEqual(reloaded.catalog[1].links, []);
});

test('keeps different archive parts, file formats, and ambiguous names unconfirmed', () => {
  const reference = filenameReference([
    '## Kumo',
    '- `[Fixture] Kumo - 01.mkv`',
    '- `[Fixture] Kumo - 01.ass`',
    '- `[Fixture] Kumo - Film.part1.rar`',
    '- `[Fixture] Kumo - Film.part2.rar`',
    '- `[Fixture] Kumo - 03 [1080p]`',
    '## Kiri',
    '- `[Fixture] Kumo - 03 [1080p]`',
  ].join('\n'));
  assert.deepEqual(reference.catalogMatch('[Fixture] Kumo - 01').map(row => row.name), []);
  assert.deepEqual(reference.catalogMatch('Fixture_Kumo_01.ass').map(row => row.name), ['[Fixture] Kumo - 01.ass']);
  assert.deepEqual(reference.catalogMatch('Fixture_Kumo_Film.part2.rar').map(row => row.name), ['[Fixture] Kumo - Film.part2.rar']);
  assert.deepEqual(reference.catalogMatch('Fixture_Kumo_Film.part3.rar'), []);
  assert.deepEqual(reference.catalogMatch('Fixture_Kumo_03_1080p.mkv'), []);
});

test('accepts only Telegram message links in annotations loaded from Markdown', () => {
  const md = '## Kumo\n- `[Fixture] Kumo - 01.mkv` <!-- rhea:telegram --> ' +
    '[Leitura confirmada · Telegram](https://not-telegram.example/c/22222/11) <!-- /rhea:telegram -->';
  assert.equal(filenameReference(md).catalog.flatMap(row => row.links).length, 0);
  assert.equal(telegramFileLink('22222', 8, 2_147_483_648), undefined);
  assert.equal(telegramFileLink('22222/path', 8, 11), undefined);
});
