import fsp from 'node:fs/promises';
import { and, desc, eq, like, or, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { VALID_TEMPLATES } from '../constants.js';
import { liveSessions, tasks, transcriptions } from '../db/schema.js';
import type { NewTranscriptionRow } from '../db/schema.js';
import { validateSavedAudio } from '../lib/audio-validation.js';
import { HttpError } from '../lib/errors.js';
import { asRecordBody, parseIdParam, parseWithSchema, queryRecord } from '../lib/http.js';
import { receiveAudioUpload } from '../lib/upload.js';
import { listTranscriptionsQuerySchema, uploadFormSchema } from '../schemas/requests.js';
import { serializeTranscription } from '../services/serialize.js';

const VALID_LANGUAGES = new Set(['vi', 'en', 'auto']);
const VALID_TEMPLATE_SET = new Set<string>(VALID_TEMPLATES);

export function nowIso(): string {
  return new Date().toISOString();
}

export async function transcriptionRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.post('/api/transcriptions', async (request, reply) => {
    const upload = await receiveAudioUpload(request, {
      audioDir: ctx.config.audioDir,
      maxUploadBytes: ctx.config.maxUploadBytes,
    });
    let inserted = false;
    try {
      const fields = parseWithSchema(uploadFormSchema, upload.fields);
      const language = fields.language;
      const template = fields.template;
      if (!VALID_LANGUAGES.has(language)) {
        throw new HttpError(422, 'language must be vi, en, or auto');
      }
      if (!VALID_TEMPLATE_SET.has(template)) {
        throw new HttpError(
          422,
          `template must be one of: ${[...VALID_TEMPLATES].sort().join(', ')}`,
        );
      }
      const actualDuration = await validateSavedAudio(ctx.audio, upload.filePath);
      const now = nowIso();
      const result = ctx.db
        .insert(transcriptions)
        .values({
          filename: upload.filename,
          language,
          title: fields.title ?? null,
          durationSeconds: Math.max(1, Math.round(actualDuration)),
          originalAudioPath: upload.filePath,
          status: 'uploaded',
          pipelineStage: 'queued',
          jobState: 'queued',
          jobAttempts: 0,
          participants: (fields.participants ?? '').trim() || null,
          folder: (fields.folder ?? '').trim() || null,
          template,
          source: 'upload',
          createdAt: now,
          updatedAt: now,
        })
        .run();
      inserted = true;
      const id = Number(result.lastInsertRowid);
      const row = ctx.db
        .select()
        .from(transcriptions)
        .where(eq(transcriptions.id, id))
        .get();
      if (!row) throw new HttpError(500, 'Failed to load created transcription');
      ctx.worker.wake();
      reply.code(202);
      return serializeTranscription(row);
    } catch (error) {
      if (!inserted) {
        await fsp.rm(upload.filePath, { force: true }).catch(() => undefined);
      }
      throw error;
    }
  });

  app.get('/api/transcriptions', async (request) => {
    const q = parseWithSchema(listTranscriptionsQuerySchema, queryRecord(request));
    if (q.language !== undefined && q.language !== 'vi' && q.language !== 'en') {
      throw new HttpError(422, 'language must be vi or en');
    }
    const conditions: SQL[] = [];
    if (q.search) {
      const pattern = `%${q.search.trim()}%`;
      const searchCondition = or(
        like(transcriptions.title, pattern),
        like(transcriptions.transcribedText, pattern),
        like(transcriptions.summary, pattern),
      );
      if (searchCondition) conditions.push(searchCondition);
    }
    if (q.status) {
      conditions.push(eq(transcriptions.status, q.status));
    }
    if (q.language) {
      conditions.push(eq(transcriptions.language, q.language));
    }
    if (q.folder) {
      conditions.push(eq(transcriptions.folder, q.folder.trim()));
    }
    if (q.shared === true) {
      conditions.push(eq(transcriptions.isShared, 1));
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const rows = ctx.db
      .select()
      .from(transcriptions)
      .where(where)
      .orderBy(desc(transcriptions.createdAt))
      .offset(q.offset)
      .limit(q.limit)
      .all();
    return rows.map(serializeTranscription);
  });

  app.get('/api/transcriptions/:id', async (request) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    return serializeTranscription(row);
  });

  app.patch('/api/transcriptions/:id', async (request) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    const body = asRecordBody(request.body);
    const updates: Partial<NewTranscriptionRow> = {};
    if ('title' in body) {
      const raw = body.title;
      if (raw === null || raw === undefined) {
        updates.title = null;
      } else {
        updates.title = String(raw).trim().slice(0, 500) || null;
      }
    }
    if ('action_items' in body) {
      if (!Array.isArray(body.action_items)) {
        throw new HttpError(422, 'action_items must be an array');
      }
      updates.actionItems = JSON.stringify(body.action_items);
    }
    if ('folder' in body) {
      const folder = body.folder;
      if (folder !== null && typeof folder !== 'string') {
        throw new HttpError(422, 'folder must be a string or null');
      }
      updates.folder =
        typeof folder === 'string' && folder.trim() ? folder.trim() : null;
    }
    if ('is_shared' in body) {
      if (typeof body.is_shared !== 'boolean') {
        throw new HttpError(422, 'is_shared must be a boolean');
      }
      updates.isShared = body.is_shared ? 1 : 0;
    }
    if (Object.keys(updates).length > 0) {
      updates.updatedAt = nowIso();
      ctx.db.update(transcriptions).set(updates).where(eq(transcriptions.id, id)).run();
    }
    const updated = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!updated) throw new HttpError(404, 'Transcription not found');
    return serializeTranscription(updated);
  });

  app.delete('/api/transcriptions/:id', async (request, reply) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    try {
      await ctx.storage.backupDatabase('pre-delete');
    } catch {
      // best effort pre-delete backup
    }
    if (row.originalAudioPath) {
      const moved = ctx.storage.moveToTrash(row.originalAudioPath, ctx.storage.audioTrashDir);
      if (!moved) {
        await fsp.rm(row.originalAudioPath, { force: true }).catch(() => undefined);
      }
    }
    ctx.db.delete(tasks).where(eq(tasks.meetingId, id)).run();
    ctx.db.delete(liveSessions).where(eq(liveSessions.meetingId, id)).run();
    ctx.db.delete(transcriptions).where(eq(transcriptions.id, id)).run();
    reply.code(204).send();
  });
}
