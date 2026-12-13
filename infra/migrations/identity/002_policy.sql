-- Single owner. The latest revision is the active pointer, so publication
-- and a compare-and-swap need just one conditional INSERT.
CREATE TABLE policy_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  paused INTEGER NOT NULL CHECK(paused IN (0,1)),
  registrationUntil INTEGER NOT NULL
);
INSERT INTO policy_state VALUES(1,0,0);

CREATE TABLE profile_revision (
  id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK(rev > 0),
  name TEXT NOT NULL,
  hash TEXT NOT NULL,
  refs TEXT NOT NULL CHECK(json_array_length(refs) BETWEEN 1 AND 20),
  created INTEGER NOT NULL,
  PRIMARY KEY(id,rev)
);

-- The FK freezes consent to an immutable revision, without copying its refs.
CREATE TABLE app_grant (
  id TEXT PRIMARY KEY NOT NULL,
  clientId TEXT NOT NULL,
  name TEXT NOT NULL,
  profileId TEXT NOT NULL,
  approvedRev INTEGER NOT NULL,
  epoch TEXT NOT NULL,
  created INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','paused','revoked')),
  changed INTEGER NOT NULL,
  FOREIGN KEY(profileId,approvedRev) REFERENCES profile_revision(id,rev)
);
CREATE INDEX grant_changed ON app_grant(status,changed);

CREATE TABLE admin_event (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL
);
CREATE INDEX admin_event_at ON admin_event(at);

-- A failed CAS or status change cannot emit a success event.
CREATE TRIGGER publish_event AFTER INSERT ON profile_revision BEGIN
  INSERT INTO admin_event(at,action,target) VALUES(NEW.created,'profile.publish',NEW.id || '@' || NEW.rev);
END;
CREATE TRIGGER consent_event AFTER INSERT ON app_grant BEGIN
  INSERT INTO admin_event(at,action,target) VALUES(NEW.created,'grant.create',NEW.id);
END;
CREATE TRIGGER status_event AFTER UPDATE OF status ON app_grant BEGIN
  INSERT INTO admin_event(at,action,target) VALUES(NEW.changed,'grant.' || NEW.status,NEW.id);
END;
CREATE TRIGGER registration_event AFTER UPDATE OF registrationUntil ON policy_state
WHEN NEW.registrationUntil > 0 BEGIN
  INSERT INTO admin_event(at,action,target) VALUES(NEW.registrationUntil - 600000,'registration.open','gateway');
END;
