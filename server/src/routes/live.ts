import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { AppContext } from '../context.js';
import { VALID_TEMPLATES } from '../constants.js';
import { liveSessions, transcriptions } from '../db/schema.js';
import { isWebSocketAuthorized } from '../lib/auth.js';
import { HttpError } from '../lib/errors.js';
import { parseWithSchema } from '../lib/http.js';
import { liveSessionBodySchema } from '../schemas/requests.js';
import { isRecord } from '../services/json.js';
import { nowIso } from './transcriptions.js';

const VALID_LANGUAGES = new Set(['vi', 'en', 'auto']);
const VALID_TEMPLATE_SET = new Set<string>(VALID_TEMPLATES);
const PARTIAL_INTERVAL_MS = 2800;
const PARTIAL_TIMEOUT_MS = 12_000;

export function selectPartialProviders(language: string): string[] {
  return language === 'en' ? ['local_whisper'] : ['local_zipformer', 'local_whisper'];
}

function sendJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(payload));
  }
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return Buffer.from(String(data));
}

function livePaths(ctx: AppContext, meetingId: number): { audioPath: string; manifestPath: string } {
  const folder = path.join(ctx.config.audioDir, String(meetingId));
  fs.mkdirSync(folder, { recursive: true });
  return {
    audioPath: path.join(folder, 'recording.webm'),
    manifestPath: path.join(folder, 'chunks.jsonl'),
  };
}

function queueLiveFinalize(ctx: AppContext, sessionId: string, audioPath: string): void {
  const session = ctx.db
    .select()
    .from(liveSessions)
    .where(eq(liveSessions.sessionId, sessionId))
    .get();
  if (!session) return;
  if (
    session.status === 'finalizing' ||
    session.status === 'completed' ||
    session.status === 'failed'
  ) {
    return;
  }
  const item = ctx.db
    .select()
    .from(transcriptions)
    .where(eq(transcriptions.id, session.meetingId))
    .get();
  if (!item) return;
  const now = nowIso();
  let hasAudio = false;
  try {
    const stat = fs.statSync(audioPath);
    hasAudio = stat.isFile() && stat.size > 0;
  } catch {
    hasAudio = false;
  }
  if (!hasAudio) {
    ctx.db
      .update(transcriptions)
      .set({
        status: 'failed',
        jobState: 'failed',
        pipelineStage: 'failed',
        errorMessage: 'No audio captured from live session.',
        updatedAt: now,
      })
      .where(eq(transcriptions.id, item.id))
      .run();
    ctx.db
      .update(liveSessions)
      .set({ status: 'failed', updatedAt: now })
      .where(eq(liveSessions.sessionId, sessionId))
      .run();
    return;
  }
  ctx.db
    .update(transcriptions)
    .set({
      originalAudioPath: audioPath,
      status: 'processing',
      pipelineStage: 'queued',
      jobState: 'queued',
      jobAttempts: 0,
      jobError: null,
      errorMessage: null,
      lastHeartbeat: null,
      updatedAt: now,
    })
    .where(eq(transcriptions.id, item.id))
    .run();
  ctx.db
    .update(liveSessions)
    .set({ audioPath, status: 'finalizing', updatedAt: now })
    .where(eq(liveSessions.sessionId, sessionId))
    .run();
  ctx.worker.wake();
}

