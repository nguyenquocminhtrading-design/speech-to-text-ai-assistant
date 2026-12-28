import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { isRecord } from '../services/json.js';

export async function maintenanceRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.post('/api/maintenance/recover', async () => {
    const result = ctx.worker.recoverIncomplete();
    ctx.worker.wake();
    return result;
  });

  app.post('/api/maintenance/backup', async (request) => {
    const body = isRecord(request.body) ? request.body : {};
    const rawReason = typeof body.reason === 'string' ? body.reason.trim() : 'manual';
    const reason = rawReason.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'manual';
    const backupPath = await ctx.storage.backupDatabase(reason);
    return { ok: true, path: backupPath };
  });
}
