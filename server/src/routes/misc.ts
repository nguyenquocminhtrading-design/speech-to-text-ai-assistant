import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';

export async function miscRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/folders', async () => {
    const rows = ctx.sqlite
      .prepare(
        `SELECT folder, COUNT(id) AS count
         FROM transcriptions
         WHERE folder IS NOT NULL AND folder != ''
         GROUP BY folder
         ORDER BY COUNT(id) DESC`,
      )
      .all() as Array<{ folder: string; count: number }>;
    return rows.map((row) => ({ folder: row.folder, count: Number(row.count) }));
  });

  app.get('/api/usage', async () => {
    const now = new Date();
    const dayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
    );
    const nextDayStart = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const dayStartSql = dayStart.toISOString().slice(0, 19).replace('T', ' ');
    const row = ctx.sqlite
      .prepare(
        `SELECT COALESCE(SUM(duration_seconds), 0) AS total
         FROM transcriptions
         WHERE datetime(created_at) >= datetime(?)`,
      )
      .get(dayStartSql) as { total: number } | undefined;
    const totalSeconds = Number(row?.total ?? 0);
    return {
      minutes_used: Math.trunc(totalSeconds / 60),
      minutes_limit: ctx.config.groqUsageLimitMinutes,
      window: 'day',
      resets_at: nextDayStart.toISOString(),
    };
  });
}
