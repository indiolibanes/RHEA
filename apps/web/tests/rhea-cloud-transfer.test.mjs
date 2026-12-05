import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudError } from '../src/rhea/cloud/api.mjs';
import { cloudMaxBytes } from '../src/rhea/cloud/contract.mjs';
import { createTransfers } from '../src/rhea/cloud/transfer.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const until = async check => { for (let index = 0; index < 200 && !check(); index++) await tick(); assert.ok(check(), 'condition never became true'); };
const folder = { id: 2, title: 'Fotos' };
const file = (name, size) => ({ name, size, type: 'text/plain' });

function setup(cloud) {
  let time = 1_000_000;
  const transfers = createTransfers({ cloud, now: () => time, wait: async () => {} });
  return { transfers, advance: ms => { time += ms; } };
}

test('uploads run one at a time, in order, and report completion', async () => {
  const order = [];
  const cloud = { async upload({ file, onProgress }) { order.push('start ' + file.name); onProgress(file.size); order.push('end ' + file.name); return { id: 1 }; } };
  const { transfers } = setup(cloud);
  const events = [];
  transfers.subscribe(event => event.type === 'done' && events.push(event.item.name));
  const [a, b] = transfers.addUploads([file('a', 10), file('b', 20)], folder);
  await until(() => b.state === 'done');
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b']);
  assert.deepEqual(events, ['a', 'b']);
  assert.equal(a.folderTitle, 'Fotos');
});

test('empty and oversized files fail up front with a reason', () => {
  const { transfers } = setup({ upload: async () => assert.fail('must not run') });
  const [empty, huge] = transfers.addUploads([file('vazio', 0), file('enorme', 3000 * 1024 * 1024)], folder);
  assert.deepEqual([empty.state, huge.state], ['failed', 'failed']);
  assert.match(empty.error, /vazios/);
  assert.match(huge.error, /limite de envio da conta/);
});

test('the queue accepts the advertised Premium ceiling', async () => {
  const { transfers } = setup({ upload: async () => ({ id: 1 }) });
  const [limit, oversized] = transfers.addUploads([file('dentro', cloudMaxBytes), file('fora', cloudMaxBytes + 1)],
    folder, '', cloudMaxBytes);
  await until(() => limit.state === 'done');
  assert.equal(oversized.state, 'failed');
});

test('pausing keeps the upload session and resuming continues it', async () => {
  const seen = [];
  let release;
  const cloud = {
    upload({ resume, signal, onContext, onProgress }) {
      seen.push(resume ? { ...resume } : null);
      if (resume) { onProgress(100); return Promise.resolve({ id: 7 }); }
      onContext({ id: 'U'.repeat(22), next: 3 });
      onProgress(60);
      return new Promise((_, reject) => { release = () => reject(new DOMException('x', 'AbortError')); signal.addEventListener('abort', release); });
    },
  };
  const { transfers } = setup(cloud);
  const [item] = transfers.addUploads([file('a', 100)], folder);
  await until(() => item.done === 60);
  transfers.pause(item);
  await until(() => item.state === 'paused');
  transfers.resume(item);
  await until(() => item.state === 'done');
  assert.deepEqual(seen, [null, { id: 'U'.repeat(22), next: 3 }]);
  assert.equal(item.done, 100);
});

test('a flood wait counts down and the same transfer continues by itself', async () => {
  let attempts = 0;
  const cloud = { async upload({ onProgress }) {
    if (++attempts === 1) throw new CloudError('rate_limited', 'espere', 20);
    onProgress(10);
    return { id: 1 };
  } };
  const waits = [];
  const transfers = createTransfers({ cloud, now: () => 5, wait: async ms => { waits.push(ms); } });
  const [item] = transfers.addUploads([file('a', 10)], folder);
  await until(() => item.state === 'done');
  assert.deepEqual([attempts, waits], [2, [20250]]);
});

test('failures keep the message and can be retried; cancelling an upload releases the server session', async () => {
  let fail = true;
  const cancelled = [];
  const cloud = {
    async upload({ onContext }) { onContext({ id: 'C'.repeat(22), next: 1 }); if (fail) throw new CloudError('unavailable', 'Sem sinal'); return { id: 1 }; },
    cancelUpload: async id => { cancelled.push(id); },
  };
  const { transfers } = setup(cloud);
  const [item] = transfers.addUploads([file('a', 10)], folder);
  await until(() => item.state === 'failed');
  assert.equal(item.error, 'Sem sinal');
  fail = false;
  transfers.resume(item);
  await until(() => item.state === 'done');
  const [second] = transfers.addUploads([file('b', 10)], folder);
  await until(() => second.state === 'done');
  fail = true;
  const [broken] = transfers.addUploads([file('d', 10)], folder);
  await until(() => broken.state === 'failed');
  await transfers.cancel(broken);
  await until(() => broken.state === 'cancelled');
  assert.deepEqual(cancelled, ['C'.repeat(22)]);
});

test('downloads write each chunk to the sink in order and resume from the bytes already written', async () => {
  const written = [];
  let interrupted = false;
  const sink = { write: async (bytes, offset) => { written.push([offset, bytes.length]); }, close: async () => { written.push('closed'); } };
  const cloud = { async download({ size, offset, signal, onChunk }) {
    if (!interrupted) {
      interrupted = true;
      await onChunk(new Uint8Array(4), 0, size);
      throw new DOMException('x', 'AbortError');
    }
    await onChunk(new Uint8Array(size - offset), offset, size);
  } };
  const { transfers } = setup(cloud);
  const item = transfers.addDownload({ id: 9, name: 'a.bin', size: 10, folder: 2 }, sink, 'Fotos');
  await until(() => item.state === 'paused');
  assert.equal(item.done, 4);
  transfers.resume(item);
  await until(() => item.state === 'done');
  assert.deepEqual(written, [[0, 4], [4, 6], 'closed']);
});

test('speed and remaining time follow the last few seconds', async () => {
  let report;
  const cloud = { upload: ({ onProgress }) => new Promise(resolve => { report = onProgress; setImmediate(() => resolve({ id: 1 })).unref?.(); }) };
  let time = 0;
  const transfers = createTransfers({ cloud, now: () => time, wait: async () => {} });
  const [item] = transfers.addUploads([file('a', 10_000)], folder);
  await until(() => Boolean(report));
  time = 1000; report(2000);
  assert.equal(item.speed, 2000);
  assert.equal(item.eta, 4);
});
