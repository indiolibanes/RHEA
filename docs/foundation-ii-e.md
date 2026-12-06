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
