-- RHEA collection index (Foundation III): logical identity. Physical occurrences (0001) stay the facts; these
-- tables say what they are, with evidence and confidence, and never merge physical records.
--
-- work (a series or film) > edition (season, episode or edition) > release (a release version: group, quality,
-- edit) > occurrence links. A topic keeps its identity through title changes (topic_identity); provider IDs are
-- confirmed identities, normalized titles only provisional ones. Ambiguous candidates are kept for review and
-- conflicting versions are kept side by side.

CREATE TABLE work (
  work_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  provider TEXT CHECK (provider IS NULL OR provider IN ('myanimelist', 'anilist', 'tmdb', 'tvdb', 'imdb')),
  provider_id TEXT,
  created_at INTEGER NOT NULL,
  CHECK ((provider IS NULL) = (provider_id IS NULL))
) STRICT;
CREATE UNIQUE INDEX work_provider ON work (provider, provider_id) WHERE provider IS NOT NULL;

CREATE TABLE edition (
  edition_id INTEGER PRIMARY KEY,
  work_id INTEGER NOT NULL REFERENCES work (work_id),
  kind TEXT NOT NULL CHECK (kind IN ('season', 'episode', 'movie', 'special', 'edition')),
  label TEXT NOT NULL,
  season INTEGER,
  episode INTEGER,
  UNIQUE (work_id, kind, label)
) STRICT;

CREATE TABLE release (
  release_id INTEGER PRIMARY KEY,
  edition_id INTEGER NOT NULL REFERENCES edition (edition_id),
  label TEXT NOT NULL,
  group_name TEXT,
  quality TEXT,
  UNIQUE (edition_id, label)
) STRICT;

-- The durable identity of a Telegram topic: its IDs, never its title.
CREATE TABLE topic_identity (
  origin TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  topic_id INTEGER NOT NULL CHECK (topic_id > 0),
  work_id INTEGER REFERENCES work (work_id),
  status TEXT NOT NULL CHECK (status IN ('unmatched', 'provisional', 'confirmed', 'ambiguous', 'rejected')),
  method TEXT CHECK (method IS NULL OR method IN ('provider_id', 'normalized_title', 'owner', 'filename_reference')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (origin, channel_id, topic_id)
) STRICT, WITHOUT ROWID;

-- Links between a physical occurrence and a release version, with how they were made.
CREATE TABLE occurrence_link (
  origin TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  topic_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  release_id INTEGER NOT NULL REFERENCES release (release_id),
  status TEXT NOT NULL CHECK (status IN ('provisional', 'confirmed', 'ambiguous', 'rejected')),
  method TEXT NOT NULL CHECK (method IN ('provider_id', 'normalized_title', 'owner', 'filename_reference')),
  confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  evidence TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (origin, channel_id, topic_id, message_id, release_id),
  FOREIGN KEY (origin, channel_id, topic_id, message_id) REFERENCES occurrence (origin, channel_id, topic_id, message_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX occurrence_link_release ON occurrence_link (release_id, status);

-- Every identity decision, kept: topic titles over time, matches proposed, confirmed, rejected or superseded.
CREATE TABLE identity_history (
  id INTEGER PRIMARY KEY,
  subject TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('title', 'proposed', 'ambiguous', 'confirmed', 'rejected', 'superseded')),
  value TEXT,
  method TEXT,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX identity_history_subject ON identity_history (subject, at);
