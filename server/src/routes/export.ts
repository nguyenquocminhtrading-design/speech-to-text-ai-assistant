import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { tasks, transcriptions } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { parseIdParam } from '../lib/http.js';
import { buildRecordExport } from '../services/export.js';
import { serializeTask, serializeTranscription } from '../services/serialize.js';

export async function exportRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/transcriptions/:id/export', async (request, reply) => {
    const id = parseIdParam(request.params);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(404, 'Transcription not found');
    const payload = serializeTranscription(row);
    const taskRows = ctx.db
      .select()
      .from(tasks)
      .where(eq(tasks.meetingId, id))
      .orderBy(asc(tasks.id))
      .all();
    const result = await buildRecordExport({
      payload,
      audioPath: row.originalAudioPath,
      tasks: taskRows.map(serializeTask),
    });
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="${result.filename}"`);
    return reply.send(result.buffer);
  });
}
