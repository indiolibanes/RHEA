-- RHEA collection index (Foundation III-C): writer fencing, approved scopes, ingestion jobs and the daily write
-- budget. Applies after 0001 and 0002; changes nothing they created except adding `scope.lease_epoch`.

-- The lease epoch grows each time another writer takes a scope. Every importer mutation is fenced by it.
ALTER TABLE scope ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;

-- Fence target: a statement inserts a 0 here only when the writer no longer holds its lease, which fails the
-- named CHECK and rolls back the whole batch. It never holds rows.
CREATE TABLE lease_fence (
  ok INTEGER NOT NULL CONSTRAINT lease_lost CHECK (ok = 1)
) STRICT;

-- Scopes the owner approved for ingestion. Nothing else is imported; revocation stops further work.
CREATE TABLE approved_scope (
  scope_key TEXT PRIMARY KEY,
  priority INTEGER NOT NULL DEFAULT 0,
  approved_at INTEGER NOT NULL,
  approved_by TEXT NOT NULL,
  revoked_at INTEGER,
  note TEXT
) STRICT;

-- One job per scope and evidence watermark. State names follow the Operations Center contract.
CREATE TABLE ingestion_job (
  job_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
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
  UNIQUE (scope_key, evidence_run, generation, head)
) STRICT;
CREATE INDEX ingestion_job_due ON ingestion_job (state, next_run_at, priority);

-- Daily write budget, by UTC day (D1's daily limits reset at 00:00 UTC). `estimated` counts what the
-- application budgeted before each unit; `reported` sums rows_written from D1 result metadata when available.
CREATE TABLE budget_day (
  day TEXT PRIMARY KEY,
  limit_rows INTEGER NOT NULL,
  estimated INTEGER NOT NULL DEFAULT 0,
  reported INTEGER NOT NULL DEFAULT 0,
  rows_read INTEGER NOT NULL DEFAULT 0,
  queries INTEGER NOT NULL DEFAULT 0,
  exhausted_at INTEGER,
  updated_at INTEGER NOT NULL
) STRICT;

-- Reconciliation walks a scope's live items by ID; registry rows are rewritten only when they change. The
-- (scope_key, last_run) indexes of 0001 are no longer used and would cost a write per change: replaced.
DROP INDEX occurrence_scope;
DROP INDEX directory_topic_scope;
CREATE INDEX occurrence_scope_live ON occurrence (scope_key, removed_run, message_id);
CREATE INDEX directory_topic_scope_live ON directory_topic (scope_key, removed_run, topic_id);

-- One operator-approved invocation, consumed before contact with the reader.
CREATE TABLE pilot_permit (
  permit_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL REFERENCES approved_scope(scope_key),
  operator TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  outcome TEXT
) STRICT;
