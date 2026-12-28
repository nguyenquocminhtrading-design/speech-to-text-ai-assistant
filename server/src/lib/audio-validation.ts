import fsp from 'node:fs/promises';
import { HttpError } from './errors.js';
import type { AudioService } from '../services/audio.js';

export async function validateSavedAudio(
  audio: AudioService,
  filePath: string,
): Promise<number> {
  const duration = await audio.getDuration(filePath);
  if (duration <= 0) {
    await fsp.rm(filePath, { force: true }).catch(() => undefined);
    throw new HttpError(422, 'Invalid audio file: ffprobe could not read a positive duration');
  }
  return duration;
}
