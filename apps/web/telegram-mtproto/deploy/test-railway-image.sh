#!/usr/bin/env bash
# Builds the image Railway deploys (Dockerfile.railway) and checks durable inventory operations in it: Railway
# volume settings, file permissions, a real container restart on the same disposable volume, and the writer
# fence when a second container mounts that volume. Synthetic configuration; no Telegram session or network.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."

tag="rhea-reader-railway-ci-$$"
volume="rhea-reader-volume-$$"
env_file="$(mktemp)"
clean() {
  docker rm -f "$tag-a" "$tag-b" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  docker image rm "$tag" >/dev/null 2>&1 || true
  rm -f "$env_file"
}
trap clean EXIT
cat > "$env_file" <<'VARS'
RHEA_TELEGRAM_API_ID=12345
RHEA_TELEGRAM_API_HASH=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
RHEA_TELEGRAM_ACCESS_SUB=fixture-owner
RHEA_TELEGRAM_OWNER_ID=1234567
RHEA_TELEGRAM_PHONE=+12345678901
RHEA_TELEGRAM_CHANNEL_ID=9876543210
RHEA_TELEGRAM_CHANNEL_INVITE=https://t.me/+abcdefghijklmnop1234
RHEA_TELEGRAM_FORUM_ID=9876543211
RHEA_TELEGRAM_FORUM_INVITE=https://t.me/+abcdefghijklmnop5678
RHEA_TELEGRAM_MTPROTO_KEY=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
RHEA_TELEGRAM_SESSION_KEY=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
RAILWAY_ENVIRONMENT_ID=ci-disposable
RAILWAY_VOLUME_MOUNT_PATH=/var/lib/rhea
VARS

docker build --quiet -f telegram-mtproto/deploy/Dockerfile.railway -t "$tag" . >/dev/null
docker volume create "$volume" >/dev/null
run() { docker run -d --name "$1" --env-file "$env_file" -v "$volume:/var/lib/rhea" "$tag" >/dev/null; }
check() {
  local name="$1"; shift
  docker exec -i --user node "$name" node --input-type=module - "$@" < /dev/stdin
}
run "$tag-a"

check "$tag-a" <<'JS'
import assert from 'node:assert/strict';
import { readdir, stat } from 'node:fs/promises';
const base = 'http://127.0.0.1:8789/v1/operations';
const auth = { Authorization: 'Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'X-Rhea-Access-Subject': 'fixture-owner' };
for (let i = 0; i < 100; i++) { try { await fetch(base); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
assert.equal((await fetch(base)).status, 403);
assert.equal((await fetch(base, { headers: { ...auth, 'X-Rhea-Access-Subject': 'someone-else' } })).status, 403);
assert.deepEqual(await (await fetch(base, { headers: auth })).json(), { active: 0, operations: [], next: null });
const started = await fetch(base, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({ action: 'start', origin: 'primary', key: '11111111-2222-4333-8444-555555555555' }) });
assert.equal(started.status, 200);
let operation;
for (let i = 0; i < 100; i++) {
  operation = (await (await fetch(base + '?id=11111111-2222-4333-8444-555555555555', { headers: auth })).json()).operation;
  if (operation.state === 'failed') break;
  await new Promise(r => setTimeout(r, 100));
}
// No Telegram session in CI: the reader reports a blocked scope instead of inventing results.
assert.equal(operation.state, 'failed');
assert.equal(operation.coverage, 'blocked');
assert.equal(operation.reason, 'disconnected');
const folder = '/var/lib/rhea/inventory-operations-v1';
assert.equal((await stat(folder)).mode & 0o777, 0o700);
// Segmented storage (v2): only the v2 folder beside the lock; private folders and files, owned by the reader.
assert.deepEqual(await readdir(folder), ['v2']);
const entries = await readdir(folder, { recursive: true, withFileTypes: true });
assert.ok(entries.some(entry => entry.name === 'root.enc'), 'the operation root is on the volume');
for (const entry of entries) {
  const info = await stat(entry.parentPath + '/' + entry.name);
  assert.equal(info.mode & 0o777, entry.isDirectory() ? 0o700 : 0o600, entry.name);
  assert.equal(info.uid, process.getuid());
}
console.log('railway image: operations created on the volume', JSON.stringify({ state: operation.state, version: operation.version }));
JS

# A real restart of the image process on the same volume.
docker restart "$tag-a" >/dev/null
check "$tag-a" <<'JS'
import assert from 'node:assert/strict';
const base = 'http://127.0.0.1:8789/v1/operations';
const auth = { Authorization: 'Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'X-Rhea-Access-Subject': 'fixture-owner' };
let reply;
for (let i = 0; i < 100; i++) { try { reply = await fetch(base + '?id=11111111-2222-4333-8444-555555555555', { headers: auth }); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
const { operation } = await reply.json();
assert.equal(operation.state, 'failed');
assert.equal(operation.coverage, 'blocked');
console.log('railway image: record recovered after restart', JSON.stringify({ state: operation.state, version: operation.version }));
JS

# Contenders exit before opening an HTTP listener. A dead writer releases the inode lock.
run "$tag-b"
test "$(docker wait "$tag-b")" != 0
docker logs "$tag-b" 2>&1 | grep -F 'Inventory volume lock unavailable' >/dev/null
docker stop "$tag-a" >/dev/null
docker start "$tag-b" >/dev/null
check "$tag-b" <<'JS'
import assert from 'node:assert/strict';
const auth = { Authorization: 'Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'X-Rhea-Access-Subject': 'fixture-owner' };
let result;
for (let i = 0; i < 100; i++) {
  try { result = await (await fetch('http://127.0.0.1:8789/v1/operations', { headers: auth })).json(); break; }
  catch { await new Promise(resolve => setTimeout(resolve, 100)); }
}
assert.equal(result.operations.length, 1);
JS
echo 'Railway image checks passed.'
