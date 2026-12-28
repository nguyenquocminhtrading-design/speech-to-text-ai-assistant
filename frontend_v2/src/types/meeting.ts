/**
 * Shared API/domain types matching backend/main.py serializers.
 */

export type UiLang = 'vi' | 'en';
export type Language = 'vi' | 'en' | 'auto';
export type TemplateId = 'standard' | 'minutes' | 'actions' | 'brief';
export type MeetingStatus =
  | 'recording'
  | 'uploaded'
  | 'queued'
  | 'processing'
  | 'completed'
  | 'failed';
export type PipelineStage =
  | 'recording'
  | 'queued'
  | 'transcribing'
  | 'diarizing'
  | 'analyzing'
  | 'completed'
  | 'failed';
export type JobState = 'queued' | 'running' | 'done' | 'failed' | null;
export type TaskStatus = 'open' | 'done';
export type TaskFilter = 'open' | 'done';

export type NavView =
  | 'meetings'
  | 'tasks'
  | 'folders'
  | 'shared'
  | 'templates'
  | 'keyboard'
  | 'settings';

export type DetailTab = 'notes' | 'tasks' | 'mindmap' | 'minute';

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
  conclusion?: string | null;
}

export interface MeetingMinute {
  meeting_date?: string | null;
  venue?: string | null;
  facilitator?: string | null;
  scribe?: string | null;
  approved_by?: string | null;
  attendees?: string[];
  agenda?: string[];
  discussion_notes?: DiscussionNote[];
  resolutions?: string[];
  unresolved_issues?: string[];
  next_meeting_agenda?: string[];
  closing_remarks?: string | null;
}

export interface Meeting {
  id: number;
  filename: string | null;
  language: Language;
  title: string | null;
  transcribed_text: string | null;
  summary: string | null;
  segments: Segment[];
  key_points: string[];
  decisions: string[];
  action_items: ActionItem[];
  topics: string[];
  sentiment: string;
  next_meeting_agenda: string[];
  meeting_minute: MeetingMinute | null;
  status: MeetingStatus;
  pipeline_stage: PipelineStage | null;
  job_state: JobState;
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

export interface TaskItem {
  id: number;
  meeting_id: number | null;
  task: string;
  deliverable: string | null;
  owner: string | null;
  due_date: string | null;
  status: TaskStatus;
  created_at: string | null;
  completed_at: string | null;
}

export interface UsageResponse {
  minutes_used: number;
  minutes_limit: number;
}

export interface FolderEntry {
  folder: string;
  count: number;
}

export interface LiveSessionResponse {
  session_id: string;
  meeting_id: number;
  status: string;
  language: Language;
}

export interface AskResponse {
  question: string;
  answer: string;
}

export interface GpuInfo {
  available: boolean;
  name?: string | null;
  vram_total_mb?: number | null;
  vram_free_mb?: number | null;
}

export interface LocalWhisperHealth {
  installed: boolean;
  model?: string;
  model_cached?: boolean;
  device?: string | null;
  compute_type?: string | null;
  cuda_device_count?: number;
  error?: string;
}

export interface LocalZipformerHealth {
  installed: boolean;
  model?: string;
  model_cached?: boolean;
  model_dir?: string;
  error?: string;
}

export interface SttHealth {
  order?: string[];
  groq_configured?: boolean;
  groq_models?: string[];
  gpu?: GpuInfo;
  local_whisper?: LocalWhisperHealth;
  local_zipformer?: LocalZipformerHealth;
  error?: string;
}

export interface HealthResponse {
  status: string;
  stt_configured: boolean;
  data_dir_writable: boolean;
  stt: SttHealth;
}

export interface MeetingUpdatePayload {
  title?: string;
  is_shared?: boolean;
  folder?: string | null;
  action_items?: ActionItem[];
}

export interface UploadAudioPayload {
  blob: Blob;
  filename: string;
  language: Language;
  template: TemplateId;
  durationSeconds?: number;
  participants?: string;
}

export interface WebSpeechFinalizePayload {
  text: string;
  language: Language;
  duration_seconds: number;
  title: string;
  participants?: string;
  template?: TemplateId;
  segments?: Segment[];
  source?: string;
}

export interface LiveSessionPayload {
  language: Language;
  source: 'microphone' | 'system';
  template: TemplateId;
  participants: string;
  title: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly detail: unknown;

  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}
