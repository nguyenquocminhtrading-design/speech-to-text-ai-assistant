import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type BetterSqlite3 from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { initSchema } from './migrate.js';
import * as schema from './schema.js';

export interface DbHandle {
  path: string;
  sqlite: BetterSqlite3.Database;
  db: BetterSQLite3Database<typeof schema>;
  close(): void;
}

export function openDatabase(dbPath: string): DbHandle {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('synchronous = NORMAL');
  initSchema(sqlite);
  const db = drizzle(sqlite, { schema });
  return {
    path: dbPath,
    sqlite,
    db,
    close() {
      if (sqlite.open) sqlite.close();
    },
  };
}

export type AppDatabase = BetterSQLite3Database<typeof schema>;
export { schema };
