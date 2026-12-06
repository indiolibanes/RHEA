# Foundation III-F.2 — Independent audit

## I — Executive summary

Structural readiness: READY WITH CONDITIONS for isolated development. Production: NOT READY. Audited PR #179 from 9bfd6c194b15ed1f42558a4992686d5f00998488, based on e796e8100776a877e84f12bfc9f5b9b9e35f5def. Tests used disposable files, SQLite and local workerd. The III-E operational gate stays open.

## II — Independent findings

| Original behavior | Impact | Correction and evidence |
|---|---|---|
| Correct predecessor with a different lower frontier returned published | Silent chain gap | Bind the first range to the actual FULL maximum and subsequent ranges to the predecessor. Check the advertised upper frontier and addition count against staged physical IDs. |
| New FULL replaced an unreconciled published delta | Observed appearance and subsequent removal both missing from permanent history | Drain the previous published history before switching FULL. Regression reproduced an empty event list and now requires both events. |
| With 64 layers revising the same 300 rows, opening the first page read 377,779 rows | Serious read amplification | Seek distinct ordered IDs, then resolve their newest eligible version with the version-ordered index. Local D1 now reports 1,382 reads. |
| Scope pause controlled selection but could race a running unit | Content work after pause | Fence claim, reserve and content writes; invalidate the running version in the pause transaction. Test pauses and resumes before a delayed response returns. |
| Range, next page, addition count, timestamps and page zero on resume were insufficiently pinned | Inconsistent evidence could be combined | Check shape, first-page digest on resume, every incoming header, count and observed maximum. Scope-bound failure updates. |
| Empty service-only pages could avoid the traversal cap; a failed sync could be due immediately again | Unbounded fetches or repeated failures | Count transport pages independently from stored pages, retain failure time for cadence and schedule a full when reconciliation is required. |
| Older pinned history could be marked current, FULL kept its predecessor's incremental timestamp, chain gaps were visible only in logs | Misleading UI state | Compare exact history position, clear synced timestamp at FULL, persist gap on the current base. |
| Strict ordering could repeatedly favor fresh work over an overdue backup | Starvation under sustained primary demand | Prefer oldest already-overdue eligible work after one hour. Scope and job gates still apply. |

## III — Telegram stop rule and discovery

