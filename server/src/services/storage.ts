import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { AppConfig } from '../config.js';

export interface MigrationReport {
  legacy_path: string;
  target_path: string;
  migrated_transcriptions: number;
  migrated_tasks: number;
  skipped_transcriptions: number;
  skipped_tasks: number;
  backup_legacy: string | null;
  backup_target: string | null;
}

export interface BackupOptions {
  dbPath?: string;
  backupDir?: string;
  keep?: number;
}

export interface MigrationOptions {
  legacyPath?: string;
  targetPath?: string;
  backupDir?: string;
}

export interface StorageService {
  ensureDirs(): void;
  isWritable(dir?: string): boolean;
  backupDatabase(reason?: string, opts?: BackupOptions): Promise<string | null>;
  ensureDailyBackup(opts?: BackupOptions): Promise<string | null>;
  moveToTrash(filePath: string, trashDir?: string): string | null;
  migrateLegacyData(opts?: MigrationOptions): Promise<MigrationReport>;
  audioTrashDir: string;
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function stamp(date = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-` +
    `${pad(date.getMilliseconds(), 3)}`
  );
}

function backupPrefixStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function listBackupFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith('laxis-') && name.endsWith('.db'))
    .map((name) => path.join(dir, name));
}

function tableNames(conn: Database.Database): Set<string> {
  const rows = conn
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function tableColumns(conn: Database.Database, table: string): string[] {
  const rows = conn.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function bindValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

export function createStorage(config: AppConfig): StorageService {
  const audioTrashDir = path.join(config.audioDir, '_trash');

  function ensureDirs(): void {
    for (const dir of [
      config.dataDir,
      config.audioDir,
      config.backupDir,
      config.modelsDir,
      config.logsDir,
      config.trashDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  function isWritable(dir?: string): boolean {
    try {
      fs.accessSync(dir ?? config.audioDir, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  function resolveBackupDir(dbPath: string, override?: string): string {
    if (override) return path.resolve(override);
    if (samePath(dbPath, config.dbPath)) return config.backupDir;
    return path.join(path.dirname(dbPath), 'backups');
  }

  async function backupDatabase(reason = 'manual', opts: BackupOptions = {}): Promise<string | null> {
    const source = path.resolve(opts.dbPath ?? config.dbPath);
    if (!fs.existsSync(source)) return null;
    const destDir = resolveBackupDir(source, opts.backupDir);
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, `laxis-${stamp()}-${reason}.db`);

    const sourceConn = new Database(source);
    try {
      await sourceConn.backup(dest);
    } finally {
      sourceConn.close();
    }

    let integrity: unknown;
    const checkConn = new Database(dest, { readonly: true });
    try {
      const row = checkConn.prepare('PRAGMA integrity_check').get() as
        | Record<string, unknown>
        | undefined;
      integrity = row ? Object.values(row)[0] : undefined;
    } finally {
      checkConn.close();
      // The copied DB inherits WAL mode from the source; remove sidecar files created by the check.
      for (const suffix of ['-wal', '-shm']) {
        try {
          fs.rmSync(`${dest}${suffix}`, { force: true });
        } catch {
          // best effort cleanup
        }
      }
    }
    if (integrity !== 'ok') {
      fs.rmSync(dest, { force: true });
      throw new Error(`Backup integrity check failed: ${String(integrity)}`);
    }

    const keep = Math.max(1, opts.keep ?? config.backupKeep);
    const backups = listBackupFiles(destDir)
      .map((file) => {
        try {
          return { file, mtime: fs.statSync(file).mtimeMs };
        } catch {
          return { file, mtime: 0 };
        }
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of backups.slice(keep)) {
      try {
        fs.unlinkSync(old.file);
      } catch {
        // best effort pruning
      }
    }
    return dest;
  }

  async function ensureDailyBackup(opts: BackupOptions = {}): Promise<string | null> {
    const source = path.resolve(opts.dbPath ?? config.dbPath);
    if (!fs.existsSync(source)) return null;
    const destDir = resolveBackupDir(source, opts.backupDir);
    const existing = listBackupFiles(destDir);
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const file of existing) {
      try {
        if (fs.statSync(file).mtimeMs >= cutoff) return null;
      } catch {
        // ignore unreadable backup file
      }
    }
    return backupDatabase('startup', { ...opts, dbPath: source, backupDir: destDir });
  }

  function moveToTrash(filePath: string, trashDir: string = config.trashDir): string | null {
    const source = path.resolve(filePath);
    if (!fs.existsSync(source) || !fs.statSync(source).isFile()) return null;
    try {
      fs.mkdirSync(trashDir, { recursive: true });
      const dest = path.join(trashDir, `${stamp()}-${path.basename(source)}`);
      try {
        fs.renameSync(source, dest);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
          fs.copyFileSync(source, dest);
          fs.unlinkSync(source);
        } else {
          throw error;
        }
      }
      return dest;
    } catch {
      return null;
    }
  }

  async function migrateLegacyData(opts: MigrationOptions = {}): Promise<MigrationReport> {
    const legacyPath = path.resolve(opts.legacyPath ?? config.legacyDbPath);
    const targetPath = path.resolve(opts.targetPath ?? config.dbPath);
    const report: MigrationReport = {
      legacy_path: legacyPath,
      target_path: targetPath,
      migrated_transcriptions: 0,
      migrated_tasks: 0,
      skipped_transcriptions: 0,
      skipped_tasks: 0,
      backup_legacy: null,
      backup_target: null,
    };
    if (!fs.existsSync(legacyPath) || samePath(legacyPath, targetPath)) {
      return report;
    }
    if (!fs.existsSync(targetPath)) {
      return report;
    }
    const backupDir = path.resolve(opts.backupDir ?? resolveBackupDir(targetPath));

    fs.mkdirSync(backupDir, { recursive: true });
    const legacyBackup = path.join(backupDir, `legacy-${backupPrefixStamp()}.db`);
    try {
      const readonlySource = new Database(legacyPath, { readonly: true, fileMustExist: true });
      try {
        await readonlySource.backup(legacyBackup);
      } finally {
        readonlySource.close();
      }
    } catch {
      const sourceConn = new Database(legacyPath);
      try {
        await sourceConn.backup(legacyBackup);
      } finally {
        sourceConn.close();
      }
    }
    report.backup_legacy = legacyBackup;
    report.backup_target = await backupDatabase('pre-migration', {
      dbPath: targetPath,
      backupDir,
    });

    const src = new Database(legacyPath, { readonly: true, fileMustExist: true });
    const dst = new Database(targetPath);
    dst.pragma('busy_timeout = 5000');
    try {
      const srcTables = tableNames(src);
      const dstTables = tableNames(dst);
      if (!srcTables.has('transcriptions') || !dstTables.has('transcriptions')) {
        return report;
      }

      const srcColumns = tableColumns(src, 'transcriptions');
      const dstColumns = tableColumns(dst, 'transcriptions');
      const common = srcColumns.filter((column) => dstColumns.includes(column));
      const existingRows = dst
        .prepare('SELECT id, title, created_at FROM transcriptions')
        .all() as Array<{ id: number; title: string | null; created_at: string | null }>;
      const existing = new Set<string>();
      const existingIds = new Set<number>();
      const existingKeyToId = new Map<string, number>();
      for (const row of existingRows) {
        const key = JSON.stringify([row.title ?? null, row.created_at ?? null]);
        existing.add(key);
        existingIds.add(row.id);
        existingKeyToId.set(key, row.id);
      }
      const targetEmpty = existingIds.size === 0;
      const idMap = new Map<number, number>();

      const sourceRows = src.prepare('SELECT * FROM transcriptions').all() as Array<
        Record<string, unknown>
      >;

      dst.exec('BEGIN');
      try {
        for (const row of sourceRows) {
          const key = JSON.stringify([row.title ?? null, row.created_at ?? null]);
          const oldId = Number(row.id);
          if (existing.has(key) && !targetEmpty) {
            const mapped = existingKeyToId.get(key);
            if (mapped !== undefined) idMap.set(oldId, mapped);
            report.skipped_transcriptions += 1;
            continue;
          }
          if (targetEmpty && common.includes('id')) {
            const placeholders = common.map(() => '?').join(',');
            const colsSql = common.map((c) => `"${c}"`).join(',');
            dst
              .prepare(`INSERT INTO transcriptions (${colsSql}) VALUES (${placeholders})`)
              .run(...common.map((c) => bindValue(row[c])));
            idMap.set(oldId, oldId);
          } else {
            const insertCols = common.filter((c) => c !== 'id');
            const placeholders = insertCols.map(() => '?').join(',');
            const colsSql = insertCols.map((c) => `"${c}"`).join(',');
            const result = dst
              .prepare(`INSERT INTO transcriptions (${colsSql}) VALUES (${placeholders})`)
              .run(...insertCols.map((c) => bindValue(row[c])));
            idMap.set(oldId, Number(result.lastInsertRowid));
          }
          existing.add(key);
          report.migrated_transcriptions += 1;
        }

        if (srcTables.has('tasks') && dstTables.has('tasks')) {
          const srcTaskCols = tableColumns(src, 'tasks');
          const dstTaskCols = tableColumns(dst, 'tasks');
          const taskCommon = srcTaskCols.filter((column) => dstTaskCols.includes(column));
          const existingTaskRows = dst
            .prepare('SELECT meeting_id, task FROM tasks')
            .all() as Array<{ meeting_id: number | null; task: string | null }>;
          const existingTasks = new Set<string>();
          for (const row of existingTaskRows) {
            existingTasks.add(JSON.stringify([row.meeting_id ?? null, row.task ?? null]));
          }
          const dstTaskIds = dst.prepare('SELECT id FROM tasks').all() as Array<{ id: number }>;
          const tasksEmpty = dstTaskIds.length === 0;
          const sourceTasks = src.prepare('SELECT * FROM tasks').all() as Array<
            Record<string, unknown>
          >;
          for (const row of sourceTasks) {
            const oldMidRaw = row.meeting_id;
            const oldMid = oldMidRaw === null || oldMidRaw === undefined ? null : Number(oldMidRaw);
            if (oldMid !== null && !idMap.has(oldMid)) {
              report.skipped_tasks += 1;
              continue;
            }
            const newMid = oldMid !== null ? (idMap.get(oldMid) ?? null) : null;
            const key = JSON.stringify([newMid, row.task ?? null]);
            if (existingTasks.has(key) && !tasksEmpty) {
              report.skipped_tasks += 1;
              continue;
            }
            const copy: Record<string, unknown> = { ...row };
            if (oldMid !== null && newMid !== null) {
              copy.meeting_id = newMid;
            }
            if (!tasksEmpty) {
              delete copy.id;
            }
            const cols = taskCommon.filter((c) => Object.prototype.hasOwnProperty.call(copy, c));
            const placeholders = cols.map(() => '?').join(',');
            const colsSql = cols.map((c) => `"${c}"`).join(',');
            dst
              .prepare(`INSERT INTO tasks (${colsSql}) VALUES (${placeholders})`)
              .run(...cols.map((c) => bindValue(copy[c])));
            existingTasks.add(key);
            report.migrated_tasks += 1;
          }
        }
        dst.exec('COMMIT');
      } catch (error) {
        dst.exec('ROLLBACK');
        throw error;
      }
    } finally {
      src.close();
      dst.close();
    }
    return report;
  }

  return {
    ensureDirs,
    isWritable,
    backupDatabase,
    ensureDailyBackup,
    moveToTrash,
    migrateLegacyData,
    audioTrashDir,
  };
}
