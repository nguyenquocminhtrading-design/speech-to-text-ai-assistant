import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function tokensMatch(expected: string, provided: string): boolean {
  const a = digest(expected);
  const b = digest(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

function headerToken(request: FastifyRequest): string | null {
  const raw = request.headers['x-laxis-token'];
  if (Array.isArray(raw)) return raw[0] ?? null;
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/**
 * Optional local token guard: when LAXIS_LOCAL_TOKEN is configured, every /api/* request
 * must carry `x-laxis-token`. GET /health and CORS preflight stay open.
 */
export function createAuthHook(config: AppConfig) {
  if (!config.localToken) {
    return async (_request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
      // No local token configured: local-only server without auth.
    };
  }
  const expected = config.localToken;
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (request.method === 'OPTIONS') return;
    const pathname = request.url.split('?')[0] ?? '';
    if (!pathname.startsWith('/api/')) return;
    const provided = headerToken(request);
    if (!provided || !tokensMatch(expected, provided)) {
      await reply.code(401).send({ detail: 'Unauthorized' });
    }
  };
}

export function isWebSocketAuthorized(
  config: AppConfig,
  headerValue: string | string[] | undefined,
  queryToken: unknown,
): boolean {
  if (!config.localToken) return true;
  const providedHeader = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof providedHeader === 'string' && tokensMatch(config.localToken, providedHeader)) {
    return true;
  }
  return typeof queryToken === 'string' && tokensMatch(config.localToken, queryToken);
}
