import type { DatabaseSync } from "node:sqlite";

const schema = `
CREATE TABLE taxonomies (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL
) STRICT;
CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  author TEXT NOT NULL,
  family TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('desk', 'tour', 'inbox')),
  batch TEXT NOT NULL,
  latest INTEGER NOT NULL CHECK (latest > 0),
  version INTEGER NOT NULL CHECK (version > 0),
  withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
  FOREIGN KEY (id, latest) REFERENCES revisions(item, number) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE revisions (
  item TEXT NOT NULL REFERENCES questions(id),
  number INTEGER NOT NULL CHECK (number > 0),
  taxonomy TEXT NOT NULL REFERENCES taxonomies(id),
  actor TEXT NOT NULL,
  text TEXT NOT NULL,
  note TEXT NOT NULL,
  parent INTEGER,
  carry INTEGER NOT NULL CHECK (carry IN (0, 1)),
  source TEXT,
  PRIMARY KEY (item, number),
  FOREIGN KEY (item, parent) REFERENCES revisions(item, number)
) STRICT;
CREATE INDEX revisions_by_taxonomy ON revisions(taxonomy, item, number);
CREATE TABLE votes (
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  seat INTEGER NOT NULL CHECK (seat IN (1, 2)),
  actor TEXT NOT NULL,
  annotation TEXT NOT NULL,
  PRIMARY KEY (item, revision, seat),
  UNIQUE (item, revision, actor),
  FOREIGN KEY (item, revision) REFERENCES revisions(item, number)
) STRICT;
CREATE TABLE decisions (
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  document TEXT NOT NULL,
  PRIMARY KEY (item, revision),
  FOREIGN KEY (item, revision) REFERENCES revisions(item, number)
) STRICT;
CREATE TABLE consumers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
) STRICT;
CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  taxonomy TEXT NOT NULL REFERENCES taxonomies(id),
  fingerprint TEXT NOT NULL,
  manifest TEXT NOT NULL,
  actor TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  consumer TEXT REFERENCES consumers(id)
) STRICT;
CREATE INDEX releases_by_taxonomy ON releases(taxonomy, id);
CREATE TABLE release_rows (
  release TEXT NOT NULL REFERENCES releases(id),
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  view TEXT NOT NULL DEFAULT '',
  partition TEXT NOT NULL CHECK (partition IN ('train','holdout')),
  document TEXT NOT NULL,
  PRIMARY KEY (release, item, view),
  FOREIGN KEY (item, revision) REFERENCES decisions(item, revision)
) STRICT;
CREATE INDEX release_rows_by_item ON release_rows(item, release);
CREATE TABLE release_members (
  release TEXT NOT NULL REFERENCES releases(id),
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  group_id TEXT NOT NULL,
  partition TEXT CHECK (partition IN ('train','holdout')),
  status TEXT NOT NULL CHECK (status IN ('exported','represented','excluded')),
  represented_by TEXT,
  PRIMARY KEY (release, item),
  FOREIGN KEY (item, revision) REFERENCES decisions(item, revision)
) STRICT;
CREATE INDEX release_members_by_item ON release_members(item, release);
CREATE TABLE withdrawals (
  item TEXT PRIMARY KEY REFERENCES questions(id),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE TABLE requests (
  actor TEXT NOT NULL,
  request_key TEXT NOT NULL,
  digest TEXT NOT NULL,
  response TEXT NOT NULL,
  PRIMARY KEY (actor, request_key)
) STRICT;
CREATE TABLE recordings (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL REFERENCES taxonomies(id),
  institution TEXT NOT NULL,
  reference TEXT NOT NULL,
  duration INTEGER NOT NULL CHECK (duration > 0),
  note TEXT NOT NULL,
  author TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE transcriptions (
  recording TEXT NOT NULL REFERENCES recordings(id),
  id TEXT NOT NULL,
  source TEXT NOT NULL,
  actor TEXT NOT NULL,
  latest INTEGER NOT NULL CHECK (latest > 0),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (recording, id)
) STRICT;
CREATE TABLE transcription_versions (
  recording TEXT NOT NULL,
  transcription TEXT NOT NULL,
  number INTEGER NOT NULL CHECK (number > 0),
  parent INTEGER,
  actor TEXT NOT NULL,
  note TEXT NOT NULL,
  confirmed_by TEXT,
  confirmed_at TEXT,
  document TEXT NOT NULL,
  PRIMARY KEY (recording, transcription, number),
  FOREIGN KEY (recording, transcription) REFERENCES transcriptions(recording, id)
) STRICT;
CREATE TABLE correspondences (
  recording TEXT NOT NULL REFERENCES recordings(id),
  id TEXT NOT NULL,
  from_transcription TEXT NOT NULL,
  from_version INTEGER NOT NULL,
  from_segments TEXT NOT NULL,
  to_transcription TEXT NOT NULL,
  to_version INTEGER NOT NULL,
  to_segments TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('same','split','merge','corrected')),
  note TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  verified_by TEXT,
  verified_at TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (recording, id),
  FOREIGN KEY (recording, from_transcription, from_version)
    REFERENCES transcription_versions(recording, transcription, number),
  FOREIGN KEY (recording, to_transcription, to_version)
    REFERENCES transcription_versions(recording, transcription, number)
) STRICT;
CREATE INDEX correspondences_by_source ON correspondences(recording, from_transcription, from_version);
CREATE TABLE successions (
  recording TEXT NOT NULL REFERENCES recordings(id),
  id TEXT NOT NULL,
  base TEXT NOT NULL,
  branches TEXT NOT NULL,
  resolutions TEXT NOT NULL,
  document TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (recording, id)
) STRICT;
`;

