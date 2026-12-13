ALTER TABLE call_event ADD COLUMN route_ms INTEGER;
ALTER TABLE call_event ADD COLUMN admission_ms INTEGER;

-- Integer Unix day in UTC. Count admitted starts regardless of final outcome.
CREATE TABLE daily_admission (
  utc_day INTEGER PRIMARY KEY,
  calls INTEGER NOT NULL CHECK (calls >= 0)
);
INSERT INTO daily_admission (utc_day, calls)
SELECT CAST(at / 86400000 AS INTEGER), COUNT(*) FROM call_event GROUP BY 1;

CREATE TRIGGER count_admission AFTER INSERT ON call_event
WHEN NEW.outcome = 'started'
BEGIN
  INSERT INTO daily_admission (utc_day, calls)
  VALUES (CAST(NEW.at / 86400000 AS INTEGER), 1)
  ON CONFLICT(utc_day) DO UPDATE SET calls = calls + 1;
END;
