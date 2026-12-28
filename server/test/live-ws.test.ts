import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { liveSessions, transcriptions } from '../src/db/schema.js';
import { createTestApp, generateWav, makeTempDir, removeDir } from './helpers.js';

class WsClient {
  private readonly ws: WebSocket;
  private readonly queue: unknown[] = [];
  private readonly waiters: Array<{
    predicate: (message: unknown) => boolean;
    resolve: (message: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  closed = false;
  closeCode: number | null = null;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener('message', (event: MessageEvent) => {
      const raw = event.data;
      let parsed: unknown = raw;
      if (typeof raw === 'string') {
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch {
          parsed = raw;
        }
      }
      this.enqueue(parsed);
    });
    this.ws.addEventListener('close', (event: CloseEvent) => {
      this.closed = true;
      this.closeCode = event.code;
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('WebSocket closed while waiting for message'));
      }
    });
    this.ws.addEventListener('error', () => {
      // close event follows; tests assert on messages/close
    });
  }

  private enqueue(message: unknown): void {
    const index = this.waiters.findIndex((waiter) => waiter.predicate(message));
    if (index >= 0) {
      const waiter = this.waiters.splice(index, 1)[0];
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
      return;
    }
    this.queue.push(message);
  }

  async open(timeout = 5000): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), timeout);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('WebSocket open error'));
      });
    });
  }

  sendJson(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  sendBinary(payload: Buffer): void {
    this.ws.send(new Uint8Array(payload));
  }

  sendText(payload: string): void {
    this.ws.send(payload);
  }

  next(
    predicate: (message: any) => boolean = () => true,
    timeout = 5000,
  ): Promise<any> {
    const index = this.queue.findIndex((message) => predicate(message));
    if (index >= 0) {
      return Promise.resolve(this.queue.splice(index, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve: resolve as (message: unknown) => void,
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error('Timed out waiting for WebSocket message'));
        }, timeout),
      };
      this.waiters.push(waiter);
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

async function waitUntil(
  check: () => boolean,
  timeout = 5000,
  interval = 20,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (check()) return;
    if (Date.now() - start > timeout) throw new Error('waitUntil timed out');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

let fixtureDir: string;
let wav: Buffer;

beforeAll(() => {
  fixtureDir = makeTempDir('laxis-live-fixtures-');
  wav = generateWav(fixtureDir, 'live.wav', 1);
});

afterAll(() => {
  removeDir(fixtureDir);
});

describe('Live session WebSocket protocol', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let baseWsUrl: string;

  beforeEach(async () => {
    tmpDir = makeTempDir('laxis-live-');
    const created = await createTestApp(tmpDir);
    app = created.app;
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('No server address');
    baseWsUrl = `ws://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await app.close();
    removeDir(tmpDir);
  });

  async function createSession(payload: Record<string, unknown> = {}): Promise<{
    sessionId: string;
    meetingId: number;
  }> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/live-sessions',
      payload: {
        language: 'vi',
        source: 'microphone',
        template: 'standard',
        participants: 'An',
        title: 'Live test',
        ...payload,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body.status).toBe('created');
    return {
      sessionId: body.session_id as string,
      meetingId: body.meeting_id as number,
    };
  }

  it('creates a live session row and streams chunks with duplicate/gap handling until stop', async () => {
    const { sessionId, meetingId } = await createSession();
    const sessionRow = app.ctx.db
      .select()
      .from(liveSessions)
      .where(eq(liveSessions.sessionId, sessionId))
      .get();
    expect(sessionRow?.status).toBe('created');
    expect(sessionRow?.meetingId).toBe(meetingId);
    expect(sessionRow?.lastSequence).toBe(-1);
    const meetingRow = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, meetingId))
      .get();
    expect(meetingRow?.status).toBe('recording');
    expect(meetingRow?.pipelineStage).toBe('recording');

    const ws = new WsClient(`${baseWsUrl}/ws/live/${sessionId}`);
    await ws.open();
    const ready = await ws.next();
    expect(ready).toEqual({ type: 'ready', session_id: sessionId, meeting_id: meetingId });

    const audioPath = path.join(app.ctx.config.audioDir, String(meetingId), 'recording.webm');
    const manifestPath = path.join(app.ctx.config.audioDir, String(meetingId), 'chunks.jsonl');

    const part1 = wav.subarray(0, Math.floor(wav.length * 0.6));
    const part2 = wav.subarray(Math.floor(wav.length * 0.6));

    ws.sendJson({ type: 'audio', sequence: 0 });
    ws.sendBinary(part1);
    const ack0 = await ws.next();
    expect(ack0).toEqual({ type: 'ack', sequence: 0, bytes: part1.length });
    expect(fs.statSync(audioPath).size).toBe(part1.length);

    // duplicate sequence is rejected without appending bytes
    ws.sendJson({ type: 'audio', sequence: 0 });
    ws.sendBinary(part1);
    const duplicate = await ws.next();
    expect(duplicate).toEqual({
      type: 'status',
      status: 'duplicate_chunk',
      sequence: 0,
    });
    expect(fs.statSync(audioPath).size).toBe(part1.length);

    // next sequence continues normally
    ws.sendJson({ type: 'audio', sequence: 1 });
    ws.sendBinary(part2);
    const ack1 = await ws.next();
    expect(ack1).toEqual({ type: 'ack', sequence: 1, bytes: part2.length });
    expect(fs.readFileSync(audioPath).equals(wav)).toBe(true);

    const manifestLines = fs
      .readFileSync(manifestPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, number>);
    expect(manifestLines).toEqual([
      { sequence: 0, offset: 0, bytes: part1.length },
      { sequence: 1, offset: part1.length, bytes: part2.length },
    ]);

    const sessionMid = app.ctx.db
      .select()
      .from(liveSessions)
      .where(eq(liveSessions.sessionId, sessionId))
      .get();
    expect(sessionMid?.lastSequence).toBe(1);
    expect(sessionMid?.totalBytes).toBe(wav.length);
    expect(sessionMid?.status).toBe('recording');
    expect(sessionMid?.audioPath).toBe(audioPath);
    const meetingMid = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, meetingId))
      .get();
    expect(meetingMid?.originalAudioPath).toBe(audioPath);
    expect(meetingMid?.status).toBe('recording');

    // ping/pong and invalid JSON are recoverable
    ws.sendJson({ type: 'ping' });
    expect(await ws.next()).toEqual({ type: 'pong' });
    ws.sendText('{broken');
    const invalid = await ws.next();
    expect(invalid).toMatchObject({
      type: 'error',
      code: 'INVALID_JSON',
      recoverable: true,
    });

    // stop -> finalizing messages, row queued, worker completes
    ws.sendJson({ type: 'stop' });
    expect(await ws.next()).toEqual({ type: 'status', status: 'finalizing' });
    expect(await ws.next()).toEqual({ type: 'finalizing', meeting_id: meetingId });
    await waitUntil(() => ws.closed);

    const meetingQueued = app.ctx.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.id, meetingId))
      .get();
    expect(meetingQueued?.status).toBe('processing');
    expect(meetingQueued?.jobState).toBe('queued');
    expect(meetingQueued?.pipelineStage).toBe('queued');
    const sessionFinalizing = app.ctx.db
      .select()
      .from(liveSessions)
      .where(eq(liveSessions.sessionId, sessionId))
      .get();
    expect(sessionFinalizing?.status).toBe('finalizing');

    await app.worker.tick();
    const detail = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${meetingId}`,
    });
    const meetingDone = detail.json() as Record<string, any>;
    expect(meetingDone.status).toBe('completed');
    expect(meetingDone.job_state).toBe('done');
    expect(meetingDone.transcribed_text).toContain('Xin chào');
    expect(meetingDone.segments).toHaveLength(2);
    expect(meetingDone.duration_seconds).toBeGreaterThan(0);
  });

  it('reports SEQUENCE_GAP as recoverable and still acks the chunk', async () => {
    const { sessionId, meetingId } = await createSession();
    const ws = new WsClient(`${baseWsUrl}/ws/live/${sessionId}`);
    await ws.open();
    await ws.next();

    ws.sendJson({ type: 'audio', sequence: 0 });
    ws.sendBinary(Buffer.from('aaaa'));
    expect(await ws.next()).toEqual({ type: 'ack', sequence: 0, bytes: 4 });

    ws.sendJson({ type: 'audio', sequence: 3 });
    ws.sendBinary(Buffer.from('bbbb'));
    const gap = await ws.next((message) => message?.type === 'error');
    expect(gap).toMatchObject({
      type: 'error',
      code: 'SEQUENCE_GAP',
      recoverable: true,
    });
    const ack = await ws.next();
    expect(ack).toEqual({ type: 'ack', sequence: 3, bytes: 4 });

    const audioPath = path.join(app.ctx.config.audioDir, String(meetingId), 'recording.webm');
    expect(fs.statSync(audioPath).size).toBe(8);
    const session = app.ctx.db
      .select()
      .from(liveSessions)
      .where(eq(liveSessions.sessionId, sessionId))
      .get();
    expect(session?.lastSequence).toBe(3);
    expect(session?.totalBytes).toBe(8);
    ws.close();
  });

  it('finalizes from saved audio when the client disconnects unexpectedly', async () => {
    const { sessionId, meetingId } = await createSession();
    const ws = new WsClient(`${baseWsUrl}/ws/live/${sessionId}`);
    await ws.open();
    await ws.next();

    ws.sendJson({ type: 'audio', sequence: 0 });
    ws.sendBinary(wav);
    const ack = await ws.next();
    expect(ack).toEqual({ type: 'ack', sequence: 0, bytes: wav.length });

    // Abrupt disconnect without stop event
    ws.close();
    await waitUntil(() => {
      const meeting = app.ctx.db
        .select()
        .from(transcriptions)
        .where(eq(transcriptions.id, meetingId))
        .get();
      return meeting?.jobState === 'queued';
    });
    const session = app.ctx.db
      .select()
      .from(liveSessions)
      .where(eq(liveSessions.sessionId, sessionId))
      .get();
    expect(session?.status).toBe('finalizing');
    expect(session?.audioPath).toBe(
      path.join(app.ctx.config.audioDir, String(meetingId), 'recording.webm'),
    );

    await app.worker.tick();
    const detail = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${meetingId}`,
    });
    const meeting = detail.json() as Record<string, any>;
    expect(meeting.status).toBe('completed');
    expect(meeting.transcribed_text).toContain('Xin chào');
  });

  it('marks a disconnected session with no audio as failed with a clear message', async () => {
    const { sessionId, meetingId } = await createSession();
    const ws = new WsClient(`${baseWsUrl}/ws/live/${sessionId}`);
    await ws.open();
    await ws.next();
    ws.close();
    await waitUntil(() => {
      const meeting = app.ctx.db
        .select()
        .from(transcriptions)
        .where(eq(transcriptions.id, meetingId))
        .get();
      return meeting?.status === 'failed';
    });
    const session = app.ctx.db
      .select()
      .from(liveSessions)
      .where(eq(liveSessions.sessionId, sessionId))
      .get();
    expect(session?.status).toBe('failed');
    const detail = await app.inject({
      method: 'GET',
      url: `/api/transcriptions/${meetingId}`,
    });
    const meeting = detail.json() as Record<string, unknown>;
    expect(meeting.status).toBe('failed');
    expect(meeting.job_state).toBe('failed');
    expect(meeting.error_message).toBe('No audio captured from live session.');
  });

  it('returns SESSION_NOT_FOUND for unknown sessions and SESSION_CLOSED after stop', async () => {
    const missing = new WsClient(`${baseWsUrl}/ws/live/does-not-exist`);
    await missing.open();
    const missingMsg = await missing.next();
    expect(missingMsg).toMatchObject({
      type: 'error',
      code: 'SESSION_NOT_FOUND',
      recoverable: false,
    });

    const { sessionId } = await createSession();
    const ws = new WsClient(`${baseWsUrl}/ws/live/${sessionId}`);
    await ws.open();
    await ws.next();
    ws.sendJson({ type: 'audio', sequence: 0 });
    ws.sendBinary(Buffer.from('x'));
    await ws.next();
    ws.sendJson({ type: 'stop' });
    await ws.next();
    await ws.next();
    await waitUntil(() => ws.closed);

    const closed = new WsClient(`${baseWsUrl}/ws/live/${sessionId}`);
    await closed.open();
    const closedMsg = await closed.next();
    expect(closedMsg).toMatchObject({
      type: 'error',
      code: 'SESSION_CLOSED',
      recoverable: false,
    });
  });

  it('rejects live sessions with invalid language/source/template and enforces WS token', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/live-sessions',
      payload: { language: 'fr', source: 'microphone' },
    });
    expect(bad.statusCode).toBe(422);
    const badSource = await app.inject({
      method: 'POST',
      url: '/api/live-sessions',
      payload: { language: 'vi', source: 'desktop' },
    });
    expect(badSource.statusCode).toBe(422);

    const authDir = makeTempDir('laxis-live-auth-');
    const auth = await createTestApp(authDir, {
      env: { LAXIS_LOCAL_TOKEN: 'ws-secret-999' },
    });
    await auth.app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const address = auth.app.server.address();
      if (!address || typeof address === 'string') throw new Error('No address');
      const wsBase = `ws://127.0.0.1:${address.port}`;
      const sessionRes = await auth.app.inject({
        method: 'POST',
        url: '/api/live-sessions',
        headers: { 'x-laxis-token': 'ws-secret-999' },
        payload: { language: 'vi', source: 'microphone' },
      });
      expect(sessionRes.statusCode).toBe(200);
      const sessionId = sessionRes.json().session_id as string;

      const unauth = new WsClient(`${wsBase}/ws/live/${sessionId}`);
      await unauth.open();
      const unauthMsg = await unauth.next();
      expect(unauthMsg).toMatchObject({
        type: 'error',
        code: 'UNAUTHORIZED',
        recoverable: false,
      });

      const authed = new WsClient(`${wsBase}/ws/live/${sessionId}?token=ws-secret-999`);
      await authed.open();
      const ready = await authed.next();
      expect(ready.type).toBe('ready');
      authed.close();
    } finally {
      await auth.app.close();
      removeDir(authDir);
    }
  });
});
