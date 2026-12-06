-- Foundation III-F: incremental evidence (deltas) as immutable layers over a scope's published run.
--
-- A published view is (published_run, published_seq): the run's snapshot plus its published layers with
-- seq <= published_seq, the newest version of an item winning. A layer is staged invisibly and published by one
-- compare-and-swap of published_seq; a newer full run resets the view to (new run, 0) and its layers stop being
-- read. Layers never remove an item: absence in a delta says nothing.

ALTER TABLE scope ADD COLUMN published_seq INTEGER NOT NULL DEFAULT 0 CHECK (published_seq >= 0);
-- The last layer brought into the permanent registry (occurrence, item_history), in order, after the run's own
-- reconciliation (history_run = published_run).
ALTER TABLE scope ADD COLUMN history_seq INTEGER NOT NULL DEFAULT 0 CHECK (history_seq >= 0);
ALTER TABLE scope ADD COLUMN synced_at INTEGER;
ALTER TABLE scope ADD COLUMN delta_gap INTEGER NOT NULL DEFAULT 0 CHECK (delta_gap IN (0,1));

CREATE TABLE delta_layer (
  delta_id TEXT PRIMARY KEY,
  run_key TEXT NOT NULL REFERENCES import_run (run_key),
  seq INTEGER NOT NULL CHECK (seq > 0),
  prev_delta TEXT,
  range_after INTEGER NOT NULL CHECK (range_after >= 0),
  range_through INTEGER NOT NULL CHECK (range_through >= range_after),
  completed_at INTEGER NOT NULL,
  expected_pages INTEGER NOT NULL CHECK (expected_pages >= 0),
  expected_count INTEGER NOT NULL CHECK (expected_count >= 0),
  expected_added INTEGER NOT NULL CHECK (expected_added BETWEEN 0 AND expected_count),
  pages_staged INTEGER NOT NULL DEFAULT 0,
  rows_staged INTEGER NOT NULL DEFAULT 0,
  -- Items the layer added to the view (not in the run's snapshot nor an earlier layer), fixed at publication.
  added INTEGER,
  status TEXT NOT NULL CHECK (status IN ('staging', 'published', 'stale', 'failed')),
  started_at INTEGER NOT NULL,
  published_at INTEGER,
  reconcile_cursor INTEGER NOT NULL DEFAULT 0,
  reconciled_at INTEGER,
  UNIQUE (delta_id, run_key, seq)
) STRICT;
-- At most one published layer per position of a run.
CREATE UNIQUE INDEX delta_layer_position ON delta_layer (run_key, seq) WHERE status = 'published';

CREATE TABLE delta_page (
  delta_id TEXT NOT NULL REFERENCES delta_layer (delta_id),
  page INTEGER NOT NULL CHECK (page >= 0),
  rows INTEGER NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY (delta_id, page)
) STRICT, WITHOUT ROWID;

CREATE TABLE delta_item (
  delta_id TEXT NOT NULL REFERENCES delta_layer (delta_id),
  -- The run the layer extends (denormalized from delta_layer) so a page can seek one run's items in order.
  run_key TEXT NOT NULL,
  layer_seq INTEGER NOT NULL CHECK (layer_seq > 0),
  item_id INTEGER NOT NULL CHECK (item_id > 0),
  page INTEGER NOT NULL,
  kind TEXT,
  filename TEXT,
  size_bytes INTEGER,
  album_id TEXT,
  reply_to_id INTEGER,
  PRIMARY KEY (delta_id, item_id),
  FOREIGN KEY (delta_id, run_key, layer_seq) REFERENCES delta_layer(delta_id, run_key, seq)
) STRICT, WITHOUT ROWID;
-- Lets a view page seek one run's layer items in item order (reads bounded by the page) instead of walking
-- every layer and sorting.
CREATE INDEX delta_item_order ON delta_item (run_key, item_id, layer_seq DESC, delta_id);

CREATE TABLE ingestion_job_v2 (
  job_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  -- 'full': a completed traversal (snapshot, publication, reconciliation with tombstones).
  -- 'delta': one completed delta of the published run (layer, publication, upsert-only reconciliation).
  kind TEXT NOT NULL DEFAULT 'full' CHECK (kind IN ('full', 'delta')),
  delta_id TEXT NOT NULL DEFAULT '' CHECK ((kind = 'full') = (delta_id = '')),
  operation_id TEXT NOT NULL,
  evidence_run TEXT NOT NULL,
  generation INTEGER NOT NULL,
  head TEXT NOT NULL,
  pages INTEGER NOT NULL,
  count INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'waiting_evidence', 'waiting_quota', 'waiting_connector',
    'paused', 'interrupted', 'reconciling', 'completed', 'cancelled', 'failed')),
  priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  next_run_at INTEGER NOT NULL,
  rows_written INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  result TEXT,
  runner TEXT,
  runner_until INTEGER,
  UNIQUE (scope_key, evidence_run, generation, head, kind, delta_id)
) STRICT;
INSERT INTO ingestion_job_v2 (job_id, scope_key, operation_id, evidence_run, generation, head, pages, count, state, priority, attempts,
  version, created_at, updated_at, next_run_at, rows_written, reason, result, runner, runner_until)
  SELECT job_id, scope_key, operation_id, evidence_run, generation, head, pages, count, state, priority, attempts,
  version, created_at, updated_at, next_run_at, rows_written, reason, result, runner, runner_until FROM ingestion_job;
DROP TABLE ingestion_job;
ALTER TABLE ingestion_job_v2 RENAME TO ingestion_job;
CREATE INDEX ingestion_job_due ON ingestion_job (state, next_run_at, priority);
CREATE INDEX ingestion_job_scope ON ingestion_job (scope_key, state);

-- Owner pause of a whole scope (Operations Center): no job of a paused scope is claimed.
ALTER TABLE approved_scope ADD COLUMN paused_at INTEGER;
