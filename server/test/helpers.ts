import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { transcriptions } from '../src/db/schema.js';
import type { NewTranscriptionRow } from '../src/db/schema.js';
import type {
  ChatClient,
  ChatRequest,
  ChunkResult,
  Segment,
  SttChunkInput,
  SttProvider,
} from '../src/types.js';

export function makeTempDir(prefix = 'laxis-server-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

export function makeTestConfig(
  tmpDir: string,
  envOverrides: Record<string, string> = {},
): AppConfig {
  const dataDir = path.join(tmpDir, 'data');
  return loadConfig({
    NODE_ENV: 'test',
    LAXIS_DATA_DIR: dataDir,
    DB_PATH: path.join(dataDir, 'database.db'),
    AUDIO_STORAGE_PATH: path.join(dataDir, 'audio'),
    LOG_LEVEL: 'silent',
    GROQ_API_KEY: 'test-key-not-real',
    GROQ_BASE_URL: 'https://api.groq.com/openai/v1',
    STT_PROVIDER_ORDER: 'groq,local_worker',
    LOCAL_WORKER_URL: 'http://127.0.0.1:1',
    FRONTEND_ORIGINS: 'http://localhost:3000,http://127.0.0.1:3000',
    ...envOverrides,
  });
}

export function defaultInsightsPayload(): Record<string, unknown> {
  return {
    title: 'Cuộc họp kiểm thử',
    summary: 'Tóm tắt nội dung cuộc họp kiểm thử với đầy đủ thông tin.',
    key_points: ['Điểm chính 1', 'Điểm chính 2'],
    decisions: ['Quyết định 1'],
    action_items: [
      {
        task: 'Việc A',
        deliverable: 'Tài liệu',
        owner: 'An',
        due_date: '2026-12-31',
        priority: 'high',
      },
      { task: 'Việc A', deliverable: 'Khác', owner: 'Bình', priority: 'low' },
      { task: 'Việc B', deliverable: null, owner: 'Bình', due_date: null, priority: 'low' },
    ],
    topics: ['Kiểm thử'],
    sentiment: 'productive',
    next_meeting_agenda: ['Lần sau'],
    meeting_minute: {
      facilitator: 'An',
      scribe: 'Bình',
      approved_by: 'An',
      attendees: ['An', 'Bình'],
      venue: 'Online',
      meeting_date: '2026-12-28',
      agenda: ['Mở đầu'],
      discussion_notes: [
        { agenda_item: 'Mở đầu', notes: 'Thảo luận', conclusion: 'Đồng ý' },
      ],
      unresolved_issues: ['Vấn đề X'],
      resolutions: ['Nghị quyết 1'],
      closing_remarks: 'Kết thúc',
    },
  };
}

export interface FakeChat extends ChatClient {
  calls: ChatRequest[];
  failInsights: boolean;
  failAnswer: boolean;
  answerText: string;
  diarizationSpeakers: string[];
}

export function makeFakeChat(): FakeChat {
  const chat: FakeChat = {
    calls: [],
    failInsights: false,
    failAnswer: false,
    answerText: 'Câu trả lời thử nghiệm',
    diarizationSpeakers: ['An', 'Bình'],
    async completeChat(request: ChatRequest): Promise<string> {
      chat.calls.push(request);
      if (request.system.includes('Speaker Diarization')) {
        const indexes = [...request.user.matchAll(/^\[(\d+)\]/gm)].map((match) =>
          Number(match[1]),
        );
        const speakers = chat.diarizationSpeakers;
        return JSON.stringify({
          diarization: indexes.map((index, i) => ({
            index,
            speaker: speakers[i % speakers.length] ?? 'Speaker 1',
          })),
        });
      }
      if (request.user.includes('CÂU HỎI:') || request.user.includes('QUESTION:')) {
        if (chat.failAnswer) throw new Error('AI backend exploded');
        return chat.answerText;
      }
      if (chat.failInsights) throw new Error('Insights backend exploded');
      return JSON.stringify(defaultInsightsPayload());
    },
  };
  return chat;
}

export interface FakeSttProvider extends SttProvider {
  calls: SttChunkInput[];
  fail: boolean;
  text: string;
  segments: Segment[];
  language: string | null;
}

export function makeFakeStt(
  overrides: Partial<{ text: string; segments: Segment[]; language: string | null }> = {},
): FakeSttProvider {
  const stt: FakeSttProvider = {
    name: 'groq',
    calls: [],
    fail: false,
    text: overrides.text ?? 'Xin chào, đây là cuộc họp kiểm thử.',
    segments: overrides.segments ?? [
      { start: 0, end: 0.5, text: 'Xin chào', speaker: 'Speaker 1' },
      { start: 0.5, end: 1, text: 'Bắt đầu họp', speaker: 'Speaker 1' },
    ],
    language: overrides.language ?? 'vi',
    isAvailable(): boolean {
      return true;
    },
    async transcribeChunk(input: SttChunkInput): Promise<ChunkResult> {
      stt.calls.push(input);
      if (stt.fail) throw new Error('fake stt failure');
      return {
        text: stt.text,
        segments: stt.segments.map((segment) => ({ ...segment })),
        language: stt.language,
        provider: 'fake',
        device: 'cpu',
        model: 'fake-model',
      };
    },
    health(): unknown {
      return { configured: true, models: ['fake-model'] };
    },
  };
  return stt;
}

export interface TestAppResult {
  app: FastifyInstance;
  config: AppConfig;
  chat: FakeChat;
  stt: FakeSttProvider;
}

export async function createTestApp(
  tmpDir: string,
  options: {
    chat?: FakeChat;
    stt?: FakeSttProvider;
    env?: Record<string, string>;
    sttProviders?: Record<string, SttProvider>;
    startWorker?: boolean;
  } = {},
): Promise<TestAppResult> {
  const config = makeTestConfig(tmpDir, options.env ?? {});
  const chat = options.chat ?? makeFakeChat();
  const stt = options.stt ?? makeFakeStt();
  const app = await createApp({
    config,
    startWorker: options.startWorker ?? false,
    storagePrep: false,
    overrides: {
      chatClient: chat,
      sttProviders: options.sttProviders ?? { groq: stt },
    },
  });
  await app.ready();
  return { app, config, chat, stt };
}

export async function multipartForm(
  file: { bytes: Buffer; filename: string; type: string },
  fields: Record<string, string> = {},
): Promise<{ payload: Buffer; headers: Record<string, string> }> {
  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(file.bytes)], { type: file.type }),
    file.filename,
  );
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  const request = new Request('http://localhost/upload', { method: 'POST', body: form });
  const contentType = request.headers.get('content-type');
  if (!contentType) throw new Error('No multipart content type');
  const payload = Buffer.from(await request.arrayBuffer());
  return { payload, headers: { 'content-type': contentType } };
}

