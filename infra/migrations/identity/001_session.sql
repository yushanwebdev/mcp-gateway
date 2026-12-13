CREATE TABLE passkey (
  id TEXT PRIMARY KEY NOT NULL,
  epoch TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL,
  created INTEGER NOT NULL,
  bootstrap_hash TEXT UNIQUE
);
-- Two concurrent bootstrap ceremonies cannot both create an owner.
CREATE UNIQUE INDEX first_key ON passkey(epoch) WHERE bootstrap_hash IS NOT NULL;
CREATE INDEX keys_by_epoch ON passkey(epoch, created);

CREATE TABLE owner_session (
  hash TEXT PRIMARY KEY NOT NULL,
  credential TEXT NOT NULL REFERENCES passkey(id) ON DELETE CASCADE,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX sessions_by_expiry ON owner_session(expires);
CREATE INDEX sessions_by_key ON owner_session(credential);

CREATE TABLE ceremony (
  hash TEXT PRIMARY KEY NOT NULL,
  challenge TEXT NOT NULL,
  mode TEXT NOT NULL,
  epoch TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  bootstrap_hash TEXT,
  expires INTEGER NOT NULL
);
CREATE INDEX ceremonies_by_expiry ON ceremony(expires);
