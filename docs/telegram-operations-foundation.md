# Telegram operations: stability audit and persistence design

Status: Foundation I (stability) implemented in `feat/foundation-stability-persistence`. Foundation II (persistence)
is a design only; nothing in this section is implemented yet.

## 1. How the reader runs Telegram work

The reader (`apps/web/telegram-mtproto`, one Railway service) owns the only MTProto session. `control.mjs`
serializes Telegram work through one lane:

| Holder | Operations | Yields to inventory |
|---|---|---|
| `check` | durable destination check (`rebuild-check.mjs`), restored at startup | aborted at once (#171) |
| `background` | reconstruction batch (`rebuildnext`), hosting copy | stops at its next post boundary; inventory reads beside it (this change) |
| `request` | any HTTP operation: inventory pages, previews, approvals, cleanup, enrollment, Cloud | no: exclusive |
| `maintenance` | archiving a cancelled reconstruction (local files only) | no: short and local |

`telegram.mjs` keeps one pooled connection (`keepAliveMs` 60 s in production) with per-connection peer and owner
caches. Every operation has a deadline: 22 s interactive, 90 s reconstruction, 120 s background batch, 180 s
check preview.

Telegram limits are kept separately from contention: `throttle.read` and `throttle.write` hold the FloodWait
deadlines that Telegram returned, and a `rate_limited` result carries `retryAt`. A `busy` result only means the
lane was taken.

## 2. Root cause of the persistent inventory `busy`

Demonstrated with synthetic data (`rebuild-dual.test.mjs`, *inventory reads beside a slow background send*):

1. A reconstruction batch holds the lane for its whole run (up to the 120 s deadline). It checks `shouldStop`
   only between publications, so a slow Telegram send or read keeps the lane for its whole duration.
2. An inventory page waits at most 3 s for the lane, then answers `busy`. The browser retries 8 times
   (1, 2, 4, 6, 8, 10, 10, 10 s), about 75 s in total.
3. The inventory reservation lasts 4 s from each request. From the third retry on, the next request arrives after
   the reservation has expired, so the next batch takes the lane again.

Observed before the fix: `busy` at 3 s, 7 s, 12 s and 19 s while one send was pending, then `forum_topics` as
soon as it ended. With a send that stays slow, the inventory exhausts its retries and the preparation stage ends
in *Outra leitura está em andamento*.

This contention comes from the RHEA architecture, not from Telegram: a global lane makes reads wait for writes,
although Telegram throttles the two separately.

Production evidence (Railway, 2026-12-05 21:00 to 2026-12-06 03:30 UTC):

- Write FloodWaits of 3–9 s during reconstruction batches (21:07–21:20). This is real Telegram limiting,
  correctly handled as waits.
- `background reconstruction check yielded to inventory` at 00:20:44, right after #171 was deployed: the #171
  path works.
- No `busy` refusal is logged, and the service has no retained HTTP logs. Production cannot show how often
  inventory was refused. This change adds that log.

Ruled out: a lane that never releases. `withClient` races each operation against its abort signal, so the lane
is released at the deadline even when an RPC never returns. Also ruled out: the restored check (fixed in #171) and
the hosting queue (`RHEA_TELEGRAM_CLOUD_MIRROR_MODE=off` in production).

Still open:

- Whether production batches actually hit slow sends long enough to exhaust the browser retries. The new
  `lane busy` log answers this after deployment.
- A second interactive operation (`request` holder) still blocks inventory by design, for example a preview
  started in another tab.

## 3. Changes in Foundation I

- **Holder-aware lane** (`control.mjs`). `holder` records the kind, the operation name and the start time. A
  read-only inventory page (`forumtopics`, `forumpage`) runs beside a `background` holder, one at a time. Every
  other operation stays exclusive and waits for `occupied()` (lane or inventory read). The batch still yields at
  its next boundary, so its reads and the inventory's do not stack up.
- **Concurrent-safe connection** (`telegram.mjs`). The pooled connection used to carry one `signal` and one
  `onRpc`, so a second operation would overwrite them. Each call now takes them from its own operation through
  `AsyncLocalStorage`, and the connection keeps its caches. A failed or timed-out connection is retired: it is
  never handed out again and closes when its last operation ends. One operation's deadline no longer cuts a read
  that runs beside it.
- **One connection attempt per session** (`telegram.mjs`). The pool used to register a connection only after
  `connect()` resolved, so two operations starting on an empty pool opened two connections, each with its own
  peer and owner caches (found in review of #175). Operations that start while the session connects now wait for
  that attempt, and the user is counted in the same step that hands the connection out. The attempt is abandoned
  only when every waiting operation has cancelled; an abandoned attempt is never joined. An operation cancelled
  before it sent any RPC leaves the connection pooled. A connection that carried a cancelled or failed RPC is
  retired after its last operation.
- **Observability.** `[rhea-telegram] lane busy { operation, holder, holderOperation, heldMs, suppressed }` is
  logged at most once per 10 s for each operation and holder pair. It carries no topic, file, group or credential.

## 4. Operation states (current vocabulary)

| Concept requested | Backend state today | UI today |
|---|---|---|
| waiting to run | `busy` (refusal; the browser retries) | retry counter, then an error |
| running | `mirror_progress`, `rebuild_check` (`checking`) | progress panel |
| waiting for the connector | `busy` | *Outra leitura está em andamento* |
| waiting for FloodWait | `rate_limited` + `retryAt`, `scope` | countdown (`sharedTelegramPause`) |
| partially complete | `mirror_progress` with receipts; inventory `next` cursor | panel counts |
| interrupted / recoverable | journal with selection, `checkingSavedBlock`, `mirror_changed` + `issue` | resume button |
| cancelled | archived journal, check `cancelled` (#172) | outcome panel |
| complete | `mirror_done`, check `ready` | done panel |
| definitive failure | `mirror_changed` + issue code, `expired`, `not_allowed` | error text |

The gap: "waiting for the connector" is a refusal, not a state. The browser cannot tell a short wait from a
stuck lane.

## 5. Foundation II design (not implemented)

**Where state lives.** Reconstruction and checks already persist on the Railway volume (journal, sealed check,
cancellation and suspension markers). Re-homing them would duplicate that. The missing durable piece is the
inventory: its cursor and pages live in the browser (`forum-panel.mjs`, `collection.mjs`).

**Proposed contract**, one record per operation, kept by the reader next to the existing journals:

```
{ id, module: 'telegram', kind: 'inventory'|'rebuild'|'check'|'hosting', state, step, createdAt, startedAt,
  updatedAt, finishedAt, processed, total|null, cursor, attempts, waitUntil|null, runId, leaseUntil,
  error|null, reason|null, cancellable, resumable, idempotencyKey, owner }
```

States and allowed transitions:

```
queued → running | cancelled
running → waiting_connector | waiting_telegram | partial | completed | failed | cancelling
waiting_connector → running | cancelled
waiting_telegram → running | cancelled            (waitUntil from Telegram, never shortened)
partial → running | cancelled                      (resumes from cursor)
cancelling → cancelled
interrupted (lease expired, restart) → running | cancelled   (write steps reconcile first)
```

**Write steps** keep the existing receipt reconciliation (randomId and destination reads). A send whose receipt
was lost is reconciled before resuming, never repeated blindly. Exactly-once is not promised.

**Storage choice.** For reader operations: the Railway volume, as JSONL with atomic rename like the journals. No
new service. D1 would add a write path from Pages for state that only the reader changes. For the federated
index (#167): D1, as decided in that issue.

**API.** `GET /v1/operations` from the reader, owner-scoped and redacted by the Pages proxy. The UI Operations
Center polls one endpoint instead of each panel polling its own.

**Phasing.**

1. Durable inventory runs (cursor and checkpoint) behind `forumtopics`/`forumpage`, with `waiting_connector`
   as a state.
2. `/v1/operations` over inventory, rebuild and check.
3. The Operations Center UI (Sol).

## Foundation II implementation

See [Durable Telegram inventory and Operations Center](telegram-inventory-operations.md)
for the inventory contract, state authority, Private integration and review checklist.
