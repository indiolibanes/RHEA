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
