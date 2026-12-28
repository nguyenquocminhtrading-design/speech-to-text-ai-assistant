import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SttProviderError } from '../src/lib/errors.js';
import { parseJsonRobustly } from '../src/services/json.js';
import { GroqWhisperProvider } from '../src/services/stt/groq.js';
import { LocalWorkerClient } from '../src/services/stt/localWorkerClient.js';
import { makeTempDir, makeTestConfig, removeDir } from './helpers.js';

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('GroqWhisperProvider (mocked fetch, no network)', () => {
  let tmpDir: string;
  let audioPath: string;

  beforeEach(() => {
    tmpDir = makeTempDir('laxis-groq-');
    audioPath = path.join(tmpDir, 'chunk.mp3');
    fs.writeFileSync(audioPath, Buffer.from('fake-mp3-bytes'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    removeDir(tmpDir);
  });

  it('sends multipart verbose_json request and parses text/segments/language', async () => {
    const fetchMock = vi.fn(
      async (_url: unknown, _init?: RequestInit) =>
        jsonResponse({
          text: ' Xin chào ',
          segments: [
            { start: 0, end: 1.5, text: ' Xin chào ' },
            { start: 1.5, end: 2, text: '   ' },
          ],
          language: 'vi',
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const config = makeTestConfig(tmpDir, { STT_MAX_RETRIES: '2' });
    const sleeps: number[] = [];
    const provider = new GroqWhisperProvider({
      config,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      randomFn: () => 0.5,
    });
    expect(provider.isAvailable()).toBe(true);
    const result = await provider.transcribeChunk({
      path: audioPath,
      language: 'vi',
      prompt: 'PROMPT',
      vocabularyHint: '',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];
    expect(url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key-not-real');
    const form = init.body as FormData;
    expect(form.get('model')).toBe('whisper-large-v3-turbo');
    expect(form.get('response_format')).toBe('verbose_json');
    expect(form.get('timestamp_granularities[]')).toBe('segment');
    expect(form.get('prompt')).toBe('PROMPT');
    expect(form.get('temperature')).toBe('0.0');
    expect(form.get('language')).toBe('vi');
    expect(form.get('file')).toBeTruthy();
    expect(result).toEqual({
      text: 'Xin chào',
      segments: [{ start: 0, end: 1.5, text: 'Xin chào', speaker: 'Speaker 1' }],
      language: 'vi',
      provider: 'groq',
      model: 'whisper-large-v3-turbo',
      device: 'cloud',
    });
    expect(sleeps).toHaveLength(0);
  });

  it('falls back to the next model when the first model is missing (404)', async () => {
    const requestedModels: string[] = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const form = init?.body as FormData;
      requestedModels.push(String(form.get('model')));
      if (requestedModels.length === 1) {
        return new Response('model_not_found', { status: 404 });
      }
      return jsonResponse({ text: 'second model', segments: [], language: 'en' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new GroqWhisperProvider({
      config: makeTestConfig(tmpDir, { STT_MAX_RETRIES: '2' }),
      sleepFn: async () => undefined,
    });
    const result = await provider.transcribeChunk({
      path: audioPath,
      language: 'auto',
      prompt: 'P',
      vocabularyHint: '',
    });
    expect(requestedModels).toEqual(['whisper-large-v3-turbo', 'whisper-large-v3']);
    expect(result.text).toBe('second model');
    expect(result.model).toBe('whisper-large-v3');
  });

  it('retries 429 respecting Retry-After with bounded backoff', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '2' },
        });
      }
      return jsonResponse({ text: 'after retry', segments: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const sleeps: number[] = [];
    const provider = new GroqWhisperProvider({
      config: makeTestConfig(tmpDir, { STT_MAX_RETRIES: '2' }),
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      randomFn: () => 0.5,
    });
    const result = await provider.transcribeChunk({
      path: audioPath,
      language: 'en',
      prompt: 'P',
      vocabularyHint: '',
    });
    expect(result.text).toBe('after retry');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(2000);
    expect(sleeps[0]).toBeLessThanOrEqual(35000);
  });

  it('stops immediately on 401 auth errors without retrying or trying other models', async () => {
    const fetchMock = vi.fn(async () => new Response('invalid api key', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const sleeps: number[] = [];
    const provider = new GroqWhisperProvider({
      config: makeTestConfig(tmpDir, { STT_MAX_RETRIES: '3' }),
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(
      provider.transcribeChunk({
        path: audioPath,
        language: 'vi',
        prompt: 'P',
        vocabularyHint: '',
      }),
    ).rejects.toMatchObject({
      name: 'SttProviderError',
      message: expect.stringContaining('authentication failed'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleeps).toHaveLength(0);
  });

  it('throws SttProviderError after exhausting models/retries without leaking secrets', async () => {
    const fetchMock = vi.fn(async () => new Response('service unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const sleeps: number[] = [];
    const provider = new GroqWhisperProvider({
      config: makeTestConfig(tmpDir, { STT_MAX_RETRIES: '2' }),
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    let caught: unknown;
    try {
      await provider.transcribeChunk({
        path: audioPath,
        language: 'vi',
        prompt: 'P',
        vocabularyHint: '',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SttProviderError);
    expect(String((caught as Error).message)).toContain('HTTP 503');
    expect(String((caught as Error).message)).not.toContain('test-key-not-real');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(sleeps).toHaveLength(2);
  });

  it('reports unavailable when no API key is configured', async () => {
    const config = makeTestConfig(tmpDir, {
      GROQ_API_KEY: '',
      OPENAI_API_KEY: '',
    });
    const provider = new GroqWhisperProvider({ config });
    expect(provider.isAvailable()).toBe(false);
    expect(provider.health()).toEqual({ configured: false, models: config.groqModels });
    await expect(
      provider.transcribeChunk({
        path: audioPath,
        language: 'vi',
        prompt: '',
        vocabularyHint: '',
      }),
    ).rejects.toThrow('Groq API key is not configured');
  });
});

describe('LocalWorkerClient (localhost fake worker)', () => {
  let tmpDir: string;
  let server: http.Server;
  let baseUrl: string;
  const receivedBodies: unknown[] = [];

  beforeEach(async () => {
    tmpDir = makeTempDir('laxis-worker-');
    server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            gpu: { available: true, name: 'Fake GPU', vram_total_mb: 4096, vram_free_mb: 2048 },
            local_whisper: { installed: true, model: 'small' },
            local_zipformer: { installed: true, model: 'zipformer', model_cached: true },
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/transcribe') {
        let body = '';
        req.on('data', (chunk) => {
          body += String(chunk);
        });
        req.on('end', () => {
          receivedBodies.push(JSON.parse(body));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              text: ' Local text ',
              segments: [{ start: 0, end: 1, text: ' Local text ' }],
              language: 'vi',
              provider: 'local_zipformer',
              device: 'cpu',
              model: 'zipformer',
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeDir(tmpDir);
  });

  it('checks /health and sends the documented /transcribe request shape', async () => {
    receivedBodies.length = 0;
    const config = makeTestConfig(tmpDir, { LOCAL_WORKER_URL: baseUrl });
    const client = new LocalWorkerClient(config);
    expect(await client.isAvailable()).toBe(true);
    const health = await client.health();
    expect(health).toMatchObject({
      available: true,
      url: baseUrl,
      status: 'ok',
    });
    expect(health.gpu).toMatchObject({ available: true, name: 'Fake GPU' });
    expect(health.local_whisper).toMatchObject({ installed: true, model: 'small' });

    const result = await client.transcribeChunk({
      path: '/tmp/chunk.mp3',
      language: 'vi',
      prompt: 'prompt',
      vocabularyHint: 'hint',
    });
    expect(receivedBodies).toEqual([
      {
        audioPath: '/tmp/chunk.mp3',
        language: 'vi',
        prompt: 'prompt',
        vocabularyHint: 'hint',
      },
    ]);
    expect(result).toEqual({
      text: 'Local text',
      segments: [{ start: 0, end: 1, text: 'Local text', speaker: 'Speaker 1' }],
      language: 'vi',
      provider: 'local_zipformer',
      device: 'cpu',
      model: 'zipformer',
    });
  });

  it('reports unavailable when the worker is not running', async () => {
    const config = makeTestConfig(tmpDir, { LOCAL_WORKER_URL: 'http://127.0.0.1:1' });
    const client = new LocalWorkerClient(config);
    expect(await client.isAvailable()).toBe(false);
    await expect(
      client.transcribeChunk({ path: '/tmp/a.mp3', language: 'vi', prompt: '', vocabularyHint: '' }),
    ).rejects.toThrow(/Local STT worker unreachable/);
  });
});

describe('parseJsonRobustly', () => {
  it('parses fenced JSON, surrounding prose, trailing commas and truncated brackets', () => {
    expect(parseJsonRobustly('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonRobustly('Here: {"title":"x","summary":"y"} done')).toEqual({
      title: 'x',
      summary: 'y',
    });
    expect(parseJsonRobustly('{"a":[1,2,],}')).toEqual({ a: [1, 2] });
    expect(parseJsonRobustly('{"a":[1,2')).toEqual({ a: [1, 2] });
    expect(parseJsonRobustly('')).toEqual({});
    expect(parseJsonRobustly('not json')).toEqual({});
  });
});
