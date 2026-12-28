import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { VALID_TEMPLATES } from '../constants.js';
import { transcriptions } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { parseWithSchema } from '../lib/http.js';
import { webSpeechFinalizeBodySchema } from '../schemas/requests.js';
import { isRecord } from '../services/json.js';
import { serializeTranscription } from '../services/serialize.js';
import type { Segment } from '../types.js';
import { nowIso } from './transcriptions.js';

const VALID_LANGUAGES = new Set(['vi', 'en', 'auto']);
const VALID_TEMPLATE_SET = new Set<string>(VALID_TEMPLATES);

export async function webSpeechRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post('/api/web-speech-finalize', async (request, reply) => {
    const body = parseWithSchema(webSpeechFinalizeBodySchema, request.body ?? {});
    const text = String(body.text ?? '').trim();
    const languageRaw = body.language === undefined ? 'auto' : body.language;
    if (typeof languageRaw !== 'string' || !VALID_LANGUAGES.has(languageRaw)) {
      throw new HttpError(422, 'language must be vi, en, or auto');
    }
    const templateRaw = body.template === undefined ? 'standard' : body.template;
    if (typeof templateRaw !== 'string' || !VALID_TEMPLATE_SET.has(templateRaw)) {
      throw new HttpError(
        422,
        `template must be one of: ${[...VALID_TEMPLATES].sort().join(', ')}`,
      );
    }
    let durationSeconds = 0;
    if (body.duration_seconds !== undefined && body.duration_seconds !== null) {
      if (typeof body.duration_seconds === 'number') {
        if (!Number.isFinite(body.duration_seconds)) {
          throw new HttpError(422, 'duration_seconds must be an integer');
        }
        durationSeconds = Math.trunc(body.duration_seconds);
      } else if (
        typeof body.duration_seconds === 'string' &&
        /^-?\d+$/.test(body.duration_seconds.trim())
      ) {
        durationSeconds = Number(body.duration_seconds.trim());
      } else {
        throw new HttpError(422, 'duration_seconds must be an integer');
      }
    }
    const title = body.title ? String(body.title) : 'New Recording';
    const participants = String(body.participants ?? '').trim();
    const rawSource = body.source;
    const source =
      rawSource === 'web_speech' || rawSource === 'keyboard' ? rawSource : 'web_speech';
    const rawSegments = body.segments;
    const segmentsPayload: Segment[] = Array.isArray(rawSegments)
      ? (rawSegments.filter(isRecord).map((item) => ({ ...item })) as unknown as Segment[])
      : [];
    const initialSegments =
      Array.isArray(rawSegments) && rawSegments.length > 0
        ? rawSegments
        : [
            {
              start: 0.0,
              end: durationSeconds,
              text,
              speaker: 'Speaker 1',
            },
          ];
    const now = nowIso();
    const result = ctx.db
      .insert(transcriptions)
      .values({
        filename: title,
        title,
        language: languageRaw,
        status: 'processing',
        durationSeconds,
        transcribedText: text,
        segments: JSON.stringify(initialSegments),
        template: templateRaw,
        source,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const id = Number(result.lastInsertRowid);
    const row = ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    if (!row) throw new HttpError(500, 'Failed to create meeting');
    ctx.worker.scheduleWebSpeech({
      itemId: id,
      text,
      segments: segmentsPayload,
      language: languageRaw,
      participants,
      template: templateRaw,
    });
    reply.code(202);
    return serializeTranscription(row);
  });
}
