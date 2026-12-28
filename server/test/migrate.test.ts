import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/client.js';
import { createStorage } from '../src/services/storage.js';
import { makeTestConfig, makeTempDir, removeDir } from './helpers.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..', '..');
const LEGACY_DB = path.resolve(PROJECT_ROOT, 'backend', 'database.db');

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function countRows(dbPath: string): {
  transcriptions: number;
  tasks: number;
  id15: Record<string, unknown> | undefined;
  columns: string[];
  jobAttemptsId15: number | undefined;
} {
  const conn = new Database(dbPath, { readonly: true });
  try {
    const transcriptions = (
      conn.prepare('SELECT COUNT(*) AS c FROM transcriptions').get() as { c: number }
    ).c;
    const tasks = (conn.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }).c;
    const id15 = conn
      .prepare('SELECT id, status, title, transcribed_text FROM transcriptions WHERE id = 15')
      .get() as Record<string, unknown> | undefined;
    const columns = (
      conn.prepare('PRAGMA table_info(transcriptions)').all() as Array<{ name: string }>
    ).map((row) => row.name);
    const attempts = conn
      .prepare('SELECT job_attempts FROM transcriptions WHERE id = 15')
      .get() as { job_attempts: number } | undefined;
    return {
      transcriptions,
      tasks,
      id15,
      columns,
      jobAttemptsId15: attempts?.job_attempts,
    };
  } finally {
    conn.close();
  }
}

describe('Legacy migration and SQLite storage safety', () => {
  let tmpDir: string;
  let sourceHashBefore: string;
  let sourceMtimeBefore: number;

  beforeEach(() => {
    tmpDir = makeTempDir('laxis-migrate-');
    sourceHashBefore = sha256File(LEGACY_DB);
    sourceMtimeBefore = fs.statSync(LEGACY_DB).mtimeMs;
  });

  afterEach(() => {
    removeDir(tmpDir);
  });

  it('opens a copy of legacy backend/database.db with Drizzle-compatible schema intact', () => {
    const copyPath = path.join(tmpDir, 'legacy-copy.db');
    fs.copyFileSync(LEGACY_DB, copyPath);
    const handle = openDatabase(copyPath);
    handle.close();
    const counts = countRows(copyPath);
    expect(counts.transcriptions).toBe(15);
    expect(counts.tasks).toBe(22);
    expect(counts.id15?.id).toBe(15);
    expect(counts.id15?.status).toBe('processing');
    expect(String(counts.id15?.title)).toBe('Restored Recording');
    expect(String(counts.id15?.transcribed_text ?? '').length).toBe(8445);
    expect(counts.columns).toEqual(
      expect.arrayContaining([
        'job_state',
        'pipeline_stage',
        'job_attempts',
        'job_error',
        'last_heartbeat',
        'provider_used',
        'device_used',
      ]),
    );
    expect(counts.jobAttemptsId15).toBe(0);
    const conn = new Database(copyPath, { readonly: true });
    const tables = (
      conn.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    conn.close();
    expect(tables).toEqual(
      expect.arrayContaining([
        'transcriptions',
        'tasks',
        'live_sessions',
        'transcription_chunks',
        'schema_migrations',
      ]),
    );
  });

  it('migrates 15 transcriptions + 22 tasks preserving id 15 and is idempotent', async () => {
    const legacyCopy = path.join(tmpDir, 'legacy-source.db');
    fs.copyFileSync(LEGACY_DB, legacyCopy);
    const config = makeTestConfig(tmpDir);
    const targetHandle = openDatabase(config.dbPath);
    targetHandle.close();
    const storage = createStorage(config);

    const report1 = await storage.migrateLegacyData({
      legacyPath: legacyCopy,
      targetPath: config.dbPath,
      backupDir: config.backupDir,
    });
    expect(report1.migrated_transcriptions).toBe(15);
    expect(report1.migrated_tasks).toBe(22);
    expect(report1.skipped_transcriptions).toBe(0);
    expect(report1.skipped_tasks).toBe(0);
    expect(report1.backup_legacy && fs.existsSync(report1.backup_legacy)).toBe(true);
    expect(report1.backup_target && fs.existsSync(report1.backup_target)).toBe(true);

    const counts1 = countRows(config.dbPath);
    expect(counts1.transcriptions).toBe(15);
    expect(counts1.tasks).toBe(22);
    expect(counts1.id15?.id).toBe(15);
    expect(counts1.id15?.status).toBe('processing');
    expect(String(counts1.id15?.transcribed_text ?? '').length).toBe(8445);
    expect(counts1.jobAttemptsId15).toBe(0);

    const report2 = await storage.migrateLegacyData({
      legacyPath: legacyCopy,
      targetPath: config.dbPath,
      backupDir: config.backupDir,
    });
    expect(report2.migrated_transcriptions).toBe(0);
    expect(report2.skipped_transcriptions).toBe(15);
    expect(report2.migrated_tasks).toBe(0);
    expect(report2.skipped_tasks).toBe(22);
    const counts2 = countRows(config.dbPath);
    expect(counts2.transcriptions).toBe(15);
    expect(counts2.tasks).toBe(22);

    // Source DB is never modified by migration tests.
    expect(sha256File(LEGACY_DB)).toBe(sourceHashBefore);
    expect(fs.statSync(LEGACY_DB).mtimeMs).toBe(sourceMtimeBefore);
  });

  it('backupDatabase uses the sqlite backup API, passes integrity checks, and keeps N backups', async () => {
    const config = makeTestConfig(tmpDir);
    const handle = openDatabase(config.dbPath);
    handle.sqlite
      .prepare(
        "INSERT INTO transcriptions (title, language, status, created_at, updated_at) VALUES ('Backup row', 'vi', 'completed', ?, ?)",
      )
      .run(new Date().toISOString(), new Date().toISOString());
    handle.close();
    const storage = createStorage(config);

    const backups: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const backup = await storage.backupDatabase('test', {
        dbPath: config.dbPath,
        backupDir: config.backupDir,
        keep: 2,
      });
      expect(backup).not.toBeNull();
      if (backup) backups.push(backup);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const files = fs
      .readdirSync(config.backupDir)
      .filter((name) => name.startsWith('laxis-') && name.endsWith('.db'));
    expect(files.length).toBe(2);
    const sidecars = fs
      .readdirSync(config.backupDir)
      .filter((name) => name.endsWith('-wal') || name.endsWith('-shm'));
    expect(sidecars).toEqual([]);
    const newest = backups[2] as string;
    expect(fs.existsSync(newest)).toBe(true);

    const conn = new Database(newest, { readonly: true });
    try {
      const integrity = conn.prepare('PRAGMA integrity_check').get() as Record<string, unknown>;
      expect(Object.values(integrity)[0]).toBe('ok');
      const count = conn.prepare('SELECT COUNT(*) AS c FROM transcriptions').get() as {
        c: number;
      };
      expect(count.c).toBe(1);
    } finally {
      conn.close();
    }

    // ensureDailyBackup is a no-op when a recent backup already exists...
    const dailyNoop = await storage.ensureDailyBackup({
      dbPath: config.dbPath,
      backupDir: config.backupDir,
    });
    expect(dailyNoop).toBeNull();
    // ...and creates one when the directory is empty.
    const freshDir = path.join(tmpDir, 'fresh-backups');
    const daily = await storage.ensureDailyBackup({
      dbPath: config.dbPath,
      backupDir: freshDir,
    });
    expect(daily && fs.existsSync(daily)).toBe(true);
    expect(path.basename(daily as string)).toContain('-startup.db');
  });
});
