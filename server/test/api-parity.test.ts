import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DOCX_MIME } from '../src/constants.js';
import { tasks, transcriptions } from '../src/db/schema.js';
import type { FakeChat, FakeSttProvider } from './helpers.js';
import {
  createTestApp,
  generateMp3,
  generateWav,
  insertTranscription,
  makeTempDir,
  removeDir,
  uploadAudio,
} from './helpers.js';

let fixtureDir: string;
let wav: Buffer;
let mp3: Buffer;

beforeAll(() => {
  fixtureDir = makeTempDir('laxis-fixtures-');
  wav = generateWav(fixtureDir, 'sample.wav', 1);
  mp3 = generateMp3(fixtureDir, 'sample.mp3', 1);
});

afterAll(() => {
  removeDir(fixtureDir);
});

function audioFileCount(app: FastifyInstance): number {
  return fs
    .readdirSync(app.ctx.config.audioDir)
    .filter((name) => !name.startsWith('_')).length;
}

async function uploadAndComplete(
  app: FastifyInstance,
  file: { bytes: Buffer; filename: string; type: string },
  fields: Record<string, string> = {},
): Promise<number> {
  const uploaded = await uploadAudio(app, file, fields);
  expect(uploaded.status).toBe(202);
  const id = uploaded.body.id as number;
  await app.worker.tick();
  return id;
}

