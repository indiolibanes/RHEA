# Foundation II-E implementation contract

Use the attached volume for resumable source traversal. Use the existing D1 index for
permanent metadata, subject to its deployed quotas. Telegram remains the binary store.
Keep the operation header, in-progress checkpoints, confirmed projection, run history and
permanent index logically separate. A directory listing covers topics, not their publications.

## Page transaction

Under the same exclusive directory lock, allocate a run UUID and monotonically increasing
generation for the authorized scope. Bind immutable encrypted segments to the format,
owner, physical scope, generation and page ordinal with authenticated associated data.
Write a fresh segment to a private temporary path, sync, rename and sync its directory.
Commit a manifest node containing its digest, ordinal, previous manifest digest and cursor.
Sync and publish that node before atomically replacing and syncing a small root containing
the confirmed head, candidate head, counts, coverage, schema and generation. Readers pin
a root generation for pagination. Only transitively referenced segments are visible.
The root replacement is the commit point. An existing but unreferenced segment is an
orphan. Account for its bytes and inventory it for approved maintenance.

Use bounded manifest checkpoints so opening the last page need not replay the whole chain.
Deduplicate physical occurrence keys within the candidate generation with a disk-backed
bounded index. Commit index updates under the same root. A successful traversal publishes
the new confirmed pointer in one root replacement. Interrupted and denied traversals retain
the previous confirmed pointer. Telegram edits during traversal can alter ordering and
visibility. Complete traversal is evidence for that scope and run, not snapshot isolation.

## Migration, integrity and rollback

Read v1 alongside v2. Build a candidate generation side by side with the existing encrypted
record. Verify ownership, every segment tag/digest, sequence, unique keys, counts, cursor
and coverage against the source projection before switching read preference. Reserve space
for both formats, atomic writes and emergency state transitions. On insufficient capacity
stop at the previous checkpoint. Keep v1 intact. Rollback can read the last verified v1
checkpoint; after new v2 progress, use a compatible reader or a separately validated reverse
export. Never let both formats independently accept writes. For corruption, stop the writer,
preserve a restricted volume copy, inspect envelope sizes and authenticated decoding offline
with the authorized binding. Reserve unreadable UUIDs and charge actual bytes. Record reason
and UUID only. Validate repaired copies separately before an approved restore.

## Retention and readiness

Preserve active, recoverable and interrupted work. Retain confirmed results through valid
replacement or approved archival. Dismiss changes visibility. Archive completed operations
only under an approved policy. Keep corrupt and orphan files for inspection. Compaction
must build and verify a replacement before switching roots and account for pinned readers.
No cleanup policy requires deletion of Telegram messages. Keep a tombstone for an occurrence
missing from a later complete traversal, including origin and verification run. A partial
traversal cannot declare historical unavailability. A and B define the mandatory coverage;
C remains optional. Preserve uncertain logical matches for review.

Compare v1 and v2 on identical 60-row pages, 90-byte names and 300-byte captions at 500,
2,000, 5,000 and 8,040 publications, then repeat with 1 KiB captions. The earlier 8,040-row
measurement recorded approximately 4 MiB retained and 540 MiB written. No v2 throughput
figure exists yet. Instrument ciphertext bytes, manifest and index writes, sync count,
peak space during migration, RSS, time and recovery latency. Doubling rows should produce
approximately twice the bytes written; include compaction in a separate amortized result.
Gate rollout on exact projection equivalence, mixed-version rollback, crash barriers at
each sync/rename, authentication and bounded space during retention and reconciliation.

## Independent v1 comparison

A separate local run used the real encrypted store, 60 publications per page, 90-byte
filenames, 300-byte captions, descending numeric message IDs and one numeric size per
document. The counter sums bytes passed to successful temporary file writes, including
envelopes; it measures application writes, not device or provider I/O.

| Requested rows | Committed rows | State | Record bytes | Cumulative bytes written |
| ---: | ---: | --- | ---: | ---: |
| 500 | 500 | completed | 252645 | 2416599 |
| 2000 | 2000 | completed | 1009245 | 34645764 |
| 5000 | 5000 | completed | 2522446 | 211435334 |
| 8040 | 8040 | completed | 4055766 | 538020054 |
| 10000 | 8340 | partial | 4164167 | 587199503 |
| 5000 (1024-byte captions) | 3420 | partial | 4183937 | 246873817 |

Keep row shapes and units alongside measurements. The limit applies to serialized size,
so different optional metadata changes the number that fits.


## Implementation results (branch `feat/foundation-segmented-persistence`)

Implemented in `telegram-mtproto/inventory-store-v2.mjs` (sealed files, manifest chain,
checkpoints, byte accounting), `inventory-operations.mjs` (generations, page transaction,
migration, export, maintenance) and `inventory-legacy.mjs` (v1 projection, used to verify).
Operational documentation: `telegram-inventory-operations.md`.

Mapping to this contract:

- Operation header and operational state: the root. Candidate generation: the traversal in
  progress. Confirmed projection: the baseline generation (`complete` when a traversal of the
  scope finished, with its run). Run history: `prior` in the root and the run recorded on each
  generation; superseded generations are removed after a valid replacement. Permanent index:
  not here (see `convergence-index-design.md`).
- Generation numbers are monotonic per operation and never reuse an orphan's number.
- Page order inside a generation: each manifest node names the previous node's digest; the
  root names the head and the checkpoint digests (every 64 pages), so opening any page reads
  at most the checkpoints plus fewer than 64 nodes.
- Deduplication: the candidate's IDs and cursors are rebuilt from its checkpoints and tail
  nodes (all committed under the root); bounded by the 2 048-page and 32 MiB limits.
