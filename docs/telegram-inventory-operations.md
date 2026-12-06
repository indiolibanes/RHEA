# Durable Telegram inventory and Operations Center

Foundation II adds owner-scoped, read-only inventory operations to the Telegram reader. The
Operations Center starts and follows these operations across RHEA pages. Historic Telegram,
Nuvem, reconstruction and check routes retain their existing contracts. Reconstruction and
destination checks keep their current journals and controls.

## Scope and coverage

An operation covers either a topic directory (primary or backup) or the publications of one
topic in the primary archive. Start a publication scan from a stored primary topic result.
Each scope is bound to the configured forum. The optional hosting group is outside this
reader workflow and remains unqueried. A directory traversal provides coverage of topic
discovery only. It does not establish publication coverage for every topic.

| Coverage | Evidence |
| --- | --- |
| `not_queried` | No page has been committed. |
| `partial` | At least one page is durable and traversal has not been verified to completion. |
| `blocked` | The reader or the owner session denied or prevented further access. |
| `unavailable` | A scope or provider could not be read and no complete traversal exists. |
| `verified` | The reader reached the end of this scope and observed records. |
| `empty` | The reader reached the end of this scope and observed zero records. |

A result identifies a record within its physical origin and scope. This implementation
does not coalesce occurrences across origins or establish logical media identity. A live
Telegram scan is not a snapshot isolated from Telegram edits: a record added or removed
while the traversal runs may or may not appear. Cursor failure triggers one reconciliation
per run.

Result projection, and what it proves:

- During an unfinished reconciliation or retry, the pages committed earlier stay the result.
  Pages of the replacement traversal add only records that the earlier pages lack, so no
  record is served twice and nothing confirmed disappears because a refresh stopped.
- When the replacement traversal completes, its pages become the whole result, with current
  data. A record absent from a *completed* traversal of the same scope was observed as absent
  at that time. A cancelled, blocked or partial traversal never removes a record.
- `verified` and `empty` describe exactly one scope: a topic directory or the publications
  of one topic. A verified directory says nothing about the publications inside its topics,
  and neither says anything about other origins or the federated collection.

## Authority and lifecycle

The reader stores encrypted operation records alongside its existing session and journal
on the Railway volume. The file name is an operation UUID. The authenticated envelope
binds its contents to the Access subject, Telegram owner and operation UUID. The stored
forum binding must match the currently authorized configuration before the record can
be listed or read. No database or service is provisioned. The existing atomic store
writes a private temporary file, syncs it, renames it, and syncs the directory.

The reader is the source of truth for state, timestamps, coverage, version, pages and
counts. Every page commits its results, observed IDs and next signed Telegram cursor in
the same durable write. A browser disconnect only stops observation. The reader advances
eligible work while it runs. A page in progress when the reader exits becomes
`interrupted` on startup and can resume from the previous committed cursor. Pending
remote waits retain their absolute deadline across restart. Storage errors stop advancement
until the filesystem becomes usable. An orphaned running/cancelling state is recovered
when the reader can write again.

- `queued` enters `running` when a worker takes a page.
- `running` can return to `queued`, enter `waiting_connector` or `waiting_telegram`, or end
  as `completed`, `partial`, or `failed`.
- `pause` preserves the checkpoint and asks an active read to abort. `resume` reuses the run.
- Cancelling an active read persists `cancelling`; it becomes `cancelled` after that read
  releases its execution. A cancellation persisted before shutdown is finalized at startup.
- `retry` issues a new run UUID and reads the scope again from the start. The current result,
  each record once, stays served until the new traversal completes and supersedes it.
  Commands and page reads for previous run UUIDs return conflict.
- `dismiss` hides a recent result from the list. Its record stays on disk and starting
  the scope again restores its visibility.

