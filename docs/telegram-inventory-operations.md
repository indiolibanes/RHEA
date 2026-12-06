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
Telegram scan is not a snapshot isolated from Telegram edits. Cursor failure triggers one
reconciliation per run. Previously committed pages stay queryable during reconciliation.
After the replacement traversal finishes, the result projection excludes occurrences that
were not observed in that traversal.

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
- `retry` starts a fresh traversal for the same operation, supersedes its result set
  and issues a new run UUID. Commands and page reads for previous run UUIDs return conflict.
- `dismiss` hides a recent result from the list. Its record stays on disk and starting
  the scope again restores its visibility.

One worker serves the production reader's existing single-replica volume. It advances
one page at a time, yields between pages and uses Foundation I's lane and provider
deadlines. A background reconstruction can still share the reader with one inventory.
This implementation assumes a single writer to the volume and does not coordinate
multiple reader processes. The store is capped at 96 records, 4 MiB per record and
24 MiB of encrypted payloads plus filesystem overhead. On hitting a page or storage
limit, an unfinished scan ends as Partial or the start returns capacity. A retention
and archival policy requires separate review before raising these limits.

## API

The reader exposes `/v1/operations`. Pages forwards it through the existing Access
boundary at `/api/rhea/operations` and, after Private integration, `/api/relay/operations`.
The reader requires both the connector secret and the configured Access subject before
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
