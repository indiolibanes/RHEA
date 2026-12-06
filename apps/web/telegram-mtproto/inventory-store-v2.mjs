// Segmented storage for durable inventory operations (format v2).
//
// Layout under the locked inventory directory (`inventory-operations-v1/v2/`):
//
//   <operation>/root.enc                 small root; replacing it is the commit point
//   <operation>/g<generation>/p<ordinal>.enc   immutable page segment
//   <operation>/g<generation>/m<ordinal>.enc   manifest node: segment digest, previous node digest, cursor, new IDs
//   <operation>/g<generation>/k<ordinal>.enc   checkpoint every 64 pages: manifest digests and IDs of the block
//
// Every file is an AES-256-GCM envelope whose associated data binds the format, file kind, Access subject,
// Telegram owner, operation, physical scope, generation and ordinal. References carry the SHA-256 digest of
// the envelope bytes, so a file sealed for another operation, generation or position fails authentication and
// an older valid version of the same file fails its digest. Only files reachable from a valid root are
// confirmed; anything else is an orphan, counted and reported, never shown.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const checkpointEvery = 64;
export const maxSegmentBytes = 1024 * 1024;
export const maxRootBytes = 64 * 1024;
export const maxManifestBytes = 256 * 1024;
export const maxCheckpointBytes = 4 * 1024 * 1024;

const pad = ordinal => String(ordinal).padStart(6, '0');
export const generationDir = (root, generation) => join(root, 'g' + generation);
const segmentName = ordinal => 'p' + pad(ordinal) + '.enc';
const manifestName = ordinal => 'm' + pad(ordinal) + '.enc';
const checkpointName = ordinal => 'k' + pad(ordinal) + '.enc';
export const digestOf = bytes => createHash('sha256').update(bytes).digest('hex');

export class IntegrityError extends Error {
  constructor(reason, detail) {
    super('Inventory integrity: ' + reason);
    this.rheaReason = reason;
    this.detail = detail;
  }
}

// I/O counters for benchmarks: bytes handed to successful temporary-file writes (ciphertext), file and
// directory syncs, and writes by kind. Application-level figures, not device I/O.
export const ioStats = { bytes: 0, fileSyncs: 0, dirSyncs: 0, writes: { root: 0, segment: 0, manifest: 0, checkpoint: 0 },
  kindBytes: { root: 0, segment: 0, manifest: 0, checkpoint: 0 } };

export async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
    ioStats.dirSyncs++;
  } finally {
    await handle.close();
  }
}

// Creates a directory and makes its entry durable in the parent before anything is written into it.
export async function ensureDirectory(directory) {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') return;
    throw error;
  }
  await syncDirectory(dirname(directory));
}

export function v2Codec(config) {
  const binding = (kind, parts) => Buffer.from(JSON.stringify(['rhea-inventory-v2', kind, config.actor, config.ownerId, ...parts]));

  function seal(kind, parts, value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', config.encryptionKey, iv);
    cipher.setAAD(binding(kind, parts));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  }

  function unseal(kind, parts, sealed, max) {
    if (sealed.length < 29 || sealed.length > max + 96) throw new IntegrityError('envelope');
    try {
      const decipher = createDecipheriv('aes-256-gcm', config.encryptionKey, sealed.subarray(0, 12));
      decipher.setAAD(binding(kind, parts));
      decipher.setAuthTag(sealed.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8'));
    } catch (error) {
      throw new IntegrityError(error instanceof SyntaxError ? 'format' : 'authentication');
    }
  }

  // Writes one sealed file atomically: private temporary file, sync, rename. The caller syncs the directory,
  // once for several files of one transaction.
  async function write(path, kind, parts, value, max) {
    const sealed = seal(kind, parts, value);
    if (sealed.length > max + 96) throw new IntegrityError('too_large');
    const temporary = join(dirname(path), '.' + basename(path) + '.' + randomBytes(8).toString('hex'));
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(sealed);
        ioStats.bytes += sealed.length;
        ioStats.kindBytes[kind] += sealed.length;
        ioStats.writes[kind]++;
        await handle.sync();
        ioStats.fileSyncs++;
      } finally {
        await handle.close();
      }
      // From the rename on, a failure leaves the directory in a state this process cannot establish.
      await rename(temporary, path).catch(failure => { throw Object.assign(failure, { uncertain: true }); });
    } finally {
      await rm(temporary, { force: true });
    }
    return { digest: digestOf(sealed), bytes: sealed.length };
  }

  async function read(path, kind, parts, max, digest) {
    let sealed;
    try {
      sealed = await readFile(path);
    } catch (error) {
      if (error.code === 'ENOENT') throw new IntegrityError('missing');
      throw new IntegrityError('io', error.code);
    }
    if (digest !== undefined && digestOf(sealed) !== digest) throw new IntegrityError('digest');
    return { value: unseal(kind, parts, sealed, max), digest: digestOf(sealed), bytes: sealed.length };
  }

  return { seal, unseal, write, read };
}

