import type BetterSqlite3 from 'better-sqlite3';

type Database = BetterSqlite3.Database;

interface ColumnDef {
  name: string;
  definition: string;
}

const TRANSCRIPTION_COLUMNS: ColumnDef[] = [
  { name: 'filename', definition: 'VARCHAR(255)' },
  { name: 'language', definition: "VARCHAR(2) NOT NULL DEFAULT 'vi'" },
  { name: 'title', definition: 'VARCHAR(500)' },
  { name: 'original_audio_path', definition: 'VARCHAR(1024)' },
  { name: 'transcribed_text', definition: 'TEXT' },
  { name: 'summary', definition: 'TEXT' },
  { name: 'key_points', definition: 'TEXT' },
  { name: 'decisions', definition: 'TEXT' },
  { name: 'action_items', definition: 'TEXT' },
  { name: 'topics', definition: 'TEXT' },
  { name: 'sentiment', definition: 'VARCHAR(50)' },
  { name: 'next_meeting_agenda', definition: 'TEXT' },
  { name: 'meeting_minute', definition: 'TEXT' },
  { name: 'segments', definition: 'TEXT' },
  { name: 'error_message', definition: 'TEXT' },
  { name: 'created_at', definition: 'DATETIME' },
  { name: 'updated_at', definition: 'DATETIME' },
  { name: 'status', definition: "VARCHAR(32) DEFAULT 'uploaded'" },
  { name: 'duration_seconds', definition: 'INTEGER' },
  { name: 'folder', definition: 'VARCHAR(255)' },
  { name: 'is_shared', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'source', definition: 'VARCHAR(32)' },
  { name: 'template', definition: 'VARCHAR(32)' },
  { name: 'pipeline_stage', definition: 'VARCHAR(32)' },
  { name: 'job_state', definition: 'VARCHAR(16)' },
  { name: 'job_attempts', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'job_error', definition: 'TEXT' },
  { name: 'participants', definition: 'TEXT' },
  { name: 'last_heartbeat', definition: 'DATETIME' },
  { name: 'provider_used', definition: 'VARCHAR(64)' },
  { name: 'device_used', definition: 'VARCHAR(64)' },
];

const TASK_COLUMNS: ColumnDef[] = [
  { name: 'meeting_id', definition: 'INTEGER REFERENCES transcriptions(id)' },
  { name: 'task', definition: 'TEXT NOT NULL DEFAULT \'\'' },
  { name: 'deliverable', definition: 'TEXT' },
  { name: 'owner', definition: 'VARCHAR(255)' },
  { name: 'due_date', definition: 'VARCHAR(64)' },
  { name: 'status', definition: "VARCHAR(16) DEFAULT 'open'" },
  { name: 'created_at', definition: 'DATETIME' },
  { name: 'completed_at', definition: 'DATETIME' },
];

const LIVE_SESSION_COLUMNS: ColumnDef[] = [
  { name: 'language', definition: 'VARCHAR(8)' },
  { name: 'source', definition: 'VARCHAR(32)' },
  { name: 'participants', definition: 'TEXT' },
  { name: 'template', definition: 'VARCHAR(32)' },
  { name: 'started_at', definition: 'DATETIME' },
  { name: 'last_sequence', definition: 'INTEGER NOT NULL DEFAULT -1' },
  { name: 'audio_path', definition: 'VARCHAR(1024)' },
  { name: 'total_bytes', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'status', definition: "VARCHAR(32) NOT NULL DEFAULT 'created'" },
  { name: 'updated_at', definition: 'DATETIME' },
];

const CHUNK_COLUMNS: ColumnDef[] = [
  { name: 'transcription_id', definition: 'INTEGER NOT NULL' },
  { name: 'chunk_index', definition: 'INTEGER NOT NULL' },
  { name: 'source_size', definition: 'INTEGER' },
  { name: 'source_mtime', definition: 'REAL' },
  { name: 'offset', definition: 'REAL' },
  { name: 'duration', definition: 'REAL' },
  { name: 'text', definition: 'TEXT' },
  { name: 'segments', definition: 'TEXT' },
  { name: 'language', definition: 'TEXT' },
  { name: 'provider', definition: 'TEXT' },
  { name: 'device', definition: 'TEXT' },
  { name: 'model', definition: 'TEXT' },
  { name: 'created_at', definition: 'DATETIME' },
];