export async function uploadAudio(
  app: FastifyInstance,
  file: { bytes: Buffer; filename: string; type: string },
  fields: Record<string, string> = {},
  url = '/api/transcriptions',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { payload, headers } = await multipartForm(file, fields);
  const response = await app.inject({ method: 'POST', url, payload, headers });
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(response.body) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = {};
  }
  return { status: response.statusCode, body };
}

export function generateWav(dir: string, name = 'sample.wav', seconds = 1): Buffer {
  const out = path.join(dir, name);
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${seconds}`,
      '-ar',
      '16000',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      out,
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  return fs.readFileSync(out);
}

export function generateMp3(dir: string, name = 'sample.mp3', seconds = 1): Buffer {
  const out = path.join(dir, name);
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${seconds}`,
      '-ar',
      '16000',
      '-ac',
      '1',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '32k',
      out,
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  return fs.readFileSync(out);
}

export function insertTranscription(
  app: FastifyInstance,
  values: Partial<NewTranscriptionRow>,
): number {
  const now = new Date().toISOString();
  const result = app.ctx.db
    .insert(transcriptions)
    .values({
      language: 'vi',
      status: 'uploaded',
      createdAt: now,
      updatedAt: now,
      ...values,
    })
    .run();
  return Number(result.lastInsertRowid);
}

export function parseJsonBody<T = Record<string, unknown>>(body: string): T {
  return JSON.parse(body) as T;
}
