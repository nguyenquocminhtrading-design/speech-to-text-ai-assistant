import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { transcriptions } from '../db/schema.js';
import { validateSavedAudio } from '../lib/audio-validation.js';
import { HttpError } from '../lib/errors.js';
import { parseIdParam } from '../lib/http.js';
import { receiveAudioUpload } from '../lib/upload.js';
import { guessAudioMime } from '../services/audio-types.js';
import { nowIso } from './transcriptions.js';

export async function audioRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/transcriptions/:id/audio', async (request, reply) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row || !row.originalAudioPath || !fs.existsSync(row.originalAudioPath)) {
      throw new HttpError(404, 'Audio not found');
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(row.originalAudioPath);
    } catch {
      throw new HttpError(404, 'Audio not found');
    }
    reply.header('Content-Type', guessAudioMime(row.originalAudioPath));
    reply.header('Content-Length', stat.size);
    return reply.send(fs.createReadStream(row.originalAudioPath));
  });

  app.post('/api/transcriptions/:id/audio', async (request) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    const upload = await receiveAudioUpload(request, {
      audioDir: ctx.config.audioDir,
      maxUploadBytes: ctx.config.maxUploadBytes,
    });
    let accepted = false;
    try {
      await validateSavedAudio(ctx.audio, upload.filePath);
      if (row.originalAudioPath && fs.existsSync(row.originalAudioPath)) {
        ctx.storage.moveToTrash(row.originalAudioPath, ctx.storage.audioTrashDir);
      }
      const now = nowIso();
      ctx.db
        .update(transcriptions)
        .set({
          originalAudioPath: upload.filePath,
          status: 'processing',
          pipelineStage: 'queued',
          jobState: 'queued',
          jobAttempts: 0,
          errorMessage: null,
          jobError: null,
          updatedAt: now,
        })
        .where(eq(transcriptions.id, id))
        .run();
      accepted = true;
      ctx.worker.wake();
      return { ok: true, audio_url: `/api/transcriptions/${id}/audio` };
    } catch (error) {
      if (!accepted) {
        await fsp.rm(upload.filePath, { force: true }).catch(() => undefined);
      }
      throw error;
    }
  });
}
