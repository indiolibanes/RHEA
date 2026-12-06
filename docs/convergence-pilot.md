# Foundation III-D audit and controlled pilot

## Release decision

Draft branch only. Conditional readiness for an isolated synthetic rehearsal. Hold primary archive data until the account owner accepts the synthetic recovery, origin authentication and operator RPC results. Full archive, periodic discovery, automatic Cron, identity editing and public read surfaces are outside this release.

## Independent findings and evidence

The III-C baseline was 4e172cd. In barrier tests a delayed page staged after local revocation, page zero could publish a different generation under the older job, and concurrent ticks took a 4,500-row allowance to 4,513. Reader writer fencing alone did not protect job completion: the old invocation reloaded the job and updated its successor. A crash after a committed page could skip its charge. A resumable candidate could lose snapshot rows while retaining its cursor. Authentication failures shared the legitimate request allowance. A reader restart forgot nonces. All were addressed in this branch.

Content mutations now guard the claim version, runner, expiration, UTC day, current scope approval and writer epoch in the D1 batch. Discovery rechecks local approval. The gateway owner tag binds the configured Worker owner to the reader owner. Reconciliation rechecks live forum access. A published run with unfinished history blocks discovery of a replacement. Cancelling after publication pauses reconciliation and preserves the pointer. Scope availability, page digests and tombstones remain generation-specific. External Telegram revocation can occur between an access response and a D1 commit. D1 revocation can race a read already in flight. Revalidate each page, hide the result on failure and require a new permit after changing authorization.

Production also checks the database's UTC date inside each admission and content transaction. A Worker clock on a different UTC day cannot authorize an import. Reconciliation reserves six rows per candidate plus overhead, including changes to index entries. Reservations increment a shared UTC ledger before work using a conditional SQL update. A crashed reservation stays spent through midnight. Positive measurement differences are booked; no automatic refund. This is an admission ceiling on estimates, not a provider quota reservation. Metadata reads, control work, control indexes, discovery, permit consumption and other Workers also cost rows. First-fill and replay measurements for the importer alone on Miniflare 4.20260730.0: 130 occurrences, 554 writes / 1,491 reads; replay 2 writes / 8 reads. The old batch-only measurement omitted standalone statements. A local workerd RPC call reached the real named entrypoint using a synthetic service binding; another use of the spent permit was denied. Compare whole-job provider analytics with estimates and these narrower measurements separately. Investigate deviations above 20% before expansion.

The D1 read handler requires the configured owner, current reader access and current D1 approval. It specifies private, no-store caching. No HTTP read, history, identity, aggregate, autocomplete, job summary or search route is wired. Raw aggregate and identity helpers are internal, lack per-caller filtering and must not be exposed. Pilot identity/history edits remain disabled. An unknown provider outcome consumes the reservation; inspect its durable cursor and job claim. If D1 refuses even the ledger or waiting-state write, stop issuing permits, keep Cron disabled and use the operator log outside D1. Resume after the next 00:00 UTC for daily limits; storage and per-invocation errors require separate investigation. Restoring D1 cannot restore an account's consumed daily quota.

## Access, origin and secrets

