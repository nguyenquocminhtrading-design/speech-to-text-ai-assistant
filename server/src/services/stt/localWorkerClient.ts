import type { AppConfig } from '../../config.js';
import { SttProviderError } from '../../lib/errors.js';
import type { ChunkResult, Segment, SttChunkInput, SttProvider } from '../../types.js';

const HEALTH_TIMEOUT_MS = 1200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * HTTP client for the Python stt-worker sidecar (Phase 6C): GET /health, POST /transcribe.
 * The worker is optional: when it is not running, the provider reports unavailable and the
 * STT chain moves to the next provider.
 */
export class LocalWorkerClient implements SttProvider {
  readonly name = 'local_worker';
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: AppConfig) {
    this.baseUrl = config.localWorkerUrl.replace(/\/+$/, '');
    this.timeoutMs = config.localWorkerTimeoutSeconds * 1000;
  }

  async checkHealth(): Promise<{ ok: boolean; data: Record<string, unknown> | null; error?: string }> {
    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (!response.ok) {
        return { ok: false, data: null, error: `HTTP ${response.status}` };
      }
      const data = (await response.json().catch(() => ({}))) as unknown;
      return { ok: true, data: isRecord(data) ? data : {} };
    } catch (error) {
      return {
        ok: false,
        data: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async isAvailable(): Promise<boolean> {
    const health = await this.checkHealth();
    return health.ok;
  }

  async health(): Promise<Record<string, unknown>> {
    const result = await this.checkHealth();
    if (result.ok) {
      return { available: true, url: this.baseUrl, ...(result.data ?? {}) };
    }
    return { available: false, url: this.baseUrl };
  }

  async warmup(provider?: string): Promise<void> {
    await fetch(`${this.baseUrl}/warmup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(provider ? { provider } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  }

  async transcribeChunk(input: SttChunkInput): Promise<ChunkResult> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioPath: input.path,
          language: input.language,
          prompt: input.prompt,
          vocabularyHint: input.vocabularyHint,
          ...(input.provider ? { provider: input.provider } : {}),
        }),
        signal: AbortSignal.timeout(input.timeoutMs ?? this.timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SttProviderError(this.name, `Local STT worker unreachable: ${message}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new SttProviderError(
        this.name,
        `Local STT worker HTTP ${response.status}: ${text.slice(0, 300)}`,
      );
    }
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const segments: Segment[] = [];
    const rawSegments = Array.isArray(data.segments) ? data.segments : [];
    for (const raw of rawSegments as unknown[]) {
      if (!isRecord(raw)) continue;
      const text = String(raw.text ?? '').trim();
      if (!text) continue;
      segments.push({
        start: Number(raw.start ?? 0) || 0,
        end: Number(raw.end ?? 0) || 0,
        text,
        speaker: typeof raw.speaker === 'string' && raw.speaker ? raw.speaker : 'Speaker 1',
      });
    }
    return {
      text: String(data.text ?? '').trim(),
      segments,
      language: typeof data.language === 'string' ? data.language : null,
      provider: typeof data.provider === 'string' && data.provider ? data.provider : this.name,
      device: typeof data.device === 'string' ? data.device : null,
      model: typeof data.model === 'string' ? data.model : null,
    };
  }
}
