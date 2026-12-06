# Foundation III-E — Remote pilot evidence (2026-12-06)

Audited commit: `5187d125772b3aa68cf6d6d9edf6a80930999d6b` (PR #178, draft). Synthetic data only.

Every line below says where the evidence was produced. **Remote** means the Cloudflare D1 database
`rhea-collection-index-pilot`. **Local** means Node with the D1 stand-in. Local evidence is never reported as remote.

## Tooling available to this run

| Capability | Available | Consequence |
|---|---|---|
| D1 create / list / query (Cloudflare MCP) | yes | Remote D1 work done |
| Workers list (read-only) | yes | Non-regression check |
| Wrangler, Cloudflare API token, network to api.cloudflare.com | **no** | Worker deploy, Access, service tokens, Time Travel, D1 export: **BLOCKED** |
| Railway (read; create would add cost) | read only | Remote synthetic gateway: **BLOCKED** (no cost authorised) |

## Remote database

- Name `rhea-collection-index-pilot`, uuid `5f610812-b57f-498e-87c9-67e36edf0477`, created 2026-12-06T14:55:23Z, ENAM/IAD.
  It did not exist before this run. No other database or Worker is bound to it.
- Migrations 0001, 0002 and 0003 are applied and recorded in `d1_migrations` (Wrangler-compatible table).
- Expected tables and indexes are present. `PRAGMA foreign_key_check` returns nothing; `PRAGMA quick_check` returns `ok`.
  (A SELECT over pragma table-valued functions returns SQLITE_AUTH on D1. Standalone PRAGMAs work.)

## Remote checks

| Check | Result |
|---|---|
| Multi-statement request is atomic: a failing `lease_fence` insert rolls back earlier statements | PASS (leftover 0) |
| Scope CHECK (directory needs NULL topic) | PASS (rejected) |
| `pilot_permit` → `approved_scope` foreign key | PASS (rejected) |
| Recorded pilot tick 1: permit claim, discovery, job, lease, import_run, first staged page (60 rows) | PASS |
| Page 1 matches the independent manifest (60 items, ids 6024–6142, 42,002,522,370 bytes, 2 albums) | PASS |
| Interruption after page 1: run `staging:1:60`, job `queued`, no occurrence, nothing published, writer released | PASS (state verified) |
| Consumed permit claimed a second time | PASS (0 rows) |
| Stale writer (wrong writer/epoch) stages page 2 | PASS (`lease_lost`, rolled back; still 1 page) |
| Revocation: scope revoked, then a fresh permit is claimed | PASS (claim refused, permit closed `revoked_unclaimed`) |

Remote D1 meter for the recorded tick 1, which stages 60 rows: about 90 rows written and about 46 rows read.
For the same tick the engine's own meter reported 68 writes, so D1 counts index writes that the engine estimate does not.
The engine charges `max(estimated, reported)`, so this gap matters only if `reported` is fed from D1 `meta`, which the Worker does.

## Local rehearsal (`convergence/testing/pilot-rehearsal.mjs`)

The rehearsal runs the real gateway (HMAC, nonces, scopes, owner tag; no Access), the gateway client, `pilotTick` with
single-use permits, the engine and the importer, all on one 72-occurrence synthetic dataset. Every D1 call is recorded
with its values inlined, so the run can be replayed remotely.

| Step | Local outcome |
|---|---|
| State A: 72 items, 2 pages | completed in 7 ticks |
| Permit reuse | refused |
| Replay of the published run | 0 units |
| State B: removals, renames and resizes, 8 additions (76 items) | completed in 7 ticks |
| State C: partial traversal (`not_allowed`) | 0 units, no tombstones |
| 180-item variant (`PILOT_SIZE=180`) | A completed. B was deferred to `waiting_quota` (`daily_budget`): one day's 3,000 usable rows do not cover both runs |

The recorded statements total about 190 KB. Replaying all of them through the MCP query tool would push about
190 KB of SQL through the agent's context, so only tick 1 was replayed remotely. With Wrangler, a full replay is one
`wrangler d1 execute --remote --file` per step.

## Not run / blocked

Blocked items:
- Worker `rhea-convergence-importer-pilot`;
- PilotOperator RPC on workerd remote;
- Access application and service token;
- 13-identity authentication matrix;
- HMAC rotation;
- Time Travel;
- D1 export and restore;
- remote cost of the full A/B/C run.

The reason is the same for all of them: there is no deploy credential or Wrangler in the agent environment.

## Safe close

- The pilot scope is revoked and every permit is closed.
- No Worker, route, Cron, Access policy or credential was created.
- The pilot database is kept and has not been deleted.

## Foundation III-E.2 checkpoint (2026-12-06)

**PARTIALLY ACCEPTED.** The private importer Worker is deployed in a disabled state. Remote D1 inspections and
a baseline export/restore succeeded. Private remote RPC, Access, authenticated remote ingestion and point-in-time
rollback are still acceptance gates. The III-E SQL replay above remains evidence for D1 behavior.

### Infrastructure and isolation

- Cloudflare API verified ENAM/IAD D1 and migrations 0001–0003. There are 20 reported tables and eight explicit
  indexes, in addition to automatic indexes. `quick_check` was `ok` and `foreign_key_check` returned no rows.
- Worker `rhea-convergence-importer-pilot`, version `4f9740d9-a1e4-4c60-b094-08b18a3014e3`, deployment
  `4abccb18-f309-4610-bf3c-172ab323a173`. Cloudflare reports 100% on that version, `workers.dev` and previews
  disabled, zero schedules, no matching routes in the two account zones, zero matching custom domains and no
  production bindings. The only D1 binding maps
  to `5f610812-b57f-498e-87c9-67e36edf0477`. `RHEA_CONVERGENCE_SCHEDULE=disabled`,
  `RHEA_CONVERGENCE_PILOT=disabled` and `RHEA_CONVERGENCE_DAILY_ROWS=5000`. The runtime reserve remains 2,000.
- Wrangler 4.171.0 built the Worker in an isolated directory. The account connector created the isolated Worker
  with both subdomain flags off, uploaded its version and applied the deployment. The authorized local operator
  command reached Wrangler's remote session initialization and stopped because the noninteractive shell had
  no Cloudflare API credential. A deployed Worker is not evidence of a successful remote RPC call.
- Cloudflare Access application and service-token lists were readable. There was no matching pilot resource.
  A named Tunnel with a fixed Access-protected pilot hostname and a disposable Node origin is a candidate for
  a workstation with the required egress. The executor could not resolve the Tunnel endpoint for TCP 7844.
  A Quick Tunnel on a temporary hostname does not meet the fixed-origin and Access requirements. A separate
  gateway Worker and new Railway capacity were excluded by the pilot deployment and cost limits.
- The Railway reader was live on the Foundation II-E merge `ceb04fa4a66c67de200aa10cc4beb737038a3711` with
  the existing session volume, no public Railway domain or TCP proxy and no staged deployment changes observed.
  The Private Vault ref was `9d70eefb6e50a27c79672f049bece114feb89d6f`. Production was inspected through read
  operations only. Telegram session data and real inventory evidence were not accessed.

### Preserved state and resume decision

- The original synthetic job is queued at version 3 with no active runner, writer or lease, and lease epoch 1.
  Its operation, watermark (generation 1, head), run key and job are internally consistent. Staging page 0 is
  committed with 60 of 72 rows, one of two pages, no published or history pointer, and no physical or identity
  registry records. Exact row comparison to the independent synthetic manifest passed, including physical IDs,
  names, sizes, album membership and absent reply IDs. The generated page digest matched
  `93d1a1e05fae14148c47d67cdabb575b3f0377ad7838cf813fca0eaccf362232`.
- The UTC ledger recorded 5,000 limit, 116 estimated, 68 reported and zero metered reads from the prior replay.
  Both permits were consumed and the original approval remained revoked. Final inspection confirmed the same
  staged page, no open permit, no active approval and no published run.
- Resuming the original run requires a gateway that serves the same operation ID and complete watermark
  (run ID, generation, head), including the same page digest. A fresh II-E rehearsal generates a new run ID.
  No original verified reader state was found for reuse here. If that state cannot be recovered, use a distinct
  synthetic scope in the same D1 database so the original staging remains intact. Do not copy the old identity
  into a new source or bypass watermark validation.

### Accounting

The previous approximate 90 writes / 46 reads came from remote SQL replay. The 68 came from the local
SQLite-backed importer job counter and was persisted to D1 by that replay. Their statement sets and meters
differ. The per-statement remote metadata for that tick was not available, so the exact cause of its read delta
and its full index contribution remain unverified.

In a same-dataset Miniflare 4.20260730.0 rehearsal, each returned statement result was measured at a single
outer boundary. The first tick, including external permit issuance, was 49 statements, 90 writes and 59 reads.
Within the same full rehearsal the importer ledger recorded 498 writes / 2,064 reads, while the outer total
was 674 writes / 2,594 reads. The difference includes statements outside the importer meter: permit issuance,
claim and close, discovery, job claim and transition, ledger reads and writes, and approval reads. D1 metadata
includes index activity on the relevant statements. The 2,524 estimated cumulative writes covered the measured
fixture and are retained. The 5,000 daily ceiling, 2,000 reserve and conservative admission rule are retained.

| Local workerd boundary | Statements | Reads | Writes |
| --- | ---: | ---: | ---: |
| State A, including permits for its 7 ticks | 242 | 1,188 | 413 |
| State A replay with a fresh permit | 8 | 22 | 4 |
| State B, including permits for its 7 ticks | 242 | 1,338 | 247 |
| State C with a fresh permit | 8 | 22 | 4 |
| Entire rehearsal, including approval and permit reuse | 510 | 2,594 | 674 |

The isolated prior 130-item importer result was reproduced on the same Miniflare version (1,491 reads / 554
writes, replay 8 reads / 2 writes). It uses a different fixture and boundary from the whole-job table above.
The new private RPC result and invocation log report D1 metadata across control and importer work, plus the
statement count and number of statements with both counters. The same allowed no-work permit in a named
entrypoint test returned 21 reads / 2 writes over six measured statements. Permit issuance and operator
inspections performed outside RPC still need separate accounting. Provider analytics were readable. The
2026-12-06 pilot D1 aggregate returned 1,133 reads / 175 writes at the observation point and includes migrations
and diagnostic activity. The subscriptions endpoint returned 403, so plan and quota headroom are unconfirmed.

### Recovery and open gates

- The Time Travel bookmark read succeeded on the existing pilot database. The destructive restore remains gated
  on a remotely published baseline and a second independent synthetic state, as well as an external approval
  and permit freeze. A ledger rollback does not return provider quota.
- The Cloudflare D1 export API completed on the preserved pre-publication baseline. The SQL was downloaded over
  HTTPS, encrypted with AES-256-GCM and restored from the authenticated encrypted copy into disposable in-memory
  SQLite. Restore verified the three migrations, all 60 manifest rows, one staged page, zero published pointers,
  zero active approvals, zero open permits, `quick_check=ok` and no foreign-key violations.
  SQL SHA-256: `6fada6d030d88ff455280575b0d059ab63a710462a99ec1bc1bb0491c050851e`.
  Schema SHA-256: `b96bfb29d3d4e39ca6e64eeda5597c79de58c82cb0347a592cdaf44db1249548`.
  The encrypted baseline and key were held in a restricted temporary workspace. Durable owner custody and
  export of the final published state remain open. The dump, download link, key and bookmark are excluded from
  the repository.
- The thirteen-case Access matrix, origin JWT and HMAC with real Access, RPC permit replay and response loss,
  remote A/B/C ingestion and tombstones, whole-job remote costs, restore and approval reconciliation are pending.
  Use a scoped service-binding operator session and a dedicated synthetic gateway. If the selected gateway is
  outside Railway, verify the Railway path separately before authorizing the first real primary topic.

## Foundation III-E.3 checkpoint (2026-12-06)

**PARTIALLY ACCEPTED.** The existing D1 baseline and private Worker isolation were confirmed remotely.
The operator client stopped before invoking the Worker. No pilot data or infrastructure configuration was changed.

| Release gate | Status | New evidence |
| --- | --- | --- |
| Private Worker deployment | PASS | Version `4f9740d9-a1e4-4c60-b094-08b18a3014e3` is at 100% on deployment `4abccb18-f309-4610-bf3c-172ab323a173`. The only binding to data is the existing pilot D1. No matching route in either zone, custom domain, workers.dev, preview URL or schedule. The unauthenticated default hostname returned HTTP 404 with a Cloudflare response header. |
| Operator tooling | PASS | Wrangler 4.171.0 installed in scratch. The configured operator targets `PilotOperator` using the remote service binding. |
| Operator authentication and RPC | BLOCKED | `wrangler whoami` reported unauthenticated. The disabled-gate probe reached “Establishing remote connection”, then stopped at “user auth missing api token non interactive” before RPC. The connected account API denied `GET /accounts/{account_id}/tokens/permission_groups` with 403 / 9109. It exposes no documented named-service RPC method. |
| Fixed synthetic gateway and Access matrix | BLOCKED | There is no matching pilot Access application, service token or isolated tunnel. The one matching sandbox-named tunnel serves the existing Railway reader and is out of scope. DNS for the official Tunnel endpoints was unavailable from the executor. A named tunnel on a workstation remains the supported path. |
| Original staging and close | PASS | One queued, revoked job at version 3. Page 0 has 60 of 72 staged rows and the same previously verified digest. The recorded job and run identities agree. Zero published/history pointers, physical registry rows, identity rows, active approvals, open permits, writers and runners. Two previously consumed permits retained. |
| Schema and integrity | PASS | All three expected migrations found. Remote `quick_check=ok` and no foreign-key violations. |
| Remote ingestion A/B/C, interruption, fencing and permit replay | BLOCKED | No remote Worker invocation or authenticated evidence origin. The earlier SQL and Miniflare results remain separate. The original II-E source and its watermark were not recovered. |
| Recovery of a published state | NOT RUN | The pilot still has no published snapshot or second checkpoint. No Time Travel restore or published-state export was attempted. The encrypted staging recovery from III-E.2 remains the last recovery evidence. |

The reported stage-0 digest remains
`93d1a1e05fae14148c47d67cdabb575b3f0377ad7838cf813fca0eaccf362232`.
There were no new approvals, permits, credentials, Access apps, routes, Cron schedules, or storage changes.
Leave `RHEA_CONVERGENCE_PILOT=disabled`, `RHEA_CONVERGENCE_SCHEDULE=disabled`,
the daily limit at 5,000 and the reserve at 2,000.

### Cost boundary

| Observation | Statements or queries | Rows read | Rows written |
| --- | ---: | ---: | ---: |
| Direct diagnostic D1 SQL in III-E.3, including integrity checks | 6 statements | 278 | 0 |
| Remote Worker RPC in III-E.3 | 0 invoked | Not measured | Not measured |
| Provider database aggregate for 2026-12-06 UTC at observation | 94 read / 68 write queries | 2,706 | 175 |
| Local Miniflare full rehearsal, unchanged baseline | 510 statements | 2,594 | 674 |

Provider numbers are broader than an ingestion and include earlier migrations, inspections and SQL replay.
The durable ledger still showed 5,000 limit, 116 estimated, 68 reported, 0 metered reads and 14 queries from
the earlier replay. The 20% variance test needs a comparable remote RPC boundary, so it remains blocked.

### Production boundary and release decision

The Railway deployment `0118f8ba-a15b-4164-a889-1b081ab93299`, one replica, the existing volume
mounted at `/var/lib/rhea` and the Private production commit `9d70eefb6e50a27c79672f049bece114feb89d6f`
were verified in read operations. The four earlier D1 databases and the unrelated Worker inventory remain
present. No production-facing writes were performed. Session bytes, unrelated policy internals and MCP
permissions were outside these inspection surfaces. Foundation I remains PARTIALLY ACCEPTED.

The first real scope remains blocked. Restore operator authentication and establish the isolated protected
synthetic origin as described in the runbook. Then obtain the full remote A/B/C, Access, budget and
recovery evidence before proposing promotion. Keep the PR in draft.
