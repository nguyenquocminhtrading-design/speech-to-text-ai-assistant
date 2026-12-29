import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../../config.js';
import { SttProviderError } from '../../lib/errors.js';
import type { ChunkResult, Segment, SttChunkInput, SttProvider } from '../../types.js';
import { resolveLlmBaseUrl } from '../llm.js';

class ProviderHttpError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;

  constructor(status: number, message: string, retryAfter: string | null) {
    super(message);
    this.name = 'ProviderHttpError';
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function isAuthError(error: unknown): boolean {
  return error instanceof ProviderHttpError && (error.status === 401 || error.status === 403);
}

function isModelMissing(error: unknown): boolean {
  if (error instanceof ProviderHttpError && error.status === 404) return true;
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return [
    'model_not_found',
    'model not found',
    'does not exist',
    'decommissioned',
    'deprecated',
    'not found',
  ].some((term) => message.includes(term));
}

function statusCode(error: unknown): number | null {
  if (error instanceof ProviderHttpError) return error.status;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

function isRetryable(error: unknown): boolean {
  const status = statusCode(error);
  if (status !== null && [429, 503, 502, 504].includes(status)) return true;
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return ['429', '503', 'overload', 'rate limit', 'timeout', 'timed out', 'aborted', 'fetch failed'].some(
    (term) => message.includes(term),
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface GroqProviderOptions {
  config: AppConfig;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
}

export class GroqWhisperProvider implements SttProvider {
  readonly name = 'groq';
  private readonly apiKey: string | null;
  private readonly baseUrl: string;
  private readonly timeoutSeconds: number;
  private readonly models: string[];
  private readonly maxRetries: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;

  constructor(options: GroqProviderOptions) {
    const { config } = options;
    this.apiKey = config.groqApiKey || config.openaiApiKey || null;
    this.baseUrl = resolveLlmBaseUrl(config);
    this.timeoutSeconds = config.openaiTimeoutSeconds;
    this.models = config.groqModels;
    this.maxRetries = Math.max(1, config.sttMaxRetries);
    this.sleepFn = options.sleepFn ?? sleep;
    this.randomFn = options.randomFn ?? Math.random;
  }

  isAvailable(): boolean {
    return Boolean(this.apiKey);
  }

  health(): { configured: boolean; models: string[] } {
    return { configured: Boolean(this.apiKey), models: this.models };
  }

  private async requestTranscription(
    buffer: Buffer,
    filename: string,
    model: string,
    input: SttChunkInput,
  ): Promise<Record<string, unknown>> {
    const form = new FormData();
    const mimeType = filename.toLowerCase().endsWith('.wav') ? 'audio/wav' : 'audio/mpeg';
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), filename);
    form.append('model', model);
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    form.append('prompt', input.prompt);
    form.append('temperature', '0.0');
    if (input.language === 'vi' || input.language === 'en') {
      form.append('language', input.language);
    }
    const timeoutMs = input.timeoutMs ?? this.timeoutSeconds * 1000;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey ?? ''}` },
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(message);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new ProviderHttpError(
        response.status,
        `HTTP ${response.status}: ${text.slice(0, 300)}`,
        response.headers.get('retry-after'),
      );
    }
    return (await response.json().catch(() => ({}))) as Record<string, unknown>;
  }

  async transcribeChunk(input: SttChunkInput): Promise<ChunkResult> {
    if (!this.apiKey) {
      throw new SttProviderError(this.name, 'Groq API key is not configured');
    }
    const buffer = await fsp.readFile(input.path);
    const filename = path.basename(input.path);
    const errors: string[] = [];

    const maxRetries = Math.max(1, input.maxRetries ?? this.maxRetries);

    for (const model of this.models) {
      for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        try {
          const data = await this.requestTranscription(buffer, filename, model, input);
          const segments: Segment[] = [];
          const rawSegments = Array.isArray(data.segments) ? data.segments : [];
          for (const raw of rawSegments as unknown[]) {
            if (typeof raw !== 'object' || raw === null) continue;
            const seg = raw as Record<string, unknown>;
            const text = String(seg.text ?? '').trim();
            if (!text) continue;
            segments.push({
              start: Number(seg.start ?? 0) || 0,
              end: Number(seg.end ?? 0) || 0,
              text,
              speaker: 'Speaker 1',
            });
          }
          return {
            text: String(data.text ?? '').trim(),
            segments,
            language:
              typeof data.language === 'string' && data.language.trim()
                ? data.language
                : null,
            provider: this.name,
            model,
            device: 'cloud',
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          errors.push(`${model}: ${message}`);
          if (isAuthError(error)) {
            throw new SttProviderError(this.name, `Groq authentication failed: ${message}`);
          }
          if (isModelMissing(error)) {
            break;
          }
          if (isRetryable(error)) {
            const retryAfter = error instanceof ProviderHttpError ? error.retryAfter : null;
            let delay = 3 * 2 ** attempt;
            if (retryAfter !== null) {
              const parsed = Number(retryAfter);
              if (Number.isFinite(parsed)) delay = parsed;
            }
            delay = Math.min(35, Math.max(1, delay + this.randomFn() * 0.5));
            if (attempt + 1 < maxRetries) {
              await this.sleepFn(delay * 1000);
              continue;
            }
          }
          break;
        }
      }
    }
    throw new SttProviderError(this.name, errors.slice(-3).join('; ') || 'Groq STT failed');
  }
}
