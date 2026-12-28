import AdmZip from 'adm-zip';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestApp,
  generateWav,
  insertTranscription,
  makeTempDir,
  removeDir,
  uploadAudio,
} from './helpers.js';

let fixtureDir: string;
let wav: Buffer;

beforeAll(() => {
  fixtureDir = makeTempDir('laxis-export-fixtures-');
  wav = generateWav(fixtureDir, 'export.wav', 1);
});

afterAll(() => {
  removeDir(fixtureDir);
});

describe('Record export ZIP and minute DOCX', () => {
  let tmpDir: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    tmpDir = makeTempDir('laxis-export-');
    const created = await createTestApp(tmpDir);
    app = created.app;
  });

  afterEach(async () => {
    await app.close();
    removeDir(tmpDir);
  });

  it('exports audio + transcript.json/txt + report.md + minute.docx + tasks.json', async () => {
    const uploaded = await uploadAudio(
      app,
      { bytes: wav, filename: 'meeting.wav', type: 'audio/wav' },
      { language: 'vi', template: 'minutes', title: 'Export Test Meeting' },
    );
    expect(uploaded.status).toBe(202);
    const id = uploaded.body.id as number;
    await app.worker.tick();

    const res = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${id}/export`,
    });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('application/zip');
    expect(String(res.headers['content-disposition'])).toMatch(
      /^attachment; filename="record-[A-Za-z0-9-]+\.zip"$/,
    );

    const zip = new AdmZip(res.rawPayload);
    const entries = zip.getEntries().map((entry) => entry.entryName).sort();
    expect(entries).toEqual(
      ['audio.wav', 'minute.docx', 'report.md', 'tasks.json', 'transcript.json', 'transcript.txt'].sort(),
    );

    const transcript = JSON.parse(zip.readAsText('transcript.json')) as Record<string, unknown>;
    expect(transcript.id).toBe(id);
    expect(transcript.title).toBe('Cuộc họp kiểm thử');
    expect(transcript.transcribed_text).toContain('Xin chào');
    expect(Array.isArray(transcript.segments)).toBe(true);
    expect(transcript.meeting_minute).toBeTruthy();

    expect(zip.readAsText('transcript.txt')).toContain('Xin chào');

    const report = zip.readAsText('report.md');
    expect(report).toContain('# Cuộc họp kiểm thử');
    expect(report).toContain('- Ngôn ngữ: vi');
    expect(report).toContain('## Tóm tắt');
    expect(report).toContain('Tóm tắt nội dung cuộc họp');
    expect(report).toContain('## Điểm chính');
    expect(report).toContain('- Điểm chính 1');
    expect(report).toContain('## Quyết định');
    expect(report).toContain('- Quyết định 1');
    expect(report).toContain('## Action items');
    expect(report).toContain('- Việc A | owner: An | due: 2026-12-31 | priority: high');

    const tasksJson = JSON.parse(zip.readAsText('tasks.json')) as Array<Record<string, unknown>>;
    expect(tasksJson).toHaveLength(2);
    expect(tasksJson.map((task) => task.task).sort()).toEqual(['Việc A', 'Việc B']);

    const minuteEntry = zip.readFile('minute.docx');
    expect(minuteEntry?.subarray(0, 2).toString('utf8')).toBe('PK');
    const minuteZip = new AdmZip(minuteEntry as Buffer);
    const documentXml = minuteZip.readAsText('word/document.xml');
    expect(documentXml).toContain('MEETING MINUTES');
    expect(documentXml).toContain('Meeting Overview');
    expect(documentXml).toContain('Action Items Tracker');
    expect(documentXml).toContain('Next Steps');
    expect(documentXml).toContain('An');

    expect(zip.readFile('audio.wav')?.equals(wav)).toBe(true);
  });

  it('omits minute.docx when meeting_minute is absent and omits audio when file missing', async () => {
    const id = insertTranscription(app, {
      title: 'No minute record',
      status: 'completed',
      transcribedText: 'Bản ghi không có biên bản.',
      originalAudioPath: null,
      meetingMinute: null,
      actionItems: JSON.stringify([{ task: 'Việc thủ công', owner: null }]),
      keyPoints: JSON.stringify([]),
      decisions: JSON.stringify([]),
    });
    const res = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${id}/export`,
    });
    expect(res.statusCode).toBe(200);
    const zip = new AdmZip(res.rawPayload);
    const names = zip.getEntries().map((entry) => entry.entryName);
    expect(names).not.toContain('minute.docx');
    expect(names.some((name) => name.startsWith('audio'))).toBe(false);
    expect(names).toContain('transcript.json');
    expect(names).toContain('transcript.txt');
    expect(names).toContain('report.md');
    expect(names).toContain('tasks.json');
    const report = zip.readAsText('report.md');
    expect(report).toContain('- Việc thủ công | owner: null | due: undefined | priority: undefined');
    const transcript = JSON.parse(zip.readAsText('transcript.json')) as Record<string, unknown>;
    expect(transcript.audio_url).toBeNull();
    expect(transcript.meeting_minute).toBeNull();
  });

  it('returns 404 for missing transcription export and 422 for minute.docx without minute', async () => {
    const missing = await app.inject({
      method: 'GET',
      url: '/api/transcriptions/123456/export',
    });
    expect(missing.statusCode).toBe(404);

    const id = insertTranscription(app, { title: 'No minute', status: 'completed' });
    const minute = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${id}/minute.docx`,
    });
    expect(minute.statusCode).toBe(422);
    expect(minute.json().detail).toBe('No meeting minute available for this meeting');
  });
});
