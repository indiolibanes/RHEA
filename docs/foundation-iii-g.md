# Foundation III-G — Cloud experience

**Implementation: READY WITH CONDITIONS for independent audit on synthetic data. Production: NOT READY.** This draft is stacked on Foundation III-F #179 at `36f26aefb362d31a3a2798947ba3177211830651`. At intake, `main` was `e796e8100776a877e84f12bfc9f5b9b9e35f5def` and III-F run 47682956380 had passed. III-E remote acceptance remains a deployment dependency.

## Interface and information architecture

The existing `/rhea/acervo/` shell, navigation, prism surfaces and type system host an English organized view. A missing or unsupported projection selects the previous catalog. A denied or temporarily unavailable projection shows that state instead of falling back to another authority. The isolated loopback host clearly labels its data and strips Telegram URLs.

Each authorized row retains its physical origin and occurrence. The interface groups a work, season, episode and release using explicit scoped annotations where available. Movies, OVAs and specials use editions and releases when supplied. Unknown seasons and episode numbers stay unknown. Similar names never merge records. Exact release keys can collect several physical occurrences, in primary, backup and optional order. The proof remains “last observed”; backup and optional records do not certify primary coverage. Unmatched physical items are browsable as unclassified.

Search, category, origin and A–Z/# are the visible filters. Focusable disclosures, stable element identity while appending, live messages and reduced motion keep expanded context in place. Search filters are preserved in the URL and obsolete requests are aborted and fenced in the UI. No autocomplete or total facets are published. Availability and identity filters are API capabilities pending full filter controls. Expanding data already in a loaded page makes no requests. Deep work grouping across unloaded pages is progressive, not a claim about the entire work.

The existing Operations Center displays the projected source state, stored reader synchronization and up to four authorized ingestion or registry status rows. Display fields follow `syncState`, `syncStatus` and `jobSummary`. The index query does not call `jobSummary` itself because it initializes the UTC budget row. Progress uses actual pages and records when present. New control actions are pending a reviewed, versioned command surface. The existing inventory controls retain their current reader contract, and the demonstration disables starting scans.

## Authorized server contract

`GET /api/rhea/published-collection` is behind the existing Pages Access middleware. A host must explicitly set `RHEA_PUBLISHED_COLLECTION_MODE=isolated`, configure its owner and bind `RHEA_PUBLISHED_COLLECTION`. The gateway accepts same-origin GET from the verified owner and passes only a server-derived identity to the named service. A deployment without this binding returns unsupported. No production Worker or credentials are enabled here.

The projection is a read-only consumer of the III-F published pointers; it uses an operator-supplied list of at most eight exact scopes. It queries active approvals, checks current forum access before reading and repeats authorization and published generation checks before sending data. Unknown and forbidden private scopes cannot be investigated through request parameters. Failure to verify membership aborts the response without rows, counts, links, or suggestions. Responses are private and non-storable.

| Field | Contract |
| --- | --- |
| Query | `q` (up to 80 characters), `category`, `letter`, `origin`, `identity`, `availability`, `update` |
| Order | Primary, backup, optional, then stable scope and physical item ordering |
| Cursor | Authenticated encryption over query/sort/owner/approval/scope and current publication generation digest, plus keyset position. Five minutes total, independent of continuation count |
| Window | At most two existing 100-item scope windows and 24 matching occurrences per request |
| Response | `contract`, `state`, `items`, `next`, `partial`, authorized `sources`, and bounded first-page `operations` |
| Changed | HTTP 409 with restart once publication, history compatibility, approval or membership changes, or the cursor expires |
| No access | HTTP 403. No rows or resource detail |
| Verification failure | HTTP 503; no rows. Older index schemas can report `unsupported` |

Sparse title search may return an empty page with a continuation. The client distinguishes that from exhausted “no matches.” This bounded design avoids a catalogue-wide scan per request. A complete indexed search and facet projection for more than eight scopes is pending an independently reviewed index. The last full traversal, the latest incremental publication and the latest registry reconciliation are separate observations. The view uses no incompatible registry history joins.

## Synthetic environment and verification

From `apps/web`:

```sh
npm ci
npm run build
node --test tests/convergence-collection.test.mjs
npm test
node convergence/testing/collection-demo.mjs
```

In a second terminal, run `python convergence/testing/collection-browser.py` with Playwright Chromium installed. Optional variables are `RHEA_CHROMIUM`, `RHEA_AXE_PATH` and `RHEA_G_SCREENSHOTS`. The demo listens on loopback and has no real Telegram, Google Drive, MCP or external catalogue connection. The deterministic fixture contains two authorized archives and a hidden third, releases, ambiguous titles, an alternative title, a revised FULL item and an added DELTA item. Local test cases exercise wrong owner, denied membership, revocation between and during pages, generation changes, search filters, and distinct empty, unavailable and unindexed states.

Run against local workerd D1 with `MINIFLARE_DIR=/path/to/miniflare node convergence/testing/collection-bench.mjs`. Representative no-match searches at 500/5,000/20,000/50,000 rows used 228 rows read and 11 D1 queries per page. Dense first pages used 124 rows and seven queries. With 50,000 rows and 64 layers, the first page used 804 rows and eight queries, and the bounded sparse page used 1,583 rows and 13 queries. The projection wrote zero rows. These are local shape tests, not production cost or tail latency guarantees. With the database size fixed, unrelated historic job volumes are an additional review dimension. A desktop and mobile Chromium run captured real screenshots, exercised keyboard/focus, stale responses and two tabs, and measured one catalogue request before expansion. The full contrast and manual accessibility acceptance remains separate from the component axe checks.

## Private mirror and owner gates

Follow [MIRROR.md](../apps/web/MIRROR.md). The catalog components, Acervo page and existing Operations Center are mirrored. The Pages handler, Access middleware wiring, named service adapter, owner and membership verifier are host-owned. An absent or unsupported host route preserves the legacy catalog. The Private reference at intake was `9d70eefb6e50a27c79672f049bece114feb89d6f`, stamped at RHEA `ceb04fa4a66c67de200aa10cc4beb737038a3711`. Generate the next mirror in isolated staging only; audit the stamp against the final canonical commit. Review the full diff against Private before any future mirror PR.

No production deployment, scheduling, IAM or remote D1 migration is part of this branch. To publish, independently verify III-E with the approved environment, validate the actual membership and authorization adapter with revoked scopes, verify schema and rollback, approve a final integration plan and obtain owner approval.

## Astra / Opus handoff

Astra should check the cross-scope search oracle, authorization races against the final host adapter, maximum active scope and retained job costs, logical grouping across continuation windows, browser/assistive-technology navigation, and the reader/index version boundary for future commands. Close real deployment blockers independently of local tests.

Opus can supply immutable, generation-bound work, season, episode, edition and release annotations using explicit stable identifiers. Keep a scope's authorization attached to every field, preserve provisional and rejected evidence, and retain provenance, confidence and reviewer decisions. The demo annotations are synthetic. The live identity registry needs a generation-compatible source before it can enrich a result safely. Third-party sources and external model processing require separate review.

## Independent III-G.2 audit

The independent [findings and readiness decision](foundation-iii-g2-audit.md) supersede the original benchmark figures and rollout notes above. The final projection rechecks local approvals after membership, verifies publication ownership and layer retention, and bounds historical job reads with additive migration 0005. Search text is no longer persisted in the navigation URL. Positive route capability belongs to the host. See the [Foundation IV acceptance contract](foundation-iv-annotation-contract.md).
