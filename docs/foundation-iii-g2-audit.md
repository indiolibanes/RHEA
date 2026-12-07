# Foundation III-G.2 independent audit

## I. Executive summary

READY WITH CONDITIONS for isolated synthetic use and the Foundation IV handoff. Production is NOT READY. Reviewed the existing #180 stack at f6dfd7c against III-F at 36f26ae. No production actions were taken.

## II. Independent findings

| Severity | Reproduction on the input revision | Resolution and regression evidence |
| --- | --- | --- |
| High | Set a synthetic authorized scope's published pointer to the hidden forum's valid run. A concealed filename returned under the primary label and its constructed link referenced the wrong channel. | Scope and run must agree before materializing occurrences. Wrong-scope pointer returns 409 with no records. |
| High | Revoke the D1 approval during the last asynchronous forum check. A full response still returned 200. | Reread approvals and generations after the closing membership checks. Deterministic regression expects a data-free 409. |
| High | The initial UI selected legacy on a contract mismatch, including generic authorization errors. A verifier exception resembling a missing SQL table selected unsupported. | Host capability declaration and explicit 404/contract/unsupported handshake. Denial or service failure clears all projected data and source options. Browser covers generic 403, 503, concealed HTML 404. |
| Medium | Retire a layer after page one without changing its pointer. The next page succeeded with an incomplete published view. | Require the number of published layer positions through the unique sequence to equal the pin. |
| Medium | Advance the injected clock across the five-minute limit during the last membership check. The continuation returned 200. | Recheck the inherited deadline at closing validation. |
| Medium | One indexed scope concealed incomplete coverage of another in the same origin. An exhausted sparse window could display unconditional no results. | Scope-level partial flag, coverage explanation, distinct partial exhaustion copy. |
| Medium | The operations query sorted all jobs matching its scope filter before applying LIMIT. | Additive 0005 recency index. Select four candidates for each authorized scope before the final top four. A compound SELECT approach failed at eight scopes on workerd and was replaced by indexed seeks via json_each. |
| Medium | A previously issued inventory poll could still render a late result after the active poll had changed. | Fence list success and failure by controller identity. Two-tab synthetic reader includes delayed data, pause, resume and a lost mutation reply. |

## III. Authorized server projection

The canonical Pages middleware calls guardRhea with the configured origin and branch. The Access plugin verifies the JWT and the guard checks issuer, audience, expiry and subject. The handler takes only the resulting subject, requires the configured owner, validates GET and browser origin, and constructs fresh binding headers. The application does not forward arbitrary incoming identities, D1 bindings, SQL or maintenance methods. Tenant-only deployments keep their own allowlist. Unknown filter names and duplicate parameters are rejected.

## IV. Privacy and revocation

Approval and published pointers bracket local reads. Current forum membership is checked twice per approved scope. The closing D1 reread covers revocation while the external verifier yields. These independent authorities cannot provide a distributed atomic snapshot; membership can change after its last observation. Every continuation starts verification again. The handler and service use private, no-store. DOM, loaded works, origin options and projected operations are cleared on denial and pagehide. A restored page revalidates. User-entered search text is excluded from history updates; an explicitly opened search URL is consumed then scrubbed. The user's already delivered data and original navigation request remain outside recall. Live Access, CDN caching, the host service binding and actual Telegram membership remain unverified.

## V. Cross-scope search

Eight is the maximum configured set of exact physical scopes, including configured scopes the current actor cannot see. Nine fails closed. No automatic truncation. The UI explains that search covers selected authorized scopes. Each request examines up to two windows, returns up to 24 hits, and requires a user action to continue. The independent enumeration compares all ordered keys against hard-coded seed expectations across sparse queries, aliases, ambiguous works, inaccessible sources and empty intermediate pages. A partial exhausted page reports incomplete coverage. Neither autocomplete nor total facets are published.

