import { z } from 'zod';

const emptyToUndef = (value: unknown): unknown =>
  value === '' || value === null || value === undefined ? undefined : value;

const optionalTrimmedInt = z.preprocess(
  (value) => {
    if (value === '' || value === null || value === undefined) return undefined;
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
      return Number(value.trim());
    }
    return value;
  },
  z.number().int().optional(),
);

export const listTranscriptionsQuerySchema = z.object({
  limit: z.preprocess(
    emptyToUndef,
    z.coerce.number().int().min(1).max(100).default(50),
  ),
  offset: z.preprocess(emptyToUndef, z.coerce.number().int().min(0).default(0)),
  search: z.preprocess(emptyToUndef, z.string().optional()),
  status: z.preprocess(emptyToUndef, z.string().optional()),
  language: z.preprocess(emptyToUndef, z.string().optional()),
  folder: z.preprocess(emptyToUndef, z.string().optional()),
  shared: z.preprocess(
    (value) => {
      if (value === '' || value === null || value === undefined) return undefined;
      if (value === 'true' || value === '1' || value === true) return true;
      if (value === 'false' || value === '0' || value === false) return false;
      return value;
    },
    z.boolean().optional(),
  ),
});

export const tasksQuerySchema = z.object({
  status: z.preprocess(
    (value) => (value === '' || value === null || value === undefined ? undefined : value),
    z.string().default('open'),
  ),
  search: z.preprocess(emptyToUndef, z.string().optional()),
  meeting_id: optionalTrimmedInt,
});

export const uploadFormSchema = z
  .object({
    language: z.string().default('auto'),
    template: z.string().default('standard'),
    title: z.string().optional(),
    participants: z.string().optional(),
    folder: z.string().optional(),
    duration_seconds: optionalTrimmedInt,
  })
  .passthrough();

export const webSpeechFinalizeBodySchema = z
  .object({
    text: z.unknown().optional(),
    language: z.unknown().optional(),
    duration_seconds: z.unknown().optional(),
    title: z.unknown().optional(),
    participants: z.unknown().optional(),
    template: z.unknown().optional(),
    source: z.unknown().optional(),
    segments: z.unknown().optional(),
  })
  .passthrough();

export const liveSessionBodySchema = z
  .object({
    language: z.unknown().optional(),
    source: z.unknown().optional(),
    template: z.unknown().optional(),
    participants: z.unknown().optional(),
    title: z.unknown().optional(),
  })
  .passthrough();
