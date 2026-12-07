-- Foundation IV-A: semantic recognition, candidates, immutable assertions and human decisions.
--
-- Additive only. Physical evidence (occurrence, snapshot_item, delta_item) is never modified here: everything below
-- refers to an occurrence by its physical key (scope_key, message_id) and to the exact observation it read by an
-- evidence digest (SHA-256 of origin, channel, topic, message, kind, filename, size and album). Annotations and
-- decisions are immutable rows; only the per-field head moves, by compare-and-swap.

-- Reference titles (aliases) for candidate generation, each bound to the source scope that vouches for it. A
-- work key ('work:...') is an explicit logical identity, never derived from a title.
CREATE TABLE recognition_work (
  work_key TEXT NOT NULL,
  source_scope TEXT NOT NULL,
  category TEXT CHECK (category IS NULL OR category IN ('series', 'movie', 'ova', 'special', 'unclassified')),
  year INTEGER CHECK (year IS NULL OR year BETWEEN 1900 AND 2100),
  seasons INTEGER CHECK (seasons IS NULL OR seasons BETWEEN 0 AND 99),
  provenance TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  retired_at INTEGER,
  PRIMARY KEY (work_key, source_scope)
) STRICT, WITHOUT ROWID;

CREATE TABLE recognition_alias (
  alias_id TEXT PRIMARY KEY,
  work_key TEXT NOT NULL,
  source_scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('original', 'romanized', 'english', 'localized', 'alias', 'abbreviation', 'alternate', 'variant')),
  text TEXT NOT NULL,
  folded TEXT NOT NULL,
  rules_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  retired_at INTEGER,
  FOREIGN KEY (work_key, source_scope) REFERENCES recognition_work (work_key, source_scope)
) STRICT;
CREATE INDEX recognition_alias_source ON recognition_alias (source_scope, retired_at);
CREATE INDEX recognition_alias_folded ON recognition_alias (folded);

-- One recognition execution over one published generation of one scope.
CREATE TABLE recognition_run (
  recognition_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  run_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  recognizer TEXT NOT NULL,
  rules TEXT NOT NULL,
  contract INTEGER NOT NULL,
  config_digest TEXT NOT NULL,
  alias_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'interrupted', 'denied')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  examined INTEGER NOT NULL DEFAULT 0,
  recognized INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  cursor INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX recognition_run_scope ON recognition_run (scope_key, started_at);

-- What was last recognized for an occurrence, to recognize incrementally: an occurrence is processed again only
-- when its evidence, the recognizer/rules or the aliases its title can reach have changed.
CREATE TABLE recognition_input (
  scope_key TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  evidence_digest TEXT NOT NULL,
  recognizer TEXT NOT NULL,
  rules TEXT NOT NULL,
  alias_digest TEXT NOT NULL,
  title_key TEXT,
  recognition_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('resolved', 'ambiguous', 'weak', 'none', 'refused', 'invalid')),
  reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, message_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX recognition_input_title ON recognition_input (scope_key, title_key);

-- Ranked alternatives considered for an occurrence (top few), with their signals. Keyed by content: the same
-- candidate with the same score for the same evidence is one row however many recognitions produce it; a changed
-- score (an alias change) is a new row, the earlier one stays as history. recognition_id is the first producer.
CREATE TABLE recognition_candidate (
  recognition_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  evidence_digest TEXT NOT NULL,
  rank INTEGER NOT NULL,
  candidate TEXT NOT NULL,
  work_key TEXT NOT NULL,
  alias_id TEXT NOT NULL,
  score REAL NOT NULL CHECK (score BETWEEN 0 AND 1),
  signals TEXT NOT NULL,
  PRIMARY KEY (scope_key, message_id, evidence_digest, work_key, score)
) STRICT, WITHOUT ROWID;

-- Declared audiovisual attributes (resolution, codec, language, ranges, fractional episodes, ...): what a name
-- states, never a verified property of the content. Kept apart from the identity fields of the contract. One row
-- per occurrence, evidence and rules version: `attributes` is a JSON list of {attribute, value, rule, start, end}.
-- An unknown attribute is absent from the list; a name that declares nothing has no row.
CREATE TABLE occurrence_attribute (
  scope_key TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  evidence_digest TEXT NOT NULL,
  rules TEXT NOT NULL,
  attributes TEXT NOT NULL,
  PRIMARY KEY (scope_key, message_id, evidence_digest, rules)
) STRICT, WITHOUT ROWID;

-- Immutable field assertions in the Foundation IV contract shape. `annotation_id` is a digest of the assertion's
-- content, so the same interpretation of the same evidence by the same method is one row however often it runs.
CREATE TABLE annotation (
  annotation_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  run_key TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  message_id INTEGER NOT NULL CHECK (message_id > 0),
  evidence_digest TEXT NOT NULL,
  candidate TEXT NOT NULL,
  field TEXT NOT NULL CHECK (field IN ('work', 'alias', 'category', 'season', 'episode', 'absoluteEpisode', 'edition', 'release')),
  value TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('confirmed', 'provisional', 'ambiguous', 'rejected')),
  confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  method TEXT NOT NULL,
  method_version TEXT NOT NULL,
  provenance TEXT NOT NULL,
  recognition_id TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX annotation_occurrence ON annotation (scope_key, message_id, field);

-- Immutable decisions. 'recognizer' decisions carry no reviewer and can never confirm or reject; 'confirm',
-- 'reject' and 'correct' require a reviewer. `previous` is the head the decision replaced.
CREATE TABLE annotation_decision (
  decision_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  field TEXT NOT NULL,
  annotation_id TEXT NOT NULL REFERENCES annotation (annotation_id),
  kind TEXT NOT NULL CHECK (kind IN ('recognizer', 'confirm', 'reject', 'correct')),
  reviewer TEXT,
  reason TEXT,
  at INTEGER NOT NULL,
  previous TEXT,
  evidence_digest TEXT NOT NULL,
  CHECK ((kind = 'recognizer') = (reviewer IS NULL))
) STRICT;
CREATE INDEX annotation_decision_occurrence ON annotation_decision (scope_key, message_id, field, at);

-- The current decision per field of an occurrence. Moved only by compare-and-swap on its predecessor.
CREATE TABLE annotation_head (
  scope_key TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  field TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES annotation_decision (decision_id),
  human INTEGER NOT NULL CHECK (human IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, message_id, field)
) STRICT, WITHOUT ROWID;

-- A rejected value for a field of an occurrence, bound to the evidence it was rejected on: the same evidence never
-- regenerates it.
CREATE TABLE annotation_rejection (
  scope_key TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  evidence_digest TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES annotation_decision (decision_id),
  PRIMARY KEY (scope_key, message_id, field, value, evidence_digest)
) STRICT, WITHOUT ROWID;

-- Published annotation revision per scope: every head change increments it. Cursor fingerprints include it, so a
-- search started before a correction never continues across it.
CREATE TABLE annotation_revision (
  scope_key TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at INTEGER NOT NULL
) STRICT;
