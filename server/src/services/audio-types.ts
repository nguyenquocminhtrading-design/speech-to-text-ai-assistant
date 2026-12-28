import path from 'node:path';
import {
  ALLOWED_AUDIO_EXTENSIONS,
  ALLOWED_AUDIO_TYPES,
  EXTENSION_AUDIO_TYPES,
} from '../constants.js';
import { HttpError } from '../lib/errors.js';

const MIME_ALIASES: Record<string, string> = {
  'audio/mp3': 'audio/mpeg',
  'audio/x-m4a': 'audio/mp4',
};

/** Mirrors backend/main.py `_normalize_audio_type`. */
export function normalizeAudioType(filename: string | null, contentType: string | null): string {
  let base = (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  base = MIME_ALIASES[base] ?? base;
  const suffix = path.extname(filename ?? '').toLowerCase();
  if (base === '' || base === 'application/octet-stream') {
    base = EXTENSION_AUDIO_TYPES[suffix] ?? '';
  }
  if (!ALLOWED_AUDIO_TYPES.has(base)) {
    const supported = [...ALLOWED_AUDIO_TYPES].sort().join(', ');
    throw new HttpError(415, `Unsupported audio type. Supported types: ${supported}`);
  }
  return base;
}

export function validateAudioSuffix(filename: string | null): string {
  const suffix = path.extname(filename || 'recording.webm').toLowerCase() || '.webm';
  if (!ALLOWED_AUDIO_EXTENSIONS.has(suffix)) {
    const allowed = [...ALLOWED_AUDIO_EXTENSIONS].sort().join(', ');
    throw new HttpError(415, `Unsupported audio extension. Allowed: ${allowed}`);
  }
  return suffix;
}

export function guessAudioMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.webm':
      return 'audio/webm';
    case '.wav':
      return 'audio/wav';
    case '.mp3':
    case '.mpeg':
      return 'audio/mpeg';
    case '.m4a':
    case '.mp4':
      return 'audio/mp4';
    case '.ogg':
    case '.oga':
      return 'audio/ogg';
    case '.mpga':
      return 'audio/mpga';
    default:
      return 'application/octet-stream';
  }
}
