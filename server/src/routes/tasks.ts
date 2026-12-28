import { and, desc, eq, like, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { tasks, transcriptions } from '../db/schema.js';
import type { NewTaskRow } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { asRecordBody, parseIdParam, parseWithSchema, queryRecord } from '../lib/http.js';
import { tasksQuerySchema } from '../schemas/requests.js';
import { serializeTask } from '../services/serialize.js';
import { nowIso } from './transcriptions.js';

export async function taskRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/tasks', async (request) => {
    const q = parseWithSchema(tasksQuerySchema, queryRecord(request));
    const conditions: SQL[] = [];
    if (q.status === 'open' || q.status === 'done') {
      conditions.push(eq(tasks.status, q.status));
    }
    if (q.search) {
      conditions.push(like(tasks.task, `%${q.search.trim()}%`));
    }
    if (q.meeting_id !== undefined) {
      conditions.push(eq(tasks.meetingId, q.meeting_id));
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const rows = ctx.db
      .select()
      .from(tasks)
      .where(where)
      .orderBy(desc(tasks.createdAt))
      .all();
    return rows.map(serializeTask);
  });

  app.post('/api/tasks', async (request) => {
    const body = asRecordBody(request.body);
    const text = String(body.task ?? '').trim();
    if (!text) throw new HttpError(422, 'task is required');
    let meetingId: number | null = null;
    if (body.meeting_id !== undefined && body.meeting_id !== null) {
      if (typeof body.meeting_id !== 'number' || !Number.isInteger(body.meeting_id)) {
        throw new HttpError(422, 'meeting_id must be an integer');
      }
      meetingId = body.meeting_id;
      const meeting = ctx.db
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .where(eq(transcriptions.id, meetingId))
        .get();
      if (!meeting) throw new HttpError(404, 'Meeting not found');
    }
    const deliverable =
      String(body.deliverable || body.expected_deliverable || '').trim() || null;
    const owner =
      body.owner === undefined || body.owner === null ? null : String(body.owner);
    const dueDate =
      body.due_date === undefined || body.due_date === null ? null : String(body.due_date);
    const now = nowIso();
    const result = ctx.db
      .insert(tasks)
      .values({
        meetingId,
        task: text,
        deliverable,
        owner,
        dueDate,
        status: 'open',
        createdAt: now,
        completedAt: null,
      })
      .run();
    const id = Number(result.lastInsertRowid);
    const row = ctx.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!row) throw new HttpError(500, 'Failed to load created task');
    return serializeTask(row);
  });

  app.patch('/api/tasks/:id', async (request) => {
    const id = parseIdParam(request.params);
    const row = ctx.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!row) throw new HttpError(404, 'Task not found');
    const body = asRecordBody(request.body);
    const updates: Partial<NewTaskRow> = {};
    if ('status' in body) {
      if (body.status !== 'open' && body.status !== 'done') {
        throw new HttpError(422, 'status must be open or done');
      }
      updates.status = body.status;
      updates.completedAt = body.status === 'done' ? nowIso() : null;
    }
    if ('task' in body) {
      updates.task = body.task === null || body.task === undefined ? '' : String(body.task);
    }
    if ('deliverable' in body) {
      updates.deliverable =
        body.deliverable === null || body.deliverable === undefined
          ? null
          : String(body.deliverable);
    }
    if ('owner' in body) {
      updates.owner =
        body.owner === null || body.owner === undefined ? null : String(body.owner);
    }
    if ('due_date' in body) {
      updates.dueDate =
        body.due_date === null || body.due_date === undefined ? null : String(body.due_date);
    }
    if (Object.keys(updates).length > 0) {
      ctx.db.update(tasks).set(updates).where(eq(tasks.id, id)).run();
    }
    const updated = ctx.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!updated) throw new HttpError(404, 'Task not found');
    return serializeTask(updated);
  });

  app.delete('/api/tasks/:id', async (request, reply) => {
    const id = parseIdParam(request.params);
    const row = ctx.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!row) throw new HttpError(404, 'Task not found');
    ctx.db.delete(tasks).where(eq(tasks.id, id)).run();
    reply.code(204).send();
  });
}