export async function liveRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post('/api/live-sessions', async (request) => {
    const body = parseWithSchema(liveSessionBodySchema, request.body ?? {});
    const languageRaw = body.language === undefined ? 'auto' : body.language;
    const sourceRaw = body.source === undefined ? 'microphone' : body.source;
    if (
      typeof languageRaw !== 'string' ||
      !VALID_LANGUAGES.has(languageRaw) ||
      typeof sourceRaw !== 'string' ||
      (sourceRaw !== 'microphone' && sourceRaw !== 'system')
    ) {
      throw new HttpError(
        422,
        'language must be vi/en/auto and source must be microphone/system',
      );
    }
    const templateRaw = body.template === undefined ? 'standard' : body.template;
    if (typeof templateRaw !== 'string' || !VALID_TEMPLATE_SET.has(templateRaw)) {
      throw new HttpError(
        422,
        `template must be one of: ${[...VALID_TEMPLATES].sort().join(', ')}`,
      );
    }
    const participants = String(body.participants ?? '').trim();
    const title = body.title ? String(body.title) : 'New Recording';
    const sessionId = randomUUID().replace(/-/g, '');
    const now = nowIso();
    const result = ctx.db
      .insert(transcriptions)
      .values({
        filename: title,
        title,
        language: languageRaw,
        status: 'recording',
        pipelineStage: 'recording',
        jobState: null,
        template: templateRaw,
        source: 'live',
        participants: participants || null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const meetingId = Number(result.lastInsertRowid);
    ctx.db
      .insert(liveSessions)
      .values({
        sessionId,
        meetingId,
        language: languageRaw,
        source: sourceRaw,
        participants: participants,
        template: templateRaw,
        lastSequence: -1,
        totalBytes: 0,
        status: 'created',
        startedAt: now,
        updatedAt: now,
      })
      .run();
    return {
      session_id: sessionId,
      meeting_id: meetingId,
      status: 'created',
      language: languageRaw,
    };
  });

  app.get(
    '/ws/live/:session_id',
    { websocket: true },
    (socket: WebSocket, request) => {
      const sessionId = (request.params as { session_id?: string }).session_id ?? '';
      const query = isRecord(request.query) ? request.query : {};
      if (
        !isWebSocketAuthorized(
          ctx.config,
          request.headers['x-laxis-token'],
          query.token,
        )
      ) {
        sendJson(socket, {
          type: 'error',
          code: 'UNAUTHORIZED',
          message: 'Unauthorized',
          recoverable: false,
        });
        socket.close(1000);
        return;
      }
      const session = ctx.db
        .select()
        .from(liveSessions)
        .where(eq(liveSessions.sessionId, sessionId))
        .get();
      if (!session) {
        sendJson(socket, {
          type: 'error',
          code: 'SESSION_NOT_FOUND',
          message: 'Live session not found',
          recoverable: false,
        });
        socket.close(1000);
        return;
      }
      const item = ctx.db
        .select()
        .from(transcriptions)
        .where(eq(transcriptions.id, session.meetingId))
        .get();
      if (!item) {
        sendJson(socket, {
          type: 'error',
          code: 'MEETING_NOT_FOUND',
          message: 'Meeting row not found',
          recoverable: false,
        });
        socket.close(1000);
        return;
      }
      if (
        session.status === 'finalizing' ||
        session.status === 'completed' ||
        session.status === 'failed'
      ) {
        sendJson(socket, {
          type: 'error',
          code: 'SESSION_CLOSED',
          message: 'Live session already closed',
          recoverable: false,
        });
        socket.close(1000);
        return;
      }

      const { audioPath, manifestPath } = livePaths(ctx, item.id);
      const partialDir = path.join(path.dirname(audioPath), 'partial');
      let lastSequence = session.lastSequence ?? -1;
      let totalBytes = session.totalBytes ?? 0;
      let pendingSequence: number | null = null;
      let finalized = false;
      let lastPartialBytes = 0;
      let partialInFlight = false;
      let partialTimer: ReturnType<typeof setInterval> | null = null;

      const cleanupPartial = () => {
        if (partialTimer) {
          clearInterval(partialTimer);
          partialTimer = null;
        }
        void fs.promises.rm(partialDir, { recursive: true, force: true }).catch(() => undefined);
      };

      const runPartialPass = async () => {
        if (finalized || partialInFlight || socket.readyState !== 1) return;
        const worker = ctx.stt?.localWorker;
        if (!worker || totalBytes <= 0 || totalBytes <= lastPartialBytes) return;

        partialInFlight = true;
        const snapshotBytes = totalBytes;
        const stamp = `${Date.now()}-${snapshotBytes}`;
        const snapshotWebm = path.join(partialDir, `snap-${stamp}.webm`);
        const snapshotWav = path.join(partialDir, `snap-${stamp}.wav`);
        try {
          await fs.promises.mkdir(partialDir, { recursive: true });
          await fs.promises.copyFile(audioPath, snapshotWebm);
          if (finalized || socket.readyState !== 1) return;
          const wavPath = ctx.audio?.convertToMono16kWav
            ? await ctx.audio.convertToMono16kWav(snapshotWebm, snapshotWav, PARTIAL_TIMEOUT_MS)
            : snapshotWebm;
          if (finalized || socket.readyState !== 1) return;
          const language = session.language || 'auto';
          for (const provider of selectPartialProviders(language)) {
            if (finalized || socket.readyState !== 1) return;
            try {
              const result = await worker.transcribeChunk({
                path: wavPath,
                language,
                prompt: '',
                vocabularyHint: '',
                provider,
                timeoutMs: PARTIAL_TIMEOUT_MS,
              });
              const text = result.text.trim();
              if (text && !finalized && socket.readyState === 1) {
                lastPartialBytes = snapshotBytes;
                sendJson(socket, {
                  type: 'partial',
                  text,
                  provider: result.provider ?? provider,
                  bytes: snapshotBytes,
                });
              }
              if (text) break;
            } catch (error) {
              request.log.debug({ err: error, provider }, 'live partial transcription attempt failed');
            }
          }
        } catch (error) {
          request.log.debug({ err: error }, 'live partial snapshot failed');
        } finally {
          void fs.promises.rm(snapshotWebm, { force: true }).catch(() => undefined);
          void fs.promises.rm(snapshotWav, { force: true }).catch(() => undefined);
          partialInFlight = false;
        }
      };

      const now = nowIso();
      fs.closeSync(fs.openSync(audioPath, 'a'));
      ctx.db
        .update(liveSessions)
        .set({
          audioPath,
          status: 'recording',
          lastSequence,
          totalBytes,
          updatedAt: now,
        })
        .where(eq(liveSessions.sessionId, sessionId))
        .run();
      ctx.db
        .update(transcriptions)
        .set({ status: 'recording', pipelineStage: 'recording', updatedAt: now })
        .where(eq(transcriptions.id, item.id))
        .run();

      sendJson(socket, { type: 'ready', session_id: sessionId, meeting_id: item.id });
      if (ctx.stt?.localWorker) {
        partialTimer = setInterval(() => {
          void runPartialPass();
        }, PARTIAL_INTERVAL_MS);
      }

      socket.on('error', () => {
        // close handler queues finalization
      });

      socket.on('close', () => {
        cleanupPartial();
        if (!finalized) {
          try {
            queueLiveFinalize(ctx, sessionId, audioPath);
          } catch {
            // best effort
          }
        }
      });

      socket.on('message', (rawData: unknown, isBinary: boolean) => {
        if (finalized) return;
        const buffer = toBuffer(rawData);
        if (!isBinary) {
          let event: unknown;
          try {
            event = JSON.parse(buffer.toString('utf8')) as unknown;
          } catch {
            sendJson(socket, {
              type: 'error',
              code: 'INVALID_JSON',
              message: 'Invalid JSON event',
              recoverable: true,
            });
            return;
          }
          if (!isRecord(event)) {
            sendJson(socket, {
              type: 'error',
              code: 'INVALID_JSON',
              message: 'Invalid JSON event',
              recoverable: true,
            });
            return;
          }
          const eventType = event.type;
          if (eventType === 'ping') {
            sendJson(socket, { type: 'pong' });
          } else if (eventType === 'audio') {
            const rawSeq = event.sequence;
            if (typeof rawSeq === 'number' && Number.isInteger(rawSeq)) {
              pendingSequence = rawSeq;
            } else if (
              typeof rawSeq === 'string' &&
              /^-?\d+$/.test(rawSeq.trim())
            ) {
              pendingSequence = Number(rawSeq.trim());
            } else {
              pendingSequence = null;
            }
          } else if (eventType === 'stop') {
            finalized = true;
            cleanupPartial();
            try {
              queueLiveFinalize(ctx, sessionId, audioPath);
            } catch {
              // finalization failures are surfaced through row status
            }
            sendJson(socket, { type: 'status', status: 'finalizing' });
            sendJson(socket, { type: 'finalizing', meeting_id: item.id });
            socket.close(1000);
          }
          return;
        }

        const data = buffer;
        if (data.length === 0) return;
        const seq =
          pendingSequence !== null ? pendingSequence : lastSequence + 1;
        pendingSequence = null;
        if (seq <= lastSequence) {
          sendJson(socket, {
            type: 'status',
            status: 'duplicate_chunk',
            sequence: seq,
          });
          return;
        }
        if (seq > lastSequence + 1) {
          sendJson(socket, {
            type: 'error',
            code: 'SEQUENCE_GAP',
            message: 'Chunk sequence gap',
            recoverable: true,
          });
        }
        const offset = totalBytes || 0;
        try {
          fs.appendFileSync(audioPath, data);
          fs.appendFileSync(
            manifestPath,
            `${JSON.stringify({ sequence: seq, offset, bytes: data.length })}\n`,
            'utf8',
          );
        } catch {
          sendJson(socket, {
            type: 'error',
            code: 'WRITE_FAILED',
            message: 'Failed to persist audio chunk',
            recoverable: true,
          });
          return;
        }
        const updatedAt = nowIso();
        lastSequence = seq;
        totalBytes = offset + data.length;
        ctx.db
          .update(liveSessions)
          .set({
            lastSequence,
            totalBytes,
            status: 'recording',
            audioPath,
            updatedAt,
          })
          .where(eq(liveSessions.sessionId, sessionId))
          .run();
        ctx.db
          .update(transcriptions)
          .set({
            originalAudioPath: audioPath,
            status: 'recording',
            pipelineStage: 'recording',
            updatedAt,
          })
          .where(eq(transcriptions.id, item.id))
          .run();
        sendJson(socket, { type: 'ack', sequence: seq, bytes: data.length });
      });
    },
  );
}