GetReplies reads a thread. Telegram documents descending IDs as typical and offset_id as a history cursor. The adapter verifies order and membership, accepts a strictly advancing boundary after removing an echoed offset, rejects malformed/cross-topic rows and ignores service messages while advancing the raw cursor. This supports a bounded numeric crossing for the accepted stream. Delivery under deletion, topic moves or server-side omissions does not establish snapshot isolation. The concurrent-insertion test inserts a higher ID during page two and proves discovery by the next traversal. Gaps in integer IDs are normal. Only the returned older posts on the crossing page, up to the overlap limit, are revisited. Changed projected media/filename/size can be observed. Captions absent from the evidence schema, unvisited old posts, deleted posts and album siblings have no delta guarantee. Directories stay FULL-only and use physical topic IDs for renames. No protocol experiment against Telegram occurred. [Telegram pagination](https://core.telegram.org/api/offsets) · [GetReplies](https://core.telegram.org/method/messages.getReplies)

## IV — Delta contract and continuity

FULL watermark identifies the evidence generation. range.after and range.through are message ID boundaries. Require the exact scope, format, base, predecessor, delta ID, page, next, counts and completion time. The client checks each content digest. Distinguish source added (observed above the frontier) from additions to the published view. Empty and revision-only layers may keep the same frontier. Duplicate published IDs replay the immutable stored layer. A later replay does not re-download every historical page to attest an external source anew. Maintain trust in the authenticated reader's immutable generation.

## V — Segmented persistence

Confirmed delta pages and cursor are rooted before the completed frontier becomes visible. The reader persists candidates and fences uncertain writes. Shared V2 suites exercise root/segment interruption, restart, EIO, ENOSPC, SIGKILL, wrong keys and authentication failures. Delta-specific tests cover interrupted page recovery, ENOSPC, reader restart and retained evidence. PARTIAL for a separate delta-only injection at every individual fsync/rename and retirement boundary. Retired generations and orphans consume physical space until their applicable retention path completes. No production pruning or volume work.

## VI — Layered snapshot integrity

The published projection at (run,seq) is authoritative for read traffic. Staging is invisible. The real importer staged two pages on workerd with intermediate reads still showing the FULL. After pointer swap the fresh view saw the revision and the old token saw the original. delta_item rows are bound to their parent run and sequence with a composite foreign key. Registry and history become authoritative for the current view only when history_run and history_seq match. An obsolete reconciliation is fenced on its run.

## VII — Pinned pagination

An unlayered token identifies seq zero. A positive sequence has canonical decimal syntax. Wrong scope/run, nonexistent sequence or replaced FULL returns changed. A last pointer read catches replacement during the query, including concurrent eligibility for retention. Historical items stay readable on the same base, while later registry changes cannot be joined as if they belonged to the old token. No reader lease is required for old FULLs because clients may receive 409 and restart.

## VIII — Layer scalability and read amplification

Local workerd, 300 repeatedly revised items with extended metadata, page size 100. Rows read include scope/meta queries. Each full read checked every ID, filename and size against an independently updated map. The layer audit also supports disjoint 300-item layers and one-item layers.

| Layers | Original first page | Revised first page | Middle | Last | Beyond end | Entire view |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1,610 | 1,319 | 1,319 | 1,308 | 14 | 3,946 |
| 8 | 11,515 | 1,326 | 1,326 | 1,315 | 21 | 3,967 |
| 16 | 17,939 | 1,334 | 1,334 | 1,323 | 29 | 3,991 |
| 32 | 80,991 | 1,350 | 1,350 | 1,339 | 45 | 4,039 |
| 63 | 365,052 | 1,381 | 1,381 | 1,370 | 76 | 4,132 |
| 64 | 377,779 | 1,382 | 1,382 | 1,371 | 77 | 4,135 |

At 64 layers a one-row tail took 84 reads. On the earlier ordinary 5,000-item workload, first-page cost rose from 835 to 1,021 reads in exchange for the bounded repeated-revision behavior. For a sequence-one token at its end, with 63 subsequent disjoint layers, bounding the candidate seek by the pinned upper frontier reduced 18,914 reads to 15. Reading all 19,500 distinct items at sequence 64 consumed 210,783 reads. Superseded or staging candidates within the frontier can still increase work. Use actual usage to size a deployment. Layer 65 returns needs_full and preserves layer 64. High daily read traffic and exhaustive global search require a separate budget.

## IX — Retention and recovery

Nine successful reader deltas with an offline importer left eight discoverable, no new index publication and a durable delta_gap. A fresh complete traversal recovered all nine additions. Avoid network acknowledgements in the reader store. At one delta/hour the reader's outage horizon is eight intervals and 64 layers fit in about 2.7 days; 6h yields 48h and 16 days, 24h yields 8 and 64 days, and 168h reaches the weekly FULL boundary first. The first 8/64 counts refer to retained deltas/layers, not fixed wall-clock guarantees. For hourly operation arrange an earlier FULL before 64 or accept waiting for weekly recovery. Keep source/registry history through retention and measure long-term layer storage before enabling automation. No automatic compaction proposed.

## X — FULL/DELTA concurrency

FULL can supersede unfinished staging. A partial/denied replacement cannot replace a confirmed view. The index checks run, predecessor and writer fence before mutation. A published delta with pending reconciliation now yields both appearance and later removal under a replacing complete FULL. Deltas only upsert; absence never tombstones. A valid replacement FULL or still-contiguous retained chain is necessary after obsolete evidence.

## XI — Fencing and authorization

Owner and scope approval, writer epoch/expiry, claim/version, UTC day and published base fence index work. Authenticated fetch and D1 commit remain separate distributed events; revoke local approval to stop subsequent transactions. A paused scope invalidates in-flight claims. Existing FULL-scoped pilot permits do not authorize incremental jobs. Future remote DELTA permits require an explicit delta pin. The gateway revalidates HMAC, timestamp, nonce, owner tag, current forum scope, JWT configuration and payload digest. Real Access/JWT acceptance remains a III-E gate.

## XII — Autonomous scheduling

Reader requires explicit every:<n>h and approved reader scope. Worker scheduling requires the enabled flag and trigger. No trigger was configured. A blocked, paused or denied scope never grants authority to work elsewhere. Overdue eligible jobs age into service when capacity exists. Long-lived lack of access or quota offers no liveness guarantee. Weekly FULL and storage capacity must be budgeted independently.

## XIII — Migration and rollback

The occupied 0001–0003 test fixture contained confirmed and staging runs, physical rows/history, identities/releases/owner links, an interrupted job, a revoked grant, a closed permit and ledger. Migration 0004 preserved all old columns in every table, defaulted previous jobs to full with sequence zero, and passed integrity and FK checks. A new schema query on 0003 failed as expected. The old reader returned 500 items after the new reader published 520. Both returned 500 before DELTA publication. After DELTA publication, freeze the scheduler and keep a compatible reader; preserve schema, layers, ledger and authorization history. Never downgrade by dropping 0004 or silently serving a base-only catalog. Rollback of every old application write path is not certified.

## XIV — Independent benchmarks

SQLite stand-in: bases 500/5,000/20,000/50,000. Full imports changed 1,549/15,318/61,216/153,016 rows. At every size deltas of 1/20/60/300 changed 18/75/195/927 rows, 20 revisions changed 55 and replay changed 2. Measured full import 53–805 ms, small-to-large deltas 1–15 ms, process RSS 48–75 MB in this sample. For local workerd D1 at 5,000 base items: 1/20/60/300 additions cost 25/120/320/1,532 writes and 48/226/646/3,351 reads. Twenty revisions cost 100 writes/226 reads, replay 2/8. The stand-in counts SQLite changes. Workerd counts index entries; neither measures remote billing. See reproducible scripts delta-bench.mjs, miniflare-check.mjs and layer-audit.mjs.

## XV — Resource governance

Delta page admission now reserves two writes per staged item plus overhead for its ordered secondary index. Keep the 2,000-row margin and configured daily limit. Unknown outcomes retain reservations; read state before retry. Separate data/registry writes, discovery, permits, metadata queries, UI reads, retries and later FULL reconciliation. Initial FULL of 5,000 items cost 20,325 local D1 writes and cannot fit a single 3,000-row spend window. Local workerd accumulated 447/200, 2,204/800 and 5,452/1,600 reads/writes after 8, 32 and 64 one-item deltas respectively. Replacing the resulting view with a 564-item FULL consumed 6,876 reads, 623 writes and 170 statements. These importer measurements exclude external administrative work. No complete remote cost forecast or approval follows from local measurements. Throughput under multiple tenants, long-term physical retention and production read mix remain open.

## XVI — Cloud and Operations Center

See [the III-G implementation contract](foundation-iii-g-read-contract.md). Present confirmed baseline coverage, incremental freshness and live availability separately. Require authorized projections for aggregate counts, textual suggestions and identity/history joins. The definition of recent is relative to the FULL base, not a real-time availability certificate.

## XVII — Regression testing

Node 24, installed teleproto, synthetic adapter, full web suite, gateway, importer, reader crash and incremental tests, populated migration, build and workerd. No live MTProto or remote D1. Docker images and mobile browser smoke are jobs of the canonical GitHub workflow. The local Chromium launcher lacked its executable. A delta-specific interruption at every filesystem boundary, all permutations of real Telegram changes and every old-release write path remain outside the demonstrated matrix. Foundation I remains PARTIALLY ACCEPTED.

## XVIII — Repository and CI

Existing PR #179 and branch feat/foundation-iii-f-autonomous-sync only. Initial CI run 47679768261 passed. See the PR checks for the exact final head. No Private mirror regeneration applies to this isolated audit. No deployment, remote migration or scheduling change.

## XIX — Implementation readiness

READY WITH CONDITIONS for synthetic III-G work. Keep pins, controls and schema together. Before remote DELTA testing add a narrowly scoped incremental permit and verify measured workload and recovery. Keep the scope status and history boundaries in all consuming interfaces.

## XX — Production readiness

NOT READY. III-E private remote RPC, real Access matrix, budget, Time Travel and published export remain prerequisites. Separately validate the Railway path and a single authorized scope.

## XXI — Sol handoff

Implement the organized-only Nuvem against synthetic fixtures and the authorized read contract. Global search, multi-scope pins and semantic group projections still need backend work.

## XXII — Opus handoff

Foundation IV owns identity inference, source matching and intelligence beyond established physical identity/verified mappings. Preserve confidence, ambiguity, evidence and human decisions. Separate authorizations apply to external or real-data enrichment.

## XXIII — Owner decision

No new decision is needed for isolated development. A future merge, remote 0004 migration, real-topic authorization, production scheduling and publication each depend on their applicable release gate and owner authorization.