One worker serves the production reader's existing single-replica volume. It advances
one page at a time, yields between pages and uses Foundation I's lane and provider
deadlines. A background reconstruction can still share the reader with one inventory.
The store is capped at 96 records, 4 MiB per record and 24 MiB of encrypted payloads plus
filesystem overhead. On hitting a page or storage limit, an unfinished scan ends as Partial
or the start returns capacity. See *Capacity and retention* before raising these limits.

## Storage guarantees and their assumptions

Format v2 (segmented, Foundation II-E) stores each operation under
`inventory-operations-v1/v2/<operation>/`:

| File | Content |
| --- | --- |
| `root.enc` | Operation state, cursor, counts, coverage and the baseline and candidate generations (head digest, page count, checkpoint digests). Small and bounded (64 KiB). |
| `g<n>/p<ordinal>.enc` | One committed page (immutable). |
| `g<n>/m<ordinal>.enc` | Manifest node: SHA-256 of the segment, previous node digest, cursor returned by the page, IDs it added. |
| `g<n>/k<ordinal>.enc` | Checkpoint every 64 pages: the block's node digests, IDs and cursors. |

Every file is an AES-256-GCM envelope whose associated data binds format, file kind, Access
subject, Telegram owner, operation, physical scope (channel, origin, topic), generation and
ordinal. References carry the digest of the envelope bytes. A segment moved to another
position, generation, scope or operation fails authentication; an older or re-sealed version
of the right file fails its digest.

A page is one transaction: the segment and its manifest node (and a checkpoint on a block
boundary) are written to private temporary files, synced, renamed and their directory synced;
then the root that references them replaces the previous root, synced with its directory.
The root rename is the commit point. Until it, the operation is exactly as before and the
written files are unreferenced. A completed traversal turns the candidate into the confirmed
baseline in the same root replacement; an interrupted, denied or partial traversal keeps the
previous baseline. Retired generations are removed only after the root that drops them.

Demonstrated with real `SIGKILL` on disposable directories (`inventory-crash.test.mjs`,
`inventory-crash-v2.test.mjs`): kills while a segment, manifest node, checkpoint or root is
partial, before its sync, before or after its rename and before its directory sync; after
all page files are synced but before the root; during a v1 migration (while writing, after the
build, after verification, around its root); and during a consolidating retry and the
retirement that follows. After each restart the root is the last committed one, its cursor
points exactly past its rows, no temporary file remains, every byte is reachable or counted as
an orphan, and the finished inventory holds each record once. The v1 file is byte-identical
after every migration case.

Uncertain writes stop the writer. A failure at or after any rename in a page transaction
(segment, manifest node, checkpoint or root), or at the directory sync that follows, leaves
a state this process cannot establish: the writer answers 503 until a restart reloads the
committed root. A failure before any rename (ENOSPC or EIO writing or syncing a temporary
file) changed nothing: the run stops as Partial (`storage_limit`) and the writer continues.
Both are tested with injected failures in real processes.

Assumptions, not demonstrated here: as before, `rename` within one directory is atomic and
`fsync` reaches stable storage on the Railway volume; power loss or storage that acknowledges
`fsync` early is not exercised. A failed root write or root-directory sync stops the writer
(HTTP 503) until a restart reloads the committed root.

Integrity failures are isolated per operation: an unreadable root reserves its UUID and is
never written; a page, manifest or checkpoint that fails its digest or authentication makes
that operation `integrity_failed` (read-only, no actions, its other pages still served), while
the other operations keep working. Logs carry the operation UUID and a reason only.

Replay of an older root. Authenticated encryption proves that a file was written by this
reader for this place; it does not prove that it is the latest. Cases:

| Case | Effect | Detected |
| --- | --- | --- |
| Accidental corruption, truncation, missing file | Integrity failure, operation read-only | Yes |
| Older root whose generations were since retired | Its pages are missing: integrity failure | Yes, on first read |
| Older root of the same generations (fewer pages) | The operation shows an earlier committed state; the run re-reads from that cursor | No |
| Whole-volume restore from a backup or snapshot | Every operation at that earlier state, consistently | No (and it is a legitimate recovery) |
| Rollback of the application | v2 files untouched; v1 reader ignores them | Not applicable |

