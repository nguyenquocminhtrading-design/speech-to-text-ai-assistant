import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { AudioChunk } from '../types.js';

const SAFE_CHUNK_BYTES = 20 * 1024 * 1024;
const DEFAULT_CHUNK_DURATION_SECONDS = 720;

interface ExecResult {
  stdout: string;
  stderr: string;
}

function runProcess(binary: string, args: string[], timeoutMs = 120_000): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const enriched = new Error(
            `${binary} failed: ${stderr || error.message}`,
          ) as Error & { stderr?: string };
          enriched.stderr = String(stderr ?? '');
          reject(enriched);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

export interface AudioService {
  getDuration(filePath: string): Promise<number>;
  convertToMono16kMp3(inputPath: string, outputPath: string, bitrate?: string): Promise<string>;
  convertToMono16kWav(inputPath: string, outputPath: string, timeoutMs?: number): Promise<string>;
  splitAudioFile(
    compressedPath: string,
    outputDir: string,
    chunkDuration?: number,
  ): Promise<AudioChunk[]>;
  processForTranscription(inputPath: string, workDir: string): Promise<AudioChunk[]>;
  createTempWorkDir(): Promise<string>;
  cleanupWorkDir(workDir: string): Promise<void>;
}

export function createAudioService(config: Pick<AppConfig, 'ffmpegPath' | 'ffprobePath'>): AudioService {
  const ffmpeg = config.ffmpegPath;
  const ffprobe = config.ffprobePath;

  async function getDuration(filePath: string): Promise<number> {
    try {
      const { stdout } = await runProcess(
        ffprobe,
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          filePath,
        ],
        30_000,
      );
      const value = stdout.trim();
      if (!value) return 0;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : 0;
    } catch {
      return 0;
    }
  }

  async function convertToMono16kMp3(
    inputPath: string,
    outputPath: string,
    bitrate = '32k',
  ): Promise<string> {
    try {
      await runProcess(ffmpeg, [
        '-y',
        '-i',
        inputPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        bitrate,
        outputPath,
      ]);
      return outputPath;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? '';
      throw new Error(`FFmpeg compression error: ${stderr}`);
    }
  }

  async function convertToMono16kWav(
    inputPath: string,
    outputPath: string,
    timeoutMs = 15_000,
  ): Promise<string> {
    try {
      await runProcess(
        ffmpeg,
        [
          '-y',
          '-i',
          inputPath,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-f',
          'wav',
          outputPath,
        ],
        timeoutMs,
      );
      return outputPath;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? '';
      throw new Error(`FFmpeg wav conversion error: ${stderr}`);
    }
  }

  async function splitAudioFile(
    compressedPath: string,
    outputDir: string,
    chunkDuration = DEFAULT_CHUNK_DURATION_SECONDS,
  ): Promise<AudioChunk[]> {
    const totalDuration = await getDuration(compressedPath);
    if (totalDuration <= 0) {
      return [{ path: compressedPath, offset: 0, duration: 0 }];
    }
    const numChunks = Math.max(1, Math.ceil(totalDuration / chunkDuration));
    const chunks: AudioChunk[] = [];
    let currentOffset = 0;
    const stem = path.parse(compressedPath).name;
    for (let i = 0; i < numChunks; i += 1) {
      const remaining = totalDuration - currentOffset;
      if (remaining <= 0.05) break;
      const thisChunkLen = Math.min(chunkDuration, remaining);
      const chunkOut = path.join(outputDir, `${stem}_chunk_${String(i).padStart(3, '0')}.mp3`);
      try {
        await runProcess(ffmpeg, [
          '-y',
          '-i',
          compressedPath,
          '-ss',
          currentOffset.toFixed(3),
          '-t',
          thisChunkLen.toFixed(3),
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '32k',
          chunkOut,
        ]);
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? '';
        throw new Error(`FFmpeg chunk split failed at ${currentOffset}s: ${stderr}`);
      }
      const actualDuration = await getDuration(chunkOut);
      const effectiveDuration = actualDuration > 0 ? actualDuration : thisChunkLen;
      chunks.push({ path: chunkOut, offset: currentOffset, duration: effectiveDuration });
      currentOffset += effectiveDuration;
      if (i + 1 >= numChunks) break;
    }
    return chunks;
  }

  async function processForTranscription(inputPath: string, workDir: string): Promise<AudioChunk[]> {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Audio file does not exist: ${inputPath}`);
    }
    await fsp.mkdir(workDir, { recursive: true });
    const stem = path.parse(inputPath).name;
    const compressedFile = path.join(workDir, `normalized_${stem}.mp3`);
    await convertToMono16kMp3(inputPath, compressedFile, '32k');
    const compSize = (await fsp.stat(compressedFile)).size;
    const duration = await getDuration(compressedFile);
    if (compSize <= SAFE_CHUNK_BYTES) {
      return [{ path: compressedFile, offset: 0, duration }];
    }
    return splitAudioFile(compressedFile, workDir, DEFAULT_CHUNK_DURATION_SECONDS);
  }

  async function createTempWorkDir(): Promise<string> {
    return fsp.mkdtemp(path.join(os.tmpdir(), 'stt_audio_pipeline_'));
  }

  async function cleanupWorkDir(workDir: string): Promise<void> {
    try {
      await fsp.rm(workDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }

  return {
    getDuration,
    convertToMono16kMp3,
    convertToMono16kWav,
    splitAudioFile,
    processForTranscription,
    createTempWorkDir,
    cleanupWorkDir,
  };
}
