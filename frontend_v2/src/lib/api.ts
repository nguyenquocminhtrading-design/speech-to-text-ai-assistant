import { ApiError } from '@/types/meeting';
import { isRecord } from '@/lib/utils';

const envBase = (process.env.NEXT_PUBLIC_API_BASE_URL ?? '').replace(/\/+$/, '');
const DEFAULT_API_BASE = 'http://localhost:8000';

/** Build-time API base (kept for compatibility); runtime overrides are resolved by getApiBase(). */
export const API = envBase || DEFAULT_API_BASE;

interface LaxisRuntimeConfig {
  apiBaseUrl?: string;
}

function getRuntimeConfig(): LaxisRuntimeConfig | undefined {
  if (typeof window === 'undefined') return undefined;
  const runtimeWindow = window as Window & { __LAXIS__?: LaxisRuntimeConfig };
  return runtimeWindow.__LAXIS__;
}

export function getApiBase(): string {
  const runtimeBase = getRuntimeConfig()?.apiBaseUrl;
  if (typeof runtimeBase === 'string' && runtimeBase.trim()) {
    return runtimeBase.trim().replace(/\/+$/, '');
  }
  return API;
}

export const apiUrl = (path: string): string => `${getApiBase()}${path}`;

export const wsUrl = (path: string): string => `${getApiBase().replace(/^http/, 'ws')}${path}`;

function describeValidationIssue(item: unknown): string {
  if (typeof item === 'string') return item;
  if (isRecord(item)) {
    const msg = item.msg ?? item.message;
    if (typeof msg === 'string' && msg) return msg;
    const loc = item.loc;
    if (Array.isArray(loc) && loc.length > 0) {
      const field = loc.filter((part) => part !== 'body').map(String).join('.');
      return field ? `${field}: ${msg ?? JSON.stringify(item)}` : JSON.stringify(item);
    }
    try {
      return JSON.stringify(item);
    } catch {
      return 'Invalid request';
    }
  }
  return String(item);
}

function extractErrorMessage(data: unknown, status: number): string {
  const detail = isRecord(data) ? (data.detail ?? data.message) : undefined;
  if (typeof detail === 'string' && detail) return detail;
  if (Array.isArray(detail) && detail.length > 0) {
    return detail.map(describeValidationIssue).join('; ');
  }
  if (detail != null) {
    try {
      return JSON.stringify(detail);
    } catch {
      // fall through to generic message
    }
  }
  return `Request failed (${status})`;
}

export async function apiFetch<T>(
  path: string,
  options: NonNullable<Parameters<typeof fetch>[1]> = {},
): Promise<T> {
  const response = await fetch(apiUrl(path), options);
  const contentType = response.headers.get('content-type') ?? '';
  let data: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      data = (await response.json()) as unknown;
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    throw new ApiError(extractErrorMessage(data, response.status), response.status, data);
  }
  return data as T;
}

export function fmtDuration(seconds: number | null | undefined): string {
  const total = Math.floor(Number.isFinite(seconds ?? 0) ? (seconds ?? 0) : 0);
  const safeTotal = Math.max(0, total);
  const minutes = String(Math.floor(safeTotal / 60)).padStart(2, '0');
  const secs = String(safeTotal % 60).padStart(2, '0');
  return `${minutes}:${secs}`;
}

export function downloadTextFile(
  content: string,
  filename: string,
  mime = 'text/plain;charset=utf-8',
): void {
  const blob = new Blob([content], { type: mime });
  triggerBlobDownload(blob, filename);
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function downloadBinaryFile(urlPath: string, filename: string): Promise<void> {
  const response = await fetch(apiUrl(urlPath));
  if (!response.ok) {
    let data: unknown = null;
    try {
      data = (await response.json()) as unknown;
    } catch {
      data = null;
    }
    throw new ApiError(extractErrorMessage(data, response.status), response.status, data);
  }
  triggerBlobDownload(await response.blob(), filename);
}
