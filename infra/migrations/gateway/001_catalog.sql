CREATE TABLE server (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('paused','active','quarantined')),
  inventory TEXT NOT NULL CHECK (json_valid(inventory)),
  credential TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  checked INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER
);
CREATE INDEX server_probe ON server(status, checked);

-- A single immutable snapshot contains the ordered membership and definitions.
CREATE TABLE manifest (
  hash TEXT PRIMARY KEY,
  tools TEXT NOT NULL CHECK (json_valid(tools))
);
CREATE TRIGGER immutable_manifest BEFORE UPDATE ON manifest
BEGIN
  SELECT RAISE(ABORT,'immutable_manifest');
END;
