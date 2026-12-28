import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyRequest } from 'fastify';
import { HttpError } from './errors.js';
import { normalizeAudioType, validateAudioSuffix } from '../services/audio-types.js';

export interface ReceivedAudio {
  filePath: string;
  filename: string;
  contentType: string;
  fields: Record<string, string>;
}

function isTooLargeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; name?: unknown; message?: unknown; statusCode?: unknown };
  if (candidate.code === 'FST_REQ_FILE_TOO_LARGE') return true;
  if (candidate.name === 'RequestFileTooLargeError') return true;
  if (candidate.statusCode === 413) return true;
  return typeof candidate.message === 'string' && /too large|file size limit/i.test(candidate.message);
}

function isMultipartError(error: unknown): error is Error & { statusCode?: number } {
  if (!(error instanceof Error)) return false;
  return 'statusCode' in error || /FST_/.test(String((error as { code?: unknown }).code ?? ''));
}

/**
 * Streams the multipart `file` field to AUDIO_DIR and collects form fields.
 * Validates MIME/extension early and cleans up partial files on any failure.
 */
export async function receiveAudioUpload(
  request: FastifyRequest,
  options: { audioDir: string; maxUploadBytes: number; fieldName?: string },
): Promise<ReceivedAudio> {
  if (!request.isMultipart()) {
    throw new HttpError(422, 'file is required');
  }
  await fsp.mkdir(options.audioDir, { recursive: true });
  const fields: Record<string, string> = {};
  const expectedField = options.fieldName ?? 'file';
  let fileInfo: ReceivedAudio | null = null;
  let pendingTarget: string | null = null;

  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== expectedField || fileInfo !== null) {
          part.file.resume();
          continue;
        }
        const filename = part.filename || 'recording.webm';
        const contentType = part.mimetype || 'application/octet-stream';
        normalizeAudioType(filename, contentType);
        const suffix = validateAudioSuffix(filename);
        const target = path.join(
          options.audioDir,
          `${randomUUID().replace(/-/g, '')}${suffix}`,
        );
        pendingTarget = target;
        const handle = await fsp.open(target, 'w');
        try {
          let bytes = 0;
          for await (const chunk of part.file) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            bytes += buffer.length;
            if (bytes > options.maxUploadBytes) {
              throw new HttpError(413, 'Audio file is too large');
            }
            await handle.write(buffer);
          }
          if (part.file.truncated) {
            throw new HttpError(413, 'Audio file is too large');
          }
        } finally {
          await handle.close();
        }
        fileInfo = {
          filePath: target,
          filename,
          contentType,
          fields,
        };
        pendingTarget = null;
      } else {
        const value = part.value;
        fields[part.fieldname] =
          typeof value === 'string'
            ? value
            : Buffer.isBuffer(value)
              ? value.toString('utf8')
              : String(value ?? '');
      }
    }
  } catch (error) {
    if (pendingTarget) {
      await fsp.rm(pendingTarget, { force: true }).catch(() => undefined);
    }
    if (fileInfo) {
      await fsp.rm(fileInfo.filePath, { force: true }).catch(() => undefined);
    }
    if (error instanceof HttpError) throw error;
    if (isTooLargeError(error)) {
      throw new HttpError(413, 'Audio file is too large');
    }
    if (isMultipartError(error)) {
      const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 500
        ? error.statusCode
        : 400;
      throw new HttpError(status, error.message);
    }
    throw error;
  }

  if (!fileInfo) {
    throw new HttpError(422, 'file is required');
  }
  // Fields may arrive after the file; keep a live reference so routes see all fields.
  fileInfo.fields = fields;
  return fileInfo;
}
