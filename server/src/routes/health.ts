import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { errorMessage } from '../lib/errors.js';

export async function healthRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/health', async () => {
    let stt: Record<string, unknown>;
    try {
      stt = await ctx.stt.getHealth();
    } catch (error) {
      stt = { error: errorMessage(error).slice(0, 200) };
    }
    return {
      status: 'ok',
      stt_configured: Boolean(ctx.config.groqApiKey || ctx.config.openaiApiKey),
      data_dir_writable: ctx.storage.isWritable(ctx.config.audioDir),
      stt,
    };
  });
}
