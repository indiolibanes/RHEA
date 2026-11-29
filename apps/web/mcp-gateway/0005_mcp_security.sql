ALTER TABLE oauth_requests ADD COLUMN resource TEXT;
ALTER TABLE oauth_requests ADD COLUMN intent TEXT;
ALTER TABLE oauth_requests ADD COLUMN created_ms INTEGER;
ALTER TABLE oauth_grants ADD COLUMN label TEXT;
ALTER TABLE oauth_grants ADD COLUMN last_activity INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS rhea_request_intent ON oauth_requests(intent);
CREATE INDEX IF NOT EXISTS rhea_drive_active_account ON rhea_drive_links(account) WHERE sealed IS NOT NULL;
CREATE INDEX IF NOT EXISTS rhea_audit_actor_created ON rhea_audit(actor, created);

CREATE TABLE IF NOT EXISTS rhea_mcp_intents (
  actor TEXT PRIMARY KEY, client TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
  created INTEGER NOT NULL, expires INTEGER NOT NULL, label TEXT
);
CREATE TABLE IF NOT EXISTS rhea_mcp_invites (
  hash TEXT PRIMARY KEY, actor TEXT NOT NULL, client TEXT NOT NULL,
  expires INTEGER NOT NULL, used INTEGER, revoked INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS rhea_active_invite ON rhea_mcp_invites(actor, client)
  WHERE used IS NOT NULL AND revoked IS NULL;
