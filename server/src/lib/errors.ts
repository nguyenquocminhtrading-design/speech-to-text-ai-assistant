export class HttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, detail: string) {
    super(detail);
    this.name = 'HttpError';
    this.statusCode = statusCode;
  }
}

export class SttProviderError extends Error {
  readonly provider: string;

  constructor(provider: string, message: string) {
    super(message);
    this.name = 'SttProviderError';
    this.provider = provider;
  }
}

export class TranscriptionUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranscriptionUnavailable';
  }
}

export function isHttpError(error: unknown): error is HttpError {
  return error instanceof HttpError;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function isRetryableOverload(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 429 || status === 503) return true;
  return ['429', '503', 'overload', 'rate limit'].some((term) => message.includes(term));
}
