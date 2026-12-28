import fs from 'node:fs';
import type BetterSqlite3 from 'better-sqlite3';
import { eq, inArray } from 'drizzle-orm';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/client.js';
import { transcriptions } from '../db/schema.js';
import type { NewTranscriptionRow, TranscriptionRow } from '../db/schema.js';
import { errorMessage } from '../lib/errors.js';
import { detectLanguage } from './language.js';
import { applyInsightsToTranscription, createTasksForMeeting } from './records.js';
import type { InsightsService } from './insights.js';
import { parseDbTimestamp } from './serialize.js';
import type { StorageService } from './storage.js';
import type { AudioService } from './audio.js';
import type { SttRuntime } from './stt/index.js';
import type { LegacyJob, Segment, TranscribeFileResult, WebSpeechJob } from '../types.js';

export interface EnqueueOptions {
  filePath?: string;
  vocabularyHint?: string;
  template?: string;
}

export interface RecoverResult {
  recovered: number[];
  failed: number[];
}

export interface Worker {
  readonly activeJobs: Set<number>;
  enqueue(transcriptionId: number, opts?: EnqueueOptions): void;
  recoverIncomplete(): RecoverResult;
  tick(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
  wake(): void;
  scheduleWebSpeech(job: WebSpeechJob): void;
  processTranscription(
    transcriptionId: number,
    filePath: string,
    language: string,
    vocabularyHint: string,
    template: string,
  ): Promise<void>;
  processLegacyTranscriptRecovery(
    transcriptionId: number,
    language?: string,
    template?: string,
  ): Promise<void>;
  processWebSpeechFinalization(job: WebSpeechJob): Promise<void>;
}

export interface WorkerDeps {
  config: AppConfig;
  sqlite: BetterSqlite3.Database;
  db: AppDatabase;
  storage: StorageService;
  audio: AudioService;
  insights: InsightsService;
  stt: Pick<SttRuntime, 'transcribeFile'>;
}

interface ClaimedJob {
  id: number;
  file_path: string;
  language: string;
  vocabulary_hint: string;
  template: string;
}

interface QueuedRow {
  id: number;
  original_audio_path: string | null;
  language: string | null;
  participants: string | null;
  template: string | null;
}

interface RunningRow {
  id: number;
  job_attempts: number | null;
  last_heartbeat: string | null;
  updated_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function hasAudioFile(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function createJobWorker(deps: WorkerDeps): Worker {
  const { config, sqlite, db, audio, insights, stt } = deps;
  const activeJobs = new Set<number>();
  const pendingLegacy: LegacyJob[] = [];
  const pendingWebSpeech: WebSpeechJob[] = [];

  let running = false;
  let timer: NodeJS.Timeout | null = null;
  let ticking = false;
  let rerun = false;
  let currentTick: Promise<void> | null = null;

  function getRow(id: number): TranscriptionRow | undefined {
    return db.select().from(transcriptions).where(eq(transcriptions.id, id)).get();
  }

  function updateRow(id: number, values: Partial<NewTranscriptionRow>): void {
    db.update(transcriptions).set(values).where(eq(transcriptions.id, id)).run();
  }

  function enqueue(transcriptionId: number, opts: EnqueueOptions = {}): void {
    const row = getRow(transcriptionId);
    if (!row) return;
    const now = nowIso();
    const values: Partial<NewTranscriptionRow> = {
      status: 'processing',
      pipelineStage: 'queued',
      jobState: 'queued',
      jobError: null,
      errorMessage: null,
      updatedAt: now,
    };
    if (opts.filePath && !row.originalAudioPath) values.originalAudioPath = opts.filePath;
    if (opts.vocabularyHint && !row.participants) values.participants = opts.vocabularyHint;
    if (opts.template) values.template = opts.template;
    updateRow(transcriptionId, values);
    wake();
  }

  function claimNextJob(): ClaimedJob | null {
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const staleMs = config.jobStaleSeconds * 1000;
    const claim = sqlite.transaction((): ClaimedJob | null => {
      const runningRows = sqlite
        .prepare(
          "SELECT id, job_attempts, last_heartbeat, updated_at FROM transcriptions WHERE job_state = 'running'",
        )
        .all() as RunningRow[];
      for (const row of runningRows) {
        const heartbeatRaw = row.last_heartbeat || row.updated_at || null;
        const heartbeat = parseDbTimestamp(heartbeatRaw);
        if (heartbeat === null || nowDate.getTime() - heartbeat <= staleMs) {
          continue;
        }
        if ((row.job_attempts ?? 0) >= config.maxJobAttempts) {
          sqlite
            .prepare(
              `UPDATE transcriptions SET
                 status = 'failed', job_state = 'failed', pipeline_stage = 'failed',
                 error_message = ?, job_error = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(
              'Processing timed out repeatedly.',
              'Processing timed out repeatedly.',
              now,
              row.id,
            );
        } else {
          sqlite
            .prepare(
              `UPDATE transcriptions SET
                 job_state = 'queued', status = 'processing', pipeline_stage = 'queued',
                 last_heartbeat = NULL, updated_at = ?
               WHERE id = ?`,
            )
            .run(now, row.id);
        }
      }

      for (;;) {
        const row = sqlite
          .prepare(
            `SELECT id, original_audio_path, language, participants, template
             FROM transcriptions WHERE job_state = 'queued'
             ORDER BY updated_at ASC, id ASC LIMIT 1`,
          )
          .get() as QueuedRow | undefined;
        if (!row) return null;
        if (!hasAudioFile(row.original_audio_path)) {
          sqlite
            .prepare(
              `UPDATE transcriptions SET
                 status = 'failed', job_state = 'failed', pipeline_stage = 'failed',
                 error_message = ?, job_error = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run('Audio file is missing.', 'Audio file is missing.', now, row.id);
          continue;
        }
        sqlite
          .prepare(
            `UPDATE transcriptions SET
               job_state = 'running', status = 'processing', pipeline_stage = 'transcribing',
               job_attempts = COALESCE(job_attempts, 0) + 1,
               job_error = NULL, error_message = NULL,
               last_heartbeat = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(now, now, row.id);
        return {
          id: row.id,
          file_path: row.original_audio_path as string,
          language: row.language || 'auto',
          vocabulary_hint: row.participants || '',
          template: row.template || 'standard',
        };
      }
    });
    return claim();
  }

  async function processTranscription(
    transcriptionId: number,
    filePath: string,
    language: string,
    vocabularyHint: string,
    template: string,
  ): Promise<void> {
    if (activeJobs.has(transcriptionId)) return;
    activeJobs.add(transcriptionId);
    try {
      const existing = getRow(transcriptionId);
      if (!existing) return;
      updateRow(transcriptionId, {
        status: 'processing',
        jobState: 'running',
        pipelineStage: 'transcribing',
        jobError: null,
        errorMessage: null,
        lastHeartbeat: nowIso(),
        updatedAt: nowIso(),
        originalAudioPath: filePath,
      });

      const actualDuration = await audio.getDuration(filePath);
      if (actualDuration > 0) {
        updateRow(transcriptionId, {
          durationSeconds: Math.max(1, Math.round(actualDuration)),
          updatedAt: nowIso(),
        });
      }

      const result: TranscribeFileResult = await stt.transcribeFile({
        transcriptionId,
        filePath,
        language,
        vocabularyHint,
      });
      const resolvedLanguage =
        result.language || (language === 'auto' ? 'vi' : language);

      updateRow(transcriptionId, {
        language: resolvedLanguage,
        transcribedText: result.text,
        providerUsed: result.provider_used,
        deviceUsed: result.device_used,
        segments: JSON.stringify(result.segments ?? []),
        updatedAt: nowIso(),
      });

      updateRow(transcriptionId, {
        pipelineStage: 'diarizing',
        lastHeartbeat: nowIso(),
        updatedAt: nowIso(),
      });
      let rawSegments: Segment[] = Array.isArray(result.segments) ? result.segments : [];
      if (rawSegments.length > 0) {
        try {
          rawSegments = await insights.diarizeSegmentsWithAi(
            rawSegments,
            resolvedLanguage,
            vocabularyHint,
          );
          updateRow(transcriptionId, {
            segments: JSON.stringify(rawSegments),
            updatedAt: nowIso(),
          });
        } catch {
          // Diarization is best-effort: keep raw segments with default speaker.
        }
      }

      updateRow(transcriptionId, {
        pipelineStage: 'analyzing',
        lastHeartbeat: nowIso(),
        updatedAt: nowIso(),
      });

      let insightsError: string | null = null;
      if (result.text) {
        try {
          const normalized = await insights.generateInsights(
            result.text,
            resolvedLanguage,
            template,
          );
          applyInsightsToTranscription(sqlite, transcriptionId, normalized);
          createTasksForMeeting(sqlite, transcriptionId, normalized.action_items);
        } catch {
          insightsError = 'Transcript completed, but insights generation failed.';
          updateRow(transcriptionId, {
            errorMessage: insightsError,
            updatedAt: nowIso(),
          });
        }
      }

      const completed = Boolean(result.text);
      updateRow(transcriptionId, {
        status: completed ? 'completed' : 'failed',
        jobState: completed ? 'done' : 'failed',
        pipelineStage: completed ? 'completed' : 'failed',
        jobError: completed ? null : 'No speech detected.',
        errorMessage: completed ? insightsError : 'No speech detected.',
        lastHeartbeat: nowIso(),
        updatedAt: nowIso(),
      });
    } catch (error) {
      const message = errorMessage(error).slice(0, 1000);
      try {
        updateRow(transcriptionId, {
          status: 'failed',
          jobState: 'failed',
          pipelineStage: 'failed',
          jobError: message,
          errorMessage: message,
          lastHeartbeat: nowIso(),
          updatedAt: nowIso(),
        });
      } catch {
        // ignore secondary persistence failure
      }
    } finally {
      activeJobs.delete(transcriptionId);
    }
  }

  async function processLegacyTranscriptRecovery(
    transcriptionId: number,
    language = 'auto',
    template = 'standard',
  ): Promise<void> {
    const row = getRow(transcriptionId);
    if (!row) return;
    try {
      const text = (row.transcribedText || '').trim();
      if (!text) {
        updateRow(transcriptionId, {
          status: 'failed',
          errorMessage: 'Recovered incomplete record: no transcript',
          updatedAt: nowIso(),
        });
        return;
      }
      const resolvedLanguage =
        language === 'vi' || language === 'en' ? language : detectLanguage(text);
      updateRow(transcriptionId, { language: resolvedLanguage, updatedAt: nowIso() });
      try {
        const normalized = await insights.generateInsights(text, resolvedLanguage, template);
        applyInsightsToTranscription(sqlite, transcriptionId, normalized);
        createTasksForMeeting(sqlite, transcriptionId, normalized.action_items);
        updateRow(transcriptionId, { errorMessage: null, updatedAt: nowIso() });
      } catch {
        // Keep the transcript and its original speaker/timing segments for retry.
        updateRow(transcriptionId, {
          errorMessage: 'Transcript recovered, but insights generation failed.',
          updatedAt: nowIso(),
        });
      }
      updateRow(transcriptionId, { status: 'completed', updatedAt: nowIso() });
    } catch (error) {
      const message = errorMessage(error).slice(0, 900);
      const current = getRow(transcriptionId);
      if (current) {
        updateRow(transcriptionId, {
          errorMessage: `Transcript recovered, but insights generation failed: ${message}`,
          status: (current.transcribedText || '').trim() ? 'completed' : 'failed',
          updatedAt: nowIso(),
        });
      }
    }
  }

  async function processWebSpeechFinalization(job: WebSpeechJob): Promise<void> {
    const row = getRow(job.itemId);
    if (!row) return;
    try {
      let resolvedLanguage = job.language;
      if (resolvedLanguage !== 'vi' && resolvedLanguage !== 'en') {
        resolvedLanguage = detectLanguage(job.text || '');
        updateRow(job.itemId, { language: resolvedLanguage, updatedAt: nowIso() });
      }

      if (Array.isArray(job.segments) && job.segments.length > 0) {
        let finalSegments = job.segments;
        try {
          finalSegments = await insights.diarizeSegmentsWithAi(
            finalSegments,
            resolvedLanguage,
            job.participants,
          );
        } catch {
          // keep un-diarized segments
        }
        updateRow(job.itemId, {
          segments: JSON.stringify(finalSegments),
          updatedAt: nowIso(),
        });
      } else {
        updateRow(job.itemId, {
          segments: JSON.stringify([
            {
              start: 0.0,
              end: Number(row.durationSeconds ?? 0),
              text: job.text,
              speaker: 'Speaker 1',
            },
          ]),
          updatedAt: nowIso(),
        });
      }

      if (job.text && job.text.length >= 10) {
        try {
          const normalized = await insights.generateInsights(
            job.text,
            resolvedLanguage,
            job.template,
          );
          applyInsightsToTranscription(sqlite, job.itemId, normalized);
          createTasksForMeeting(sqlite, job.itemId, normalized.action_items);
        } catch {
          updateRow(job.itemId, {
            errorMessage: 'Transcript saved, but insights generation failed.',
            updatedAt: nowIso(),
          });
        }
      }

      if (job.text) {
        updateRow(job.itemId, { status: 'completed', updatedAt: nowIso() });
      } else {
        updateRow(job.itemId, {
          status: 'failed',
          errorMessage: 'No speech detected.',
          updatedAt: nowIso(),
        });
      }
    } catch (error) {
      updateRow(job.itemId, {
        status: 'failed',
        errorMessage: errorMessage(error).slice(0, 1000),
        updatedAt: nowIso(),
      });
    }
  }

  function recoverIncomplete(): RecoverResult {
    const recovered: number[] = [];
    const failed: number[] = [];
    const rows = db
      .select()
      .from(transcriptions)
      .where(inArray(transcriptions.status, ['recording', 'uploaded', 'processing', 'queued']))
      .all();
    for (const row of rows) {
      if (activeJobs.has(row.id)) continue;
      const now = nowIso();
      const hasAudio = hasAudioFile(row.originalAudioPath);
      if (row.status === 'recording') {
        if (hasAudio && row.originalAudioPath) {
          updateRow(row.id, { status: 'processing', errorMessage: null, updatedAt: now });
          enqueue(row.id, {
            filePath: row.originalAudioPath,
            vocabularyHint: row.participants || '',
            template: row.template || 'standard',
          });
          recovered.push(row.id);
        } else {
          updateRow(row.id, {
            status: 'failed',
            jobState: 'failed',
            pipelineStage: 'failed',
            errorMessage: 'Recovered interrupted recording without audio.',
            updatedAt: now,
          });
          failed.push(row.id);
        }
        continue;
      }
      if (hasAudio && row.originalAudioPath) {
        if (row.jobState === 'running') {
          // New process owns no running jobs: requeue immediately so restart never gets stuck.
          updateRow(row.id, {
            jobState: 'queued',
            status: 'processing',
            pipelineStage: 'queued',
            lastHeartbeat: null,
            updatedAt: now,
          });
          enqueue(row.id, {
            filePath: row.originalAudioPath,
            vocabularyHint: row.participants || '',
            template: row.template || 'standard',
          });
          recovered.push(row.id);
        } else if (row.jobState !== 'queued') {
          updateRow(row.id, { status: 'processing', errorMessage: null, updatedAt: now });
          enqueue(row.id, {
            filePath: row.originalAudioPath,
            vocabularyHint: row.participants || '',
            template: row.template || 'standard',
          });
          recovered.push(row.id);
        } else {
          wake();
        }
      } else if ((row.transcribedText || '').trim()) {
        if (pendingLegacy.some((job) => job.itemId === row.id)) continue;
        updateRow(row.id, { status: 'processing', errorMessage: null, updatedAt: now });
        pendingLegacy.push({
          itemId: row.id,
          language: row.language || 'auto',
          template: row.template || 'standard',
        });
        recovered.push(row.id);
      } else {
        updateRow(row.id, {
          status: 'failed',
          jobState: 'failed',
          pipelineStage: 'failed',
          errorMessage: 'Recovered incomplete record: no audio or transcript.',
          updatedAt: now,
        });
        failed.push(row.id);
      }
    }
    return { recovered, failed };
  }

  async function processQueuedJobs(): Promise<void> {
    for (;;) {
      const job = claimNextJob();
      if (!job) break;
      try {
        await processTranscription(
          job.id,
          job.file_path,
          job.language,
          job.vocabulary_hint,
          job.template,
        );
      } catch {
        // processTranscription persists its own failures
      }
    }
  }

  async function processWebSpeechQueue(): Promise<void> {
    while (pendingWebSpeech.length > 0) {
      const job = pendingWebSpeech.shift();
      if (!job) break;
      try {
        await processWebSpeechFinalization(job);
      } catch {
        // best effort; function persists failures
      }
    }
  }

  async function processLegacyQueue(): Promise<void> {
    while (pendingLegacy.length > 0) {
      const job = pendingLegacy.shift();
      if (!job) break;
      try {
        await processLegacyTranscriptRecovery(job.itemId, job.language, job.template);
      } catch {
        // best effort
      }
    }
  }

  async function tick(): Promise<void> {
    if (ticking) {
      rerun = true;
      if (currentTick) await currentTick;
      return;
    }
    ticking = true;
    const run = (async () => {
      try {
        do {
          rerun = false;
          await processQueuedJobs();
          await processWebSpeechQueue();
          await processLegacyQueue();
        } while (rerun);
      } finally {
        ticking = false;
        currentTick = null;
      }
    })();
    currentTick = run;
    await run;
  }

  function wake(): void {
    if (!running) return;
    setImmediate(() => {
      void tick();
    });
  }

  function start(): void {
    if (running) return;
    running = true;
    const intervalMs = Math.max(50, Math.round(config.workerPollSeconds * 1000));
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    timer.unref?.();
    setImmediate(() => {
      void tick();
    });
  }

  async function stop(): Promise<void> {
    running = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (currentTick) {
      try {
        await currentTick;
      } catch {
        // ignore
      }
    }
  }

  function scheduleWebSpeech(job: WebSpeechJob): void {
    pendingWebSpeech.push(job);
    wake();
  }

  return {
    activeJobs,
    enqueue,
    recoverIncomplete,
    tick,
    start,
    stop,
    wake,
    scheduleWebSpeech,
    processTranscription,
    processLegacyTranscriptRecovery,
    processWebSpeechFinalization,
  };
}
