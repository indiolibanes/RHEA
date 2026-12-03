-- Owner-facing full Drive credentials. The MCP gateway never queries this table.
CREATE TABLE IF NOT EXISTS rhea_full_drive_links (
  actor TEXT PRIMARY KEY,
  account TEXT,
  link_id TEXT,
  sealed TEXT,
  access_expires INTEGER,
  renew_lock TEXT,
  renew_until INTEGER,
  updated INTEGER NOT NULL
);
