import type { AppConfig } from '../config.js';
import type { ChatClient, ChatRequest } from '../types.js';

export class LlmHttpError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;

  constructor(status: number, message: string, retryAfter: string | null) {
    super(message);
    this.name = 'LlmHttpError';
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function isGroqConfig(config: AppConfig): boolean {
  const base = (config.groqBaseUrl ?? '').toLowerCase();
  if (base.includes('groq')) return true;
  return !base && Boolean(config.groqApiKey);
}

export function resolveLlmBaseUrl(config: AppConfig): string {
  const explicit = config.groqBaseUrl?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  if (config.groqApiKey) return 'https://api.groq.com/openai/v1';
  return 'https://api.openai.com/v1';
}

export function createOpenAiChatClient(config: AppConfig): ChatClient {
  return {
    async completeChat(request: ChatRequest): Promise<string> {
      const apiKey = config.groqApiKey || config.openaiApiKey;
      if (!apiKey) {
        throw new Error('No API key configured. Set GROQ_API_KEY or OPENAI_API_KEY in .env');
      }
      const baseUrl = resolveLlmBaseUrl(config);
      const body: Record<string, unknown> = {
        model: request.model,
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
        temperature: request.temperature,
      };
      if (request.json) {
        body.response_format = { type: 'json_object' };
      }
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(config.openaiTimeoutSeconds * 1000),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`LLM request failed: ${message}`);
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new LlmHttpError(
          response.status,
          `LLM HTTP ${response.status}: ${text.slice(0, 300)}`,
          response.headers.get('retry-after'),
        );
      }
      const data = (await response.json().catch(() => ({}))) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const content = data.choices?.[0]?.message?.content;
      return typeof content === 'string' ? content : '';
    },
  };
}
