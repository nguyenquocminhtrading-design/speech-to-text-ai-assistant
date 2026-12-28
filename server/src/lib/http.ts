import type { FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import { HttpError } from './errors.js';
import { isRecord } from '../services/json.js';

export function parseIdParam(params: unknown, label = 'id'): number {
  const raw = isRecord(params) ? params[label] : undefined;
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!/^-?\d+$/.test(value)) {
    throw new HttpError(422, `Invalid ${label}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new HttpError(422, `Invalid ${label}`);
  }
  return parsed;
}

export function asRecordBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new HttpError(422, 'Request body must be a JSON object');
  }
  return body;
}

export function parseWithSchema<T>(schema: ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => {
        const field = issue.path.join('.');
        return field ? `${field}: ${issue.message}` : issue.message;
      })
      .join('; ');
    throw new HttpError(422, detail || 'Invalid request');
  }
  return result.data;
}

export function queryRecord(request: FastifyRequest): Record<string, unknown> {
  return isRecord(request.query) ? request.query : {};
}

export function emptyToUndefined(value: unknown): unknown {
  return value === '' || value === null || value === undefined ? undefined : value;
}
