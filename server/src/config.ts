import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  DEFAULT_GROQ_MODELS,
  DEFAULT_INSIGHTS_MODELS,
  DEFAULT_PROVIDER_ORDER,
  DEFAULT_ZIPFORMER_MODEL,
} from './constants.js';

export interface AppConfig {
  nodeEnv: string;
  host: string;
  port: number;
  logLevel: string;
  dataDir: string;
  dbPath: string;
  databaseUrl: string | null;
  dbOverridden: boolean;
  audioDir: string;
  backupDir: string;
  modelsDir: string;
  logsDir: string;
  trashDir: string;
  legacyDbPath: string;
  maxUploadBytes: number;
  frontendOrigins: string[];
  localToken: string | null;
  groqApiKey: string | null;
  openaiApiKey: string | null;
  groqBaseUrl: string | null;
  groqUsageLimitMinutes: number;
  groqModels: string[];
  providerOrder: string[];
  sttMaxRetries: number;
  openaiTimeoutSeconds: number;
  localWorkerUrl: string;
  localWorkerTimeoutSeconds: number;
  transcriptionPromptVi: string | null;
  transcriptionPromptEn: string | null;
  insightsModels: string[];
  openaiInsightsModel: string | null;
  localWhisperModel: string;
  localZipformerModel: string;
  workerPollSeconds: number;
  jobStaleSeconds: number;
  maxJobAttempts: number;
  backupKeep: number;
  ffmpegPath: string;
  ffprobePath: string;
  nvidiaSmiPath: string;
  disableLegacyMigration: boolean;
  disableStoragePrep: boolean;
}

const emptyToUndef = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const optString = z.preprocess(emptyToUndef, z.string().optional());
const defString = (fallback: string) =>
  z.preprocess(emptyToUndef, z.string().default(fallback));
const optInt = (min = 0) =>
  z.preprocess(emptyToUndef, z.coerce.number().int().min(min).optional());
const defInt = (fallback: number, min = 0) =>
  z.preprocess(emptyToUndef, z.coerce.number().int().min(min).default(fallback));
const defFloat = (fallback: number, min = 0) =>
  z.preprocess(emptyToUndef, z.coerce.number().min(min).default(fallback));

const envSchema = z.object({
  NODE_ENV: defString('development'),
  HOST: defString('127.0.0.1'),
  PORT: z.preprocess(
    emptyToUndef,
    z.coerce.number().int().min(1).max(65535).default(8000),
  ),
  LOG_LEVEL: defString('info'),
  LAXIS_DATA_DIR: optString,
  DATABASE_URL: optString,
  DB_PATH: optString,
  AUDIO_STORAGE_PATH: optString,
  LEGACY_DB_PATH: optString,
  MAX_UPLOAD_BYTES: defInt(500 * 1024 * 1024, 1),
  FRONTEND_ORIGINS: defString('http://localhost:3000,http://127.0.0.1:3000'),
  LAXIS_LOCAL_TOKEN: optString,
  GROQ_API_KEY: optString,
  OPENAI_API_KEY: optString,
  GROQ_BASE_URL: optString,
  GROQ_USAGE_LIMIT_MINUTES: defInt(120, 1),
  STT_GROQ_MODELS: optString,
  STT_PROVIDER_ORDER: optString,
  STT_MAX_RETRIES: defInt(3, 1),
  OPENAI_TIMEOUT_SECONDS: defFloat(120, 1),
  LOCAL_WORKER_URL: defString('http://127.0.0.1:8765'),
  LOCAL_WORKER_TIMEOUT_SECONDS: defFloat(600, 1),
  OPENAI_TRANSCRIPTION_PROMPT_VI: optString,
  OPENAI_TRANSCRIPTION_PROMPT_EN: optString,
  OPENAI_INSIGHTS_MODEL: optString,
  WORKER_POLL_SECONDS: defFloat(0.5, 0.01),
  JOB_STALE_SECONDS: defFloat(15 * 60, 1),
  MAX_JOB_ATTEMPTS: defInt(3, 1),
  BACKUP_KEEP: defInt(10, 1),
  FFMPEG_PATH: defString('ffmpeg'),
  FFPROBE_PATH: defString('ffprobe'),
  NVIDIA_SMI_PATH: defString('nvidia-smi'),
  DISABLE_LEGACY_MIGRATION: optString,
  DISABLE_STORAGE_PREP: optString,
  LOCAL_WHISPER_MODEL: defString('small'),
  LOCAL_ZIPFORMER_MODEL: defString(DEFAULT_ZIPFORMER_MODEL),
});