Exploiting the undetected case needs write access to the volume and the inventory key,
which is control of the reader itself; it affects one owner's inventory state, never
Telegram content, credentials or another owner. It is outside the threat model and does
not block publication. A monotonic anchor outside the volume (for example in the index
database) would detect it; it is deliberately not a dependency. Operationally: restoring a
volume snapshot is a supported recovery that re-reads from the restored cursors, and the
reader logs every root it cannot read.

## Single writer

The reader acquires an exclusive nonblocking Linux flock on the inventory directory before
loading records, cleaning temporary files, scheduling reconstruction or listening on HTTP.
An inherited directory descriptor carries the lock back from util-linux flock into Node.
The holder keeps the descriptor through record rename and directory sync. Suspension retains
the lock. Kernel descriptor teardown releases it on process death. Contenders refuse startup.
The directory inode must remain stable on a filesystem supporting coherent cross-process flock.
Never unlink, replace or remount that directory under a live reader. Drain older binaries
that do not honor the lock before upgrading or rolling back. Legacy writer.enc is inert.

The v1 and v2 readers take the same lock on the same directory (`inventory-operations-v1/`),
so a v1 and a v2 reader, or two v2 readers, never write at the same time. Readers released
before Foundation II have no durable inventory and nothing to conflict with. Demonstrated:
in-process v1/v2 exclusion; real processes for v2/v2, a suspended (SIGSTOP) holder, a killed
holder (the lock is released with the process), and three rivals while a migration or a
consolidation is suspended; the Railway image test exercises the reader on a volume. Not
demonstrated here: the Railway volume's own flock semantics (Railway documents that a
service with a volume runs one deployment at a time, which is the guarantee relied on).
Export, preflight, evidence and pruning run inside the holder's serialized work.
A response committed before shutdown can still be delivered later by the network.

## Capacity and retention

Limits (v2): 96 operations; 2 048 pages per operation (baseline plus candidate); 32 MiB per
operation; 64 MiB for the whole store, counting preserved v1 records, earlier exports,
orphans, unreadable operations and temporaries; and 8 MiB of free space kept on the volume
(`statfs`) so roots and state transitions can always be written. A page that would cross a
limit is not written: the run stops as Partial (`storage_limit`) with its pages kept. New
starts return `capacity` when the store is full.

The per-operation limit covers everything an operation holds at once, so its size rules are:

| Use | Needs | With 300-byte captions | With 1 KiB captions |
| --- | --- | --- | --- |
| A first inventory | 1 × result | up to about 56 000 publications | about 25 000 |
| A retry (confirmed result kept while the scope is read again) | 2 × result | about 28 000 | about 12 500 |
| A retry after an interrupted retry (consolidation, then reading) | up to 3 × result | about 18 000 | about 8 000 |

Beyond those sizes the retry stops as Partial (`storage_limit`) or is refused (`capacity`)
before writing, and the confirmed result stays. Migration needs the v1 record's size again
while both are kept (about 4 MiB at most). These limits fit the 128 MB volume with the
session and room for recovery; raise them only with the measurements and the volume.

Retention:

- Active, waiting, recoverable and interrupted operations and their generations are never
  removed. Dismiss only hides.
- A retry reuses the confirmed generation when it is the only one shown and has no empty
  pages (no copy). Otherwise it consolidates the shown pages into a new generation, streamed
  page by page, then swaps the root; the old generations are removed after the swap.
- Files no root references (a build interrupted by a crash, a generation retired just before
  a crash, pages written after the last committed root) are kept for inspection, counted as
  orphans against the store limit, never shown, and never reuse a generation number.
  Nothing removes them automatically.
