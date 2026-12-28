import type { TaskRow, TranscriptionRow } from '../db/schema.js';
import type { SerializedMeeting, SerializedTask } from '../types.js';

export function isoUtc(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(candidate)) {
    candidate = candidate.replace(' ', 'T');
  }
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(candidate)) {
    candidate += 'Z';
  }
  const date = new Date(candidate);
  if (Number.isNaN(date.getTime())) return trimmed;
  return date.toISOString();
}

export function parseDbTimestamp(value: string | null | undefined): number | null {
  const iso = isoUtc(value);
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function safeJsonParse(value: string | null | undefined): unknown {
  if (value === null || value === undefined || value === '') return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

export function jsonList(value: string | null | undefined): unknown[] {
  const parsed = safeJsonParse(value ?? '[]');
  return Array.isArray(parsed) ? parsed : [];
}

export function jsonValue(value: string | null | undefined): unknown {
  if (!value) return null;
  const parsed = safeJsonParse(value);
  return parsed === undefined ? null : parsed;
}

export function serializeTranscription(row: TranscriptionRow): SerializedMeeting {
  let segments: unknown[];
  const parsedSegments = safeJsonParse(row.segments ?? '[]');
  if (parsedSegments === undefined) {
    segments = [];
  } else if (Array.isArray(parsedSegments)) {
    segments = parsedSegments;
  } else {
    segments = [];
  }

  let actionItems: unknown[];
  const parsedActions = safeJsonParse(row.actionItems ?? '[]');
  if (parsedActions === undefined) {
    actionItems = row.actionItems
      ? [
          {
            task: row.actionItems,
            deliverable: null,
            owner: null,
            due_date: null,
            priority: 'medium',
          },
        ]
      : [];
  } else {
    actionItems = Array.isArray(parsedActions) ? parsedActions : [];
  }

  return {
    id: row.id,
    filename: row.filename,
    language: row.language || 'vi',
    title: row.title,
    transcribed_text: row.transcribedText,
    summary: row.summary,
    segments,
    key_points: jsonList(row.keyPoints),
    decisions: jsonList(row.decisions),
    action_items: actionItems,
    topics: jsonList(row.topics),
    sentiment: row.sentiment || '',
    next_meeting_agenda: jsonList(row.nextMeetingAgenda),
    meeting_minute: jsonValue(row.meetingMinute),
    status: row.status,
    pipeline_stage: row.pipelineStage,
    job_state: row.jobState,
    provider_used: row.providerUsed,
    device_used: row.deviceUsed,
    duration_seconds: row.durationSeconds,
    error_message: row.errorMessage,
    folder: row.folder,
    is_shared: Boolean(row.isShared),
    source: row.source,
    template: row.template,
    created_at: isoUtc(row.createdAt),
    updated_at: isoUtc(row.updatedAt),
    audio_url: row.originalAudioPath ? `/api/transcriptions/${row.id}/audio` : null,
  };
}

export function serializeTask(row: TaskRow): SerializedTask {
  return {
    id: row.id,
    meeting_id: row.meetingId,
    task: row.task,
    deliverable: row.deliverable,
    owner: row.owner,
    due_date: row.dueDate,
    status: row.status,
    created_at: isoUtc(row.createdAt),
    completed_at: isoUtc(row.completedAt),
  };
}
