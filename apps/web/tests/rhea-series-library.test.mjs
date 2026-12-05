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

test('a file found only in Requests is exported as a pending copy, never as a confirmed library read', async () => {
  const { readSeriesAnnotation } = await import('../src/rhea/library/series-annotations.mjs');
  const original = '## Kanade Sky\n- `[Fixture] Kanade Sky - 01 [1080p].mkv`';
  const reference = filenameReference(original);
  const [entry] = reference.catalog;
  const requests = telegramFileLink('22222', 1, 1001);
  const exported = annotateSeriesMarkdown(original, reference.catalog, new Map([[entry.line, [{ url: requests, state: 'pending' }]]]));
  assert.match(exported, /\[Cópia pendente · Telegram\]\(https:\/\/t\.me\/c\/22222\/1001\)/u);
  assert.doesNotMatch(exported, /Leitura confirmada/u);
  assert.deepEqual(readSeriesAnnotation(exported.split('\n')[1]).links.map(link => link.state), ['pending']);
  // Reading the same post later from a letter topic upgrades it; a pending record never downgrades a read.
  const organized = telegramFileLink('22222', 9, 1001);
  const upgraded = annotateSeriesMarkdown(exported, filenameReference(exported).catalog,
    new Map([[entry.line, [{ url: requests, state: 'read' }, { url: organized, state: 'written' }]]]));
  assert.match(upgraded, /\[Leitura confirmada · Telegram\]\(https:\/\/t\.me\/c\/22222\/1001\)/u);
  assert.equal(annotateSeriesMarkdown(upgraded, filenameReference(upgraded).catalog,
    new Map([[entry.line, [{ url: requests, state: 'pending' }]]])), upgraded);
});

test('classifies every catalog file from its links and the completeness of the reads that could contain it', async () => {
  const { seriesFileStatus } = await import('../src/rhea/library/series-annotations.mjs');
  const link = state => [{ url: 'https://t.me/c/22222/9/1', state }];
  assert.equal(seriesFileStatus(link('written'), 'partial'), 'written');
  assert.equal(seriesFileStatus([...link('pending'), ...link('read')], 'unread'), 'read');
  assert.equal(seriesFileStatus(link('pending'), 'complete'), 'pending');
  assert.equal(seriesFileStatus([], 'complete'), 'missing');
  assert.equal(seriesFileStatus([], 'partial'), 'inconclusive');
  assert.equal(seriesFileStatus([], 'unread'), 'unchecked');
  // A receipt whose copy was not found in [NEW] cannot be confirmed, even after a complete read.
  assert.equal(seriesFileStatus([], 'complete', { unlocatedReceipt: true }), 'inconclusive');
  assert.equal(seriesFileStatus(link('read'), 'complete', { unlocatedReceipt: true }), 'inconclusive');
  assert.equal(seriesFileStatus(link('written'), 'complete', { unlocatedReceipt: true }), 'written');
});

test('derives the read state of a series from its letter topics and Requests, never from a partial page', async () => {
  const { seriesScanState } = await import('../src/rhea/library/series-evidence.mjs');
  const topics = [{ id: 1, title: 'Requests' }, { id: 9, title: 'Letter T' }, { id: 41, title: 'Letter T [NEW]' },
    { id: 30, title: 'Letter K' }, { id: 50, title: 'Numbers 0-9' }];
  const scans = entries => new Map(entries);
  assert.equal(seriesScanState('Tapestry', topics, scans([]), 1), 'unread');
  assert.equal(seriesScanState('Tapestry', topics, scans([[1, true]]), 1), 'unread');
  assert.equal(seriesScanState('Tapestry', topics, scans([[9, true], [1, true]]), 1), 'partial');
  assert.equal(seriesScanState('Tapestry', topics, scans([[9, true], [41, false], [1, true]]), 1), 'partial');
  assert.equal(seriesScanState('Tapestry', topics, scans([[9, true], [41, true], [1, false]]), 1), 'partial');
  assert.equal(seriesScanState('Tapestry', topics, scans([[9, true], [41, true], [1, true]]), 1), 'complete');
  assert.equal(seriesScanState('Kestrel Acorn', topics, scans([[30, true], [1, true]]), 1), 'complete');
  assert.equal(seriesScanState('86 Eighty-Six', topics, scans([[50, true], [1, true]]), 1), 'complete');
  // Without a letter topic there is nowhere to confirm the absence of a file.
  assert.equal(seriesScanState('Zephyr', topics, scans([[1, true]]), 1), 'partial');
  assert.equal(seriesScanState('Ωmega', topics, scans([[1, true]]), 1), 'unread');
});

test('exports inconclusive and missing results as plain notes that stay reversible and never hide later links', async () => {
  const { readSeriesAnnotation } = await import('../src/rhea/library/series-annotations.mjs');
  const original = '## Tapestry\n- `[Fixture] Tapestry - 01 [BD].mkv`\n- `[Fixture] Tapestry - 02 [BD].mkv`\n- `[Fixture] Tapestry - 03 [BD].mkv`';
  const reference = filenameReference(original);
  const [first, second, third] = reference.catalog;
  const url = telegramFileLink('22222', 9, 3001);
  const exported = annotateSeriesMarkdown(original, reference.catalog, new Map([[first.line, [{ url, state: 'read' }]]]),
    new Map([[first.line, 'inconclusive'], [second.line, 'inconclusive'], [third.line, 'missing']]));
  const lines = exported.split('\n');
  assert.match(lines[1], /\[Leitura confirmada · Telegram\]/u);
  assert.doesNotMatch(lines[1], /inconclusiva/u);
  assert.match(lines[2], /<!-- rhea:telegram --> Conferência inconclusiva <!-- \/rhea:telegram -->$/u);
  assert.match(lines[3], /<!-- rhea:telegram --> Não localizado na leitura completa <!-- \/rhea:telegram -->$/u);
  assert.deepEqual(readSeriesAnnotation(lines[2]), { original: '- `[Fixture] Tapestry - 02 [BD].mkv`', links: [], status: 'inconclusive' });
  const reloaded = filenameReference(exported);
  assert.deepEqual(reloaded.catalog.map(row => row.name), reference.catalog.map(row => row.name));
  assert.equal(annotateSeriesMarkdown(exported, reloaded.catalog, new Map(),
    new Map([[second.line, 'inconclusive'], [third.line, 'missing']])), exported);
  const found = annotateSeriesMarkdown(exported, reloaded.catalog, new Map([[second.line, [{ url, state: 'written' }]]]), new Map());
  assert.match(found.split('\n')[2], /^- `\[Fixture\] Tapestry - 02 \[BD\]\.mkv` <!-- rhea:telegram --> \[Escrita e leitura confirmadas/u);
});
