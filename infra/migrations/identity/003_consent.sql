CREATE TABLE pending_consent(
 id TEXT PRIMARY KEY,
 browser_hash TEXT NOT NULL,
 request_json TEXT NOT NULL,
 expires INTEGER NOT NULL
);
CREATE INDEX consent_expiry ON pending_consent(expires);
CREATE TABLE revoke_pending(grant_id TEXT PRIMARY KEY);
CREATE TRIGGER queue_revocation AFTER UPDATE OF status ON app_grant WHEN NEW.status = 'revoked'
BEGIN
 INSERT OR IGNORE INTO revoke_pending(grant_id) VALUES(NEW.id);
END;