Create a dedicated self-hosted Access application on the reader hostname for the exact path /v1/evidence and its /v1/evidence/* descendants. Review overlapping destinations, exact paths, more-specific applications, Bypass and legacy policies. Service Auth must select only the importer token. Preserve the parent application's existing policy. An authenticated owner browser, bare browser, MCP client, legacy connector, unrelated service, expired token and revoked token must all be denied evidence. An owner may keep using established owner-only surfaces; a legacy connector may keep its existing authorized routes. Only the dedicated importer with live scope approval should read evidence. Rehearse this matrix using synthetic data before authorizing any real scope.

Keep the Railway reader private, without a public TCP proxy or generated/custom domain. Internal network callers still need the Access assertion and HMAC. On evidence routes the production constructor requires a fixed team issuer, application AUD and exact signed service common_name. Verify this claim using the team's actual service identity. The origin verifies RS256, issuer, audience, expiry and service identity with the team's keys. Only accept HTTPS through the existing tunnel. Do not widen its ingress. The legacy connector is unchanged.

Use a secret manager to generate 32 random bytes encoded as 43 unpadded base64url characters. Install the dedicated value in RHEA_EVIDENCE_GATEWAY_KEY on the reader and importer only. Reader settings: RHEA_EVIDENCE_ACCESS_ISSUER, RHEA_EVIDENCE_ACCESS_AUD, RHEA_EVIDENCE_ACCESS_COMMON_NAME and RHEA_EVIDENCE_SCOPES. Worker settings: RHEA_CONVERGENCE_OWNER (same subject as the reader), fixed RHEA_EVIDENCE_GATEWAY_ORIGIN, and secrets RHEA_EVIDENCE_ACCESS_CLIENT_ID and RHEA_EVIDENCE_ACCESS_CLIENT_SECRET. Never reuse the connector key. Keep all assertions, digital signatures, permit IDs, data and credentials out of shell history, CI and shared logs. Configure expiry alerts and a named token owner. For planned rotation pause permits, wait for claims to finish, replace both endpoints, validate synthetic access, then revoke the old token. During compromise revoke the token and local approval immediately, disable the pilot, replace secrets and reauthorize explicitly. After misconfiguration leave it closed until both endpoints verify.

HMAC covers GET, serialized pathname plus query, timestamp and nonce using newline separators. Nonce, timestamp and MAC have restricted alphabets; query order/escaped bytes are signed as received, duplicate keys fail schema validation. Key length validation cannot prove randomness. A 24-byte random client nonce is bounded by 10,000 remembered values. The reader accepts only signed timestamps later than boot time plus one skew window, so timestamps accepted by the previous process cannot be reused after an ordinary single-instance restart. Configure a single replica with synchronized time; multiple concurrent replicas or significant backward clock jumps require a different replay mechanism. A captured signed request discloses at most that request's authorized evidence and can consume reader quota if replay protection fails; TLS, restricted logs and the separate Access assertion limit capture. Invalid requests no longer consume the authenticated request budget. A single importer shares the authenticated limit, and concurrent live membership checks for the same origin share an in-flight request only.

## Resume the existing III-E.2 pilot

Use the existing `rhea-collection-index-pilot` database, UUID
`5f610812-b57f-498e-87c9-67e36edf0477`. Confirm migrations 0001–0003 and review the existing evidence
before enabling `rhea-convergence-importer-pilot`. Retain its private subdomain flags, zero routes, zero Cron
triggers and disabled schedule. Leave ingestion disabled while verifying isolation and configuring Access.
Set `RHEA_CONVERGENCE_PILOT=enabled` only for an authorized window with a working synthetic gateway and
authenticated operator. Keep the daily limit and reserve at 5,000 and 2,000 rows.

The original synthetic scope is revoked and its permits are closed. Recover the original verified II-E source
state if available. Verify operation ID, scope, run ID, generation, head, completion time, counts, and original
page digest before issuing any new permit for that run. Creating a fresh II-E traversal generates a new
watermark. For a fresh run choose a distinct synthetic topic in the same database and keep the old staged job.
Keep all states at or below 200 occurrences. For an actual reappearance in state B, seed a synthetic occurrence
removed by a prior complete traversal of the new test scope, then reintroduce it in B. The original A→B fixture
alone proves additions, changes and deletions. A partial traversal in C must preserve the last confirmed
published snapshot and produce no additional tombstones.

For Wrangler, verify the operator session with `wrangler whoami` on the authorized workstation. For automation,
inject a short-lived scoped credential through the existing secret manager into the Wrangler process. Limit
Workers authority to the pilot and the authenticated remote binding capability supported by the account.
Cloudflare Access writes need separate pilot application and service-token permissions. A named Cloudflare
Tunnel can point at an isolated loopback Node process in a disposable environment, using a fixed HTTPS hostname
protected by Access before traffic is enabled. Verify TCP 7844 egress and the team plan. Use the real
`originEvidenceConfig` and `evidenceGateway`, limiting changes to synthetic data and the forum dependency.
A Quick Tunnel does not provide the fixed Access hostname. Leave the Railway reader and its private tunnel alone.

Capture the `d1` object returned by each private operator call and tail the Worker during the run to capture
metadata when the response is lost. The counters include D1 control and importer statements from that invocation.
Record issuance, revocation, inspection and analytics separately. Compare `measuredStatements` with
`statements` before interpreting totals. Cloudflare does not return statement metadata for every failure.

The completed export of the original staging checkpoint is a baseline recovery proof. Repeat export and
integrity checks after the published-state drill, store the ciphertext under the owner's backup ACL and keep the
key in the owner's separate key store. Run the destructive restore only with both published checkpoints,
a known undo bookmark and an external log of approvals, revocations, permits and actual usage.

## III-E.3 operator and connectivity preflight

Use a trusted workstation or an already authorized execution host. The Cloudflare control-plane
connection and the Wrangler runtime session are separate. Wrangler 4.171.0 was runnable from Work, but
`whoami` reported no CLI authentication. The connector could inspect the Worker and query D1, but
account token permission-group discovery returned 403 / 9109. Do not broaden the connector's account
permissions just to issue an operator credential.

1. Use a short-lived account-owned token through the workstation's secret manager. Select the account
   and the individual `rhea-convergence-importer-pilot` Worker. Begin with the narrow Worker role offered
   to that operator. The permissions actually required to establish the remote preview proxy depend on the
   account and must be validated by the probe. If the token cannot open the session, record the denied
   permission. Do not add account-wide Workers administration, D1, DNS or Access authority to the
   operator token to make the probe work. Permit issuance already uses a separate D1 authority.
2. Confirm `CLOUDFLARE_ACCOUNT_ID` locally and inject `CLOUDFLARE_API_TOKEN` into only the process
   that runs the command. Keep both credentials and permit material out of argument lists, shared CI and
   shell history. In a dedicated private scratch directory with `operator.json` below:

   ```sh
   npm install --no-audit --no-fund --save-exact wrangler@4.171.0
   ./node_modules/.bin/wrangler whoami
   printf '%s\n' 00000000-0000-4000-8000-000000000000 |
     node "$RHEA_CHECKOUT/apps/web/convergence/worker/operator-tick.mjs"
   ```

   Use the last command **only while the existing Worker is disabled**. The UUID is a probe value and is
   never issued as a permit. An authenticated remote call should reject with `Pilot disabled or invalid
   permit.` from inside `PilotOperator`, before any D1 statement. The probe does not prove an
   authorized import. A remote proxy authentication error means the call did not reach the Worker.
   If the account token does not support all `whoami` profile reads, verify the token against the same
   account's verification endpoint from the workstation and then run the probe. The credential must
   reach the command through the secret manager, with shell tracing disabled:

   ```sh
   node --input-type=module -e '
     const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env
     if (!/^[a-f0-9]{32}$/.test(account ?? "") || !token) process.exit(2)
     const url = "https://api.cloudflare.com/client/v4/accounts/" + account + "/tokens/verify"
     const response = await fetch(url, { headers: { Authorization: "Bearer " + token } })
     const body = await response.json()
     console.log(JSON.stringify({ http: response.status, active: body.result?.status === "active" }))
     if (!response.ok || body.result?.status !== "active") process.exit(1)
   '
   ```

   Expect `{"http":200,"active":true}`. This verifies the token, while the disabled-gate probe verifies
   remote binding access. An OAuth login is not required for an account-owned token.
3. For a fixed synthetic origin, verify `cloudflared --version`, then test
   `nc -vz -w 5 region1.v2.argotunnel.com 7844` and the corresponding `region2` endpoint from that
   workstation. Confirm HTTPS access to the Access team's JWKS endpoint. Use a dedicated named tunnel
   and a disposable loopback Node origin. Configure Service Auth for the exact /v1/evidence root and
   its descendants before routing the hostname. Use separate secrets for Tunnel, Access and HMAC.
   Only the real gateway code with synthetic forum authorization is in scope. The operator transport
   check is independent of the Tunnel check.
4. After the run, remove the token from the process environment and revoke it in the account's API token
   dashboard. Revoke the pilot-only Service Auth token and stop the isolated tunnel connector after the
   final dry close. Preserve the database and evidence. The owner can share redacted status and
   counters, with no credential, permit, bookmark or private URL.

References: [Workers authorization](https://developers.cloudflare.com/workers/authorization/),
[account-owned tokens](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/),
[Wrangler API](https://developers.cloudflare.com/workers/wrangler/api/) and
[Tunnel firewall requirements](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/).

## Published-state recovery release gate

The existing staging export can prove local recovery of the staged page. It cannot qualify a published
catalog. After A/B/C succeeds remotely, capture a first synthetic published snapshot and its required
identity, decision, job, permit and budget dependencies, then produce a known second state. Bind both
logical digests to private Time Travel bookmarks in the custodian's restricted record. Freeze
ingestion and permit issuance from outside the database before restoring. After verification, expire all
restored permits and reconcile restored approvals against current revocations. Keep an external ledger
of actual provider consumption across the restore. Preserve the option to undo the restore until the
operator has verified both checkpoint identities.

Encrypt the final published-state export with authenticated encryption, record its schema and ciphertext
digest, and restore the encrypted copy in a disposable local database. The owner or designated
custodian must identify a private backup destination and a separate key store before durable transfer.
Keep the evidence files and staging intact until custody is verified.

## Operator rehearsal and exact release gates

1. Record the approved commit, deployed reader version, account, operator, DB ID, UTC day, service identity expiry, migration status, queues and rollback versions privately. Stop on unknown active reconstruction. Keep the existing databases untouched. Confirm D1 quotas or plan for Free. The control-plane billing read previously returned 403.
2. Confirm the existing **rhea-collection-index-pilot** UUID and migration history. Use a private working copy of worker/wrangler.toml.example beside entry.mjs with that ID, binding RHEA_COLLECTION_INDEX_DB, workers_dev=false, preview_urls=false and no routes or triggers. Use Worker name **rhea-convergence-importer-pilot**. Inspect the existing table, index and foreign-key definitions. Apply only migrations the history shows are missing. Never run the destructive parts of the Miniflare verification script on a remote DB.
3. First use synthetic evidence and an isolated test source. Confirm the Access matrix and remote D1 binding with synthetic scope only. Keep RHEA_CONVERGENCE_SCHEDULE=disabled and set RHEA_CONVERGENCE_PILOT=enabled only on the isolated Worker. Use RHEA_CONVERGENCE_DAILY_ROWS=5000 for the first rehearsal, including the fixed 2000-row margin. Public fetch always answers 404. The operator's sole caller binding targets the named PilotOperator entrypoint. A fresh permit admits one tick; a lost RPC response cannot consume a second permit automatically.
4. For each unit, authenticate the named account operator using Wrangler and inspect `wrangler whoami`. Approve only a complete primary publications traversal, at most 200 occurrences, known count and confirmed owner access. Record operation ID and all three watermark fields. In a restricted operator session bind values into the following SQL. Use the authenticated owner's configured subject for operator. The grant and the single-use permit are separate. Supply an externally generated opaque UUID and a short expiry (five minutes). Do not put private values in version control.

```sql
INSERT INTO approved_scope(scope_key, approved_at, approved_by)
VALUES (?, ?, ?);
INSERT INTO pilot_permit(permit_id, scope_key, operator, operation_id, run_key, expires_at)
VALUES (?, ?, ?, ?, ?, ?);
```

The run key is the scope key, evidence run ID, generation and head (empty for null) joined with vertical bars. Insert the approval once. A revoked approval requires owner review before reactivation. Issue one fresh permit per subsequent unit. Cancel an unused permit by expiring it. Revoke the scope to stop further data mutations; preserve the audit records.

5. On the authorized workstation, use a scratch package with Wrangler installed. Create operator.json with the following configuration. Use the private permit file on stdin, never an argument. This local operator client has one service binding and no index binding, gateway keys or public handler.

```json
{"name":"rhea-pilot-operator","compatibility_date":"2026-08-01","workers_dev":false,"services":[{"binding":"PILOT","service":"rhea-convergence-importer-pilot","entrypoint":"PilotOperator","remote":true}]}
```

```sh
node /path/to/apps/web/convergence/worker/operator-tick.mjs < private-permit-file
```

Inspect pilot_permit, ingestion_job, import_run and budget_day after each invocation. Claimed without a final outcome means unknown: check the durable page count, snapshot pointer and claim expiry before authorizing the next unit. Keep the caller off the public network. Verify the workstation-to-Worker RPC with synthetic data before approving an archive scope.

6. Compare physical keys, names, sizes, counts and page digests against the single pinned source. Require exact set equality and unique physical keys. Stop between two pages, resume, interrupt before and after publication and during reconciliation, confirm earlier visible snapshot until pointer swap, test denial after revocation, and confirm replay does not duplicate history. Record remote D1 reads/writes, wall time, remaining local budget and provider usage privately. An already published watermark may cause discovery to skip the import entirely. Test importer replay separately.
7. **Time Travel uses synthetic data only.** Before introducing real data, populate a synthetic snapshot, identities, human decision, history, pending job and budget. Record ordered logical digests and `wrangler d1 time-travel info rhea-collection-index-pilot` bookmark. Publish a second state. Freeze RPC, invalidate outstanding external permits and disable all scheduling. Restore only this synthetic database using `wrangler d1 time-travel restore rhea-collection-index-pilot --bookmark=<saved-bookmark>`. Confirm the DB identity before acknowledging. Save the undo bookmark, verify digests, history, identity links, journal, watermark and foreign keys. Expire **all restored permits**, re-evaluate all restored approvals against current revocations, recover claims and re-read live access. A restored ledger may understate today's provider usage; freeze until next UTC day if uncertain.
8. Before risky changes create a consistent encrypted, access-restricted export containing the entire relational closure (work, edition, release, topic identities, links, identity and item histories, scope/run registry, decisions and recovery state). Store version, schema, checksum, key custody and retention separately. Restore in isolation and verify integrity; use file and destination ACLs. A rebuild from the current Telegram evidence can reconstruct present physical observations only. Hold pruning throughout the pilot. Afterwards retain published and candidate runs, pinned reader horizon, unresolved jobs and all unreconciled or resumable history. Set the retention window from measured growth and recovery needs.
9. **Rollback**: stop issuing permits and disable the pilot flag. Remove any Cron trigger separately if one was subsequently authorized. Revoke local approval and reader scope, revoke Service Auth token, rotate HMAC, and restore the earlier Worker/reader release only with deployment authorization and a free reader. A DB restore needs its own approval and verified target. Preserve the DB and evidence. Resume jobs only after checking live access, watermark, actual billed usage and current operator approvals. Keep all restored permits invalid. No database deletion is part of rollback.
10. **Promotion** requires a separate owner decision after successful remote synthetic authentication, private RPC, quota measurement and restore. Then authorize exactly one real primary topic with known watermark. Full library, backup, optional group, automatic scheduling and incremental Telegram discovery remain separate decisions.

## Sources

- [Application path precedence](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)
- [Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
- [Origin JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- [Workers RPC](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/)
- [D1 pricing and UTC](https://developers.cloudflare.com/d1/platform/pricing/)
- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