function parseList(raw: string | undefined, fallback: readonly string[]): string[] {
  const items = (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : [...fallback];
}

export function resolveDataDir(env: NodeJS.ProcessEnv): string {
  const raw = env.LAXIS_DATA_DIR?.trim();
  if (raw) {
    return path.resolve(raw);
  }
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    return path.resolve(base, 'LaxisAssistant');
  }
  return path.resolve(os.homedir(), '.laxis-assistant');
}

function databaseFileFromUrl(raw: string): string {
  if (!raw.startsWith('sqlite:///')) {
    throw new Error('Unsupported non-sqlite DATABASE_URL');
  }
  return path.resolve(raw.slice('sqlite:///'.length));
}

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT_ROOT = path.resolve(SERVER_ROOT, '..');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const e = parsed.data;

  const dataDir = resolveDataDir(env);
  const databaseUrl = e.DATABASE_URL ?? null;
  let dbPath: string;
  if (e.DB_PATH) {
    dbPath = path.resolve(e.DB_PATH);
  } else if (databaseUrl) {
    dbPath = databaseFileFromUrl(databaseUrl);
  } else {
    dbPath = path.join(dataDir, 'database.db');
  }

  const audioDir = e.AUDIO_STORAGE_PATH
    ? path.resolve(e.AUDIO_STORAGE_PATH)
    : path.join(dataDir, 'audio');
  const legacyDbPath = e.LEGACY_DB_PATH
    ? path.resolve(e.LEGACY_DB_PATH)
    : path.join(PROJECT_ROOT, 'backend', 'database.db');

  const frontendOrigins = parseList(e.FRONTEND_ORIGINS, [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]);

  return {
    nodeEnv: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    dataDir,
    dbPath,
    databaseUrl,
    dbOverridden: Boolean(e.DB_PATH || e.DATABASE_URL),
    audioDir,
    backupDir: path.join(dataDir, 'backups'),
    modelsDir: path.join(dataDir, 'models'),
    logsDir: path.join(dataDir, 'logs'),
    trashDir: path.join(dataDir, 'trash'),
    legacyDbPath,
    maxUploadBytes: e.MAX_UPLOAD_BYTES,
    frontendOrigins,
    localToken: e.LAXIS_LOCAL_TOKEN ?? null,
    groqApiKey: e.GROQ_API_KEY ?? null,
    openaiApiKey: e.OPENAI_API_KEY ?? null,
    groqBaseUrl: e.GROQ_BASE_URL ?? null,
    groqUsageLimitMinutes: e.GROQ_USAGE_LIMIT_MINUTES,
    groqModels: parseList(e.STT_GROQ_MODELS, DEFAULT_GROQ_MODELS),
    providerOrder: parseList(e.STT_PROVIDER_ORDER, DEFAULT_PROVIDER_ORDER),
    sttMaxRetries: e.STT_MAX_RETRIES,
    openaiTimeoutSeconds: e.OPENAI_TIMEOUT_SECONDS,
    localWorkerUrl: e.LOCAL_WORKER_URL.replace(/\/+$/, ''),
    localWorkerTimeoutSeconds: e.LOCAL_WORKER_TIMEOUT_SECONDS,
    transcriptionPromptVi: e.OPENAI_TRANSCRIPTION_PROMPT_VI ?? null,
    transcriptionPromptEn: e.OPENAI_TRANSCRIPTION_PROMPT_EN ?? null,
    insightsModels: [...DEFAULT_INSIGHTS_MODELS],
    openaiInsightsModel: e.OPENAI_INSIGHTS_MODEL ?? null,
    localWhisperModel: e.LOCAL_WHISPER_MODEL,
    localZipformerModel: e.LOCAL_ZIPFORMER_MODEL,
    workerPollSeconds: e.WORKER_POLL_SECONDS,
    jobStaleSeconds: e.JOB_STALE_SECONDS,
    maxJobAttempts: e.MAX_JOB_ATTEMPTS,
    backupKeep: e.BACKUP_KEEP,
    ffmpegPath: e.FFMPEG_PATH,
    ffprobePath: e.FFPROBE_PATH,
    nvidiaSmiPath: e.NVIDIA_SMI_PATH,
    disableLegacyMigration: e.DISABLE_LEGACY_MIGRATION === '1',
    disableStoragePrep: e.DISABLE_STORAGE_PREP === '1',
  };
}

export function isCanonicalDbPath(config: AppConfig): boolean {
  const canonical = path.resolve(config.dataDir, 'database.db');
  const target = path.resolve(config.dbPath);
  return process.platform === 'win32'
    ? canonical.toLowerCase() === target.toLowerCase()
    : canonical === target;
}

export { SERVER_ROOT, PROJECT_ROOT };
