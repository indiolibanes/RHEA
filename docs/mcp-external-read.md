# External Drive read pilot (draft)

This is an opt-in server-side pilot, not an activated connector. Existing workspace grants and Google sessions retain their existing scope. Private's short-lived full Drive browser session is not reused.

## Separate approval and credentials

On the MCP Worker only, keep RHEA_MCP_EXTERNAL_READ disabled until staging is qualified. A protected administrator records explicit owner approval in the secret RHEA_MCP_EXTERNAL_READ_GRANTS, a JSON array with at most 50 entries. Each entry binds grantId, actor (Access subject), client, account (Google permissionId), resource (exact gateway /mcp URL), scope (exact effective MCP scope), expires (Unix seconds, at most 24 hours ahead), fullDrive (boolean), and collections (array of explicitly approved collection keys). A separate entry is required for each grant; do not infer approval from an existing read or organize grant. Remove the entry or revoke the underlying grant to stop new access. In-flight work may finish. No database migration is introduced. This manual staging approval is not a new interactive consent UI.

For full Drive metadata listing/search, provision an independent Google OAuth client and obtain explicit offline consent for only https://www.googleapis.com/auth/drive.readonly. Store RHEA_MCP_DRIVE_READ_CREDENTIALS as a Worker secret: JSON array of records with actor, account, clientId, clientSecret, refreshToken. Never place actual values in source, chat, logs, or public variables. The token response must explicitly attest the exact read-only scope, and Drive about.user.permissionId must match the underlying grant account before any listing. A missing scope fails closed. Real Google refresh response compatibility requires staging verification. No OAuth enrollment UI is implemented by this draft.

For catalog metadata, provision the dedicated read service account and owner/collection settings documented in drive-explorer.md on the Worker separately from Pages. A collection configured rw in the web catalog remains read-only through these tools. Do not copy the write service account to the Worker; for this pilot configure its catalog collections in read mode. The catalog service checks actual ancestry and nested collection boundaries.

The existing browser activation on Private separately requires RHEA_FULL_DRIVE=true, RHEA_FULL_DRIVE_OWNER_SUB, RHEA_FULL_DRIVE_CLIENT_ID, RHEA_FULL_DRIVE_CLIENT_SECRET and a valid cookie key. Register https://private.horologiarius.com/api/relay/mobile-drive-callback. The browser catalog uses its own RHEA_IMAGE_CATALOG_* settings. Neither activates the MCP pilot.

## Staging qualification

Use an isolated gateway, test account, synthetic folders and separate test grants. Run node --test apps/web/tests/rhea-mcp-external-read.test.mjs from the root; then the full web suite on Node 24. Verify tool discovery for existing, explicit, expired, revoked and wrong-account grants, catalog collection boundary, exact read-only token response, pagination, and absence of any external write tool. Confirm the live client's tool allowlist supports the additional names. Never change real files in these tests. This pilot exposes metadata only, not image pixels or full file content. No rollout until review.
