export interface PcmTapHandle {
  stop: () => Promise<void>;
}

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 8000; // 0.5s at 16kHz

const WORKLET_SOURCE = `
class LaxisPcmTapProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetSampleRate || 16000;
    this.chunkSamples = opts.chunkSamples || 8000;
    this.sourceRate = sampleRate;
    this.ratio = this.sourceRate / this.targetRate;
    this.phase = 0;
    this.buffer = new Int16Array(this.chunkSamples);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const channel = input[0];
    let pos = this.phase;
    while (pos < channel.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = channel[idx];
      const s1 = idx + 1 < channel.length ? channel[idx + 1] : s0;
      const sample = s0 + (s1 - s0) * frac;
      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
      this.buffer[this.offset++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      if (this.offset >= this.chunkSamples) {
        const out = this.buffer.slice(0, this.offset);
        this.port.postMessage(out.buffer, [out.buffer]);
        this.offset = 0;
      }
      pos += this.ratio;
    }
    this.phase = pos - channel.length;
    return true;
  }
}
registerProcessor('laxis-pcm-tap', LaxisPcmTapProcessor);
`;

export async function startPcmTap(
  stream: MediaStream,
  onChunk: (pcm16Buffer: ArrayBuffer) => void,
): Promise<PcmTapHandle | null> {
  if (
    typeof window === 'undefined' ||
    typeof AudioContext === 'undefined' ||
    typeof AudioWorkletNode === 'undefined'
  ) {
    return null;
  }

  let audioCtx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let sinkGain: GainNode | null = null;
  let blobUrl: string | null = null;

  try {
    audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }
    const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
    blobUrl = URL.createObjectURL(blob);
    await audioCtx.audioWorklet.addModule(blobUrl);

    source = audioCtx.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(audioCtx, 'laxis-pcm-tap', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      processorOptions: {
        targetSampleRate: TARGET_SAMPLE_RATE,
        chunkSamples: CHUNK_SAMPLES,
      },
    });
    workletNode.port.onmessage = (event: MessageEvent) => {
      if (event.data instanceof ArrayBuffer && event.data.byteLength > 0) {
        onChunk(event.data);
      }
    };

    // Connect through a zero-gain node so Chromium keeps the AudioWorklet graph active without echo.
    sinkGain = audioCtx.createGain();
    sinkGain.gain.value = 0;
    source.connect(workletNode);
    workletNode.connect(sinkGain);
    sinkGain.connect(audioCtx.destination);

    return {
      stop: async () => {
        try {
          workletNode?.port.close();
          workletNode?.disconnect();
          source?.disconnect();
          sinkGain?.disconnect();
        } catch {
          // ignore disconnect errors
        }
        if (blobUrl) {
          URL.revokeObjectURL(blobUrl);
          blobUrl = null;
        }
        if (audioCtx && audioCtx.state !== 'closed') {
          await audioCtx.close().catch(() => undefined);
        }
      },
    };
  } catch {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    if (audioCtx && audioCtx.state !== 'closed') {
      await audioCtx.close().catch(() => undefined);
    }
    return null;
  }
}