- Maintenance is reachable only from the reader process, never over HTTP or MCP:
  `report()` (bytes by kind and statuses), `pruneCandidates()` (the exact files and bytes no
  committed root references, in operations whose state is known; unreadable, blocked,
  integrity-failed, exported and v1-served operations are excluded) and
  `prune({ token })`, which recomputes the list under the lock and removes it only if it is
  identical to the reviewed one. Exercised only on synthetic data.

## Migration control

Publishing the v2 reader does not migrate anything. `RHEA_INVENTORY_MIGRATION` on the
reader decides:

| Value | Behavior |
| --- | --- |
| unset, `off`, or anything not understood | No v1 record is converted. Each is served read-only exactly as v1 shows it (a run v1 left `running` shows as `interrupted`, without a write), with `storage.status: migration_not_authorized` and no actions. Its scope cannot be restarted. Nothing on the volume is created, changed or removed by loading. The reader logs counts from a preflight. |
| `all` | Every readable v1 record is migrated at start. |
| `<uuid>,<uuid>,...` | Only those operations are migrated. |

New inventories are always v2. Migrated operations stay v2 when the setting is turned off.

Preflight (`maintenance.preflight()`, read-only, and logged at start while records wait):
number and bytes of v1 records, readable, unreadable (wrong key or damaged, with a reason),
already migrated, diverged, completed, recoverable, active and left running, estimated v2
bytes, free space, whether it fits, and per operation ID its status and estimate. It
contains no titles, cursors, owners or keys.

Migration of one record: build v2 beside it, read everything back, compare every page and
the summary with the v1 projection, then commit the root. The v1 file is never modified.
`migration_blocked`: it cannot be represented exactly, or v1 and v2 both progressed;
served read-only. `migration_pending`: not enough space, or the build failed before
committing (its own unreferenced build is removed); retried at the next start.

## Rollout and rollback

Merging into `main` deploys the reader on Railway. The Private serves the panel only after
its mirror and `vault/functions/api/relay/operations.js` are merged.

Three different things:

- Rollback of the application: deploy the previous reader image. v2 files are ignored by it.
- Rollback of the format: export v2 operations to v1 (`maintenance.exportLegacy(id)`) so the
  v1 reader continues them. Verified against v2 before writing; any earlier v1 file is kept
  under a private name; the v2 operation becomes read-only (`read_only`). Refused, with
  nothing changed, when v1 cannot hold it (more than 2 048 pages or a 4 MiB record: about
  7 500 publications with 300-byte captions) or while a page is being read. Nothing is
  truncated.
- Recovery of state: an operation too large for v1 stays readable only by a v2 reader. After
  an application rollback, redeploy a v2 reader to read it; nothing in v2 was changed.

| Reader / data on the volume | v1 records only | v2 operations | Migrated (v1 kept) | Exported to v1 |
| --- | --- | --- | --- | --- |
| v1 reader (released) | Reads and writes | Ignores them | Reads the v1 copy as it was at migration | Reads and writes the export |
| v2, migration off | Read-only, no writes | Reads and writes | Reads and writes v2 | Read-only until restart; then v2 resumes if v1 did not change, else the v1 record is served read-only |
| v2, migration authorized | Migrates, then writes v2 | Reads and writes | Reads and writes v2 | v1 changed and v2 did not: migrated again; both changed: `migration_blocked` |

Divergence is decided by content digests and version counters recorded at migration, never
by timestamps. When both formats progressed, neither is discarded or written, both stay
readable, and the owner sees `migration_blocked`.

The v1 and v2 readers hold the same lock on `inventory-operations-v1/`, so they never run on
the volume at the same time.

## Publication sequence

1. Merge the reader (owner decision); Railway deploys it with `RHEA_INVENTORY_MIGRATION`
   unset. v1 records stay as they are, served read-only.
2. Health: `/healthz` and `/v1/operations` through `/api/rhea/operations`.
3. Volume and exclusion: deployment logs show one reader; no `lock unavailable` errors.
4. Preflight: read the logged counts (no content). Confirm readable records, space and
   that no record is unreadable.
