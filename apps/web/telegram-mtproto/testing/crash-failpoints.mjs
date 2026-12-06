// Test-only failpoints for real process-kill tests. Loaded with `node --import` before the reader modules so
// the wrapped fs/promises functions reach their ESM named imports (syncBuiltinESMExports). Each point kills the
// process with SIGKILL: no handler, finally block or flush runs after it.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const target = process.env.RHEA_CRASH_DIR;
const [point, nth = '1'] = (process.env.RHEA_CRASH_AT ?? '').split(':');
const counts = new Map();
let renamedRecord = false;
let heldOnce = false;
let writeFailures = 0;
let fsyncFailures = 0;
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
// File-level points count one kind of file (RHEA_CRASH_KIND): 'root' (the v2 commit point, default), 'segment',
// 'manifest', 'checkpoint' or 'v1' (a format-1 record). Other files under the directory pass through.
const kind = process.env.RHEA_CRASH_KIND ?? 'root';
const kindOf = path => {
  const name = path.split('/').pop().replace(/^\./, '').replace(/\.enc\.[a-f0-9]{16}$/, '.enc');
  if (name === 'root.enc') return 'root';
  if (/^[a-f0-9-]{36}\.enc$/.test(name)) return 'v1';
  return { p: 'segment', m: 'manifest', k: 'checkpoint' }[/^([pmk])\d{6}\.enc$/.exec(name)?.[1]];
};
const inside = path => typeof path === 'string' && target && path.startsWith(target) && kindOf(path) === kind;
// Directory handles under the inventory directory (they are opened only to be synced).
const directoryOpen = path => typeof path === 'string' && target && path.startsWith(target) && !kindOf(path) &&
  !path.endsWith('.enc');

files.open = async function open(path, flags, mode) {
  const handle = await originalOpen.call(this, path, flags, mode);
  if (!inside(path) && !directoryOpen(path)) return handle;
  if (flags === 'wx') {
    const writeFile = handle.writeFile.bind(handle);
    const sync = handle.sync.bind(handle);
    handle.writeFile = async data => {
      // RHEA_FAIL_WRITE=<code>:<nth>: the nth write of the counted kind fails before anything is renamed.
      const [failCode, failNth = '1'] = (process.env.RHEA_FAIL_WRITE ?? '').split(':');
      if (failCode) {
        writeFailures++;
        if (writeFailures === Number(failNth)) throw Object.assign(new Error('Synthetic write failure'), { code: failCode });
      }
      if (point === 'temp_partial' && (counts.get('temp_partial') ?? 0) + 1 === Number(nth)) {
        await writeFile(data.subarray(0, data.length >> 1));
        crash('temp_partial');
      } else counts.set('temp_partial', (counts.get('temp_partial') ?? 0) + 1);
      await writeFile(data);
      crash('before_fsync');
    };
    handle.sync = async () => {
      // RHEA_FAIL_FSYNC=<nth>: the nth file sync of the counted kind fails (EIO) before its rename.
      if (process.env.RHEA_FAIL_FSYNC && ++fsyncFailures === Number(process.env.RHEA_FAIL_FSYNC)) {
        throw Object.assign(new Error('Synthetic fsync failure'), { code: 'EIO' });
      }
      await sync();
      crash('before_rename');
    };
  } else if (flags === 'r') {
    const sync = handle.sync.bind(handle);
    // Only the first directory sync after a counted rename is that rename's sync.
    const record = renamedRecord;
    renamedRecord = false;
    handle.sync = async () => {
      if (record && point === 'dir_sync_error') throw Object.assign(new Error('Synthetic directory sync failure'), { code: 'EIO' });
      if (record) crash('before_dir_sync');
      await sync();
    };
  }
  return handle;
};
files.rename = async function rename(from, to) {
  if (process.env.RHEA_HOLD_COMMIT === '1' && inside(to) && !heldOnce) {
    heldOnce = true;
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
