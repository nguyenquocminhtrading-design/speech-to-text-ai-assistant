import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const transcriptions = sqliteTable('transcriptions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  filename: text('filename'),
  language: text('language').notNull().default('vi'),
  title: text('title'),
  originalAudioPath: text('original_audio_path'),
  transcribedText: text('transcribed_text'),
  summary: text('summary'),
  keyPoints: text('key_points'),
  decisions: text('decisions'),
  actionItems: text('action_items'),
  topics: text('topics'),
  sentiment: text('sentiment'),
  nextMeetingAgenda: text('next_meeting_agenda'),
  meetingMinute: text('meeting_minute'),
  segments: text('segments'),
  errorMessage: text('error_message'),
  createdAt: text('created_at'),
  updatedAt: text('updated_at'),
  status: text('status').default('uploaded'),
  durationSeconds: integer('duration_seconds'),
  folder: text('folder'),
  isShared: integer('is_shared').notNull().default(0),
  source: text('source'),
  template: text('template'),
  pipelineStage: text('pipeline_stage'),
  jobState: text('job_state'),
  jobAttempts: integer('job_attempts').notNull().default(0),
  jobError: text('job_error'),
  participants: text('participants'),
  lastHeartbeat: text('last_heartbeat'),
  providerUsed: text('provider_used'),
  deviceUsed: text('device_used'),
});

export const tasks = sqliteTable('tasks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  meetingId: integer('meeting_id'),
  task: text('task').notNull(),
  deliverable: text('deliverable'),
  owner: text('owner'),
  dueDate: text('due_date'),
  status: text('status').default('open'),
  createdAt: text('created_at'),
  completedAt: text('completed_at'),
});

export const liveSessions = sqliteTable('live_sessions', {
  sessionId: text('session_id').primaryKey(),
  meetingId: integer('meeting_id').notNull(),
  language: text('language'),
  source: text('source'),
  participants: text('participants'),
  template: text('template'),
  startedAt: text('started_at'),
  lastSequence: integer('last_sequence').notNull().default(-1),
  audioPath: text('audio_path'),
  totalBytes: integer('total_bytes').notNull().default(0),
  status: text('status').notNull().default('created'),
  updatedAt: text('updated_at'),
});

export const transcriptionChunks = sqliteTable('transcription_chunks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  transcriptionId: integer('transcription_id').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  sourceSize: integer('source_size'),
  sourceMtime: real('source_mtime'),
  offset: real('offset'),
  duration: real('duration'),
  text: text('text'),
  segments: text('segments'),
  language: text('language'),
  provider: text('provider'),
  device: text('device'),
  model: text('model'),
  createdAt: text('created_at'),
});

export const schemaMigrations = sqliteTable('schema_migrations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  appliedAt: text('applied_at'),
});

export type TranscriptionRow = typeof transcriptions.$inferSelect;
export type NewTranscriptionRow = typeof transcriptions.$inferInsert;
export type TaskRow = typeof tasks.$inferSelect;
export type NewTaskRow = typeof tasks.$inferInsert;
export type LiveSessionRow = typeof liveSessions.$inferSelect;
export type TranscriptionChunkRow = typeof transcriptionChunks.$inferSelect;
