-- Foundation IV-B: computed interpretations, logical identity resolution and review persistence.
--
-- Additive only. Nothing persisted by 0006/0007 is dropped, rewritten or reinterpreted: existing annotations,
-- decisions, heads, rejections, receipts, transitions and revisions keep their meaning. Rows recognized before this
-- migration keep mode 'persisted' and are projected exactly as IV-A projected them until an explicit IV-B
-- re-recognition moves them to mode 'computed'.

-- Processing control. 'computed': provisional and ambiguous assertions are a deterministic read-time function of
-- the evidence digest, recognizer, rules and the authorized alias set; only this row is written per occurrence.
-- `reevaluation` (JSON) records, at recognition time, fields whose human decision differs from what the current
-- rules would propose; the decision itself is never touched.
ALTER TABLE recognition_input ADD COLUMN mode TEXT NOT NULL DEFAULT 'persisted' CHECK (mode IN ('persisted', 'computed'));
ALTER TABLE recognition_input ADD COLUMN reevaluation TEXT;

-- Only items that need a person pay for this index entry.
CREATE INDEX recognition_input_queue ON recognition_input (scope_key, title_key, message_id)
  WHERE outcome IN ('ambiguous', 'weak', 'refused', 'invalid') OR reevaluation IS NOT NULL;

-- Catalog generation per alias source scope. Bumped explicitly by storeCatalog/retireAlias in the same batch as the
-- change. Read-time caches and cursor fingerprints include it, so an alias change invalidates computed results.
CREATE TABLE recognition_catalog_revision (
  source_scope TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT, WITHOUT ROWID;
INSERT INTO recognition_catalog_revision (source_scope, revision) SELECT DISTINCT source_scope, 1 FROM recognition_work;

-- A reviewer postponing an item. Immutable; the latest row per occurrence is effective.
CREATE TABLE review_deferral (
  deferral_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  message_id INTEGER NOT NULL CHECK (message_id > 0),
  principal TEXT NOT NULL,
  until_at INTEGER NOT NULL,
  reason TEXT,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX review_deferral_item ON review_deferral (scope_key, message_id, at);

-- ---- Logical identity registry -----------------------------------------------------------------------------------
-- Stable identifiers, never derived from titles. A work entity's id is the recognizer work key ('work:...'), so
-- occurrence decisions (annotation heads whose value is a work key) resolve to it. 0002's integer `work` rows can be
-- referenced through legacy_work_id; they are not modified.
CREATE TABLE logical_entity (
  entity_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('work', 'edition', 'season', 'episode', 'release')),
  parent_id TEXT REFERENCES logical_entity (entity_id),
  attributes TEXT NOT NULL,
  legacy_work_id INTEGER REFERENCES work (work_id),
  scope_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX logical_entity_parent ON logical_entity (parent_id);

-- Immutable human decisions on entities. Undo is a new 'restore' decision; nothing is deleted.
CREATE TABLE logical_decision (
  decision_id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES logical_entity (entity_id),
  op TEXT NOT NULL CHECK (op IN ('promote', 'merge', 'split', 'correct', 'reject', 'restore', 'alias', 'numbering', 'release')),
  target_id TEXT REFERENCES logical_entity (entity_id),
  payload TEXT NOT NULL,
  principal TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  previous TEXT REFERENCES logical_decision (decision_id),
  version INTEGER NOT NULL CHECK (version >= 1),
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX logical_decision_entity ON logical_decision (entity_id, version);

-- Current state per entity, moved only by compare-and-swap on `version`.
CREATE TABLE logical_head (
  entity_id TEXT PRIMARY KEY REFERENCES logical_entity (entity_id),
  decision_id TEXT NOT NULL REFERENCES logical_decision (decision_id),
  version INTEGER NOT NULL CHECK (version >= 1),
  state TEXT NOT NULL CHECK (state IN ('active', 'merged', 'rejected')),
  redirect TEXT REFERENCES logical_entity (entity_id),
  CHECK ((state = 'merged') = (redirect IS NOT NULL))
) STRICT, WITHOUT ROWID;

-- Idempotency receipts for logical decisions (same model as review_receipt).
CREATE TABLE logical_receipt (
  principal TEXT NOT NULL, scope_key TEXT NOT NULL, client_key TEXT NOT NULL,
  grant_id TEXT NOT NULL, request_hash TEXT NOT NULL,
  decision_id TEXT NOT NULL UNIQUE REFERENCES logical_decision (decision_id),
  PRIMARY KEY (principal, scope_key, client_key)
) STRICT, WITHOUT ROWID;

-- An alias version bound to an entity by a decision (the alias row keeps its own source scope and rules version).
CREATE TABLE logical_alias (
  entity_id TEXT NOT NULL REFERENCES logical_entity (entity_id),
  alias_id TEXT NOT NULL REFERENCES recognition_alias (alias_id),
  decision_id TEXT NOT NULL REFERENCES logical_decision (decision_id),
  PRIMARY KEY (entity_id, alias_id, decision_id)
) STRICT, WITHOUT ROWID;

-- Numbering correspondences per work. Immutable entries; a confirmation, rejection or correction is a new entry that
-- supersedes the earlier one. Absolute numbers convert only through a confirmed entry.
CREATE TABLE numbering_entry (
  entry_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES logical_entity (entity_id),
  scheme TEXT NOT NULL CHECK (scheme IN ('absolute', 'production', 'broadcast', 'special')),
  first_number REAL NOT NULL,
  last_number REAL NOT NULL,
  season INTEGER CHECK (season IS NULL OR season >= 0),
  first_episode REAL,
  label TEXT,
  evidence TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('proposed', 'confirmed', 'rejected')),
  supersedes TEXT REFERENCES numbering_entry (entry_id),
  decision_id TEXT REFERENCES logical_decision (decision_id),
  at INTEGER NOT NULL,
  CHECK (last_number >= first_number),
  CHECK (state = 'proposed' OR decision_id IS NOT NULL)
) STRICT;
CREATE INDEX numbering_entry_work ON numbering_entry (work_id, scheme, first_number);

-- A release version observed on an occurrence (v2 is a new version of the same release, not a new release).
CREATE TABLE release_version (
  release_key TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  scope_key TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  evidence_digest TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES logical_decision (decision_id),
  PRIMARY KEY (release_key, version, scope_key, message_id)
) STRICT, WITHOUT ROWID;

-- Cross-origin correspondence decisions (A primary, B backup, C optional). Candidates are computed; only a human
-- decision is stored. Both scopes must be authorized when it is made and when it is read.
CREATE TABLE occurrence_correspondence (
  correspondence_id TEXT PRIMARY KEY,
  a_scope TEXT NOT NULL, a_message INTEGER NOT NULL, a_evidence TEXT NOT NULL,
  b_scope TEXT NOT NULL, b_message INTEGER NOT NULL, b_evidence TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('same_file', 'same_release', 'different')),
  basis TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('confirmed', 'rejected')),
  principal TEXT NOT NULL,
  at INTEGER NOT NULL,
  CHECK (a_scope <> b_scope OR a_message <> b_message)
) STRICT;
CREATE INDEX occurrence_correspondence_a ON occurrence_correspondence (a_scope, a_message);
CREATE INDEX occurrence_correspondence_b ON occurrence_correspondence (b_scope, b_message);
