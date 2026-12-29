import type { Language, TemplateId } from './constants.js';

export interface Segment {
  start: number;
  end: number;
  text: string;
  speaker?: string | null;
}

export interface ActionItem {
  task: string;
  deliverable?: string | null;
  owner?: string | null;
  due_date?: string | null;
  priority?: string | null;
}

export interface DiscussionNote {
  agenda_item: string;
  notes: string;
  conclusion: string;
}

export interface MeetingMinute {
  facilitator: string | null;
  scribe: string | null;
  approved_by: string | null;
  attendees: string[];
  venue: string | null;
  meeting_date: string | null;
  agenda: string[];
  discussion_notes: DiscussionNote[];
  unresolved_issues: string[];
  resolutions: string[];
  closing_remarks: string | null;
}

export interface NormalizedInsights {
  title: string;
  summary: string;
  key_points: string[];
  decisions: string[];
  action_items: ActionItem[];
  topics: string[];
  sentiment: string;
  next_meeting_agenda: string[];
  meeting_minute: MeetingMinute;
}

export interface SerializedMeeting {
  id: number;
  filename: string | null;
  language: string;
  title: string | null;
  transcribed_text: string | null;
  summary: string | null;
  segments: unknown[];
  key_points: unknown[];
  decisions: unknown[];
  action_items: unknown[];
  topics: unknown[];
  sentiment: string;
  next_meeting_agenda: unknown[];
  meeting_minute: unknown;
  status: string | null;
  pipeline_stage: string | null;
  job_state: string | null;
  provider_used: string | null;
  device_used: string | null;
  duration_seconds: number | null;
  error_message: string | null;
  folder: string | null;
  is_shared: boolean;
  source: string | null;
  template: string | null;
  created_at: string | null;
  updated_at: string | null;
  audio_url: string | null;
}

export interface SerializedTask {
  id: number;
  meeting_id: number | null;
  task: string;
  deliverable: string | null;
  owner: string | null;
  due_date: string | null;
  status: string | null;
  created_at: string | null;
  completed_at: string | null;
}

export interface AudioChunk {
  path: string;
  offset: number;
  duration: number;
}

export interface SttChunkInput {
  path: string;
  language: string;
  prompt: string;
  vocabularyHint: string;
  provider?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface ChunkResult {
  text: string;
  segments: Segment[];
  language?: string | null;
  provider?: string | null;
  model?: string | null;
  device?: string | null;
  compute_type?: string | null;
}

export interface SttProvider {
  readonly name: string;
  isAvailable(): boolean | Promise<boolean>;
  transcribeChunk(input: SttChunkInput): Promise<ChunkResult>;
  health(): unknown | Promise<unknown>;
}

export interface TranscribeFileInput {
  transcriptionId: number;
  filePath: string;
  language: string;
  vocabularyHint: string;
}

export interface TranscribeFileResult {
  text: string;
  segments: Segment[];
  language: string;
  provider_used: string | null;
  device_used: string | null;
}

export interface ChatRequest {
  model: string;
  system: string;
  user: string;
  temperature: number;
  json?: boolean;
}

export interface ChatClient {
  completeChat(request: ChatRequest): Promise<string>;
}

export interface WebSpeechJob {
  itemId: number;
  text: string;
  segments: Segment[];
  language: string;
  participants: string;
  template: string;
}

export interface LegacyJob {
  itemId: number;
  language: string;
  template: string;
}

export type { Language, TemplateId };
