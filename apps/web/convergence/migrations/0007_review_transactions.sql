-- Rows predating this migration have no receipt or proven transition sequence.
CREATE TABLE review_receipt (
  principal TEXT NOT NULL, scope_key TEXT NOT NULL, client_key TEXT NOT NULL,
  grant_id TEXT NOT NULL, request_hash TEXT NOT NULL,
  decision_id TEXT NOT NULL UNIQUE REFERENCES annotation_decision(decision_id),
  PRIMARY KEY (principal, scope_key, client_key)
) STRICT, WITHOUT ROWID;

CREATE TABLE review_grant (
  scope_key TEXT PRIMARY KEY REFERENCES approved_scope(scope_key) ON DELETE CASCADE,
  grant_id TEXT NOT NULL
) STRICT, WITHOUT ROWID;
INSERT INTO review_grant SELECT scope_key, hex(randomblob(16)) FROM approved_scope;
CREATE TRIGGER review_grant_insert AFTER INSERT ON approved_scope BEGIN
  INSERT INTO review_grant VALUES (NEW.scope_key,hex(randomblob(16))); END;
CREATE TRIGGER review_grant_change AFTER UPDATE OF approved_at,approved_by,revoked_at ON approved_scope
WHEN OLD.approved_at IS NOT NEW.approved_at OR OLD.approved_by IS NOT NEW.approved_by OR OLD.revoked_at IS NOT NEW.revoked_at BEGIN
  UPDATE review_grant SET grant_id=hex(randomblob(16)) WHERE scope_key=NEW.scope_key; END;

CREATE TABLE review_transition (
  seq INTEGER PRIMARY KEY, scope_key TEXT NOT NULL, message_id INTEGER NOT NULL, field TEXT NOT NULL,
  previous TEXT REFERENCES annotation_decision(decision_id), successor TEXT REFERENCES annotation_decision(decision_id)
) STRICT;
CREATE INDEX review_transition_field ON review_transition(scope_key,message_id,field,seq);
CREATE TRIGGER review_head_created AFTER INSERT ON annotation_head BEGIN
  INSERT INTO review_transition(scope_key,message_id,field,previous,successor) VALUES(NEW.scope_key,NEW.message_id,NEW.field,NULL,NEW.decision_id); END;
CREATE TRIGGER review_head_moved AFTER UPDATE OF decision_id ON annotation_head WHEN OLD.decision_id<>NEW.decision_id BEGIN
  INSERT INTO review_transition(scope_key,message_id,field,previous,successor) VALUES(NEW.scope_key,NEW.message_id,NEW.field,OLD.decision_id,NEW.decision_id); END;
CREATE TRIGGER review_head_removed AFTER DELETE ON annotation_head BEGIN
  INSERT INTO review_transition(scope_key,message_id,field,previous,successor) VALUES(OLD.scope_key,OLD.message_id,OLD.field,OLD.decision_id,NULL); END;

CREATE TABLE review_legacy (decision_id TEXT PRIMARY KEY REFERENCES annotation_decision(decision_id)) STRICT, WITHOUT ROWID;
INSERT INTO review_legacy SELECT decision_id FROM annotation_decision;

CREATE TABLE review_budget_fence (ok INTEGER CONSTRAINT review_quota CHECK(ok=1)) STRICT;
