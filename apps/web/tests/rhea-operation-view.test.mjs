import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesWork, operationHeadline, operationStages, publicationParts } from '../src/rhea/library/operation-view.mjs';

const facts = (changes = {}) => ({
  read: { complete: true, failed: false, waiting: false, count: 2939 },
  destinations: { target: true, backup: 'found', localError: undefined, backupPrepared: false, createOnly: false },
  sheets: { done: true, index: 0, total: 0, failed: false, found: 32, works: 36 },
  write: { state: 'ready', blocked: false },
  ...changes,
});
const states = value => operationStages(value).map(stage => stage.state);
const headline = value => operationHeadline(operationStages(value)).text;

test('a reviewed letter waits only for the authorization', () => {
  assert.deepEqual(states(facts()), ['done', 'done', 'done', 'ready']);
  assert.deepEqual(operationStages(facts()).map(stage => stage.detail),
    ['2.939 publicações', 'Conferidos', '32 de 36 obras', 'Aguarda você']);
  assert.equal(headline(facts()), 'Pronta para autorizar');
});

test('reading and lookups in progress report where they are', () => {
  const value = facts({ read: { complete: false, failed: false, waiting: false, count: 1 },
    sheets: { done: false, index: 1, total: 2 }, write: { state: 'idle' } });
  assert.deepEqual(states(value), ['busy', 'done', 'busy', 'idle']);
  assert.equal(operationStages(value)[0].detail, '1 publicação');
  assert.equal(operationStages(value)[2].detail, '1 de 2');
  assert.equal(headline(value), 'Preparando a operação');
});

test('a Telegram pause, a failure and a blocked writing are never shown as ready', () => {
  const paused = facts({ read: { complete: false, failed: false, waiting: true, count: 10 }, write: { state: 'idle' } });
  assert.equal(headline(paused), 'Em pausa pelo Telegram');
  assert.equal(states(facts({ destinations: { target: true, backup: 'unavailable' } }))[1], 'error');
  assert.equal(states(facts({ destinations: { target: true, backup: 'missing', backupPrepared: true } }))[1], 'error');
  assert.equal(states(facts({ write: { state: 'ready', blocked: true } }))[3], 'error');
  assert.equal(states(facts({ write: { state: 'occupied' } }))[3], 'error');
  assert.equal(headline(facts({ write: { state: 'writing' } })), 'Escrita em andamento');
  assert.equal(headline(facts({ write: { state: 'done' } })), 'Escrita concluída');
});

test('publication numbers become links without changing the sentence', () => {
  const text = '#18368, #18369 — Vínculo ou edição a conferir';
  const parts = publicationParts(text);
  assert.equal(parts.map(part => part.text).join(''), text);
  assert.deepEqual(parts.filter(part => part.id).map(part => part.id), [18368, 18369]);
});

test('the works filter ignores accents and separates entries that still need a look', () => {
  const row = { ficha: 'open', text: 'Ginga Eiyū Densetsu' };
  assert.ok(matchesWork(row, 'all', 'eiyu'));
  assert.ok(matchesWork(row, 'open', ''));
  assert.ok(!matchesWork(row, 'ok', ''));
});