- Pagination: summaries carry `view` (baseline and candidate generation numbers); a page
  request with a stale view is refused with Conflict, so pages from two generations are never
  mixed. Page indexes are stable while a candidate grows.
- Display semantics are those of v1, proven by migration verification: baseline pages as
  stored, then candidate pages without records the baseline already shows.

Benchmark (`testing/inventory-benchmark.mjs`, local disk, `fsync` on, 60 publications per
page, descending IDs, 90-byte filenames plus heading, declared size and numeric size; bytes
are ciphertext handed to file writes, not device I/O). The v1 reader is the released module
(frozen fixture); with this row shape its 4 MiB record holds 7 560 rows, fewer than in the
independent comparison above.

| Rows | Caption | Reader | Outcome | Committed | Retained | Written | Written ÷ retained | Files | Syncs | Time | Page overhead p50 / p95 | Peak RSS | Reopen / first / last page |
| ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 500 | 300 B | v1 | completed | 500 | 0.27 MiB | 2.55 MiB | 9.59 | 19 | 38 | 0.09 s | 6.11 / 7.06 ms | 61 MiB | 5 / 0.5 / 0.5 ms |
| 500 | 300 B | v2 | completed | 500 | 0.26 MiB | 0.28 MiB | 1.04 | 37 | 68 | 0.09 s | 7.15 / 8.04 ms | 55 MiB | 7 / 3.2 / 0.8 ms |
| 2,000 | 300 B | v1 | completed | 2,000 | 1.06 MiB | 36.61 MiB | 34.42 | 69 | 138 | 0.34 s | 9.02 / 13.89 ms | 75 MiB | 7 / 0.5 / 0.3 ms |
| 2,000 | 300 B | v2 | completed | 2,000 | 1.06 MiB | 1.10 MiB | 1.04 | 137 | 243 | 0.24 s | 5.6 / 8.25 ms | 56 MiB | 13 / 9.7 / 0.9 ms |
| 5,000 | 300 B | v1 | completed | 5,000 | 2.66 MiB | 223.44 MiB | 84.05 | 169 | 338 | 1.35 s | 13.79 / 31.16 ms | 133 MiB | 20 / 0.8 / 0.7 ms |
| 5,000 | 300 B | v2 | completed | 5,000 | 2.67 MiB | 2.77 MiB | 1.04 | 338 | 594 | 0.56 s | 5.99 / 8.65 ms | 63 MiB | 19 / 5.3 / 1.0 ms |
| 8,040 | 300 B | v1 | partial | 7,560 | 3.99 MiB | 510.68 MiB | 128.01 | 255 | 510 | 3.66 s | 19.98 / 51.76 ms | 164 MiB | 29 / 0.7 / 0.5 ms |
| 8,040 | 300 B | v2 | completed | 8,040 | 4.30 MiB | 4.48 MiB | 1.04 | 539 | 945 | 1.01 s | 6.39 / 11.57 ms | 63 MiB | 31 / 4.4 / 1.1 ms |
| 10,000 | 300 B | v1 | partial | 7,560 | 3.99 MiB | 511.36 MiB | 128.09 | 255 | 510 | 2.89 s | 19.88 / 39.34 ms | 152 MiB | 23 / 0.4 / 0.3 ms |
| 10,000 | 300 B | v2 | completed | 10,000 | 5.34 MiB | 5.56 MiB | 1.04 | 671 | 1,176 | 1.02 s | 5.67 / 7.94 ms | 65 MiB | 34 / 12.0 / 0.8 ms |
| 5,000 | 1024 B | v1 | partial | 3,240 | 3.95 MiB | 221.05 MiB | 56 | 111 | 222 | 1.12 s | 20.8 / 34.55 ms | 142 MiB | 19 / 0.6 / 0.6 ms |
| 5,000 | 1024 B | v2 | completed | 5,000 | 6.12 MiB | 6.23 MiB | 1.02 | 338 | 594 | 0.52 s | 5.43 / 7.91 ms | 64 MiB | 22 / 7.0 / 0.8 ms |
| 20,000 | 300 B | v2 | completed | 20,000 | 10.73 MiB | 11.23 MiB | 1.05 | 1,342 | 2,348 | 2.01 s | 5.57 / 7.72 ms | 75 MiB | 63 / 7.4 / 0.7 ms |
| 50,000 | 300 B | v2 | completed | 50,000 | 26.87 MiB | 28.55 MiB | 1.06 | 3,350 | 5,856 | 5.26 s | 5.9 / 8.54 ms | 81 MiB | 131 / 11.4 / 0.6 ms |

- 8 040 rows: v2 writes 4.48 MiB to commit all of them; v1 wrote 510.68 MiB and stopped at
  7 560. That is a reduction of more than 99 % (583.6 bytes per committed row against 70.8 KB).
- Bytes written per row stay between 576 and 599 from 500 to 50 000 rows (linear); roots are
  about 4 % of them. v2 performs more syncs than v1 (segment, node, root and their
  directories), each over small files.
- Reopening reads every root and lists every file for accounting (131 ms at 50 000 rows);
  the first page of a generation opens its checkpoints (up to 12 ms), later pages about 1 ms.
- Migration of the largest v1 record (3.99 MiB, 7 560 rows): 4.02 MiB written, 431 ms,
  peak 8.01 MiB on disk (v1 kept beside v2), 171 MiB RSS. With 1 KiB captions: 3.95 MiB
  written, 276 ms.

Limits chosen from these figures and the 128 MB volume: 32 MiB per operation, 64 MiB for the
store (including preserved v1 records and orphans), 8 MiB free space kept, 2 048 pages and
96 operations. Rows that fit per operation: about 56 000 (300-byte captions) or 25 000
(1 KiB captions). Not measured: Railway volume latency, device-level write amplification and
power loss.