// Reads and writes one operation's v2 files. `scope` binds every segment to its physical scope.
export function operationFiles(config, base, id) {
  const codec = v2Codec(config);
  const root = join(base, id);
  const parts = (scope, generation, ordinal) => [id, scope, generation, ordinal];
  return {
    root,
    async readRoot() {
      return (await codec.read(join(root, 'root.enc'), 'root', [id], maxRootBytes)).value;
    },
    async writeRoot(value) {
      await ensureDirectory(root);
      const written = await codec.write(join(root, 'root.enc'), 'root', [id], value, maxRootBytes);
      await syncDirectory(root);
      return written;
    },
    // Writes a page segment and its manifest node (and a checkpoint on a block boundary), then syncs the
    // generation directory once. Nothing written here is visible until the root references it.
    async writePage(scope, generation, ordinal, page, node, checkpoint) {
      const directory = generationDir(root, generation);
      await ensureDirectory(root);
      await ensureDirectory(directory);
      const segment = await codec.write(join(directory, segmentName(ordinal)), 'segment', parts(scope, generation, ordinal), page, maxSegmentBytes);
      const manifest = await codec.write(join(directory, manifestName(ordinal)), 'manifest', parts(scope, generation, ordinal),
        { ...node, segment: { digest: segment.digest, bytes: segment.bytes, rows: node.rows } }, maxManifestBytes);
      const block = checkpoint && await codec.write(join(directory, checkpointName(ordinal)), 'checkpoint',
        parts(scope, generation, ordinal), checkpoint(manifest.digest), maxCheckpointBytes);
      await syncDirectory(directory).catch(failure => { throw Object.assign(failure, { uncertain: true }); });
      return { segment, manifest, checkpoint: block || undefined, bytes: segment.bytes + manifest.bytes + (block ? block.bytes : 0) };
    },
    readManifest(scope, generation, ordinal, digest) {
      return codec.read(join(generationDir(root, generation), manifestName(ordinal)), 'manifest', parts(scope, generation, ordinal), maxManifestBytes, digest);
    },
    readSegment(scope, generation, ordinal, digest) {
      return codec.read(join(generationDir(root, generation), segmentName(ordinal)), 'segment', parts(scope, generation, ordinal), maxSegmentBytes, digest);
    },
    readCheckpoint(scope, generation, ordinal, digest) {
      return codec.read(join(generationDir(root, generation), checkpointName(ordinal)), 'checkpoint', parts(scope, generation, ordinal), maxCheckpointBytes, digest);
    },
  };
}

// The verified view of one generation: manifest digests by ordinal, the IDs it holds and the cursors it has
// returned. Built from checkpoints (one read per 64 pages) and the manifest chain after the last checkpoint.
export async function openGeneration(files, scope, gen) {
  const digests = new Map();
  const ids = new Set();
  const cursors = new Set();
  let checkpointed = 0;
  for (const [index, digest] of (gen.checkpoints ?? []).entries()) {
    const ordinal = (index + 1) * checkpointEvery;
    const { value } = await files.readCheckpoint(scope, gen.generation, ordinal, digest);
    if (value.generation !== gen.generation || value.through !== ordinal || value.manifests.length !== checkpointEvery) {
      throw new IntegrityError('checkpoint');
    }
    value.manifests.forEach((manifest, offset) => digests.set(ordinal - checkpointEvery + offset + 1, manifest));
    for (const id of value.ids) ids.add(id);
    for (const cursor of value.cursors) cursors.add(cursor);
    checkpointed = ordinal;
  }
  // The tail after the last checkpoint: walk the chain back from the head (fewer than 64 nodes).
  const tail = [];
  let digest = gen.head;
  for (let ordinal = gen.pages; ordinal > checkpointed; ordinal--) {
    if (!digest) throw new IntegrityError('chain');
    const { value } = await files.readManifest(scope, gen.generation, ordinal, digest);
    if (value.generation !== gen.generation || value.ordinal !== ordinal || value.runId !== gen.runId) throw new IntegrityError('chain');
    digests.set(ordinal, digest);
    tail.push({ ...value, digest });
    digest = value.prev;
  }
  // The node after a checkpoint must link to the checkpoint's last manifest; the first node links to nothing.
  if (gen.pages > checkpointed && digest !== (checkpointed ? digests.get(checkpointed) : null)) throw new IntegrityError('chain');
  tail.reverse();
  for (const node of tail) {
    for (const id of node.ids) ids.add(id);
    if (node.next) cursors.add(node.next);
  }
  return { digests, ids, cursors, tail };
}

