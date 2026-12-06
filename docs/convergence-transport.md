# Convergence transport: Secure Evidence Gateway and ingestion (Foundation III-C)

Status: implemented and tested in isolation on branch `feat/foundation-convergence-index` (PR #178). Nothing is
deployed: no database, credential, Worker, route, Cron Trigger or import exists. This document is the contract,
the threat model and the operating procedure.

## Flow and responsibilities

```
Telegram ──▶ Railway reader ──(Secure Evidence Gateway, pull)──▶ Cloudflare importer Worker ──▶ D1 rhea-collection-index
```

| Component | Does | Never does |
| --- | --- | --- |
| Railway reader (`telegram-mtproto`) | Runs inventories, keeps generations, checks Telegram access, serves confirmed evidence through the gateway | Hold any Cloudflare or D1 credential; push data; expose maintenance |
| Importer Worker (`apps/web/convergence/worker`, `rhea-convergence-importer`) | Owns the D1 binding; discovers evidence; schedules jobs; budgets writes; imports, publishes and reconciles through the existing importer | Accept evidence URLs from anyone; serve the browser or MCP |
| D1 | Permanent index, history, identities, jobs, budget ledger | — |
| Interfaces (Cloud, Library, MCP, Operations Center) | Read published, authorized data through a reviewed read path | Receive the D1 binding, service credentials or arbitrary SQL |

A dedicated Worker is justified by isolation: it is the only holder of the index binding and of the gateway
credential. The existing Workers (`rhea-mcp`, `praxis-mcp`, `horologiarius`, `netshield-ponte`) serve other
audiences, and binding the index or the gateway key there would widen their surface. Cron Triggers and D1 are
included in the Workers Free plan, so no paid service is introduced.

## Gateway contract (`rhea-evidence-gateway-v1`)

Reader routes, GET only, no body. They are handled before, and independently of, the connector routes:

| Route | Answer |
| --- | --- |
| `/v1/evidence` | `{ operations: [{ operationId, scope, coverage, watermark, pages, count, inProgress }], withheld }`: completed traversals of approved scopes whose origin the owner can read now. No titles, rows or cursors. |
| `/v1/evidence/access?scope=<scope key>` | `{ scope, allowed: true }` or 403/429/503. |
| `/v1/evidence/<operation>?page=N` (page 0) and `…&runId&generation&head` (every later page) | `{ operationId, evidence: { …rhea-inventory-evidence-v2…, digest } }`; 409 `{ error: 'stale', watermark }` when the pinned watermark is no longer the confirmed one. |

Every answer carries `contract` and an `X-Request-Id`. Errors are `{ error }` with a fixed status:
- 400 `invalid_request`
- 401 `not_allowed` (authentication)
- 403 `not_allowed` (authorization or access)
- 404 `not_found` (also when the gateway is disabled or misconfigured)
- 405 for methods other than GET
- 409 `stale`
- 429 `rate_limited`
- 503 `unavailable` (access could not be checked)

The digest is SHA-256 over the page's occurrences. Evidence is produced one stored page at a time; the reader
never loads a whole inventory.

## Authentication (service)

Two independent checks:

1. **Cloudflare Access service auth** in front of the reader's hostname. A service token is used only by the importer
   Worker, and an Access policy allows it on `/v1/evidence*` only. This is configured by the owner; nothing was
   created here.
2. **Gateway key** (`RHEA_EVIDENCE_GATEWAY_KEY`, 43 base64url characters). It must differ from the connector key: if
   it is equal, the gateway is disabled.
   - Each request is signed: HMAC-SHA256 over `METHOD\npath?query\ntimestamp\nnonce`.
   - The timestamp must be within ±60 s.
   - Each nonce is single-use for 120 s.
   - The connector key does not open the gateway, and the gateway key opens no other route (tested).

## Authorization (archive)

Service authentication says who is calling. It does not say what may be read. Each page request passes all of
these, in order:

- The scope is in the reader's `RHEA_EVIDENCE_SCOPES` list. Each entry is a scope key, and must be in the
  configured primary or backup forum.
- The operation exists, belongs to the configured owner and forum, and its confirmed generation is a completed
  traversal.
- `forumaccess` confirms, at that moment, that the owner can read the forum.

Anything else answers 404 or 403. The importer Worker checks its own `approved_scope` table, and revocation there
stops new work at once.

Revocation has limits between two systems:
- Removing a scope from the reader's list takes effect when the reader restarts with the new variable.
- Revoking it in D1 takes effect at the next unit.
- A response already in flight cannot be recalled.
- An import that staged pages before access was lost does not publish them: access is checked again before
  publication.
- No atomicity is promised between Telegram authorization and D1 publication. A publication made one moment
  before access is lost is then hidden by the read path, which checks live access on every request.

## Transport protection

- TLS only: the importer refuses a non-https origin.
- The origin is fixed by configuration. Consumers cannot supply URLs, and redirects are refused
  (`redirect: 'manual'`, then the request fails).
- Timeouts of 10 s; responses limited to 2 MiB, enforced while streaming.
- Strict validation of every input: UUIDs, page numbers, scope keys and watermark fields.
- Rate limit at the gateway: 120 requests and 20 failed authentications per minute.
- Single-use nonces against replays, and request IDs.
- Errors are predictable, and logs carry only the request ID, status and reason. Keys, signatures, titles and
  cursors are never logged.
- The importer treats network failures, timeouts, 429 and 5xx as transient: the job waits with a backoff bounded
  at one hour, and nothing changes.

## Threat model

| Threat | Mitigation | Residual |
| --- | --- | --- |
| Stolen gateway key | Also needs the Access service token; reads only approved scopes; live access check; rotation = change both secrets | Read access to approved evidence until rotated |
| Replay of a captured request | Timestamp window and single-use nonce | None inside the reader's memory; a reader restart clears nonces (window 60 s) |
| Altered page in transit | TLS and the per-page digest, checked by the importer and again when the page is staged | — |
| Page from another operation, scope or traversal | Operation ID, scope, page index, watermark and counts checked on every page | — |
| Consumer-supplied URL or redirect to another host | Fixed origin; redirects refused | — |
| Access revoked during an import | Checked before reading and before publishing; read path checks per request | A late response already sent |
| Stale importer writing after its lease expired | Every mutation fenced by the lease epoch (see below) | — |
| Quota exhaustion | Application budget, provider error detection, waits until 00:00 UTC | Other modules may use the shared account quota first |

## Ingestion engine

Jobs live in D1 (`ingestion_job`, migration 0003). There is one per scope and watermark, with: scope, source
operation, watermark, priority, attempts, version, next run time, rows written, reason and result. The cursor is the
import run's page count, persisted with each page.

States (the Operations Center vocabulary):

| State | Meaning |
| --- | --- |
| `queued` | Waiting for its next unit |
| `running` | Claimed by an invocation (the claim expires after 2 minutes) |
| `waiting_evidence` | The watermark became stale; discovery will offer the new one |
| `waiting_quota` | Budget or provider limit reached; next run at 00:00 UTC |
| `waiting_connector` | Gateway unreachable or busy, or the lease is taken; bounded backoff |
| `paused` | Owner |
| `interrupted` | Access denied; retried hourly |
| `reconciling` | Published; the registry is catching up |
| `completed`, `cancelled`, `failed` | Terminal |

There is no separate "recoverable" state: recoverable work is `interrupted` or one of the waiting states.

A tick runs a few units, each one page, one publication or one reconciliation step. Progress is persisted in the
same transaction as the work, so a unit lost to a timeout, a restart or a dead invocation is redone or continued
by the next tick. Nothing depends on `waitUntil`. Discovery creates jobs only for approved scopes and only for a
watermark that is neither published nor already queued; a newer watermark cancels the older job as superseded.

Scheduling: `scheduled()` runs only when `RHEA_CONVERGENCE_SCHEDULE=enabled` and a Cron Trigger is configured.
Neither exists. Owner actions (pause, resume, cancel, retry) are compare-and-swapped on the job version. Their
HTTP route is not implemented: it needs its own reviewed, Access-protected design.

Priorities: higher numbers first, set per approved scope. Suggested order:
1. primary archive;
2. recently organized scopes;
3. pending operations;
4. outdated scopes;
5. backup;
6. optional origin.

Optional origins are never required for coverage.

## Writer lease and fencing

Each scope has a writer and a lease epoch that grows when another writer takes it. Every mutation of the importer
is one D1 batch whose first statement inserts into `lease_fence` unless the writer still holds the lease with its
epoch. That insert fails a named CHECK and rolls the whole batch back. This covers:

- staged pages and the cursor;
- abandonment and status changes;
- availability;
- publication;
- reconciliation steps, which also require the run to still be the published one;
- tombstones and history.

Tested deterministically: writer A is suspended while staging, before publishing, and mid-reconciliation; B takes
the scope after expiry and publishes. When A returns, every table is byte-for-byte unchanged and A reports
`lease_lost`. Lease expiry alone is not mutual exclusion; the fence is.

## Resource governance

Cloudflare facts used (docs, 2026-12):
- On the Workers Free plan, D1 allows 5 million rows read and 100 000 rows written per day, for the whole account,
  and resets at 00:00 UTC.
- Once a limit is exceeded, queries fail with "Your account has exceeded D1's free tier daily row … limit".
- Other limits: 50 queries per invocation on Free (1 000 on Paid), 100 bound parameters per query, 100 KB per
  statement, 2 MB per row, 30 s per query or batch, and 500 MB per database on Free (10 GB on Paid).
- Cron Triggers are free.
- The account's plan and its remaining quota could not be read (403 on subscriptions), so the Free limits are the
  basis.

Budget:
- A ledger (`budget_day`) is kept by UTC day. Its limit defaults to 50 000 rows (`RHEA_CONVERGENCE_DAILY_ROWS`),
  with 2 000 rows kept in reserve.
- Before each unit the engine estimates its cost: rows written including index entries, conservatively.
- After each unit it records both the estimate and D1's reported `rows_written` / `rows_read`, and uses the larger.
- A unit that would not fit is not started. The job waits for the next UTC day with the reason persisted, and no
  retries happen while it waits.
- A provider quota error marks the day exhausted and stops the tick. The budget covers import, reconciliation,
  history, index entries and the ledger update itself.

The application budget is not the account's quota. Other modules share the 100 000 rows, so 50 000 is a ceiling,
not a promise.

Measured writes per occurrence (`node convergence/testing/scenarios.mjs 20 500`: 10 000 occurrences, SQLite
changes; the D1 estimate adds one index entry per registry write):

| Scenario | SQLite changes | D1 estimate | Per occurrence |
| --- | ---: | ---: | ---: |
| First fill | 30 980 | 40 980 | 4.1 |
| Re-import, unchanged | 10 980 | 10 980 | 1.1 |
| Re-import, 2 % new | 11 580 | 11 780 | 1.2 |
| Metadata changed on 10 % | 12 380 | 13 580 | 1.4 |
| 5 % removed (tombstones) | 11 920 | 12 920 | 1.3 |
| Re-import with a crash mid-scope | 10 421 | 10 421 | 1.0 |
| Re-import interrupted by the budget | 10 422 | 10 422 | 1.0 |

The redundant writes were removed in this pass: registry rows are no longer rewritten when nothing changed, and the
unused `(scope_key, last_run)` indexes were replaced. This took an unchanged re-import from 3.1 to 1.1 rows per
occurrence. Snapshot rows are not reduced: they are what makes the published view consistent.

What 50 000 rows a day could cover, at best: about 12 000 occurrences of first fill, or about 45 000 of unchanged
re-import. These are estimates from local measurement, not provider metrics and not guaranteed capacity.

## Incremental synchronization

The index never imports the same watermark twice, and replays write nothing. Discovery tells apart:

- evidence already imported: the published run equals the watermark;
- new confirmed evidence: a new watermark;
- an operation still in progress: `inProgress` on a confirmed one; incomplete traversals are not offered at all;
- a superseded watermark: the older job is cancelled;
- an unauthorized scope: not offered, or not approved;
- a scope that still needs reconciliation: `history_run` differs from `published_run`.

That is incremental *indexing*. Incremental *discovery* in Telegram is a reader concern for later. Its contract:

- A reader may read only messages newer than the last message observed per topic, or new topics, renames and
  changes. That evidence is `kind: delta`, and it can add or update occurrences.
- Only a complete traversal (`kind: full`, today's evidence) may produce tombstones. A delta never proves an
  older message absent.
- Periodic full reconciliations, scheduled per scope and per origin within the budget and Telegram's limits, are
  what bound staleness.
- None of this is implemented, and no unrestricted automatic re-reading of the archive is enabled.

## Operations Center contract

`jobSummary(id)` returns `module: 'convergence'`, `kind: 'ingestion'`, plus:

- `scope`, `state`, `reason`, `result`, `version`;
- `pages { staged, expected }` and `records { staged, expected }`;
- `reconcile` phase, `attempts`, `nextRunAt`, `updatedAt`;
- `budget { day, used, limit, remainingEstimate }` and `rowsWritten`;
- the last `published` result;
- `actions` (pause, resume, cancel, retry), computed from the real state.

There is no percentage. Totals are those of the pinned watermark, which is known. The engine runs without a
browser; the interface only observes and controls. Visual integration is left to a later step (Sol), in English.

## Read model for the Cloud

The Cloud, the Library and MCP read the same published snapshots and identities. Only published runs are visible,
and access is checked live on every request. Pagination is by key: no list needs every occurrence.

Planned query contracts, not implemented:

| Query | Returns |
| --- | --- |
| Global and alternative-title search | Over `work` and identity history |
| Alphabetical navigation | Over directory topics |
| Grouping | Work > edition (season, episode, movie, OVA, special) > release version > occurrences |
| Per item | Availability and coverage by origin, and "Open in Telegram" links |

MCP permissions are not widened. A future MCP tool would use the same authorized read path, never the binding.

## D1 platform validation

| Runtime | What it is | Result |
| --- | --- | --- |
| `node:sqlite` stand-in (`testing/local-d1.mjs`) | SQLite with D1's per-query limits, batch transactions, crash injection; `rows_written` is SQLite changes | All tests |
| Miniflare (Cloudflare's local workerd D1) | Official local runtime, installed in CI only (`miniflare@4` in a scratch folder; no new project dependency) | Migrations, constraints, batch rollback by the fence, importer, replay, stale writer, `rows_written` / `rows_read` metadata |
| Remote D1 | Production | Not run: no database exists |

CI result (commit e477fd7, Miniflare 4.20260730.0):
- All three migrations applied (12, 9 and 10 statements).
- Malformed scope keys refused.
- The fence rolled a batch back.
- 130 occurrences imported and published, then replayed.
- A stale writer was fenced.
- D1's batch metadata reported `rows_written` 543 and `rows_read` 1 072 for the import and the replay. That is
  about 4.2 rows written per occurrence, matching the 4.1 estimate for a first fill.

The pinned runtime supports compatibility dates up to 2026-08-06, so the check runs with 2026-08-01.

Differences, as far as known:
- The stand-in counts SQLite changes as `rows_written`, which leaves out index entries, and has no `rows_read`.
- Miniflare reports D1's own metadata, but has no quotas, no plan limits and no replication.
- Neither is a production D1.

## Recovery

| Concern | How |
| --- | --- |
| Database recovery | D1 Time Travel restores a database to a minute within the last 30 days (Paid) or 7 days (Free). It is untested here: the test needs an isolated remote database, which requires authorization |
| Physical occurrences | Rebuilt from confirmed evidence (tested in an empty database) |
| History | A rebuild restarts it: earlier first-seen dates, removals and reappearances are not recovered. Only Time Travel, or an export, keeps them |
| Logical identities and human decisions | Not derivable from Telegram; only Time Travel, or an export of `topic_identity`, `occurrence_link` and `identity_history`, recovers them |
| Imports after a restore | Jobs and runs restored with the database resume; superseded watermarks are re-discovered |

Rollback of the application (the Worker) does not roll data back. A pilot must export the index before risky
changes.

## Pilot (one small primary topic), for later authorization

Selection: one primary-archive topic, explicitly approved, whose completed traversal has a valid watermark, a known
count (tens to a few hundred publications), current access, and representative metadata. Its cost must fit well
inside the budget.

1. Owner creates `rhea-collection-index` (isolated) and applies migrations 0001 to 0003.
2. Validate the schema: tables, indexes and constraints, by running `convergence/testing/miniflare-check.mjs`
   checks against the database.
3. Owner creates the gateway key, sets it on the reader with the single approved scope (`RHEA_EVIDENCE_SCOPES`),
   and creates an Access service token limited to `/v1/evidence*`.
4. Deploy the Worker with `RHEA_CONVERGENCE_SCHEDULE=disabled`, and run one tick manually (e.g. `wrangler dev`
   against the remote database, or a one-off authorized invocation).
5. Validate authorized reading: discovery lists exactly the pilot scope.
6. Import the pilot evidence.
7. Compare every occurrence with the reader's pages.
8. Check the published view.
9. Run the import again: it must report `replayed`, with no rows written beyond the lease.
10. Interrupt a re-import (a newer traversal): stop the tick after one page.
11. Resume it.
12. Record D1's `rows_read` / `rows_written` for each unit.
13. Check that there are no duplicate physical keys.
14. Exercise an authorized Time Travel restore on the isolated database.
15. Confirm that the earlier publication was visible throughout the failure.

**Approval:** every occurrence matches; there are no duplicates; the replay writes nothing; the resume completes;
the measured rows are within 20 % of the estimate; and nothing was served without access.

**Rollback:** disable the Worker, remove the scope from `RHEA_EVIDENCE_SCOPES`, and revoke the service token. The
reader is unaffected and the database can be discarded. The first real import never includes the whole library.
