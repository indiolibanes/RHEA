-- RHEA collection index (Foundation III): scopes, published watermarks, physical occurrences, import runs and
-- staged snapshots. Proposed for database `rhea-collection-index` (binding RHEA_COLLECTION_INDEX_DB). Not applied
-- anywhere: provisioning and migration in production are an owner decision.
--
-- Visibility: a scope shows exactly the snapshot rows of its published run (`scope.published_run`). An import
-- stages a complete snapshot under its own run key, invisible to readers, and publishes it by replacing that
-- pointer in one compare-and-swap statement. The registry tables (`occurrence`, `directory_topic`) keep the
-- permanent history: first and last observation, removal (tombstone) and reappearance.
-- D1 enforces foreign keys by default; the local emulator turns them on.


-- One row per scope. `scope_key` is never null: 'directory:<origin>:<channel>' for topic discovery,
-- 'publications:<origin>:<channel>:<topic>' for the publications of one topic.
CREATE TABLE scope (
  scope_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('directory', 'publications')),
  origin TEXT NOT NULL CHECK (origin IN ('primary', 'backup', 'optional')),
  channel_id TEXT NOT NULL CHECK (length(channel_id) BETWEEN 1 AND 32),
  topic_id INTEGER CHECK ((kind = 'directory' AND topic_id IS NULL) OR (kind = 'publications' AND topic_id > 0)),
  published_run TEXT REFERENCES import_run (run_key),
  history_run TEXT REFERENCES import_run (run_key),
  available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1)),
  access_checked_at INTEGER,
  writer TEXT,
  writer_until INTEGER,
  CHECK (scope_key = kind || ':' || origin || ':' || channel_id || coalesce(':' || topic_id, ''))
) STRICT;

-- One row per evidence watermark taken by an importer. `run_key` = '<scope_key>|<runId>|<generation>|<head>'.
CREATE TABLE import_run (
  run_key TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL REFERENCES scope (scope_key),
  evidence_run TEXT NOT NULL,
  generation INTEGER NOT NULL,
  head TEXT NOT NULL,
  completed_at INTEGER NOT NULL,
  coverage TEXT NOT NULL CHECK (coverage IN ('verified', 'empty')),
  expected_pages INTEGER NOT NULL CHECK (expected_pages >= 0),
  expected_count INTEGER NOT NULL CHECK (expected_count >= 0),
  -- The run that was published when this one started: publication succeeds only if it still is.
  base_run TEXT,
  status TEXT NOT NULL CHECK (status IN ('staging', 'verified', 'published', 'stale', 'denied', 'failed', 'superseded')),
  pages_staged INTEGER NOT NULL DEFAULT 0,
  rows_staged INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  -- Registry reconciliation after publication, resumable: 'upsert' (by item ID) then 'tombstone', then 'done'.
  reconcile_phase TEXT CHECK (reconcile_phase IS NULL OR reconcile_phase IN ('upsert', 'tombstone', 'done')),
  reconcile_cursor INTEGER NOT NULL DEFAULT 0,
  reconciled_at INTEGER
) STRICT;
CREATE INDEX import_run_scope ON import_run (scope_key, status);

-- Pages received for a run: the durable cursor of a resumable import and the guard against a page replayed with
-- different content.
CREATE TABLE staged_page (
  run_key TEXT NOT NULL REFERENCES import_run (run_key),
  page INTEGER NOT NULL CHECK (page >= 0),
  rows INTEGER NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY (run_key, page)
) STRICT, WITHOUT ROWID;

-- Snapshot rows of a run. Visible only while their run is the scope's published run.
-- item_id: the topic ID (directory) or the message ID (publications).
CREATE TABLE snapshot_item (
  run_key TEXT NOT NULL REFERENCES import_run (run_key),
  item_id INTEGER NOT NULL CHECK (item_id > 0),
  page INTEGER NOT NULL,
  title TEXT,
  kind TEXT,
  filename TEXT,
  size_bytes INTEGER,
  album_id TEXT,
  reply_to_id INTEGER,
  PRIMARY KEY (run_key, item_id)
) STRICT, WITHOUT ROWID;

-- Permanent registry of physical publications: (origin, channel_id, topic_id, message_id). Only identical
-- physical keys are the same occurrence.
CREATE TABLE occurrence (
  origin TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  topic_id INTEGER NOT NULL CHECK (topic_id > 0),
  message_id INTEGER NOT NULL CHECK (message_id > 0),
  scope_key TEXT NOT NULL REFERENCES scope (scope_key),
  kind TEXT,
  filename TEXT,
  size_bytes INTEGER,
  album_id TEXT,
  reply_to_id INTEGER,
  first_run TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_run TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL,
  removed_run TEXT,
  removed_at INTEGER,
  PRIMARY KEY (origin, channel_id, topic_id, message_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX occurrence_scope ON occurrence (scope_key, last_run);

-- Permanent registry of topics found by directory traversals. Titles change; the topic ID is the identity.
CREATE TABLE directory_topic (
  origin TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  topic_id INTEGER NOT NULL CHECK (topic_id > 0),
  scope_key TEXT NOT NULL REFERENCES scope (scope_key),
  title TEXT,
  first_run TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_run TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL,
  removed_run TEXT,
  removed_at INTEGER,
  PRIMARY KEY (origin, channel_id, topic_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX directory_topic_scope ON directory_topic (scope_key, last_run);

-- What changed, and when it was observed: appeared, removed (absent from a complete traversal of its scope),
-- reappeared, retitled.
CREATE TABLE item_history (
  scope_key TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  run_key TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('appeared', 'removed', 'reappeared', 'retitled')),
  observed_at INTEGER NOT NULL,
  detail TEXT,
  PRIMARY KEY (scope_key, item_id, run_key, event)
) STRICT, WITHOUT ROWID;

-- Outcomes of import attempts, without names, cursors or credentials.
CREATE TABLE import_event (
  id INTEGER PRIMARY KEY,
  scope_key TEXT NOT NULL,
  run_key TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('started', 'resumed', 'replayed', 'stale', 'denied', 'failed',
    'superseded', 'competing', 'published', 'reconciled', 'unavailable', 'available')),
  at INTEGER NOT NULL,
  detail TEXT
) STRICT;
CREATE INDEX import_event_scope ON import_event (scope_key, at);
