export interface ChunkQueueSocket {
  readonly readyState: number;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
}

export interface ChunkQueueState {
  pending: Blob[];
  flushing: Promise<void> | null;
  seq: number;
}

const WS_OPEN = 1;

export async function drainPendingAudioChunks(
  state: ChunkQueueState,
  getSocket: () => ChunkQueueSocket | null,
  isReady: () => boolean,
): Promise<void> {
  while (state.flushing) {
    await state.flushing;
  }
  const canSend = (): ChunkQueueSocket | null => {
    const ws = getSocket();
    if (!ws || ws.readyState !== WS_OPEN || !isReady()) return null;
    return ws;
  };
  if (state.pending.length === 0 || !canSend()) {
    return;
  }

  let runner!: Promise<void>;
  runner = Promise.resolve()
    .then(async () => {
      try {
        while (state.pending.length > 0 && canSend()) {
          const blob = state.pending[0];
          if (!blob) break;
          const seq = state.seq;
          const buffer = await blob.arrayBuffer();
          const ws = canSend();
          if (!ws) break;
          ws.send(JSON.stringify({ type: 'audio', sequence: seq }));
          ws.send(buffer);
          state.seq = seq + 1;
          state.pending.shift();
        }
      } catch {
        // Keep remaining chunks queued for a later flush; the full blob is kept for fallback.
      }
    })
    .finally(() => {
      if (state.flushing === runner) {
        state.flushing = null;
      }
    });

  state.flushing = runner;
  await runner;
}
