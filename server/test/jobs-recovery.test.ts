import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tasks, transcriptions } from '../src/db/schema.js';
import type { FakeChat, FakeSttProvider } from './helpers.js';
import {
  createTestApp,
  generateWav,
  insertTranscription,
  makeFakeChat,
  makeFakeStt,
  makeTempDir,
  removeDir,
  uploadAudio,
} from './helpers.js';

let fixtureDir: string;
let wav: Buffer;

beforeAll(() => {
  fixtureDir = makeTempDir('laxis-job-fixtures-');
  wav = generateWav(fixtureDir, 'job.wav', 1);
});

afterAll(() => {
  removeDir(fixtureDir);
});

describe('Durable job worker, recovery, watchdog and STT chain', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let chat: FakeChat;
  let stt: FakeSttProvider;

  beforeEach(async () => {
    tmpDir = makeTempDir('laxis-jobs-');
    const created = await createTestApp(tmpDir);
    app = created.app;
    chat = created.chat;
    stt = created.stt;
  });

  afterEach(async () => {
    await app.close();
    removeDir(tmpDir);
  });

  function writeAudioFile(name = 'audio.wav'): string {
    const target = path.join(app.ctx.config.audioDir, name);
    fs.mkdirSync(app.ctx.config.audioDir, { recursive: true });
    fs.writeFileSync(target, wav);
    return target;
  }

  it('recovers recording/uploaded/processing rows with audio and queues them', async () => {
    const audioPath = writeAudioFile();

    const recordingId = insertTranscription(app, {
      status: 'recording',
      pipelineStage: 'recording',
      jobState: null,
      originalAudioPath: audioPath,
      title: 'Recording with audio',
    });
    const recordingNoAudioId = insertTranscription(app, {
      status: 'recording',
      pipelineStage: 'recording',
      jobState: null,
      originalAudioPath: null,
      title: 'Recording without audio',
    });
    const uploadedId = insertTranscription(app, {
      status: 'uploaded',
      pipelineStage: 'recording',
      jobState: null,
      originalAudioPath: audioPath,
      title: 'Uploaded with audio',
    });
    const runningId = insertTranscription(app, {
      status: 'processing',
      pipelineStage: 'transcribing',
      jobState: 'running',
      jobAttempts: 1,
      lastHeartbeat: new Date().toISOString(),
      originalAudioPath: audioPath,
      title: 'Processing running from dead process',
    });
    const queuedId = insertTranscription(app, {
      status: 'processing',
      pipelineStage: 'queued',
      jobState: 'queued',
      originalAudioPath: audioPath,
      title: 'Already queued',
    });
    const nothingId = insertTranscription(app, {
      status: 'uploaded',
      jobState: null,
      pipelineStage: 'recording',
      originalAudioPath: null,
      transcribedText: null,
      title: 'Nothing to recover',
    });

    const result = app.worker.recoverIncomplete();
    expect(result.recovered).toEqual(
      expect.arrayContaining([recordingId, uploadedId, runningId]),
    );
    expect(result.recovered).not.toContain(recordingNoAudioId);
    expect(result.recovered).not.toContain(nothingId);
    expect(result.failed).toEqual(expect.arrayContaining([recordingNoAudioId, nothingId]));

    const getRow = (id: number) =>
      app.ctx.db.select().from(transcriptions).where(eq(transcriptions.id, id)).get();

    expect(getRow(recordingId)?.status).toBe('processing');
    expect(getRow(recordingId)?.jobState).toBe('queued');
    expect(getRow(recordingNoAudioId)?.status).toBe('failed');
    expect(getRow(recordingNoAudioId)?.errorMessage).toBe(
      'Recovered interrupted recording without audio.',
    );
    expect(getRow(uploadedId)?.jobState).toBe('queued');
    expect(getRow(runningId)?.jobState).toBe('queued');
    expect(getRow(runningId)?.lastHeartbeat).toBeNull();
    expect(getRow(queuedId)?.jobState).toBe('queued');
    expect(getRow(nothingId)?.status).toBe('failed');
    expect(getRow(nothingId)?.errorMessage).toBe(
      'Recovered incomplete record: no audio or transcript.',
    );

    await app.worker.tick();
    for (const id of [recordingId, uploadedId, runningId, queuedId]) {
      const row = getRow(id);
      expect(row?.status).toBe('completed');
      expect(row?.jobState).toBe('done');
      expect(row?.pipelineStage).toBe('completed');
    }
    expect(stt.calls).toHaveLength(4);
    // running row had 1 previous attempt; claim increments it to 2
    expect(getRow(runningId)?.jobAttempts).toBe(2);
  });

  it('recovers legacy transcripts without overwriting stored segments', async () => {
    const originalSegments = [
      { start: 0, end: 2.5, text: 'Đoạn gốc một', speaker: 'Người A' },
      { start: 2.5, end: 5, text: 'Đoạn gốc hai', speaker: 'Người B' },
    ];
    const legacyId = insertTranscription(app, {
      status: 'processing',
      pipelineStage: null,
      jobState: null,
      originalAudioPath: null,
      transcribedText: 'Đoạn gốc một đoạn gốc hai nội dung cuộc họp.',
      segments: JSON.stringify(originalSegments),
      title: 'Legacy transcript',
    });

    const result = app.worker.recoverIncomplete();
    expect(result.recovered).toContain(legacyId);
    const beforeTick = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, legacyId))
      .get();
    expect(beforeTick?.status).toBe('processing');
    expect(beforeTick?.errorMessage).toBeNull();

    await app.worker.tick();
    const afterTick = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, legacyId))
      .get();
    expect(afterTick?.status).toBe('completed');
    expect(afterTick?.segments).toBe(JSON.stringify(originalSegments));
    expect(afterTick?.title).toBe('Cuộc họp kiểm thử');
    expect(afterTick?.summary).toContain('Tóm tắt');
    expect(afterTick?.errorMessage).toBeNull();
    expect(stt.calls).toHaveLength(0);
    const createdTasks = app.ctx.db
      .select()
      .from(tasks)
      .where(eq(tasks.meetingId, legacyId))
      .all();
    expect(createdTasks).toHaveLength(2);
  });

  it('marks legacy transcript completed with error message if insights fail', async () => {
    const originalSegments = [{ start: 0, end: 3, text: 'giữ nguyên', speaker: 'A' }];
    const legacyId = insertTranscription(app, {
      status: 'processing',
      transcribedText: 'Nội dung transcript cũ đủ dài để phân tích.',
      segments: JSON.stringify(originalSegments),
    });
    chat.failInsights = true;
    const result = app.worker.recoverIncomplete();
    expect(result.recovered).toContain(legacyId);
    await app.worker.tick();
    const row = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, legacyId))
      .get();
    expect(row?.status).toBe('completed');
    expect(row?.errorMessage).toBe('Transcript recovered, but insights generation failed.');
    expect(row?.segments).toBe(JSON.stringify(originalSegments));
  });

  it('fails queued jobs when the audio file is missing', async () => {
    const id = insertTranscription(app, {
      status: 'processing',
      jobState: 'queued',
      pipelineStage: 'queued',
      originalAudioPath: path.join(app.ctx.config.audioDir, 'missing.wav'),
    });
    await app.worker.tick();
    const row = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    expect(row?.status).toBe('failed');
    expect(row?.jobState).toBe('failed');
    expect(row?.pipelineStage).toBe('failed');
    expect(row?.errorMessage).toBe('Audio file is missing.');
    expect(row?.jobError).toBe('Audio file is missing.');
    expect(stt.calls).toHaveLength(0);
  });

  it('watchdog requeues stale running jobs (up to MAX_JOB_ATTEMPTS) and fails at limit', async () => {
    const audioPath = writeAudioFile();
    const stale = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

    // stale with attempts left: requeued and re-claimed in the same tick
    const retryableId = insertTranscription(app, {
      status: 'processing',
      pipelineStage: 'transcribing',
      jobState: 'running',
      jobAttempts: 1,
      lastHeartbeat: stale,
      originalAudioPath: audioPath,
    });
    // stale at max attempts (3): marked failed without re-running
    const exhaustedId = insertTranscription(app, {
      status: 'processing',
      pipelineStage: 'transcribing',
      jobState: 'running',
      jobAttempts: 3,
      lastHeartbeat: stale,
      updatedAt: stale,
      originalAudioPath: audioPath,
      title: 'Exhausted',
    });
    // fresh running job: left alone
    const freshId = insertTranscription(app, {
      status: 'processing',
      pipelineStage: 'transcribing',
      jobState: 'running',
      jobAttempts: 1,
      lastHeartbeat: new Date().toISOString(),
      originalAudioPath: audioPath,
      title: 'Fresh running',
    });

    await app.worker.tick();
    const getRow = (id: number) =>
      app.ctx.db.select().from(transcriptions).where(eq(transcriptions.id, id)).get();

    expect(getRow(retryableId)?.status).toBe('completed');
    expect(getRow(retryableId)?.jobAttempts).toBe(2);

    const exhausted = getRow(exhaustedId);
    expect(exhausted?.status).toBe('failed');
    expect(exhausted?.jobState).toBe('failed');
    expect(exhausted?.pipelineStage).toBe('failed');
    expect(exhausted?.errorMessage).toBe('Processing timed out repeatedly.');
    expect(exhausted?.jobError).toBe('Processing timed out repeatedly.');

    const fresh = getRow(freshId);
    expect(fresh?.status).toBe('processing');
    expect(fresh?.jobState).toBe('running');
    expect(fresh?.jobAttempts).toBe(1);
    expect(stt.calls).toHaveLength(1);
  });

  it('STT failure marks the row failed, keeps audio, and retry succeeds', async () => {
    const uploaded = await uploadAudio(
      app,
      { bytes: wav, filename: 'fail.webm', type: 'audio/webm;codecs=opus' },
      { language: 'vi' },
    );
    expect(uploaded.status).toBe(202);
    const id = uploaded.body.id as number;
    const rowBefore = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    const audioPath = rowBefore?.originalAudioPath as string;

    stt.fail = true;
    await app.worker.tick();
    const failedRow = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    expect(failedRow?.status).toBe('failed');
    expect(failedRow?.jobState).toBe('failed');
    expect(failedRow?.pipelineStage).toBe('failed');
    expect(failedRow?.jobAttempts).toBe(1);
    expect(failedRow?.errorMessage).toContain('STT unavailable');
    expect(failedRow?.originalAudioPath).toBe(audioPath);
    expect(fs.existsSync(audioPath)).toBe(true);

    stt.fail = false;
    const retry = await app.inject({
      method: 'POST',
      url: `/api/transcriptions/${id}/retry-transcription`,
    });
    expect(retry.statusCode).toBe(202);
    await app.worker.tick();
    const doneRow = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    expect(doneRow?.status).toBe('completed');
    expect(doneRow?.jobState).toBe('done');
    expect(doneRow?.errorMessage).toBeNull();
    expect(doneRow?.transcribedText).toContain('Xin chào');
    expect(fs.existsSync(audioPath)).toBe(true);
  });

  it('keeps completed transcript with error_message when insights fail in pipeline', async () => {
    chat.failInsights = true;
    const uploaded = await uploadAudio(
      app,
      { bytes: wav, filename: 'insights-fail.webm', type: 'audio/webm;codecs=opus' },
      { language: 'vi' },
    );
    const id = uploaded.body.id as number;
    await app.worker.tick();
    const row = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, id))
      .get();
    expect(row?.status).toBe('completed');
    expect(row?.jobState).toBe('done');
    expect(row?.pipelineStage).toBe('completed');
    expect(row?.errorMessage).toBe('Transcript completed, but insights generation failed.');
    expect(row?.transcribedText).toContain('Xin chào');
    expect(row?.segments).toContain('Xin chào');
  });

  it('falls back to the next STT provider when the first one fails', async () => {
    const fallbackDir = makeTempDir('laxis-fallback-');
    const failing = makeFakeStt();
    failing.fail = true;
    (failing as { name: string }).name = 'groq';
    const fallback = makeFakeStt({
      text: 'Fallback transcript text.',
      segments: [{ start: 0, end: 1, text: 'Fallback transcript text.', speaker: 'Speaker 1' }],
      language: 'en',
    });
    (fallback as { name: string }).name = 'local_worker';
    const originalTranscribe = fallback.transcribeChunk.bind(fallback);
    fallback.transcribeChunk = async (input) => {
      const result = await originalTranscribe(input);
      return { ...result, provider: 'local_worker', device: 'cuda', model: 'small' };
    };
    const created = await createTestApp(fallbackDir, {
      sttProviders: { groq: failing, local_worker: fallback },
    });
    try {
      const uploaded = await uploadAudio(
        created.app,
        { bytes: wav, filename: 'fallback.wav', type: 'audio/wav' },
        { language: 'en' },
      );
      expect(uploaded.status).toBe(202);
      await created.app.worker.tick();
      const row = created.app.ctx.db
        .select()
        .from(transcriptions)
        .where(eq(transcriptions.id, uploaded.body.id as number))
        .get();
      expect(row?.status).toBe('completed');
      expect(row?.providerUsed).toBe('local_worker');
      expect(row?.deviceUsed).toBe('cuda');
      expect(row?.transcribedText).toBe('Fallback transcript text.');
      expect(failing.calls.length).toBe(1);
      expect(fallback.calls.length).toBe(1);
    } finally {
      await created.app.close();
      removeDir(fallbackDir);
    }
  });
});
