import type { FastifyServerOptions } from 'fastify';
import type { AppConfig } from '../config.js';

/**
 * Build Fastify logger options. Keeps secrets out of logs by redacting auth headers
 * and disabling request body logging.
 */
export function buildLoggerOptions(
  config: AppConfig,
): FastifyServerOptions['logger'] {
  const level = config.logLevel.toLowerCase();
  if (config.nodeEnv === 'test' || level === 'silent' || level === 'off') {
    return false;
  }
  return {
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-laxis-token"]',
        'req.headers.cookie',
      ],
      censor: '[redacted]',
    },
  };
}
