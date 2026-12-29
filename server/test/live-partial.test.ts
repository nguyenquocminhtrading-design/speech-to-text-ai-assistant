import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectPartialProviders } from '../src/routes/live.js';
import { createTestApp, makeTempDir, removeDir } from './helpers.js';

describe('live WS partial local STT', () => {
  let tmpDir: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    tmpDir = makeTempDir();
    const created = await createTestApp(tmpDir);
    app = created.app;
  });

  afterEach(async () => {
    await app.close();
    removeDir(tmpDir);
  });

  it('selects zipformer-first for vi/auto and whisper for en', () => {
    expect(selectPartialProviders('vi')).toEqual(['local_zipformer', 'local_whisper']);
    expect(selectPartialProviders('auto')).toEqual(['local_zipformer', 'local_whisper']);
    expect(selectPartialProviders('en')).toEqual(['local_whisper']);
  });

  it('LocalWorkerClient sends provider field when specified', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const mockWorker = http.createServer((req, res) => {
      if (req.url === '/transcribe' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              text: 'xin chào mọi người',
              segments: [{ start: 0, end: 1.2, text: 'xin chào mọi người', speaker: 'Speaker 1' }],
              language: 'vi',
              provider: 'local_zipformer',
              device: 'cpu',
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockWorker.listen(0, '127.0.0.1', resolve));
    const port = (mockWorker.address() as AddressInfo).port;
    try {
      const { LocalWorkerClient } = await import('../src/services/stt/localWorkerClient.js');
      const client = new LocalWorkerClient({
        ...app.ctx.config,
        localWorkerUrl: `http://127.0.0.1:${port}`,
      });
      const result = await client.transcribeChunk({
        path: 'C:/fake/snap.wav',
        language: 'vi',
        prompt: '',
        vocabularyHint: '',
        provider: 'local_zipformer',
        timeoutMs: 5000,
      });
      expect(result.text).toBe('xin chào mọi người');
      expect(result.provider).toBe('local_zipformer');
      expect(receivedBodies[0]?.provider).toBe('local_zipformer');
    } finally {
      await new Promise<void>((resolve) => mockWorker.close(() => resolve()));
    }
  });

  it('streams partial message over WS when audio chunks arrive', async () => {
    vi.spyOn(app.ctx.audio, 'convertToMono16kWav').mockImplementation(
      async (_inPath: string, outPath: string) => outPath,
    );
    vi.spyOn(app.ctx.stt.localWorker, 'transcribeChunk').mockResolvedValue({
      text: 'nội dung trực tiếp',
      segments: [{ start: 0, end: 1, text: 'nội dung trực tiếp', speaker: 'Speaker 1' }],
      language: 'vi',
      provider: 'local_zipformer',
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/live-sessions',
      payload: { language: 'vi', source: 'microphone', template: 'standard' },
    });
    expect(createRes.statusCode).toBe(200);
    const { session_id: sessionId } = createRes.json() as { session_id: string };

    const wsUrl = `${address.replace(/^http/, 'ws')}/ws/live/${sessionId}`;
    const ws = new WebSocket(wsUrl);
    const messages: Array<Record<string, unknown>> = [];

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS partial timeout')), 8000);
      ws.addEventListener('message', (event) => {
        const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        messages.push(msg);
        if (msg.type === 'ready') {
          ws.send(JSON.stringify({ type: 'audio', sequence: 0 }));
          ws.send(new Uint8Array([1, 2, 3, 4, 5, 6]));
        } else if (msg.type === 'partial') {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('WS error'));
      });
    });

    const partial = messages.find((m) => m.type === 'partial');
    expect(partial?.text).toBe('nội dung trực tiếp');
    expect(partial?.provider).toBe('local_zipformer');

    ws.send(JSON.stringify({ type: 'stop' }));
    await new Promise<void>((resolve) => ws.addEventListener('close', () => resolve()));
  });
});