For dozens or hundreds of scopes, keep windows as a low-write recovery path. A per-scope sorted materialization speeds browsing and grouping but adds incremental writes and requires an atomic pointer swap. A scope-keyed inverted term index supports deterministic token/substring policy and cheap incremental postings at the cost of maintenance and disk space. FTS5 is available in D1 and merits a local comparison using the same oracle, including relevance/prefix versus current substring semantics. Never rank a page using hidden hits or derive global counts from a shared corpus. Prefer versioned per-scope postings with a bounded merge and an expiring search session keyed to approval, physical and annotation revisions. Verify exact membership before each page; discard sessions after revocation or generation change. Deduplicate physical keys only. Rebuild new index generations beside the old one, verify and swap. Budget read and write amplification before rollout. See the [D1 SQL reference](https://developers.cloudflare.com/d1/sql-api/sql-statements/).

## VI. Cursor and snapshot consistency

AES-GCM uses a random IV and server-held key. The authenticated cursor includes position, fixed expiry and a fingerprint of owner, normalized filters, order, scope approvals, availability, published and historical pointers. Tests cover tampering, wrong owner, changed filter, FULL, DELTA, reconciliation, unavailable source, removed approval, retired layer and expiry. A continuation either reads compatible published records or receives restart. A 409 clears old results and moves focus to Restart search when loading more.

## VII. Organized hierarchy

Explicit work, slot and release keys control grouping. Similar strings alone cannot merge physical records. Missing metadata stays browsable. A release spanning A and B retains both. Appending eight pages preserves an expanded work; displayed counts count loaded occurrences. For globally paginated works and seasons, IV must publish explicit stable work, season, slot and release IDs at an immutable annotation generation. Paginate children per parent and compute counts only over current authorized memberships. Absolute episode numbering has an executable handoff contract; its live rendering is pending IV.

## VIII. Telegram link integrity

Only message rows with a physical message ID produce an action. The server constructs the path from the verified scope and actual indexed ID. Metadata cannot supply the URL. The client allows HTTPS t.me private-message paths and rejects credentials, query strings and fragments. A is sorted before B and C. The demo strips links and never navigates to Telegram. A valid observed link does not prove that the remote message still exists.

## IX. Synchronization semantics

Recent means absent from the pinned FULL and present in a published DELTA. A revised base row stays old. A replacing FULL restarts pagination. The UI separates last observed, latest full traversal, incremental synchronization and registry reconciliation. Chain gaps, layer limit, waiting states, paused and inaccessible sources remain distinct. B does not certify A. Reappearance is a new observation against its current FULL. Identity history requiring a different generation stays out of the result.

## X. Operations Center

The existing dialog presents bounded authorized ingestion, registry and stored reader summaries. GET is read-only. Real counters are used if present. The tested lost-reply reader scenario sent exactly one pause and one resume. New index/reader commands are still disabled. Future commands require owner, approved scope, job/run ID, expected version, idempotency key and action. Apply the version fence in the owning backend, return 409 on conflict, query status on an uncertain result. Index pause belongs to ingestion. Incremental sync and FULL belong to the reader. Neither scheduling nor permission changes are implicit.

## XI. Server performance

Local workerd matrix: 500, 5,000, 20,000 and 50,000 base occurrences, with 0, 1, 8, 32 and 64 pinned layers. First, continuation and sparse paths measured rows, queries, elapsed time, synthetic membership calls and Node client heap delta. The heap sample includes GC and the Miniflare client; native Worker heap and live verifier latency were not measured. Zero rows written by every measured projection. With 50,000 rows and 64 layers: first 812 rows/9 statements, continuation 803/8, sparse 1,591/14. Four sparse pages at 1/2/4/8 approved scopes used 6,276/6,337/6,411/6,559 rows and 8/16/32/64 membership calls. Authorization cost grows linearly with the number of scopes and repeats per page. At eight scopes the request read 895, 910 and 910 rows with 4, 400 and 4,000 historical jobs respectively. No history retention or deletion. Consult raw measurement output before comparing hardware.

## XII. Frontend performance

The built Astro site made one initial projection request on each viewport. Four successive disclosures used loaded rows. The browser measured FCP, response duration, decoded script bytes, disclosure interactions and approximate JS heap. A long list loaded 216 occurrences in nine pages and scrolled to the initial expanded work. These are local single-run samples, unsuitable as latency percentiles. Raw metrics accompany the screenshots.

## XIII. UX/UI

Retained the prism surfaces, typography and existing operations dialog. Visual inspection of the narrow expanded view showed separate work, season, episode, release and occurrence rows. Search coverage is visible before the form. The alphabet wraps and the layout keeps the archive action and disclosure separate. The legacy shell retains its existing language.

## XIV. Accessibility

Keyboard disclosure, expanded state, reduced motion, dialog entry/return, restart focus and 200% CSS zoom were exercised in Chromium. Scoped axe at 390 and 1440 passed. Visual inspection covered the narrow hierarchy. Screen-reader/assistive-technology speech and a physical-device keyboard session were NOT RUN. Full WCAG 2.2 AA acceptance remains PARTIAL.

## XV. Responsive design

320, 360, 390, 430, 768 and 1440 CSS pixels passed overflow checks before and after expanding the hierarchy. All six widths have real screenshots. Tests inspect rendered geometry, not only stylesheets.

## XVI. Screenshots

The evidence archive contains six expanded layouts and five additional captures covering search/ambiguity, synchronization, Operations Center, empty and unavailable. All are actual Chromium captures of the synthetic loopback host.

## XVII. Private mirror and host integration

Private reference 9d70eef, current stamp ceb04fa. The staging mirror checks file hashes against the canonical Git tree and runs the Private verifier. Host-owned host.mjs and host-site.ts are verified separately. Private calls /api/relay behind guardRelay; the canonical app calls /api/rhea behind guardRhea. Do not copy the canonical route directly or enable the host flag before the Private handler and verifier exist. No full deployed Private or remote Access test.

## XVIII. Compatibility and rollback

Integrate #179 first after its independent gates. Prepare approved backups and a layer-aware reader, then index migration 0004 and additive 0005, compatible index and read service, Private adapter, isolated mirror verification, and finally a separately authorized gate. On trouble disable the host capability and keep the last layer-aware reader/index for recovery. Retain the recency index and published layers; a pre-0004 reader cannot recover them. Stop future scheduling independently. No migration ran remotely.

## XIX. Test results

PASS: web, MTProto, local Miniflare, scope and global pagination, independent oracle, revocation, retained layers, cursor, command race fixture, browser, six widths, mobile smoke, component axe, Astro and executable IV contract. Browser history restoration used synthetic page transition events; live Telegram round-trip was NOT RUN. Remote integration remains BLOCKED by III-E. Run npm test in apps/web and telegram-mtproto. Run collection-bench.mjs and miniflare-check.mjs with MINIFLARE_DIR, npm run build, the loopback collection-demo.mjs and collection-browser.py, then tests/rhea-mobile-smoke.py. Host verification procedures are in apps/web/MIRROR.md.

## XX. Repository and CI

Existing draft #180, based on the audited #179 commit. Intake main e796e81. Both draft PRs were open and their intake CI runs 47682956380 and 47686396955 were successful. The PR checks identify the audited final revision. No merge or deployment.

## XXI. Implementation readiness

READY WITH CONDITIONS for isolated work. Bounded search and progressive groups are explicit. Complete indexed global search, current real semantic annotations and versioned new commands still require independent implementation and validation.

## XXII. Production readiness

NOT READY. III-E remote acceptance, real host authorization, membership freshness, compatible readers and index, deployment rollback and remote cost validation remain open.

## XXIII. Foundation IV specification

[Opus handoff](foundation-iv-annotation-contract.md) and executable reference predicates define field assertions, evidence, confidence, published generation, review/conflict semantics and evaluation. These are contract tests, not a deployed recognizer.

## XXIV. Owner decision

No owner action is required for isolated development. Merge, remote schema changes, Private rollout, pilot activation and real collection access remain separate future decisions.
