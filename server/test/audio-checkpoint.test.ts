import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/client.js';
import { createAudioService, type AudioService } from '../src/services/audio.js';
import { transcribeAudioFile, type TranscribeDeps } from '../src/services/stt/transcribe.js';
import type { AudioChunk, ChunkResult, SttChunkInput } from '../src/types.js';
import {
  generateWav,
  makeTempDir,
  makeTestConfig,
  removeDir,
} from './helpers.js';

describe('ffmpeg audio pipeline and per-chunk STT checkpoint', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempDir('laxis-audio-');
  });

  afterEach(() => {
    removeDir(tmpDir);
  });

  it('compresses to mono 16k mp3, splits with accurate cumulative offsets, and reports duration', async () => {
    const config = makeTestConfig(tmpDir);
    const audio = createAudioService(config);
    const wavPath = path.join(tmpDir, 'long.wav');
    fs.writeFileSync(wavPath, generateWav(tmpDir, 'long-source.wav', 3));

    const duration = await audio.getDuration(wavPath);
    expect(duration).toBeGreaterThan(2.8);
    expect(duration).toBeLessThan(3.3);

    const compressed = path.join(tmpDir, 'compressed.mp3');
    await audio.convertToMono16kMp3(wavPath, compressed, '32k');
    expect(fs.existsSync(compressed)).toBe(true);
    const compressedDuration = await audio.getDuration(compressed);
    expect(compressedDuration).toBeGreaterThan(2.5);

    const chunkDir = path.join(tmpDir, 'chunks');
    fs.mkdirSync(chunkDir, { recursive: true });
    const chunks = await audio.splitAudioFile(compressed, chunkDir, 1.0);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0]?.offset).toBe(0);
    for (const chunk of chunks) {
      expect(fs.existsSync(chunk.path)).toBe(true);
      expect(fs.statSync(chunk.path).size).toBeGreaterThan(0);
      expect(chunk.duration).toBeGreaterThan(0);
    }
    for (let i = 1; i < chunks.length; i += 1) {
      const previous = chunks[i - 1] as AudioChunk;
      const current = chunks[i] as AudioChunk;
      // Offsets follow measured chunk durations, not nominal 1.0s slices.
      expect(current.offset).toBeCloseTo(previous.offset + previous.duration, 3);
    }

    const workDir = await audio.createTempWorkDir();
    try {
      const single = await audio.processForTranscription(wavPath, workDir);
      expect(single).toHaveLength(1);
      expect(single[0]?.offset).toBe(0);
      expect(single[0]?.duration).toBeGreaterThan(2.5);
      expect(path.basename(single[0]?.path ?? '')).toBe('normalized_long.mp3');
    } finally {
      await audio.cleanupWorkDir(workDir);
    }
    expect(fs.existsSync(workDir)).toBe(false);

    // Invalid bytes report 0 duration (ffprobe errors are handled).
    const invalid = path.join(tmpDir, 'invalid.wav');
    fs.writeFileSync(invalid, 'not-audio');
    expect(await audio.getDuration(invalid)).toBe(0);
  });

  it('checkpoints completed chunks and resumes without re-transcribing cached chunks', async () => {
    const config = makeTestConfig(tmpDir);
    const handle = openDatabase(config.dbPath);
    try {
      const sourcePath = path.join(tmpDir, 'source.webm');
      fs.writeFileSync(sourcePath, Buffer.from('dummy-audio-source-bytes'));
      const workDirs: string[] = [];
      const fakeChunks: AudioChunk[] = [
        { path: '/virtual/chunk_000.mp3', offset: 0, duration: 5 },
        { path: '/virtual/chunk_001.mp3', offset: 5, duration: 5 },
      ];
      const fakeAudio: AudioService = {
        getDuration: async () => 10,
        convertToMono16kMp3: async (input, output) => output,
        splitAudioFile: async () => fakeChunks,
        processForTranscription: async () => fakeChunks,
        createTempWorkDir: async () => {
          const dir = fs.mkdtempSync(path.join(tmpDir, 'work-'));
          workDirs.push(dir);
          return dir;
        },
        cleanupWorkDir: async (dir) => {
          fs.rmSync(dir, { recursive: true, force: true });
        },
      };

      const calls: SttChunkInput[] = [];
      let failSecondChunk = true;
      const transcribeChunk = async (input: SttChunkInput): Promise<ChunkResult> => {
        calls.push(input);
        if (input.path.endsWith('chunk_000.mp3')) {
          return {
            text: 'hello',
            segments: [{ start: 0.5, end: 1.2, text: 'hello', speaker: 'Speaker 1' }],
            language: 'vi',
            provider: 'groq',
            device: 'cloud',
          };
        }
        if (failSecondChunk) {
          failSecondChunk = false;
          throw new Error('transient chunk failure');
        }
        return {
          text: 'world',
          segments: [{ start: 0.2, end: 0.8, text: 'world', speaker: 'Speaker 1' }],
          language: 'vi',
          provider: 'local_worker',
          device: 'cpu',
        };
      };

      const deps: TranscribeDeps = {
        config,
        audio: fakeAudio,
        sqlite: handle.sqlite,
        transcribeChunk,
      };

      await expect(
        transcribeAudioFile(deps, {
          transcriptionId: 42,
          filePath: sourcePath,
          language: 'vi',
          vocabularyHint: 'An, Bình',
        }),
      ).rejects.toThrow('transient chunk failure');

      // Chunk 0 checkpoint written before failure; chunk 1 not cached.
      expect(calls.map((call) => call.path)).toEqual([
        '/virtual/chunk_000.mp3',
        '/virtual/chunk_001.mp3',
      ]);
      const checkpointRows = handle.sqlite
        .prepare('SELECT chunk_index, text, provider FROM transcription_chunks WHERE transcription_id = 42 ORDER BY chunk_index')
        .all() as Array<{ chunk_index: number; text: string; provider: string }>;
      expect(checkpointRows).toEqual([
        { chunk_index: 0, text: 'hello', provider: 'groq' },
      ]);
      expect(workDirs.every((dir) => !fs.existsSync(dir))).toBe(true);

      const result = await transcribeAudioFile(deps, {
        transcriptionId: 42,
        filePath: sourcePath,
        language: 'vi',
        vocabularyHint: 'An, Bình',
      });
      // Chunk 0 came from checkpoint; only chunk 1 was requested on retry.
      expect(calls.map((call) => call.path)).toEqual([
        '/virtual/chunk_000.mp3',
        '/virtual/chunk_001.mp3',
        '/virtual/chunk_001.mp3',
      ]);
      expect(result.text).toBe('hello world');
      expect(result.segments).toEqual([
        { start: 0.5, end: 1.2, text: 'hello', speaker: 'Speaker 1' },
        { start: 5.2, end: 5.8, text: 'world', speaker: 'Speaker 1' },
      ]);
      expect(result.language).toBe('vi');
      expect(result.provider_used).toBe('groq,local_worker');
      expect(result.device_used).toBe('cloud,cpu');

      // Successful run clears checkpoints for the transcription.
      const remaining = handle.sqlite
        .prepare('SELECT COUNT(*) AS c FROM transcription_chunks WHERE transcription_id = 42')
        .get() as { c: number };
      expect(remaining.c).toBe(0);
    } finally {
      handle.close();
    }
  });
});