describe('API parity (Node Fastify server)', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let chat: FakeChat;
  let stt: FakeSttProvider;

  beforeEach(async () => {
    tmpDir = makeTempDir();
    const created = await createTestApp(tmpDir);
    app = created.app;
    chat = created.chat;
    stt = created.stt;
  });

  afterEach(async () => {
    await app.close();
    removeDir(tmpDir);
  });

  it('GET /health returns the expected shape without secrets', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, Record<string, unknown>>;
    expect(body.status).toBe('ok');
    expect(body.stt_configured).toBe(true);
    expect(body.data_dir_writable).toBe(true);
    const sttHealth = body.stt as Record<string, unknown>;
    expect(sttHealth.order).toEqual(['groq', 'local_worker']);
    expect(sttHealth.groq_configured).toBe(true);
    expect(sttHealth.groq_models).toEqual(['whisper-large-v3-turbo', 'whisper-large-v3']);
    const gpu = sttHealth.gpu as Record<string, unknown>;
    expect(gpu).toHaveProperty('available');
    expect(gpu).toHaveProperty('name');
    expect(gpu).toHaveProperty('vram_total_mb');
    expect(gpu).toHaveProperty('vram_free_mb');
    expect(sttHealth).not.toHaveProperty('local_whisper');
    expect(sttHealth.local_zipformer).toHaveProperty('installed');
    expect(res.body).not.toContain('test-key-not-real');
  });

  it('uploads audio/webm;codecs=opus, queues a durable job, and completes via worker tick', async () => {
    const uploaded = await uploadAudio(
      app,
      { bytes: wav, filename: 'recording.webm', type: 'audio/webm;codecs=opus' },
      { language: 'vi', template: 'minutes', participants: 'An, Bình' },
    );
    expect(uploaded.status).toBe(202);
    expect(uploaded.body.status).toBe('uploaded');
    expect(uploaded.body.job_state).toBe('queued');
    expect(uploaded.body.pipeline_stage).toBe('queued');
    expect(uploaded.body.language).toBe('vi');
    expect(uploaded.body.template).toBe('minutes');
    expect(Number(uploaded.body.duration_seconds)).toBeGreaterThan(0);
    const id = uploaded.body.id as number;
    expect(uploaded.body.audio_url).toBe(`/api/transcriptions/${id}/audio`);

    const row = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    expect(row?.originalAudioPath && fs.existsSync(row.originalAudioPath)).toBe(true);
    expect(stt.calls.length).toBe(0);

    await app.worker.tick();

    const res = await app.inject({ method: 'GET', url: `/api/transcriptions/${id}` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.status).toBe('completed');
    expect(body.job_state).toBe('done');
    expect(body.pipeline_stage).toBe('completed');
    expect(body.transcribed_text).toContain('Xin chào');
    expect(body.segments).toHaveLength(2);
    expect(body.segments[0].speaker).toBe('An');
    expect(body.segments[1].speaker).toBe('Bình');
    expect(body.segments[1].start).toBeCloseTo(0.5, 1);
    expect(body.provider_used).toBe('fake');
    expect(body.device_used).toBe('cpu');
    expect(body.title).toBe('Cuộc họp kiểm thử');
    expect(body.summary).toContain('Tóm tắt');
    expect(body.key_points).toEqual(['Điểm chính 1', 'Điểm chính 2']);
    expect(body.decisions).toEqual(['Quyết định 1']);
    expect(body.action_items).toHaveLength(3);
    expect(body.topics).toEqual(['Kiểm thử']);
    expect(body.sentiment).toBe('productive');
    expect(body.next_meeting_agenda).toEqual(['Lần sau']);
    expect(body.meeting_minute.facilitator).toBe('An');
    expect(body.meeting_minute.discussion_notes[0].conclusion).toBe('Đồng ý');
    expect(body.is_shared).toBe(false);
    expect(body.created_at).toContain('T');
    expect(body.error_message).toBeNull();

    expect(stt.calls).toHaveLength(1);
    expect(stt.calls[0]?.language).toBe('vi');
    expect(stt.calls[0]?.prompt).toContain('An, Bình');
    expect(
      chat.calls.filter((call) => call.system.includes('Speaker Diarization')),
    ).toHaveLength(1);

    const tasksRes = await app.inject({
      method: 'GET',
      url: `/api/tasks?status=open&meeting_id=${id}`,
    });
    const tasks = tasksRes.json() as Array<Record<string, unknown>>;
    expect(tasks).toHaveLength(2);
    const taskA = tasks.find((task) => task.task === 'Việc A');
    expect(taskA?.deliverable).toBe('Tài liệu');
    expect(taskA?.owner).toBe('An');
    expect(taskA?.due_date).toBe('2026-12-31');

    const audioRes = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${id}/audio`,
    });
    expect(audioRes.statusCode).toBe(200);
    expect(String(audioRes.headers['content-type'])).toContain('audio/webm');
    expect(audioRes.rawPayload.equals(wav)).toBe(true);
  });

  it('accepts audio/mp3, extension fallback, and rejects unsupported MIME/extension', async () => {
    const mp3Upload = await uploadAudio(
      app,
      { bytes: mp3, filename: 'clip.mp3', type: 'audio/mp3' },
      { language: 'auto' },
    );
    expect(mp3Upload.status).toBe(202);

    const fallback = await uploadAudio(
      app,
      { bytes: wav, filename: 'fallback.wav', type: 'application/octet-stream' },
      {},
    );
    expect(fallback.status).toBe(202);

    const badMime = await uploadAudio(
      app,
      { bytes: wav, filename: 'x.png', type: 'image/png' },
      {},
    );
    expect(badMime.status).toBe(415);
    expect(String(badMime.body.detail)).toContain('Unsupported audio type');

    const badExt = await uploadAudio(
      app,
      { bytes: wav, filename: 'x.txt', type: 'audio/wav' },
      {},
    );
    expect(badExt.status).toBe(415);
    expect(String(badExt.body.detail)).toContain('Unsupported audio extension');
  });

  it('rejects invalid audio bytes with 422 and cleans up the saved file', async () => {
    const res = await uploadAudio(
      app,
      { bytes: Buffer.from('not-audio-data'), filename: 'bad.wav', type: 'audio/wav' },
      { language: 'vi' },
    );
    expect(res.status).toBe(422);
    expect(String(res.body.detail)).toContain('Invalid audio file');
    expect(app.ctx.db.select().from(transcriptions).all()).toHaveLength(0);
    expect(audioFileCount(app)).toBe(0);
  });

  it('validates language/template fields, missing file, and upload size limit', async () => {
    const badLang = await uploadAudio(
      app,
      { bytes: wav, filename: 'a.wav', type: 'audio/wav' },
      { language: 'fr' },
    );
    expect(badLang.status).toBe(422);
    expect(badLang.body.detail).toBe('language must be vi, en, or auto');

    const badTemplate = await uploadAudio(
      app,
      { bytes: wav, filename: 'a.wav', type: 'audio/wav' },
      { template: 'weird' },
    );
    expect(badTemplate.status).toBe(422);
    expect(String(badTemplate.body.detail)).toContain('template must be one of:');

    const noFileForm = new FormData();
    noFileForm.append('language', 'vi');
    const req = new Request('http://localhost/upload', {
      method: 'POST',
      body: noFileForm,
    });
    const noFileRes = await app.inject({
      method: 'POST',
      url: '/api/transcriptions',
      payload: Buffer.from(await req.arrayBuffer()),
      headers: { 'content-type': req.headers.get('content-type') ?? '' },
    });
    expect(noFileRes.statusCode).toBe(422);
    expect(audioFileCount(app)).toBe(0);

    const smallDir = makeTempDir('laxis-small-');
    const small = await createTestApp(smallDir, { env: { MAX_UPLOAD_BYTES: '10' } });
    try {
      const tooLarge = await uploadAudio(
        small.app,
        { bytes: wav, filename: 'big.wav', type: 'audio/wav' },
        { language: 'vi' },
      );
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.body.detail).toBe('Audio file is too large');
      const files = fs
        .readdirSync(small.app.ctx.config.audioDir)
        .filter((name) => !name.startsWith('_'));
      expect(files).toHaveLength(0);
    } finally {
      await small.app.close();
      removeDir(smallDir);
    }
  });

  it('retry-transcription returns 404/422/409/202 correctly and re-runs the worker', async () => {
    const notFound = await app.inject({
      method: 'POST',
      url: '/api/transcriptions/99999/retry-transcription',
    });
    expect(notFound.statusCode).toBe(404);

    const noAudioId = insertTranscription(app, {
      status: 'failed',
      title: 'No audio',
      originalAudioPath: null,
      jobState: 'failed',
      pipelineStage: 'failed',
    });
    const noAudio = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${noAudioId}/retry-transcription`,
    });
    expect(noAudio.statusCode).toBe(422);
    expect(noAudio.json().detail).toBe(
      'No valid audio file available for transcription retry',
    );

    const validPath = path.join(app.ctx.config.audioDir, 'valid.wav');
    fs.mkdirSync(app.ctx.config.audioDir, { recursive: true });
    fs.writeFileSync(validPath, wav);
    fs.writeFileSync(path.join(app.ctx.config.audioDir, 'garbage.wav'), 'garbage');

    const processingId = insertTranscription(app, {
      status: 'processing',
      originalAudioPath: validPath,
      jobState: 'running',
    });
    const conflict = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${processingId}/retry-transcription`,
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().detail).toBe('Transcription is already processing');

    const garbageId = insertTranscription(app, {
      status: 'failed',
      originalAudioPath: path.join(app.ctx.config.audioDir, 'garbage.wav'),
    });
    const garbage = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${garbageId}/retry-transcription`,
    });
    expect(garbage.statusCode).toBe(422);

    const failedId = insertTranscription(app, {
      status: 'failed',
      language: 'vi',
      originalAudioPath: validPath,
      jobState: 'failed',
      pipelineStage: 'failed',
      jobAttempts: 2,
      errorMessage: 'old error',
      jobError: 'old error',
    });
    const retry = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${failedId}/retry-transcription`,
    });
    expect(retry.statusCode).toBe(202);
    const retryBody = retry.json() as Record<string, unknown>;
    expect(retryBody.status).toBe('processing');
    expect(retryBody.job_state).toBe('queued');
    expect(retryBody.pipeline_stage).toBe('queued');
    expect(retryBody.error_message).toBeNull();

    await app.worker.tick();
    const finalRes = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${failedId}`,
    });
    const finalBody = finalRes.json() as Record<string, unknown>;
    expect(finalBody.status).toBe('completed');
    expect(finalBody.job_state).toBe('done');
    expect(stt.calls).toHaveLength(1);
  });

  it('PATCH updates title/action_items/folder/is_shared and validates payloads', async () => {
    const id = await uploadAndComplete(app, {
      bytes: wav,
      filename: 'recording.webm',
      type: 'audio/webm;codecs=opus',
    });
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/transcriptions/${id}`,
      payload: {
        title: '  Tiêu đề mới  ',
        folder: '  Công việc ',
        is_shared: true,
        action_items: [{ task: 'X', owner: 'An' }],
      },
    });
    expect(patched.statusCode).toBe(200);
    const body = patched.json() as Record<string, unknown>;
    expect(body.title).toBe('Tiêu đề mới');
    expect(body.folder).toBe('Công việc');
    expect(body.is_shared).toBe(true);
    expect(body.action_items).toEqual([{ task: 'X', owner: 'An' }]);

    const badActions = await app.inject({
      method: 'PATCH',
      url: `/api/transcriptions/${id}`,
      payload: { action_items: 'not-array' },
    });
    expect(badActions.statusCode).toBe(422);
    expect(badActions.json().detail).toBe('action_items must be an array');

    const badFolder = await app.inject({
      method: 'PATCH',
      url: `/api/transcriptions/${id}`,
      payload: { folder: 123 },
    });
    expect(badFolder.statusCode).toBe(422);
    expect(badFolder.json().detail).toBe('folder must be a string or null');

    const badShared = await app.inject({
      method: 'PATCH',
      url: `/api/transcriptions/${id}`,
      payload: { is_shared: 'yes' },
    });
    expect(badShared.statusCode).toBe(422);
    expect(badShared.json().detail).toBe('is_shared must be a boolean');

    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/transcriptions/99999',
      payload: { title: 'x' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('list filters, folders, and usage match the Python contract', async () => {
    const id1 = insertTranscription(app, {
      title: 'Alpha unique',
      folder: 'Work',
      isShared: 1,
      status: 'completed',
      durationSeconds: 30,
    });
    insertTranscription(app, {
      title: 'Beta',
      folder: 'Work',
      status: 'failed',
      durationSeconds: 30,
    });
    insertTranscription(app, {
      title: 'Gamma',
      folder: 'Personal',
      language: 'en',
      status: 'completed',
      durationSeconds: 30,
    });
    insertTranscription(app, {
      title: 'Delta',
      folder: null,
      language: 'en',
      status: 'uploaded',
      durationSeconds: 30,
    });

    const listRes = await app.inject({ method: 'GET', url: '/api/transcriptions' });
    expect(listRes.statusCode).toBe(200);
    expect((listRes.json() as unknown[]).length).toBe(4);

    const searchRes = await app.inject({
      method: 'GET',
      url: '/api/transcriptions?search=unique',
    });
    expect((searchRes.json() as Array<{ id: number }>).map((m) => m.id)).toEqual([id1]);

    const folderRes = await app.inject({
      method: 'GET',
      url: '/api/transcriptions?folder=Work',
    });
    expect((folderRes.json() as unknown[]).length).toBe(2);

    const sharedRes = await app.inject({
      method: 'GET',
      url: '/api/transcriptions?shared=true',
    });
    expect((sharedRes.json() as Array<{ id: number }>).map((m) => m.id)).toEqual([id1]);

    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/transcriptions?status=failed',
    });
    expect((statusRes.json() as unknown[]).length).toBe(1);

    const langRes = await app.inject({
      method: 'GET',
      url: '/api/transcriptions?language=en',
    });
    expect((langRes.json() as unknown[]).length).toBe(2);

    const badLang = await app.inject({
      method: 'GET',
      url: '/api/transcriptions?language=fr',
    });
    expect(badLang.statusCode).toBe(422);

    const badLimit = await app.inject({
      method: 'GET',
      url: '/api/transcriptions?limit=0',
    });
    expect(badLimit.statusCode).toBe(422);

    const foldersRes = await app.inject({ method: 'GET', url: '/api/folders' });
    expect(foldersRes.statusCode).toBe(200);
    expect(foldersRes.json()).toEqual([
      { folder: 'Work', count: 2 },
      { folder: 'Personal', count: 1 },
    ]);

    const usageRes = await app.inject({ method: 'GET', url: '/api/usage' });
    expect(usageRes.statusCode).toBe(200);
    expect(usageRes.json()).toMatchObject({
      minutes_used: 2,
      minutes_limit: 120,
      window: 'day',
    });
    expect(typeof (usageRes.json() as { resets_at?: unknown }).resets_at).toBe('string');

    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');
    const oldInsert = app.ctx.sqlite
      .prepare(
        `INSERT INTO transcriptions (title, language, status, duration_seconds, created_at, updated_at)
         VALUES ('Old', 'vi', 'completed', 600, ?, ?)`,
      )
      .run(yesterday, yesterday);
    expect(Number(oldInsert.lastInsertRowid)).toBeGreaterThan(0);
    const usageAfter = await app.inject({ method: 'GET', url: '/api/usage' });
    expect(usageAfter.json()).toMatchObject({
      minutes_used: 2,
      minutes_limit: 120,
      window: 'day',
    });
  });

  it('GET /api/usage respects GROQ_USAGE_LIMIT_MINUTES override', async () => {
    const customDir = makeTempDir('laxis-usage-override-');
    const custom = await createTestApp(customDir, { env: { GROQ_USAGE_LIMIT_MINUTES: '240' } });
    try {
      const res = await custom.app.inject({ method: 'GET', url: '/api/usage' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        minutes_used: 0,
        minutes_limit: 240,
        window: 'day',
      });
    } finally {
      await custom.app.close();
      removeDir(customDir);
    }
  });

  it('rename-speaker propagates to segments, action items, minute and tasks', async () => {
    const id = await uploadAndComplete(app, {
      bytes: wav,
      filename: 'recording.webm',
      type: 'audio/webm;codecs=opus',
    });
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/transcriptions/${id}/rename-speaker`,
      payload: { old_speaker: 'An', new_speaker: 'Anna' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.segments[0].speaker).toBe('Anna');
    expect(body.segments[1].speaker).toBe('Bình');
    const actionA = (body.action_items as Array<Record<string, unknown>>).find(
      (item) => item.task === 'Việc A',
    );
    expect(actionA?.owner).toBe('Anna');
    expect(body.meeting_minute.facilitator).toBe('Anna');
    expect(body.meeting_minute.scribe).toBe('Bình');
    expect(body.meeting_minute.attendees).toEqual(['Anna', 'Bình']);

    const tasksRes = await app.inject({
      method: 'GET',
      url: `/api/tasks?status=open&meeting_id=${id}`,
    });
    const tasks = tasksRes.json() as Array<Record<string, unknown>>;
    expect(tasks.find((task) => task.task === 'Việc A')?.owner).toBe('Anna');
    expect(tasks.find((task) => task.task === 'Việc B')?.owner).toBe('Bình');

    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/transcriptions/${id}/rename-speaker`,
      payload: { old_speaker: '', new_speaker: 'Anna' },
    });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().detail).toBe('old_speaker and new_speaker are required');

    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/transcriptions/99999/rename-speaker',
      payload: { old_speaker: 'An', new_speaker: 'Anna' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('retry-insights and ask endpoints work and surface upstream failures as 502', async () => {
    const id = await uploadAndComplete(app, {
      bytes: wav,
      filename: 'recording.webm',
      type: 'audio/webm;codecs=opus',
    });
    const retry = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${id}/retry-insights`,
    });
    expect(retry.statusCode).toBe(200);
    expect((retry.json() as Record<string, unknown>).status).toBe('completed');
    const tasksAfter = await app.inject({
      method: 'GET',
      url: `/api/tasks?status=open&meeting_id=${id}`,
    });
    expect(tasksAfter.json()).toHaveLength(2);

    const ask = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${id}/ask`,
      payload: { question: 'Ai phụ trách việc A?' },
    });
    expect(ask.statusCode).toBe(200);
    expect(ask.json()).toEqual({
      question: 'Ai phụ trách việc A?',
      answer: 'Câu trả lời thử nghiệm',
    });

    const emptyQuestion = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${id}/ask`,
      payload: { question: '   ' },
    });
    expect(emptyQuestion.statusCode).toBe(422);

    const noTranscriptId = insertTranscription(app, {
      status: 'completed',
      transcribedText: null,
      title: 'No transcript',
    });
    const noTranscriptAsk = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${noTranscriptId}/ask`,
      payload: { question: 'Hi?' },
    });
    expect(noTranscriptAsk.statusCode).toBe(422);
    const noTranscriptRetry = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${noTranscriptId}/retry-insights`,
    });
    expect(noTranscriptRetry.statusCode).toBe(422);

    chat.failInsights = true;
    const failedInsights = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${id}/retry-insights`,
    });
    expect(failedInsights.statusCode).toBe(502);
    expect(String(failedInsights.json().detail)).toContain('Insights generation failed:');

    chat.failAnswer = true;
    const failedAsk = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${id}/ask`,
      payload: { question: 'Test?' },
    });
    expect(failedAsk.statusCode).toBe(502);
    expect(String(failedAsk.json().detail)).toContain('AI answer failed:');
  });

  it('minute.docx returns a valid DOCX attachment and 422 when no minute exists', async () => {
    const id = await uploadAndComplete(app, {
      bytes: wav,
      filename: 'recording.webm',
      type: 'audio/webm;codecs=opus',
    });
    const res = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${id}/minute.docx`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain(DOCX_MIME);
    expect(String(res.headers['content-disposition'])).toContain('attachment; filename="meeting-minute-');
    expect(res.rawPayload.subarray(0, 2).toString('utf8')).toBe('PK');

    const noMinuteId = insertTranscription(app, {
      status: 'completed',
      title: 'No minute',
      meetingMinute: null,
    });
    const noMinute = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${noMinuteId}/minute.docx`,
    });
    expect(noMinute.statusCode).toBe(422);

    const missing = await app.inject({
      method: 'GET',
      url: '/api/transcriptions/99999/minute.docx',
    });
    expect(missing.statusCode).toBe(404);
  });

  it('tasks CRUD validates and toggles status/completed_at', async () => {
    const meetingId = insertTranscription(app, { title: 'Meeting for tasks' });
    const created = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: {
        task: '  Gửi báo cáo  ',
        meeting_id: meetingId,
        deliverable: 'PDF',
        owner: 'An',
        due_date: '2026-12-31',
      },
    });
    expect(created.statusCode).toBe(200);
    const task = created.json() as Record<string, any>;
    expect(task.task).toBe('Gửi báo cáo');
    expect(task.meeting_id).toBe(meetingId);
    expect(task.status).toBe('open');
    expect(task.deliverable).toBe('PDF');
    expect(task.completed_at).toBeNull();

    const missingTask = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { task: '   ' },
    });
    expect(missingTask.statusCode).toBe(422);

    const badMeeting = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { task: 'X', meeting_id: 'abc' },
    });
    expect(badMeeting.statusCode).toBe(422);
    expect(badMeeting.json().detail).toBe('meeting_id must be an integer');

    const ghostMeeting = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { task: 'X', meeting_id: 99999 },
    });
    expect(ghostMeeting.statusCode).toBe(404);

    const listOpen = await app.inject({ method: 'GET', url: '/api/tasks?status=open' });
    expect((listOpen.json() as Array<{ id: number }>).map((t) => t.id)).toContain(task.id);
    const listSearch = await app.inject({
      method: 'GET',
      url: '/api/tasks?status=open&search=báo',
    });
    expect(listSearch.json()).toHaveLength(1);
    const listMeeting = await app.inject({
      method: 'GET',
      url: `/api/tasks?status=all&meeting_id=${meetingId}`,
    });
    expect(listMeeting.json()).toHaveLength(1);

    const done = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      payload: { status: 'done', owner: 'Bình' },
    });
    expect(done.statusCode).toBe(200);
    const doneBody = done.json() as Record<string, any>;
    expect(doneBody.status).toBe('done');
    expect(doneBody.owner).toBe('Bình');
    expect(typeof doneBody.completed_at).toBe('string');

    const listOpenAfter = await app.inject({ method: 'GET', url: '/api/tasks?status=open' });
    expect((listOpenAfter.json() as Array<{ id: number }>).some((t) => t.id === task.id)).toBe(false);
    const listDone = await app.inject({ method: 'GET', url: '/api/tasks?status=done' });
    expect((listDone.json() as Array<{ id: number }>).some((t) => t.id === task.id)).toBe(true);

    const badStatus = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      payload: { status: 'archived' },
    });
    expect(badStatus.statusCode).toBe(422);

    const reopened = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      payload: { status: 'open' },
    });
    expect(reopened.json().completed_at).toBeNull();

    const deleted = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
    expect(deleted.statusCode).toBe(204);
    const deletedAgain = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
    expect(deletedAgain.statusCode).toBe(404);
  });

  it('export ZIP contains audio, transcript, report, minute and tasks', async () => {
    const id = await uploadAndComplete(app, {
      bytes: wav,
      filename: 'recording.webm',
      type: 'audio/webm;codecs=opus',
      title: 'Cuộc họp xuất file',
    });
    const res = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${id}/export`,
    });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('application/zip');
    expect(String(res.headers['content-disposition'])).toContain('attachment; filename="record-');

    const zip = new AdmZip(res.rawPayload);
    const names = zip.getEntries().map((entry) => entry.entryName);
    expect(names).toContain('audio.webm');
    expect(names).toContain('transcript.json');
    expect(names).toContain('transcript.txt');
    expect(names).toContain('report.md');
    expect(names).toContain('minute.docx');
    expect(names).toContain('tasks.json');

    const transcript = JSON.parse(
      zip.readAsText('transcript.json'),
    ) as Record<string, unknown>;
    expect(transcript.id).toBe(id);
    expect(transcript.transcribed_text).toContain('Xin chào');
    expect(zip.readAsText('transcript.txt')).toContain('Xin chào');
    const report = zip.readAsText('report.md');
    expect(report).toContain('# Cuộc họp kiểm thử');
    expect(report).toContain('## Tóm tắt');
    expect(report).toContain('- Việc A');
    const tasksJson = JSON.parse(zip.readAsText('tasks.json')) as Array<Record<string, unknown>>;
    expect(tasksJson).toHaveLength(2);
    expect(zip.readFile('minute.docx')?.subarray(0, 2).toString('utf8')).toBe('PK');
    expect(zip.readFile('audio.webm')?.equals(wav)).toBe(true);
  });

  it('web-speech-finalize stores text immediately, returns 202, and completes via worker', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/web-speech-finalize',
      payload: {
        text: 'Xin chào mọi người, hôm nay chúng ta họp về kế hoạch quý tới.',
        language: 'auto',
        duration_seconds: 30,
        title: 'Ghi chú nhanh',
        participants: 'An',
        template: 'standard',
        segments: [
          { start: 0, end: 10, text: 'Xin chào mọi người' },
          { start: 10, end: 30, text: 'Họp về kế hoạch quý tới' },
        ],
      },
    });
    expect(res.statusCode).toBe(202);
    const created = res.json() as Record<string, any>;
    expect(created.status).toBe('processing');
    expect(created.source).toBe('web_speech');
    expect(created.transcribed_text).toContain('Xin chào');
    expect(created.segments).toHaveLength(2);
    const id = created.id as number;

    await app.worker.tick();
    const detail = await app.inject({ method: 'GET', url: `/api/transcriptions/${id}` });
    const body = detail.json() as Record<string, any>;
    expect(body.status).toBe('completed');
    expect(body.language).toBe('vi');
    expect(body.segments[0].speaker).toBe('An');
    expect(body.summary).toContain('Tóm tắt');
    expect(body.action_items).toHaveLength(3);
    const tasks = await app.inject({
      method: 'GET',
      url: `/api/tasks?status=open&meeting_id=${id}`,
    });
    expect(tasks.json()).toHaveLength(2);

    const badLang = await app.inject({
      method: 'POST',
      url: '/api/web-speech-finalize',
      payload: { text: 'hello', language: 'fr' },
    });
    expect(badLang.statusCode).toBe(422);

    const emptyText = await app.inject({
      method: 'POST',
      url: '/api/web-speech-finalize',
      payload: { text: '', language: 'auto', duration_seconds: 0, title: 'Empty' },
    });
    expect(emptyText.statusCode).toBe(202);
    await app.worker.tick();
    const emptyDetail = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${emptyText.json().id}`,
    });
    const emptyBody = emptyDetail.json() as Record<string, unknown>;
    expect(emptyBody.status).toBe('failed');
    expect(emptyBody.error_message).toBe('No speech detected.');
  });

  it('attach audio replaces the old file (moved to _trash) and re-queues the job', async () => {
    const id = insertTranscription(app, {
      status: 'failed',
      title: 'Attach target',
      errorMessage: 'No audio',
    });
    const first = await uploadAudio(
      app,
      { bytes: wav, filename: 'attach.wav', type: 'audio/wav' },
      {},
      `/api/transcriptions/${id}/audio`,
    );
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      ok: true,
      audio_url: `/api/transcriptions/${id}/audio`,
    });
    let row = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    expect(row?.status).toBe('processing');
    expect(row?.jobState).toBe('queued');
    const firstPath = row?.originalAudioPath as string;
    expect(fs.existsSync(firstPath)).toBe(true);
    await app.worker.tick();
    row = app.ctx.db.select().from(transcriptions).where(eq(transcriptions.id, id)).get();
    expect(row?.status).toBe('completed');

    const second = await uploadAudio(
      app,
      { bytes: mp3, filename: 'attach.mp3', type: 'audio/mpeg' },
      {},
      `/api/transcriptions/${id}/audio`,
    );
    expect(second.status).toBe(200);
    expect(fs.existsSync(firstPath)).toBe(false);
    const trashDir = path.join(app.ctx.config.audioDir, '_trash');
    const trashFiles = fs.readdirSync(trashDir);
    expect(trashFiles.some((name) => name.endsWith(path.basename(firstPath)))).toBe(true);
    await app.worker.tick();
    const detail = await app.inject({ method: 'GET', url: `/api/transcriptions/${id}` });
    expect(detail.json().status).toBe('completed');
    expect(stt.calls).toHaveLength(2);
  });

  it('DELETE removes transcription + tasks, moves audio to _trash, and creates pre-delete backup', async () => {
    const uploaded = await uploadAudio(
      app,
      { bytes: wav, filename: 'delete.webm', type: 'audio/webm;codecs=opus' },
      { language: 'vi' },
    );
    expect(uploaded.status).toBe(202);
    const id = uploaded.body.id as number;
    await app.worker.tick();
    const row = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    const audioPath = row?.originalAudioPath as string;
    expect(
      app.ctx.db.select().from(tasks).where(eq(tasks.meetingId, id)).all(),
    ).toHaveLength(2);

    const res = await app.inject({ method: 'DELETE', url: `/api/transcriptions/${id}` });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(
      app.ctx.db.select().from(transcriptions).where(eq(transcriptions.id, id)).get(),
    ).toBeUndefined();
    expect(app.ctx.db.select().from(tasks).where(eq(tasks.meetingId, id)).all()).toHaveLength(0);
    expect(fs.existsSync(audioPath)).toBe(false);
    const trashFiles = fs.readdirSync(path.join(app.ctx.config.audioDir, '_trash'));
    expect(trashFiles.some((name) => name.endsWith(path.basename(audioPath)))).toBe(true);
    const backupFiles = fs
      .readdirSync(app.ctx.config.backupDir)
      .filter((name) => name.endsWith('-pre-delete.db'));
    expect(backupFiles.length).toBeGreaterThanOrEqual(1);

    const again = await app.inject({ method: 'DELETE', url: `/api/transcriptions/${id}` });
    expect(again.statusCode).toBe(404);
  });

  it('maintenance backup/recover endpoints work', async () => {
    const backupRes = await app.inject({
      method: 'POST',
      url: '/api/maintenance/backup',
      payload: { reason: 'manual-test' },
    });
    expect(backupRes.statusCode).toBe(200);
    const backupBody = backupRes.json() as { ok: boolean; path: string };
    expect(backupBody.ok).toBe(true);
    expect(fs.existsSync(backupBody.path)).toBe(true);
    expect(path.basename(backupBody.path)).toContain('-manual-test.db');

    const audioPath = path.join(app.ctx.config.audioDir, 'recover-me.wav');
    fs.writeFileSync(audioPath, wav);
    const recoverableId = insertTranscription(app, {
      status: 'recording',
      title: 'Recoverable',
      originalAudioPath: audioPath,
    });
    const deadId = insertTranscription(app, {
      status: 'recording',
      title: 'Dead recording',
      originalAudioPath: null,
    });
    const recoverRes = await app.inject({
      method: 'POST',
      url: '/api/maintenance/recover',
    });
    expect(recoverRes.statusCode).toBe(200);
    const recoverBody = recoverRes.json() as { recovered: number[]; failed: number[] };
    expect(recoverBody.recovered).toContain(recoverableId);
    expect(recoverBody.failed).toContain(deadId);
    await app.worker.tick();
    const detail = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${recoverableId}`,
    });
    expect(detail.json().status).toBe('completed');
  });

  it('LAXIS_LOCAL_TOKEN protects /api/* but keeps /health open', async () => {
    const authDir = makeTempDir('laxis-auth-');
    const auth = await createTestApp(authDir, {
      env: { LAXIS_LOCAL_TOKEN: 'tok-secret-123' },
    });
    try {
      const health = await auth.app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);

      const unauth = await auth.app.inject({ method: 'GET', url: '/api/transcriptions' });
      expect(unauth.statusCode).toBe(401);
      expect(unauth.json().detail).toBe('Unauthorized');

      const wrong = await auth.app.inject({
        method: 'GET',
        url: '/api/transcriptions',
        headers: { 'x-laxis-token': 'wrong' },
      });
      expect(wrong.statusCode).toBe(401);

      const ok = await auth.app.inject({
        method: 'GET',
        url: '/api/transcriptions',
        headers: { 'x-laxis-token': 'tok-secret-123' },
      });
      expect(ok.statusCode).toBe(200);

      const preflight = await auth.app.inject({
        method: 'OPTIONS',
        url: '/api/transcriptions',
        headers: {
          origin: 'http://localhost:3000',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'x-laxis-token',
        },
      });
      expect(preflight.statusCode).toBeLessThan(300);
      expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    } finally {
      await auth.app.close();
      removeDir(authDir);
    }
  });
});
