CREATE TABLE call_event (
  id TEXT PRIMARY KEY, at INTEGER NOT NULL, grant_ref TEXT NOT NULL, server_id TEXT NOT NULL,
  alias TEXT NOT NULL, tool_rev TEXT NOT NULL, policy_rev INTEGER NOT NULL, manifest_hash TEXT NOT NULL,
  outcome TEXT NOT NULL, ms INTEGER, upstream_ms INTEGER, auth_ms INTEGER NOT NULL,
  lease_until INTEGER NOT NULL, release TEXT NOT NULL,
  FOREIGN KEY(server_id) REFERENCES server(id)
);
CREATE INDEX by_time ON call_event(at);
CREATE INDEX by_grant ON call_event(grant_ref,at);
CREATE INDEX leases ON call_event(server_id,lease_until);
CREATE INDEX unfinished ON call_event(lease_until) WHERE outcome='started';
