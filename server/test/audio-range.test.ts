import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestApp,
  generateWav,
  makeTempDir,
  removeDir,
  uploadAudio,
} from './helpers.js';

let fixtureDir: string;
let wav: Buffer;

beforeAll(() => {
  fixtureDir = makeTempDir('laxis-audio-range-fixtures-');
  wav = generateWav(fixtureDir, 'sample.wav', 1);
});

afterAll(() => {
  removeDir(fixtureDir);
});

describe('GET /api/transcriptions/:id/audio Range support', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let id: number;
  let audioBytes: Buffer;

  beforeEach(async () => {
    tmpDir = makeTempDir();
    const created = await createTestApp(tmpDir);
    app = created.app;
    const uploaded = await uploadAudio(app, {
      bytes: wav,
      filename: 'sample.wav',
      type: 'audio/wav',
    });
    expect(uploaded.status).toBe(202);
    id = uploaded.body.id as number;
    const full = await app.inject({ method: 'GET', url: `/api/transcriptions/${id}/audio` });
    expect(full.statusCode).toBe(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    audioBytes = full.rawPayload;
  });

  afterEach(async () => {
    await app.close();
    removeDir(tmpDir);
  });

  it('serves 206 Partial Content for explicit start-end range', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${id}/audio`,
      headers: { range: 'bytes=0-15' },
    });
    expect(res.statusCode).toBe(206);
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-range']).toBe(`bytes 0-15/${audioBytes.length}`);
    expect(res.headers['content-length']).toBe('16');
    expect(res.rawPayload).toEqual(audioBytes.subarray(0, 16));
  });

  it('serves 206 Partial Content for open-ended and suffix ranges', async () => {
    const openEnded = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${id}/audio`,
      headers: { range: 'bytes=100-' },
    });
    expect(openEnded.statusCode).toBe(206);
    expect(openEnded.headers['content-range']).toBe(
      `bytes 100-${audioBytes.length - 1}/${audioBytes.length}`,
    );
    expect(openEnded.headers['content-length']).toBe(String(audioBytes.length - 100));
    expect(openEnded.rawPayload).toEqual(audioBytes.subarray(100));

    const suffix = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${id}/audio`,
      headers: { range: 'bytes=-32' },
    });
    expect(suffix.statusCode).toBe(206);
    expect(suffix.headers['content-range']).toBe(
      `bytes ${audioBytes.length - 32}-${audioBytes.length - 1}/${audioBytes.length}`,
    );
    expect(suffix.headers['content-length']).toBe('32');
    expect(suffix.rawPayload).toEqual(audioBytes.subarray(audioBytes.length - 32));
  });

  it('returns 416 Range Not Satisfiable for invalid or out-of-bounds ranges', async () => {
    for (const invalidRange of [
      `bytes=${audioBytes.length}-`,
      'bytes=50-10',
      'bytes=-0',
      'bytes=0-1,2-3',
      'items=0-10',
    ]) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/transcriptions/${id}/audio`,
        headers: { range: invalidRange },
      });
      expect(res.statusCode).toBe(416);
      expect(res.headers['content-range']).toBe(`bytes */${audioBytes.length}`);
    }
  });
});
