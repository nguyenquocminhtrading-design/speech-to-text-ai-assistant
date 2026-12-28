import fsp from 'node:fs/promises';
import type BetterSqlite3 from 'better-sqlite3';
import type { AppConfig } from '../../config.js';
import {
  GROQ_WHISPER_PROMPT_AUTO,
  GROQ_WHISPER_PROMPT_EN,
  GROQ_WHISPER_PROMPT_VI,
} from '../../constants.js';
import { TranscriptionUnavailable } from '../../lib/errors.js';
import type { AudioService } from '../audio.js';
import { detectLanguage } from '../language.js';
import { safeJsonParse } from '../serialize.js';
import type {
  AudioChunk,
  ChunkResult,
  Segment,
  SttChunkInput,
  TranscribeFileResult,
} from '../../types.js';

const GROQ_CHUNK_DELAY_MS = 4000;

interface ChunkRow {
  id: number;
  transcription_id: number;
  chunk_index: number;
  source_size: number | null;
  source_mtime: number | null;
  offset: number | null;
  duration: number | null;
  text: string | null;
  segments: string | null;
  language: string | null;
  provider: string | null;
  device: string | null;
  model: string | null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface TranscribeDeps {
  config: AppConfig;
  audio: AudioService;
  sqlite: BetterSqlite3.Database;
  transcribeChunk(input: SttChunkInput): Promise<ChunkResult>;
}

export interface TranscribeInput {
  transcriptionId: number;
  filePath: string;
  language: string;
  vocabularyHint: string;
}

function buildPrompt(config: AppConfig, language: string, vocabularyHint: string): string {
  let basePrompt: string;
  if (language === 'vi') {
    basePrompt = config.transcriptionPromptVi || GROQ_WHISPER_PROMPT_VI;
  } else if (language === 'en') {
    basePrompt = config.transcriptionPromptEn || GROQ_WHISPER_PROMPT_EN;
  } else {
    basePrompt = GROQ_WHISPER_PROMPT_AUTO;
  }
  if (vocabularyHint && vocabularyHint.trim()) {
    return `${basePrompt} Thành viên tham gia và từ khóa quan trọng: ${vocabularyHint.trim().slice(0, 800)}.`;
  }
  return basePrompt;
}

function loadCachedChunk(
  sqlite: BetterSqlite3.Database,
  transcriptionId: number,
  chunkIndex: number,
): ChunkRow | undefined {
  return sqlite
    .prepare(
      'SELECT * FROM transcription_chunks WHERE transcription_id = ? AND chunk_index = ? LIMIT 1',
    )
    .get(transcriptionId, chunkIndex) as ChunkRow | undefined;
}

function saveChunkRow(
  sqlite: BetterSqlite3.Database,
  transcriptionId: number,
  chunkIndex: number,
  chunk: AudioChunk,
  sourceSize: number,
  sourceMtime: number,
  result: ChunkResult,
): void {
  sqlite
    .prepare(
      `INSERT INTO transcription_chunks
        (transcription_id, chunk_index, source_size, source_mtime, offset, duration, text, segments, language, provider, device, model, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(transcription_id, chunk_index) DO UPDATE SET
         source_size = excluded.source_size,
         source_mtime = excluded.source_mtime,
         offset = excluded.offset,
         duration = excluded.duration,
         text = excluded.text,
         segments = excluded.segments,
         language = excluded.language,
         provider = excluded.provider,
         device = excluded.device,
         model = excluded.model,
         created_at = excluded.created_at`,
    )
    .run(
      transcriptionId,
      chunkIndex,
      sourceSize,
      sourceMtime,
      chunk.offset,
      chunk.duration,
      result.text ?? '',
      JSON.stringify(result.segments ?? []),
      result.language ?? null,
      result.provider ?? null,
      result.device ?? null,
      result.model ?? null,
      new Date().toISOString(),
    );
}

function cachedToResult(row: ChunkRow): ChunkResult {
  const parsed = safeJsonParse(row.segments ?? '[]');
  const segments = Array.isArray(parsed) ? (parsed as Segment[]) : [];
  return {
    text: row.text ?? '',
    segments,
    language: row.language,
    provider: row.provider,
    device: row.device,
    model: row.model,
  };
}

export async function transcribeAudioFile(
  deps: TranscribeDeps,
  input: TranscribeInput,
): Promise<TranscribeFileResult> {
  const { config, audio, sqlite } = deps;
  let language = input.language;
  if (language !== 'vi' && language !== 'en' && language !== 'auto') {
    language = 'auto';
  }
  const finalPrompt = buildPrompt(config, language, input.vocabularyHint);
  const sourceStat = await fsp.stat(input.filePath);
  const workDir = await audio.createTempWorkDir();

  try {
    const chunks: AudioChunk[] = await audio.processForTranscription(input.filePath, workDir);

    const allTexts: string[] = [];
    const allSegments: Segment[] = [];
    const detectedLanguages: string[] = [];
    const providerNames: string[] = [];
    const deviceNames: string[] = [];

    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      const chunk = chunks[chunkIndex];
      if (!chunk) continue;
      const offset = Number(chunk.offset ?? 0);
      const cached = loadCachedChunk(sqlite, input.transcriptionId, chunkIndex);
      const cacheValid =
        cached !== undefined &&
        cached.text !== null &&
        cached.source_size === sourceStat.size &&
        cached.source_mtime === sourceStat.mtimeMs;
      let chunkResult: ChunkResult;
      if (cacheValid && cached) {
        chunkResult = cachedToResult(cached);
      } else {
        try {
          chunkResult = await deps.transcribeChunk({
            path: chunk.path,
            language,
            prompt: finalPrompt,
            vocabularyHint: input.vocabularyHint,
          });
        } catch (error) {
          if (error instanceof TranscriptionUnavailable) {
            throw new Error(`STT unavailable: ${error.message}`);
          }
          throw error;
        }
        if (sqlite.open) {
          saveChunkRow(
            sqlite,
            input.transcriptionId,
            chunkIndex,
            chunk,
            sourceStat.size,
            sourceStat.mtimeMs,
            chunkResult,
          );
        }
      }

      if (chunkResult.text) allTexts.push(String(chunkResult.text));
      if (chunkResult.language) detectedLanguages.push(String(chunkResult.language));
      if (chunkResult.provider) providerNames.push(String(chunkResult.provider));
      if (chunkResult.device) deviceNames.push(String(chunkResult.device));

      const rawSegments = Array.isArray(chunkResult.segments) ? chunkResult.segments : [];
      for (const seg of rawSegments) {
        const text = String(seg.text ?? '').trim();
        if (!text) continue;
        allSegments.push({
          start: round2(Number(seg.start ?? 0) + offset),
          end: round2(Number(seg.end ?? 0) + offset),
          text,
          speaker: seg.speaker ?? 'Speaker 1',
        });
      }

      if (
        !cacheValid &&
        chunkResult.provider === 'groq' &&
        chunkIndex + 1 < chunks.length
      ) {
        await sleep(GROQ_CHUNK_DELAY_MS);
      }
    }

    const fullText = allTexts.join(' ').trim();
    let resolvedLanguage: string;
    if (language === 'vi' || language === 'en') {
      resolvedLanguage = language;
    } else if (detectedLanguages.length > 0) {
      const rawLang = (detectedLanguages[0] ?? '').toLowerCase();
      if (rawLang.includes('vi') || rawLang.includes('viet')) {
        resolvedLanguage = 'vi';
      } else if (rawLang.includes('en') || rawLang.includes('engl')) {
        resolvedLanguage = 'en';
      } else {
        resolvedLanguage = detectLanguage(fullText);
      }
    } else {
      resolvedLanguage = detectLanguage(fullText);
    }

    try {
      sqlite
        .prepare('DELETE FROM transcription_chunks WHERE transcription_id = ?')
        .run(input.transcriptionId);
    } catch {
      // checkpoint cleanup is best effort
    }

    const uniqueProviders = [...new Set(providerNames)];
    const uniqueDevices = [...new Set(deviceNames)];
    return {
      text: fullText,
      segments: allSegments,
      language: resolvedLanguage,
      provider_used: uniqueProviders.length > 0 ? uniqueProviders.join(',') : null,
      device_used: uniqueDevices.length > 0 ? uniqueDevices.join(',') : null,
    };
  } finally {
    await audio.cleanupWorkDir(workDir);
  }
}