5. Authorize migration (owner decision): set `RHEA_INVENTORY_MIGRATION` to one operation ID
   first, then `all`; each change restarts the reader.
6. Validate: each migrated operation's summary and pages match what v1 showed; v1 files
   unchanged; storage status `ok`.
7. Publish the Private mirror regenerated from the merge commit, with its operations route.
8. Run one authenticated inventory of one scope; observe retries and capacity.

## API

The reader exposes `/v1/operations`. Pages forwards it through the existing Access
boundary at `/api/rhea/operations` and, after Private integration, `/api/relay/operations`.
Stored page reads recheck live membership of the selected private forum before returning metadata.
Loss of provider access preserves checkpoints and blocks delivery of private rows. Operational
summaries remain visible to the configured Access owner. The reader requires both the connector secret and the configured Access subject before
handling the path. The Pages route enforces same-origin requests, parses a bounded
JSON command, and projects allowed response fields. Checkpoints contain metadata only.
The summary omits the owner, connector configuration and signed cursor. An authorized
owner can ask for result pages. Results are not cached at the edge or in browser storage.

| Method | Query or body | Result |
| --- | --- | --- |
| GET | Optional `module=telegram`, `state`, `offset` | Up to 20 current summaries and the next offset. |
| GET | `id` | Single operation. |
| GET | `id`, `runId`, `page`, optional `view` | One committed result page, numbered from zero. With `view` (from the summary), Conflict if the storage generations changed since. |
| POST | `{action:"start",key,origin,topicId?}` | Creates one operation or adopts the existing operation for this scope. |
| POST | `{action,id,runId}` | Pause, cancel, resume, retry, or dismiss when permitted in the current state. |

Summaries from a segmented reader also carry `view` (the generations page indexes refer to;
stable while a candidate grows, changed by a completion, reconciliation or retry) and
`storage` (`status`: `ok`, `migration_pending`, `migration_blocked`, `integrity_failed`,
`read_only`; `format`; the baseline and candidate generation numbers; whether the baseline
is a confirmed result). The Operations Center keeps loaded pages while the run and view are
unchanged and shows non-`ok` storage states.

The start key is a v4 UUID chosen by the client. The first accepted key becomes the durable
ID. Reusing a request for the same scope or simultaneously starting it from another tab
returns the canonical operation. Reusing the canonical key for a different scope returns
conflict. The writer serializes mutations and checks the requested run ID before applying
an action. Mutation requests are limited to 60 per minute per reader. Use the operation
record to recover after a lost response. List offsets are for display and can shift as
newer results arrive.

## Review and staged rollout

1. Run the reader suite with real `teleproto`, the web suite, both container definitions
   and the mobile smoke. Validate that an Access subject different from the configured
   owner cannot list, read or cancel an inventory.
2. Exercise a real stop/restart in an isolated reader with a disposable volume. Inspect
   the committed page/cursor pair at the rename boundary, the pending FloodWait time,
   the paused/cancelling states, and capacity/corruption recovery.
3. Review scope lifecycle, result-presentation behavior, keyboard focus, reduced motion,
   poll cadence and duplicate commands across tabs. Confirm restart and scale assumptions
   with the deployed Railway service before rollout.
4. For Private, generate and audit the mirror using `apps/web/MIRROR.md`. Copy the canonical
   Pages route to `vault/functions/api/relay/operations.js` beside its host-owned
   `telegram-mtproto.js`. The existing `/api/relay/` middleware and locally imported
   connector remain the authority. Coordinate the reader and host rollouts so both have
   the contract before enabling the panel in Private.
5. Before Convergence, observe Foundation I's real concurrent acceptance and review durable
   inventory under production conditions. Define the per-origin publication traversal
   for the federated index, including optional origins and logical/physical identity.