const CREATE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS transcriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename VARCHAR(255),
  language VARCHAR(2) NOT NULL DEFAULT 'vi',
  title VARCHAR(500),
  original_audio_path VARCHAR(1024),
  transcribed_text TEXT,
  summary TEXT,
  key_points TEXT,
  decisions TEXT,
  action_items TEXT,
  topics TEXT,
  sentiment VARCHAR(50),
  next_meeting_agenda TEXT,
  meeting_minute TEXT,
  segments TEXT,
  error_message TEXT,
  created_at DATETIME,
  updated_at DATETIME,
  status VARCHAR(32) DEFAULT 'uploaded',
  duration_seconds INTEGER,
  folder VARCHAR(255),
  is_shared INTEGER NOT NULL DEFAULT 0,
  source VARCHAR(32),
  template VARCHAR(32),
  pipeline_stage VARCHAR(32),
  job_state VARCHAR(16),
  job_attempts INTEGER NOT NULL DEFAULT 0,
  job_error TEXT,
  participants TEXT,
  last_heartbeat DATETIME,
  provider_used VARCHAR(64),
  device_used VARCHAR(64)
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id INTEGER REFERENCES transcriptions(id),
  task TEXT NOT NULL,
  deliverable TEXT,
  owner VARCHAR(255),
  due_date VARCHAR(64),
  status VARCHAR(16) DEFAULT 'open',
  created_at DATETIME,
  completed_at DATETIME
);

CREATE TABLE IF NOT EXISTS live_sessions (
  session_id VARCHAR(64) PRIMARY KEY,
  meeting_id INTEGER NOT NULL REFERENCES transcriptions(id),
  language VARCHAR(8),
  source VARCHAR(32),
  participants TEXT,
  template VARCHAR(32),
  started_at DATETIME,
  last_sequence INTEGER NOT NULL DEFAULT -1,
  audio_path VARCHAR(1024),
  total_bytes INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'created',
  updated_at DATETIME
);

CREATE TABLE IF NOT EXISTS transcription_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transcription_id INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL,
  source_size INTEGER,
  source_mtime REAL,
  offset REAL,
  duration REAL,
  text TEXT,
  segments TEXT,
  language TEXT,
  provider TEXT,
  device TEXT,
  model TEXT,
  created_at DATETIME
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  applied_at DATETIME
);
`;

// Indexes run after legacy column backfill so legacy tables missing new columns do not fail.
const INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS ix_transcriptions_created_at ON transcriptions (created_at);
CREATE INDEX IF NOT EXISTS ix_transcriptions_status ON transcriptions (status);
CREATE INDEX IF NOT EXISTS ix_transcriptions_job_state ON transcriptions (job_state);
CREATE INDEX IF NOT EXISTS ix_transcriptions_folder ON transcriptions (folder);
CREATE INDEX IF NOT EXISTS ix_tasks_meeting_id ON tasks (meeting_id);
CREATE INDEX IF NOT EXISTS ix_live_sessions_meeting_id ON live_sessions (meeting_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_transcription_chunks_job_chunk
  ON transcription_chunks (transcription_id, chunk_index);
`;

function ensureColumns(sqlite: Database, table: string, defs: ColumnDef[]): void {
  const existing = new Set(
    (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );
  for (const column of defs) {
    if (!existing.has(column.name)) {
      sqlite.exec(`ALTER TABLE "${table}" ADD COLUMN "${column.name}" ${column.definition}`);
    }
  }
}

/** Idempotent schema initializer compatible with existing Python SQLite databases. */
export function initSchema(sqlite: Database): void {
  sqlite.exec(CREATE_TABLES_SQL);
  ensureColumns(sqlite, 'transcriptions', TRANSCRIPTION_COLUMNS);
  ensureColumns(sqlite, 'tasks', TASK_COLUMNS);
  ensureColumns(sqlite, 'live_sessions', LIVE_SESSION_COLUMNS);
  ensureColumns(sqlite, 'transcription_chunks', CHUNK_COLUMNS);
  sqlite.exec(INDEXES_SQL);

  const now = new Date().toISOString();
  const insertMigration = sqlite.prepare(
    'INSERT OR IGNORE INTO schema_migrations (name, applied_at) VALUES (?, ?)',
  );
  for (const name of [
    '0001_initial_schema_compatible_with_python',
    '0002_pipeline_job_columns',
    '0003_transcription_chunks_checkpoint',
  ]) {
    insertMigration.run(name, now);
  }
}
