import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { MeetingStatus } from '@/types/meeting';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  'uploaded',
  'processing',
  'queued',
  'recording',
]);

export function isActiveStatus(status: MeetingStatus | string | null | undefined): boolean {
  return typeof status === 'string' && ACTIVE_STATUSES.has(status);
}

export function toErrorMessage(error: unknown, fallback = 'Unexpected error'): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return fallback;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