// Every byte under the v2 directory: per operation, the bytes reachable from its root and everything else
// (orphans: unreferenced pages after a crash, generations that were abandoned or superseded, temporary files,
// incomplete migrations). Counting only; maintenance is a separate, approved step.
// Every generation a root references: the result shown (baseline, candidate) and the incremental evidence
// kept beside it (the delta being read and the completed deltas of the current baseline).
export const heldGenerations = root => [root?.baseline, root?.candidate, root?.sync?.gen, ...(root?.deltas ?? []).map(delta => delta.gen)]
  .filter(Boolean);

export async function accountBytes(base, rootsById) {
  const operations = new Map();
  let entries = [];
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const entry of entries) {
    const usage = { reachable: 0, orphan: 0, retained: 0, temporary: 0, orphanFiles: 0 };
    operations.set(entry.name, usage);
    if (!entry.isDirectory()) {
      usage.orphan += (await stat(join(base, entry.name))).size;
      usage.orphanFiles++;
      continue;
    }
    const root = rootsById.get(entry.name);
    const live = new Map();
    for (const gen of heldGenerations(root)) live.set('g' + gen.generation, gen);
    const retained = new Set((root?.retired ?? []).map(gen => 'g' + gen.generation));
    for (const item of await readdir(join(base, entry.name), { withFileTypes: true })) {
      const path = join(base, entry.name, item.name);
      if (!item.isDirectory()) {
        const size = (await stat(path)).size;
        if (item.name === 'root.enc' && root) usage.reachable += size;
        else if (item.name.startsWith('.')) { usage.temporary += size; usage.orphanFiles++; }
        else { usage.orphan += size; usage.orphanFiles++; }
        continue;
      }
      const gen = live.get(item.name);
      for (const file of await readdir(path)) {
        const size = (await stat(join(path, file))).size;
        const match = /^([pmk])(\d{6})\.enc$/.exec(file);
        const ordinal = match && Number(match[2]);
        const referenced = gen && match && ordinal >= 1 && ordinal <= gen.pages &&
          (match[1] !== 'k' || ordinal <= (gen.checkpoints?.length ?? 0) * checkpointEvery);
        if (referenced) usage.reachable += size;
        else if (retained.has(item.name) && match) usage.retained += size;
        else if (file.startsWith('.')) { usage.temporary += size; usage.orphanFiles++; }
        else { usage.orphan += size; usage.orphanFiles++; }
      }
    }
  }
  return operations;
}

// Removes temporary files left by interrupted writes. Called only while the inventory lock is held.
export async function removeTemporaries(base) {
  let removed = 0;
  let operations = [];
  try {
    operations = await readdir(base, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  const temporary = name => /^\..+\.enc\.[a-f0-9]{16}$/.test(name);
  for (const operation of operations.filter(entry => entry.isDirectory())) {
    const root = join(base, operation.name);
    for (const item of await readdir(root, { withFileTypes: true })) {
      if (item.isDirectory()) {
        for (const file of (await readdir(join(root, item.name))).filter(temporary)) {
          await rm(join(root, item.name, file), { force: true });
          removed++;
        }
      } else if (temporary(item.name)) {
        await rm(join(root, item.name), { force: true });
        removed++;
      }
    }
  }
  return removed;
}
