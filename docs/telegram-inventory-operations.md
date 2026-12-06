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

Each record is one AES-256-GCM envelope bound to the Access subject, Telegram owner and
operation UUID. A write goes to a private temporary file in the same directory, is synced,
renamed over the record and followed by a directory sync. A page's results, observed IDs
and next cursor are one record write, so they commit together.

Demonstrated with real `SIGKILL` of a reader process on a disposable directory
(`inventory-crash.test.mjs`): a kill while the temporary file is partial, before its sync or
before the rename recovers the previous checkpoint; a kill after the rename or before the
directory sync recovers the new one; in every case the stored cursor points exactly past the
stored rows, the restarted reader resumes from it and the final result holds each record
once. Kills before a read, during a read, after a page arrives, during a cancellation,
during a Telegram wait and while reconciliation starts recover as documented. A completion
is never visible before its write is renamed.

Assumptions, not demonstrated here:

- `rename` within one directory is atomic and `fsync` reaches stable storage on the Railway
  volume. A process kill keeps the kernel page cache; power loss or storage that acknowledges
  `fsync` early can still lose the last write. The previous checkpoint then remains readable
  unless the storage corrupts it, which the envelope authentication detects.
- A filesystem write or sync error stops inventory handling with HTTP 503. A directory sync
  can fail after rename, so the running process cannot assume either version. It retains its
  lock. Restore available space or storage health, then restart the reader to reload the
  checkpoint from disk. The synthetic directory-sync EIO test covers this recovery path.

Unreadable records (damaged envelope, a record sealed with a rotated key, unknown format)
are isolated at load: the other operations keep working, the file is never overwritten or
deleted, its UUID stays reserved and counts toward capacity, and the log names only the
UUID and a reason (`envelope`, `authentication`, `format`, `schema`, `io`). Temporary files
left by an interrupted write are removed at load.

## Single writer

The reader acquires an exclusive nonblocking Linux flock on the inventory directory before
loading records, cleaning temporary files, scheduling reconstruction or listening on HTTP.
An inherited directory descriptor carries the lock back from util-linux flock into Node.
The holder keeps the descriptor through record rename and directory sync. Suspension retains
the lock. Kernel descriptor teardown releases it on process death. Contenders refuse startup.
The directory inode must remain stable on a filesystem supporting coherent cross-process flock.
Never unlink, replace or remount that directory under a live reader. Drain older binaries
that do not honor the lock before upgrading or rolling back. Legacy writer.enc is inert.
A response committed before shutdown can still be delivered later by the network.

## Capacity and retention

Measured with the real module on a local disk (`fsync` on), synthetic publications with a
90-byte filename:

| Publications | Caption | Outcome | Record | Bytes written | Time | Peak RSS |
| --- | --- | --- | --- | --- | --- | --- |
| 500 | 300 B | completed | 255 KiB | 2.4 MiB | 0.1 s | 59 MiB |
| 2 000 | 300 B | completed | 1.0 MiB | 34 MiB | 0.5 s | 76 MiB |
| 5 000 | 300 B | completed | 2.5 MiB | 209 MiB | 2.0 s | 128 MiB |
| 10 000 | 300 B | partial (storage limit) at 8 040 | 4.0 MiB | 540 MiB | 4.5 s | 155 MiB |
| 5 000 | 1 KiB | partial (storage limit) at 3 360 | 4.0 MiB | 231 MiB | 1.7 s | 148 MiB |

Each page rewrites the whole record twice (`running`, then the commit), so bytes written grow
quadratically with the topic size. One topic holds about 8 000 typical or 3 400 caption-heavy
publications. The 24 MiB total holds about six large topics, which is less than the letter
topics, Requests and two topic directories of the full collection. These checkpoints are
operational state, not the collection index (Convergence).

Proposed, not implemented (needs owner review):

1. Segment records: one encrypted file per committed page plus a small head record that
   names the run, cursor and page count. The head rename is the commit point; a page file
   without a head entry is ignored and removed. Writes become linear and the `running`
   transition rewrites only the head.
2. Retention by state: active, waiting and recoverable records and their checkpoints are
   never removed automatically. Completed, cancelled and failed results that were dismissed
   become eligible for archival into a compact projection (IDs, counts, coverage, run and
   timestamps), after an explicit owner action. Nothing is deleted silently; dismissal only
   hides.
3. When the store is full, new starts return `capacity` (shown in the Operations Center) and
   existing operations keep advancing.

## Rollout and rollback

Merging into `main` deploys the reader on Railway. The Private serves the panel only after
its mirror and `vault/functions/api/relay/operations.js` are merged.

| Situation | Behavior |
| --- | --- |
| New reader, old Private | `/v1/operations` exists but nothing calls it. The store directory is created on the volume. |
| New Private, old reader | The old reader answers `invalid_request`; the Operations Center hides itself and stops polling. |
| Both new | Panel available. |
| Reader rolled back | The old reader ignores `inventory-operations-v1/`; records stay for the next upgrade, where `running` becomes `interrupted`. The panel hides itself. |
| Private rolled back | The reader keeps advancing queued operations without an observer, one page at a time. Pause or cancel them before rolling back if that is not wanted. |
| Operation running during a deploy | Railway stops the container; the page in progress is lost and the record restarts as `interrupted` (demonstrated by the kill tests). |

Order: deploy the reader first, confirm `/v1/operations` through `/api/rhea/operations`,
then merge the Private mirror.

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
| GET | `id`, `runId`, `page` | One committed result page, numbered from zero. |
| POST | `{action:"start",key,origin,topicId?}` | Creates one operation or adopts the existing operation for this scope. |
| POST | `{action,id,runId}` | Pause, cancel, resume, retry, or dismiss when permitted in the current state. |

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
