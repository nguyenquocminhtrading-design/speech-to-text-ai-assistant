import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { DOCX_MIME } from '../constants.js';
import { transcriptions } from '../db/schema.js';
import type { NewTranscriptionRow } from '../db/schema.js';
import { HttpError, errorMessage } from '../lib/errors.js';
import { asRecordBody, parseIdParam } from '../lib/http.js';
import { safeFileTitle } from '../services/export.js';
import { isRecord } from '../services/json.js';
import { generateMeetingMinuteDocx } from '../services/minute-docx.js';
import { applyInsightsToTranscription, createTasksForMeeting } from '../services/records.js';
import { safeJsonParse, serializeTranscription } from '../services/serialize.js';
import { nowIso } from './transcriptions.js';

function parseSegments(raw: string | null): unknown[] {
  const parsed = safeJsonParse(raw ?? '[]');
  return Array.isArray(parsed) ? parsed : [];
}

export async function transcriptionActionRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.patch('/api/transcriptions/:id/rename-speaker', async (request) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    const body = asRecordBody(request.body);
    const oldSpeaker = String(body.old_speaker ?? '').trim();
    const newSpeaker = String(body.new_speaker ?? '').trim();
    if (!oldSpeaker || !newSpeaker) {
      throw new HttpError(422, 'old_speaker and new_speaker are required');
    }
    try {
      const updates: Partial<NewTranscriptionRow> = {};
      // 1. Segments
      const segments = parseSegments(row.segments);
      for (const segment of segments) {
        if (isRecord(segment) && segment.speaker === oldSpeaker) {
          segment.speaker = newSpeaker;
        }
      }
      updates.segments = JSON.stringify(segments);

      // 2. Action items
      try {
        const actions = JSON.parse(row.actionItems || '[]') as unknown;
        if (Array.isArray(actions)) {
          for (const action of actions) {
            if (isRecord(action) && action.owner === oldSpeaker) {
              action.owner = newSpeaker;
            }
          }
          updates.actionItems = JSON.stringify(actions);
        }
      } catch {
        // ignore malformed action items
      }

      // 3. Meeting minute
      try {
        const minuteRaw = row.meetingMinute ? (JSON.parse(row.meetingMinute) as unknown) : null;
        if (isRecord(minuteRaw)) {
          const minute = minuteRaw;
          if (minute.facilitator === oldSpeaker) minute.facilitator = newSpeaker;
          if (minute.scribe === oldSpeaker) minute.scribe = newSpeaker;
          if (minute.approved_by === oldSpeaker) minute.approved_by = newSpeaker;
          if (Array.isArray(minute.attendees)) {
            minute.attendees = minute.attendees.map((name) =>
              name === oldSpeaker ? newSpeaker : name,
            );
          }
          updates.meetingMinute = JSON.stringify(minute);
        }
      } catch {
        // ignore malformed meeting minute
      }

      // 4. Tasks in DB
      ctx.sqlite
        .prepare('UPDATE tasks SET owner = ? WHERE meeting_id = ? AND owner = ?')
        .run(newSpeaker, id, oldSpeaker);

      updates.updatedAt = nowIso();
      ctx.db.update(transcriptions).set(updates).where(eq(transcriptions.id, id)).run();
      const updated = ctx.db
        .select()
        .from(transcriptions)
        .where(eq(transcriptions.id, id))
        .get();
      if (!updated) throw new HttpError(404, 'Transcription not found');
      return serializeTranscription(updated);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(500, `Failed to rename speaker: ${errorMessage(error)}`);
    }
  });

  app.post('/api/transcriptions/:id/retry-insights', async (request) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    const text = (row.transcribedText || '').trim();
    if (!text) throw new HttpError(422, 'No transcript available to analyze');
    const language = row.language || 'vi';
    let normalized;
    try {
      normalized = await ctx.insights.generateInsights(text, language, row.template || 'standard');
    } catch (error) {
      throw new HttpError(
        502,
        `Insights generation failed: ${errorMessage(error).slice(0, 200)}`,
      );
    }
    applyInsightsToTranscription(ctx.sqlite, id, normalized);
    createTasksForMeeting(ctx.sqlite, id, normalized.action_items);
    const updates: Partial<NewTranscriptionRow> = {
      errorMessage: null,
      updatedAt: nowIso(),
    };
    if (row.status !== 'completed') updates.status = 'completed';
    ctx.db.update(transcriptions).set(updates).where(eq(transcriptions.id, id)).run();
    const updated = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!updated) throw new HttpError(404, 'Transcription not found');
    return serializeTranscription(updated);
  });

  app.post('/api/transcriptions/:id/retry-transcription', async (request, reply) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    if (row.status === 'processing' || ctx.worker.activeJobs.has(id)) {
      throw new HttpError(409, 'Transcription is already processing');
    }
    const audioPath = row.originalAudioPath;
    let valid = false;
    if (audioPath) {
      try {
        const stat = fs.statSync(audioPath);
        valid = stat.isFile() && stat.size > 0;
        if (valid && (await ctx.audio.getDuration(audioPath)) <= 0) {
          valid = false;
        }
      } catch {
        valid = false;
      }
    }
    if (!audioPath || !valid) {
      throw new HttpError(422, 'No valid audio file available for transcription retry');
    }
    const now = nowIso();
    ctx.db
      .update(transcriptions)
      .set({
        status: 'processing',
        pipelineStage: 'queued',
        jobState: 'queued',
        jobAttempts: 0,
        jobError: null,
        errorMessage: null,
        lastHeartbeat: null,
        updatedAt: now,
      })
      .where(eq(transcriptions.id, id))
      .run();
    const updated = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!updated) throw new HttpError(404, 'Transcription not found');
    ctx.worker.wake();
    reply.code(202);
    return serializeTranscription(updated);
  });

  app.post('/api/transcriptions/:id/ask', async (request) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    const body = asRecordBody(request.body);
    const question = String(body.question ?? '').trim();
    if (!question) throw new HttpError(422, 'question is required');
    const text = (row.transcribedText || '').trim();
    if (!text) throw new HttpError(422, 'No transcript available for this meeting');
    const language = row.language || 'vi';
    let answer: string;
    try {
      answer = await ctx.insights.answerMeetingQuestion(text, question, language);
    } catch (error) {
      throw new HttpError(502, `AI answer failed: ${errorMessage(error).slice(0, 200)}`);
    }
    return { question, answer };
  });

  app.get('/api/transcriptions/:id/minute.docx', async (request, reply) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    if (!row.meetingMinute) {
      throw new HttpError(422, 'No meeting minute available for this meeting');
    }
    const payload = serializeTranscription(row);
    const data = await generateMeetingMinuteDocx(payload);
    const title = safeFileTitle(row.title, String(row.id));
    const filename = `meeting-minute-${title}.docx`;
    reply.header('Content-Type', DOCX_MIME);
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    return reply.send(data);
  });
}
