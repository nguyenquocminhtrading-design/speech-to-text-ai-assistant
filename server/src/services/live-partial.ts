import fs from 'node:fs';
import path from 'node:path';

export const PCM_SAMPLE_RATE = 16000;
export const PCM_BYTES_PER_SECOND = PCM_SAMPLE_RATE * 2; // 16-bit mono
export const PCM_MIN_BYTES = PCM_BYTES_PER_SECOND; // 1.0s
export const PCM_STEP_BYTES = Math.floor(PCM_BYTES_PER_SECOND * 0.5); // 0.5s local step
export const PCM_GROQ_STEP_BYTES = Math.floor(PCM_BYTES_PER_SECOND * 1.5); // 1.5s cloud step
export const PCM_COMMIT_BYTES = PCM_BYTES_PER_SECOND * 4; // commit line every 4s

export function buildWavBuffer(pcm16: Buffer, sampleRate = PCM_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  const dataSize = pcm16.length;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcm16]);
}

export class PcmPartialAccumulator {
  private chunks: Buffer[] = [];
  private activeBytes = 0;
  totalBytes = 0;
  lastTranscribedTotalBytes = 0;
  readonly committedLines: string[] = [];

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.activeBytes += chunk.length;
    this.totalBytes += chunk.length;
    // Hard cap active window to 8s to guarantee O(1) memory/compute even if worker stalls.
    const maxWindowBytes = PCM_BYTES_PER_SECOND * 8;
    while (this.activeBytes > maxWindowBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift();
      if (dropped) this.activeBytes -= dropped.length;
    }
  }

  hasEnoughNewAudio(minStepBytes = PCM_STEP_BYTES): boolean {
    if (this.activeBytes < PCM_MIN_BYTES) return false;
    const step = this.lastTranscribedTotalBytes === 0 ? PCM_MIN_BYTES : minStepBytes;
    return this.totalBytes - this.lastTranscribedTotalBytes >= step;
  }

  snapshotWindow(): { pcm: Buffer; totalBytes: number; shouldCommit: boolean } {
    const pcm = Buffer.concat(this.chunks);
    return {
      pcm,
      totalBytes: this.totalBytes,
      shouldCommit: pcm.length >= PCM_COMMIT_BYTES,
    };
  }

  applyResult(
    text: string,
    snapshotTotalBytes: number,
    shouldCommit: boolean,
  ): { text: string; committedLines: string[]; interim: string } {
    this.lastTranscribedTotalBytes = snapshotTotalBytes;
    const trimmed = text.trim();
    if (shouldCommit && trimmed) {
      this.committedLines.push(trimmed);
      this.chunks = [];
      this.activeBytes = 0;
      return {
        text: this.committedLines.join(' '),
        committedLines: [...this.committedLines],
        interim: '',
      };
    }
    const combined = [...this.committedLines, trimmed].filter(Boolean).join(' ');
    return {
      text: combined,
      committedLines: [...this.committedLines],
      interim: trimmed,
    };
  }

  reset(): void {
    this.chunks = [];
    this.activeBytes = 0;
  }
}

export async function writePcmSnapshotWav(
  dir: string,
  filename: string,
  pcm16: Buffer,
  sampleRate = PCM_SAMPLE_RATE,
): Promise<string> {
  await fs.promises.mkdir(dir, { recursive: true });
  const outPath = path.join(dir, filename);
  await fs.promises.writeFile(outPath, buildWavBuffer(pcm16, sampleRate));
  return outPath;
}
