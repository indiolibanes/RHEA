import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatUploadBytes, uploadSceneState } from '../src/rhea/upload-scene.mjs';

test('shows actual transferred bytes and reserves 100% for confirmed uploads', () => {
  assert.equal(uploadSceneState([]).phase, 'idle');
  const items = [{ size: 100, offset: 100, state: 'synced' }, { size: 300, offset: 100, state: 'uploading' }];
  assert.deepEqual(uploadSceneState(items), { phase: 'uploading', headline: 'Enviando ao Drive',
    detail: 'Acompanhe os arquivos na fila abaixo.', percent: 50, bytes: 200, total: 400 });
  items[1] = { size: 300, offset: 300, state: 'confirming' };
  assert.equal(uploadSceneState(items).percent, 99);
  assert.equal(uploadSceneState(items).phase, 'confirming');
  items[1].state = 'synced';
  assert.equal(uploadSceneState(items).percent, 100);
  assert.equal(uploadSceneState(items).phase, 'synced');
});

test('failed, paused and cancelled queues never look complete, including empty files', () => {
  for (const [state, phase] of [['failed', 'failed'], ['conflict', 'failed'], ['offline', 'paused'],
    ['login', 'paused'], ['paused', 'paused'], ['cancelled', 'cancelled']]) {
    const result = uploadSceneState([{ state, size: 0, offset: 0 }]);
    assert.equal(result.percent, 0);
    assert.equal(result.phase, phase);
  }
  assert.equal(uploadSceneState([{ state: 'synced', size: 0, offset: 0 }]).percent, 100);
  assert.equal(formatUploadBytes(1024 ** 2 * 1.5), '1,5 MiB');
});
