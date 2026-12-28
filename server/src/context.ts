import type BetterSqlite3 from 'better-sqlite3';
import type { AppConfig } from './config.js';
import type { AppDatabase } from './db/client.js';
import type { StorageService } from './services/storage.js';
import type { AudioService } from './services/audio.js';
import type { InsightsService } from './services/insights.js';
import type { SttRuntime } from './services/stt/index.js';
import type { Worker } from './services/jobs.js';

export interface AppContext {
  config: AppConfig;
  storage: StorageService;
  audio: AudioService;
  sqlite: BetterSqlite3.Database;
  db: AppDatabase;
  insights: InsightsService;
  stt: SttRuntime;
  worker: Worker;
}
