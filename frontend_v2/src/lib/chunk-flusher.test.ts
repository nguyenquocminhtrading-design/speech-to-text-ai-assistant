import assert from 'node:assert/strict';
import test from 'node:test';
import {
  drainPendingAudioChunks,
  type ChunkQueueSocket,
  type ChunkQueueState,
} from './chunk-flusher';

function makeBlob(text: string): Blob {
  return new Blob([text], { type: 'audio/webm' });
}

test('empty flush on ready does not wedge subsequent chunk flushes', async () => {
  const sent: Array<string | ArrayBuffer> = [];
  const ws: ChunkQueueSocket = {
    readyState: 1,
    send(data) {
      sent.push(data as string | ArrayBuffer);
    },
  };
  const state: ChunkQueueState = { pending: [], flushing: null, seq: 0 };

  await drainPendingAudioChunks(state, () => ws, () => true);
  assert.equal(state.flushing, null);
  assert.equal(sent.length, 0);

  state.pending.push(makeBlob('chunk-0'));
  state.pending.push(makeBlob('chunk-1'));
  await drainPendingAudioChunks(state, () => ws, () => true);

  assert.equal(state.flushing, null);
  assert.equal(state.pending.length, 0);
  assert.equal(state.seq, 2);
  assert.equal(sent[0], JSON.stringify({ type: 'audio', sequence: 0 }));
  assert.equal(sent[2], JSON.stringify({ type: 'audio', sequence: 1 }));
});

test('concurrent flush waits for active flush then drains newly queued chunks', async () => {
  const sent: Array<string | ArrayBuffer> = [];
  const ws: ChunkQueueSocket = {
    readyState: 1,
    send(data) {
      sent.push(data as string | ArrayBuffer);
    },
  };
  let releaseFirst!: () => void;
  const firstBlob = {
    arrayBuffer: () =>
      new Promise<ArrayBuffer>((resolve) => {
        releaseFirst = () => resolve(new TextEncoder().encode('first').buffer);
      }),
  } as unknown as Blob;

  const state: ChunkQueueState = { pending: [firstBlob], flushing: null, seq: 0 };
  const firstFlush = drainPendingAudioChunks(state, () => ws, () => true);
  await Promise.resolve();
  state.pending.push(makeBlob('second'));
  const secondFlush = drainPendingAudioChunks(state, () => ws, () => true);

  releaseFirst();
  await Promise.all([firstFlush, secondFlush]);

  assert.equal(state.flushing, null);
  assert.equal(state.pending.length, 0);
  assert.equal(state.seq, 2);
  assert.equal(sent[0], JSON.stringify({ type: 'audio', sequence: 0 }));
  assert.equal(sent[2], JSON.stringify({ type: 'audio', sequence: 1 }));
});

test('keeps chunks queued when WebSocket is not open or not ready', async () => {
  const ws: ChunkQueueSocket = {
    readyState: 0,
    send() {
      throw new Error('should not send');
    },
  };
  const state: ChunkQueueState = { pending: [makeBlob('offline')], flushing: null, seq: 0 };

  await drainPendingAudioChunks(state, () => ws, () => false);
  assert.equal(state.flushing, null);
  assert.equal(state.pending.length, 1);
  assert.equal(state.seq, 0);
});
