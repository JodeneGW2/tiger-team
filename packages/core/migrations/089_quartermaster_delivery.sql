-- Revisions detect stale account and claim inputs. The receipt records an
-- operator's delivery confirmation, not an observation from a game client.
ALTER TABLE qm_seasons ADD COLUMN ledger_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qm_drops ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qm_drops ADD COLUMN proposal_ledger_revision INTEGER;
ALTER TABLE qm_drops ADD COLUMN proposal_inputs TEXT;
ALTER TABLE qm_drops ADD COLUMN winner_character_id INTEGER REFERENCES characters(id);
ALTER TABLE qm_drops ADD COLUMN delivery_token TEXT;

CREATE TRIGGER qm_accounts_insert_revision AFTER INSERT ON qm_accounts BEGIN
  UPDATE qm_seasons SET ledger_revision = ledger_revision + 1 WHERE id = NEW.season_id;
END;
CREATE TRIGGER qm_accounts_update_revision AFTER UPDATE ON qm_accounts
WHEN OLD.credit_num <> NEW.credit_num OR OLD.credit_den <> NEW.credit_den OR OLD.turn <> NEW.turn BEGIN
  UPDATE qm_seasons SET ledger_revision = ledger_revision + 1 WHERE id = NEW.season_id;
END;
CREATE TRIGGER qm_accounts_delete_revision AFTER DELETE ON qm_accounts BEGIN
  UPDATE qm_seasons SET ledger_revision = ledger_revision + 1 WHERE id = OLD.season_id;
END;

CREATE TRIGGER qm_claims_insert_revision AFTER INSERT ON qm_claims BEGIN
  UPDATE qm_drops SET revision = revision + 1 WHERE id = NEW.drop_id;
END;
CREATE TRIGGER qm_claims_update_revision AFTER UPDATE ON qm_claims BEGIN
  UPDATE qm_drops SET revision = revision + 1 WHERE id IN (OLD.drop_id, NEW.drop_id);
END;
CREATE TRIGGER qm_claims_delete_revision AFTER DELETE ON qm_claims BEGIN
  UPDATE qm_drops SET revision = revision + 1 WHERE id = OLD.drop_id;
END;

CREATE TABLE qm_delivery_receipts (
  drop_id                   INTEGER PRIMARY KEY REFERENCES qm_drops(id),
  proposal_revision         INTEGER NOT NULL,
  ledger_revision           INTEGER NOT NULL,
  loot_id                   INTEGER NOT NULL UNIQUE REFERENCES loot(id),
  recorded_by               TEXT NOT NULL REFERENCES members(id),
  recorded_at               TEXT NOT NULL,
  evidence                  TEXT NOT NULL CHECK (evidence = 'operator_attested')
);