const addColumn = (table: string, column: string, type: string) =>
  `ALTER TABLE ${table} ADD COLUMN ${column} ${type};`;

// Version 1 stored no recording provenance and keyed release rows only by item.
const migrationFromOne = `
CREATE TABLE consumers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
) STRICT;
${addColumn("revisions", "source", "TEXT")}
${addColumn("releases", "consumer", "TEXT REFERENCES consumers(id)")}
ALTER TABLE release_rows RENAME TO release_rows_v1;
CREATE TABLE release_rows (
  release TEXT NOT NULL REFERENCES releases(id),
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  view TEXT NOT NULL DEFAULT '',
  partition TEXT NOT NULL CHECK (partition IN ('train','holdout')),
  document TEXT NOT NULL,
  PRIMARY KEY (release, item, view),
  FOREIGN KEY (item, revision) REFERENCES decisions(item, revision)
) STRICT;
INSERT INTO release_rows (release, item, revision, view, partition, document)
  SELECT release, item, revision, '', partition, document FROM release_rows_v1;
DROP TABLE release_rows_v1;
CREATE INDEX release_rows_by_item ON release_rows(item, release);
`;

const recordingTables = `
CREATE TABLE recordings (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL REFERENCES taxonomies(id),
  institution TEXT NOT NULL,
  reference TEXT NOT NULL,
  duration INTEGER NOT NULL CHECK (duration > 0),
  note TEXT NOT NULL,
  author TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE transcriptions (
  recording TEXT NOT NULL REFERENCES recordings(id),
  id TEXT NOT NULL,
  source TEXT NOT NULL,
  actor TEXT NOT NULL,
  latest INTEGER NOT NULL CHECK (latest > 0),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (recording, id)
) STRICT;
CREATE TABLE transcription_versions (
  recording TEXT NOT NULL,
  transcription TEXT NOT NULL,
  number INTEGER NOT NULL CHECK (number > 0),
  parent INTEGER,
  actor TEXT NOT NULL,
  note TEXT NOT NULL,
  confirmed_by TEXT,
  confirmed_at TEXT,
  document TEXT NOT NULL,
  PRIMARY KEY (recording, transcription, number),
  FOREIGN KEY (recording, transcription) REFERENCES transcriptions(recording, id)
) STRICT;
CREATE TABLE correspondences (
  recording TEXT NOT NULL REFERENCES recordings(id),
  id TEXT NOT NULL,
  from_transcription TEXT NOT NULL,
  from_version INTEGER NOT NULL,
  from_segments TEXT NOT NULL,
  to_transcription TEXT NOT NULL,
  to_version INTEGER NOT NULL,
  to_segments TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('same','split','merge','corrected')),
  note TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  verified_by TEXT,
  verified_at TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (recording, id),
  FOREIGN KEY (recording, from_transcription, from_version)
    REFERENCES transcription_versions(recording, transcription, number),
  FOREIGN KEY (recording, to_transcription, to_version)
    REFERENCES transcription_versions(recording, transcription, number)
) STRICT;
CREATE INDEX correspondences_by_source ON correspondences(recording, from_transcription, from_version);
CREATE TABLE successions (
  recording TEXT NOT NULL REFERENCES recordings(id),
  id TEXT NOT NULL,
  base TEXT NOT NULL,
  branches TEXT NOT NULL,
  resolutions TEXT NOT NULL,
  document TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (recording, id)
) STRICT;
`;

export function initialize(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const version = () => Number(db.prepare("PRAGMA user_version").get()?.user_version);
  const initial = version();
  if (initial === 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (version() === 0) {
        db.exec(schema);
        db.exec("PRAGMA user_version = 2");
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } else if (initial === 1) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (version() === 1) {
        db.exec(migrationFromOne);
        db.exec(recordingTables);
        db.exec("PRAGMA user_version = 2");
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } else if (initial !== 2) {
    throw new Error(`不支持的语料数据库版本 ${initial}`);
  }
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
}
