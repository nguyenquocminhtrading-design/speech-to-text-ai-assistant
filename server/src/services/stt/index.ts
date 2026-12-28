import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import type { AppConfig } from '../../config.js';
import { ZIPFORMER_FILES } from '../../constants.js';
import { SttProviderError, TranscriptionUnavailable } from '../../lib/errors.js';
import type {
  ChunkResult,
  Segment,
  SttChunkInput,
  SttProvider,
  TranscribeFileResult,
} from '../../types.js';
import type { AudioService } from '../audio.js';
import { GroqWhisperProvider } from './groq.js';
import { LocalWorkerClient } from './localWorkerClient.js';
import { transcribeAudioFile } from './transcribe.js';

export interface SttRuntime {
  providers: Map<string, SttProvider>;
  order: string[];
  localWorker: LocalWorkerClient;
  transcribeChunkWithFallback(input: SttChunkInput): Promise<ChunkResult>;
  transcribeFile(input: {
    transcriptionId: number;
    filePath: string;
    language: string;
    vocabularyHint: string;
  }): Promise<TranscribeFileResult>;
  getHealth(): Promise<Record<string, unknown>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function execGpuQuery(nvidiaSmiPath: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      nvidiaSmiPath,
      ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'],
      { timeout: 3000, windowsHide: true },
      (error, stdout) => {
        if (error) resolve('');
        else resolve(String(stdout ?? ''));
      },
    );
  });
}

async function queryGpu(config: AppConfig): Promise<{
  available: boolean;
  name: string | null;
  vram_total_mb: number | null;
  vram_free_mb: number | null;
}> {
  const empty = { available: false, name: null, vram_total_mb: null, vram_free_mb: null };
  try {
    const stdout = await execGpuQuery(config.nvidiaSmiPath);
    const firstLine = stdout.trim().split(/\r?\n/)[0] ?? '';
    if (firstLine) {
      const parts = firstLine.split(',').map((part) => part.trim());
      if (parts.length >= 3) {
        const total = Number(parts[1]);
        const free = Number(parts[2]);
        return {
          available: true,
          name: parts[0] ?? null,
          vram_total_mb: Number.isFinite(total) ? Math.trunc(total) : null,
          vram_free_mb: Number.isFinite(free) ? Math.trunc(free) : null,
        };
      }
    }
  } catch {
    // GPU is optional
  }
  return empty;
}

export function buildSttRuntime(
  config: AppConfig,
  deps: { sqlite: BetterSqlite3.Database; audio: AudioService; overrides?: Record<string, SttProvider> },
): SttRuntime {
  const { sqlite, audio, overrides } = deps;
  const localWorker = new LocalWorkerClient(config);
  const groqProvider = overrides?.groq ?? new GroqWhisperProvider({ config });
  const localOverride = overrides?.local_worker ?? overrides?.local ?? localWorker;
  const providers = new Map<string, SttProvider>([
    ['groq', groqProvider],
    ['local_worker', localOverride],
    ['local', localOverride],
    ['local_whisper', localOverride],
    ['local_gpu', localOverride],
    ['local_zipformer', localOverride],
    ['zipformer', localOverride],
  ]);
  for (const [name, provider] of Object.entries(overrides ?? {})) {
    providers.set(name, provider);
  }
  const order = config.providerOrder;

  async function transcribeChunkWithFallback(input: SttChunkInput): Promise<ChunkResult> {
    const errors: string[] = [];
    let emptyResult: ChunkResult | null = null;
    for (const name of order) {
      const provider = providers.get(name);
      if (!provider) {
        errors.push(`${name}: Unknown STT provider: ${name}`);
        continue;
      }
      let available = false;
      try {
        available = await provider.isAvailable();
      } catch {
        available = false;
      }
      if (!available) {
        errors.push(`${name}: unavailable`);
        continue;
      }
      try {
        const result = await provider.transcribeChunk(input);
        if (result.text || result.segments.length > 0) {
          return result;
        }
        emptyResult = result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${name}: ${message}`);
      }
    }
    if (emptyResult !== null) return emptyResult;
    throw new TranscriptionUnavailable(errors.slice(-4).join('; ') || 'No STT provider available');
  }

  async function transcribeFile(input: {
    transcriptionId: number;
    filePath: string;
    language: string;
    vocabularyHint: string;
  }): Promise<TranscribeFileResult> {
    return transcribeAudioFile(
      {
        config,
        audio,
        sqlite,
        transcribeChunk: transcribeChunkWithFallback,
      },
      input,
    );
  }

  async function getHealth(): Promise<Record<string, unknown>> {
    let workerData: Record<string, unknown> | null = null;
    let workerAvailable = false;
    try {
      const localProvider = providers.get('local_worker') ?? localOverride;
      if (localProvider instanceof LocalWorkerClient) {
        const health = await localProvider.checkHealth();
        workerAvailable = health.ok;
        workerData = health.data;
      } else {
        const raw = await localProvider.health();
        if (isRecord(raw)) {
          workerData = raw;
          workerAvailable = raw.available !== false;
        }
      }
    } catch {
      workerAvailable = false;
    }

    const workerGpu = workerData && isRecord(workerData.gpu) ? workerData.gpu : null;
    const gpu = workerGpu
      ? {
          available: Boolean(workerGpu.available),
          name: (workerGpu.name as string | null | undefined) ?? null,
          vram_total_mb: (workerGpu.vram_total_mb as number | null | undefined) ?? null,
          vram_free_mb: (workerGpu.vram_free_mb as number | null | undefined) ?? null,
        }
      : await queryGpu(config);

    const localWhisper =
      workerData && isRecord(workerData.local_whisper)
        ? workerData.local_whisper
        : {
            installed: false,
            model: config.localWhisperModel,
            model_cached: false,
            device: null,
            compute_type: null,
            cuda_device_count: gpu.available ? 1 : 0,
          };

    const modelDir = path.join(config.modelsDir, config.localZipformerModel);
    const modelCached = ZIPFORMER_FILES.every((file) => fs.existsSync(path.join(modelDir, file)));
    const localZipformer =
      workerData && isRecord(workerData.local_zipformer)
        ? workerData.local_zipformer
        : {
            installed: false,
            model: config.localZipformerModel,
            model_cached: modelCached,
            model_dir: modelDir,
          };

    return {
      order,
      groq_configured: Boolean(config.groqApiKey || config.openaiApiKey),
      groq_models: config.groqModels,
      gpu,
      local_whisper: localWhisper,
      local_zipformer: localZipformer,
      local_worker: { available: workerAvailable, url: config.localWorkerUrl },
    };
  }

  return {
    providers,
    order,
    localWorker,
    transcribeChunkWithFallback,
    transcribeFile,
    getHealth,
  };
}

export { GroqWhisperProvider, LocalWorkerClient, SttProviderError, TranscriptionUnavailable };
export type { Segment };
