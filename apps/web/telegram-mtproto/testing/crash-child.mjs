// A reader process for crash tests: the real inventory-operations module on a disposable directory, with a
// simulated Telegram topic directory (RHEA_POSTS topics, 3 per page). Commands arrive over IPC; every read is
// reported to the parent before it is answered.
import { inventoryOperations as v2 } from '../inventory-operations.mjs';
import { inventoryOperations as v1 } from './inventory-operations-v1.mjs';

const crash = globalThis.rheaCrash ?? (() => {});
const directory = process.env.RHEA_DIR;
const total = Number(process.env.RHEA_POSTS ?? 8);
const per = Number(process.env.RHEA_PER ?? 3);
const inventoryOperations = process.env.RHEA_ENGINE === 'v1' ? v1 : v2;
const config = { file: directory + '/session.enc', encryptionKey: Buffer.alloc(32, 23), actor: 'crash-owner',
  ownerId: '990', key: 'k'.repeat(43), forum: { channelId: '41' } };
const cursorAt = offset => 'o' + offset + '.' + 'A'.repeat(43);
const offsetOf = cursor => cursor ? Number(/^o(\d+)\./.exec(cursor)[1]) : 0;
let reads = 0;
let hold;
let released = false;
const mode = process.env.RHEA_READ_MODE ?? '';

async function readPage(_operation, input, signal) {
  reads++;
  process.send({ read: input.cursor ?? null, n: reads });
  crash('read_start');
  if (mode === 'rate_limited' && reads === 1) return { state: 'rate_limited', retryAt: Date.now() + 60_000, retryAfter: 60 };
  if (mode === 'cursor_invalid' && reads === 2) return { state: 'forum_cursor_invalid' };
  if (mode === 'disconnect_cursor' && input.cursor) return { state: 'disconnected' };
  if (mode === 'hold' && !released && reads === Number(process.env.RHEA_HOLD_READ ?? 2)) {
    process.send({ holding: true });
    await new Promise((resolve, reject) => {
      hold = resolve;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }
  const offset = offsetOf(input.cursor);
  const ids = Array.from({ length: Math.min(per, total - offset) }, (_, i) => offset + i + 1);
  const next = offset + per < total ? cursorAt(offset + per) : null;
  crash('page_received');
  return { state: 'forum_topics', forum: { channelId: '41', next, topics: ids.map(id => ({ id, title: 'Synthetic ' + id })) } };
}

// Logical failpoints of the v2 writer: kill (RHEA_CRASH_AT) or hold until released (RHEA_HOLD_POINT).
let heldPoint = false;
let releasePoint;
async function failpoint(name) {
  if (name === process.env.RHEA_HOLD_POINT && !heldPoint) {
    heldPoint = true;
    process.send({ holding: true });
    await new Promise(resolve => { releasePoint = resolve; });
  }
  crash(name);
}
const operations = inventoryOperations(config, readPage, { minDelay: 5, failpoint });
// Releases arrive while start() is held at a failpoint, so the channel listens before it.
process.on('message', ({ release }) => { if (release) { released = true; hold?.(); releasePoint?.(); } });
await operations.start();
const call = async (query, body) => {
  const url = new URL('http://reader.test/v1/operations');
  if (query) url.search = new URLSearchParams(query);
  const response = await operations.handle(new Request(url, body ? { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined), url);
  return { status: response.status, ...await response.json() };
};
process.on('message', async ({ id, query, body, release }) => {
  if (release) return;
  process.send({ reply: id, value: await call(query, body) });
});
process.send({ ready: true });
