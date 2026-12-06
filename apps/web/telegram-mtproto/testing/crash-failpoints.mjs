// Test-only failpoints for real process-kill tests. Loaded with `node --import` before the reader modules so
// the wrapped fs/promises functions reach their ESM named imports (syncBuiltinESMExports). Each point kills the
// process with SIGKILL: no handler, finally block or flush runs after it.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const target = process.env.RHEA_CRASH_DIR;
const [point, nth = '1'] = (process.env.RHEA_CRASH_AT ?? '').split(':');
const counts = new Map();
let renamedRecord = false;
export function crash(name) {
  if (!target || name !== point) return;
  const count = (counts.get(name) ?? 0) + 1;
  counts.set(name, count);
  if (count === Number(nth)) process.kill(process.pid, 'SIGKILL');
}
globalThis.rheaCrash = crash;

const files = fs.promises;
const originalOpen = files.open;
const originalRename = files.rename;
// Only operation records count; the writer token file has its own lifecycle.
const inside = path => typeof path === 'string' && target && path.startsWith(target) && !path.includes('writer.enc');
const directoryOpen = path => typeof path === 'string' && target && path === target;

files.open = async function open(path, flags, mode) {
  const handle = await originalOpen.call(this, path, flags, mode);
  if (!inside(path) && !directoryOpen(path)) return handle;
  if (flags === 'wx') {
    const writeFile = handle.writeFile.bind(handle);
    const sync = handle.sync.bind(handle);
    handle.writeFile = async data => {
      if (point === 'temp_partial' && (counts.get('temp_partial') ?? 0) + 1 === Number(nth)) {
        await writeFile(data.subarray(0, data.length >> 1));
        crash('temp_partial');
      } else counts.set('temp_partial', (counts.get('temp_partial') ?? 0) + 1);
      await writeFile(data);
      crash('before_fsync');
    };
    handle.sync = async () => {
      await sync();
      crash('before_rename');
    };
  } else if (flags === 'r') {
    const sync = handle.sync.bind(handle);
    const record = renamedRecord;
    handle.sync = async () => {
      if (record && point === 'dir_sync_error') throw Object.assign(new Error('Synthetic directory sync failure'), { code: 'EIO' });
      if (record) crash('before_dir_sync');
      await sync();
    };
  }
  return handle;
};
files.rename = async function rename(from, to) {
  if (process.env.RHEA_HOLD_COMMIT === '1' && inside(to) && !renamedRecord) {
    await new Promise(resolve => {
      const release = message => {
        if (!message.release) return;
        process.off('message', release);
        resolve();
      };
      process.on('message', release);
      process.send({ holding: true });
    });
  }
  await originalRename.call(this, from, to);
  renamedRecord = inside(to);
  if (renamedRecord) crash('after_rename');
};
syncBuiltinESMExports();
