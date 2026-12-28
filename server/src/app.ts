import fs from 'node:fs';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { type AppConfig, isCanonicalDbPath, loadConfig } from './config.js';
import type { AppContext } from './context.js';
import { openDatabase } from './db/client.js';
import { createAuthHook } from './lib/auth.js';
import { HttpError, errorMessage } from './lib/errors.js';
import { buildLoggerOptions } from './lib/logger.js';
import { audioRoutes } from './routes/audio.js';
import { exportRoutes } from './routes/export.js';
import { healthRoutes } from './routes/health.js';
import { liveRoutes } from './routes/live.js';
import { maintenanceRoutes } from './routes/maintenance.js';
import { miscRoutes } from './routes/misc.js';
import { taskRoutes } from './routes/tasks.js';
import { transcriptionActionRoutes } from './routes/transcription-actions.js';
import { transcriptionRoutes } from './routes/transcriptions.js';
import { webSpeechRoutes } from './routes/web-speech.js';
import { createAudioService } from './services/audio.js';
import { createInsightsService } from './services/insights.js';
import { createJobWorker, type Worker } from './services/jobs.js';
import { createOpenAiChatClient } from './services/llm.js';
import { createStorage } from './services/storage.js';
import { buildSttRuntime } from './services/stt/index.js';
import type { ChatClient, SttProvider } from './types.js';

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
    worker: Worker;
  }
}

export interface CreateAppOverrides {
  chatClient?: ChatClient;
  sttProviders?: Record<string, SttProvider>;
}

export interface CreateAppOptions {
  config?: AppConfig;
  startWorker?: boolean;
  storagePrep?: boolean;
  overrides?: CreateAppOverrides;
}

export async function createApp(options: CreateAppOptions = {}): Promise<FastifyInstance> {
  const config = options.config ?? loadConfig(process.env);
  const app = Fastify({
    logger: buildLoggerOptions(config),
    bodyLimit: 10 * 1024 * 1024,
  });

  const storage = createStorage(config);
  storage.ensureDirs();
  const audio = createAudioService(config);
  const dbHandle = openDatabase(config.dbPath);
  const chatClient = options.overrides?.chatClient ?? createOpenAiChatClient(config);
  const insights = createInsightsService(config, chatClient);
  const stt = buildSttRuntime(config, {
    sqlite: dbHandle.sqlite,
    audio,
    overrides: options.overrides?.sttProviders,
  });
  const worker = createJobWorker({
    config,
    sqlite: dbHandle.sqlite,
    db: dbHandle.db,
    storage,
    audio,
    insights,
    stt,
  });

  const ctx: AppContext = {
    config,
    storage,
    audio,
    sqlite: dbHandle.sqlite,
    db: dbHandle.db,
    insights,
    stt,
    worker,
  };
  app.decorate('ctx', ctx);
  app.decorate('worker', worker);

  try {
    await app.register(cors, {
      origin: config.frontendOrigins,
      credentials: false,
      methods: ['GET', 'POST', 'PATCH', 'DELETE'],
      allowedHeaders: ['Content-Type', 'x-laxis-token'],
      exposedHeaders: ['Content-Disposition'],
    });
    await app.register(multipart, {
      limits: {
        fileSize: config.maxUploadBytes,
        files: 1,
        fields: 25,
      },
      throwFileSizeLimit: true,
    });
    await app.register(websocket);
  } catch (error) {
    dbHandle.close();
    throw error;
  }

  app.addHook('onRequest', createAuthHook(config));

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ detail: error.message });
    }
    const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (
      error.code === 'FST_REQ_FILE_TOO_LARGE' ||
      error.name === 'RequestFileTooLargeError' ||
      statusCode === 413
    ) {
      return reply.code(413).send({ detail: 'Audio file is too large' });
    }
    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ detail: errorMessage(error) });
    }
    request.log.error({ err: error }, 'unhandled_request_error');
    return reply.code(500).send({ detail: 'Internal server error' });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ detail: 'Not Found' });
  });

  await healthRoutes(app, ctx);
  await transcriptionRoutes(app, ctx);
  await transcriptionActionRoutes(app, ctx);
  await audioRoutes(app, ctx);
  await exportRoutes(app, ctx);
  await taskRoutes(app, ctx);
  await miscRoutes(app, ctx);
  await webSpeechRoutes(app, ctx);
  await liveRoutes(app, ctx);
  await maintenanceRoutes(app, ctx);

  const shouldPrep =
    options.storagePrep ??
    (config.nodeEnv !== 'test' && !config.disableStoragePrep && isCanonicalDbPath(config));
  if (shouldPrep) {
    try {
      if (!config.disableLegacyMigration && fs.existsSync(config.legacyDbPath)) {
        const report = await storage.migrateLegacyData({
          legacyPath: config.legacyDbPath,
          targetPath: config.dbPath,
          backupDir: config.backupDir,
        });
        if (report.migrated_transcriptions > 0) {
          app.log.info(
            {
              migrated_transcriptions: report.migrated_transcriptions,
              migrated_tasks: report.migrated_tasks,
            },
            'legacy_data_migrated',
          );
        }
      }
      await storage.ensureDailyBackup({
        dbPath: config.dbPath,
        backupDir: config.backupDir,
      });
    } catch (error) {
      app.log.error({ err: error }, 'storage_prep_failed');
    }
  }

  if (options.startWorker ?? true) {
    worker.recoverIncomplete();
    worker.start();
  }

  app.addHook('onClose', async () => {
    await worker.stop();
    dbHandle.close();
  });

  return app;
}

export const buildApp = createApp;
