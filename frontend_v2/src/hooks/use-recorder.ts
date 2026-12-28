'use client';

import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { wsUrl } from '@/lib/api';
import { getT } from '@/lib/i18n';
import {
  fetchMeeting,
  meetingKeys,
  usageKeys,
  useCreateLiveSession,
  useCreateUpload,
} from '@/lib/queries';
import { DRAFT_STORAGE_KEY, useAppStore } from '@/store/useAppStore';
import { isActiveStatus, isRecord, toErrorMessage } from '@/lib/utils';
import {
  getSpeechRecognitionCtor,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
} from '@/types/speech';
import type { LiveSessionResponse, Segment } from '@/types/meeting';

type WakeLockSentinelLike = { release: () => Promise<void> };

const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'] as const;

function currentT() {
  return getT(useAppStore.getState().uiLang);
}

export function useRecorder() {
  const queryClient = useQueryClient();
  const createLiveSession = useCreateLiveSession();
  const createUpload = useCreateUpload();

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const finalTranscriptRef = useRef('');
  const recordingRef = useRef(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaChunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const liveSegmentsRef = useRef<Segment[]>([]);
  const recordingStartTimeRef = useRef(0);
  const interimRef = useRef('');
  const stopRequestedRef = useRef(false);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const liveSessionRef = useRef<LiveSessionResponse | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const wsReadyRef = useRef(false);
  const pendingChunksRef = useRef<Blob[]>([]);
  const flushingRef = useRef<Promise<void> | null>(null);
  const chunkSeqRef = useRef(0);
  const stopWaitRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!recordingRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current) clearInterval(timerRef.current);
    },
    [],
  );

  const stopStream = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  };

  const writeDraft = (durationSeconds: number) => {
    const state = useAppStore.getState();
    try {
      window.localStorage.setItem(
        DRAFT_STORAGE_KEY,
        JSON.stringify({
          text: finalTranscriptRef.current.trim(),
          segments: liveSegmentsRef.current.slice(),
          duration_seconds: durationSeconds,
          language: 'auto',
          template: state.template,
          participants: state.participants.trim(),
          saved_at: new Date().toISOString(),
        }),
      );
    } catch {
      // localStorage unavailable
    }
  };

  const flushPendingChunks = async (): Promise<void> => {
    if (flushingRef.current) {
      await flushingRef.current;
      return;
    }
    const runner = (async () => {
      try {
        while (
          pendingChunksRef.current.length > 0 &&
          wsRef.current &&
          wsRef.current.readyState === WebSocket.OPEN &&
          wsReadyRef.current
        ) {
          const blob = pendingChunksRef.current[0];
          if (!blob) break;
          const seq = chunkSeqRef.current;
          const buffer = await blob.arrayBuffer();
          if (
            !wsRef.current ||
            wsRef.current.readyState !== WebSocket.OPEN ||
            !wsReadyRef.current
          ) {
            break;
          }
          wsRef.current.send(JSON.stringify({ type: 'audio', sequence: seq }));
          wsRef.current.send(buffer);
          chunkSeqRef.current = seq + 1;
          pendingChunksRef.current.shift();
        }
      } catch {
        // Keep remaining chunks queued for a later flush; the full blob is kept for fallback.
      } finally {
        flushingRef.current = null;
      }
    })();
    flushingRef.current = runner;
    await runner;
  };

  const uploadBlob = async (
    blob: Blob,
    filename: string,
    durationSeconds?: number,
  ): Promise<boolean> => {
    const state = useAppStore.getState();
    state.setProcessing(true);
    state.setErrorMessage('');
    try {
      const data = await createUpload.mutateAsync({
        blob,
        filename,
        language: 'auto',
        template: state.template,
        durationSeconds,
        participants: state.participants.trim(),
      });
      const current = useAppStore.getState();
      current.setShowNew(false);
      queryClient.setQueryData(meetingKeys.detail(data.id), data);
      current.selectMeeting(data.id);
      void queryClient.invalidateQueries({ queryKey: meetingKeys.lists });
      void queryClient.invalidateQueries({ queryKey: usageKeys.all });
      if (!isActiveStatus(data.status)) current.setProcessing(false);
      return true;
    } catch (error) {
      const current = useAppStore.getState();
      const message = toErrorMessage(error);
      current.setProcessing(false);
      current.setErrorMessage(message);
      toast.error(message);
      return false;
    }
  };

  const startRecording = async (): Promise<void> => {
    const t = currentT();
    const SpeechRecognitionCtor = getSpeechRecognitionCtor();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000,
        },
      });
    } catch {
      useAppStore.getState().setErrorMessage(t.micDenied);
      toast.error(t.micDenied);
      return;
    }
    streamRef.current = stream;

    let recorder: MediaRecorder;
    try {
      const mime = MIME_CANDIDATES.find((value) => MediaRecorder.isTypeSupported(value));
      recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      mediaChunksRef.current = [];
      pendingChunksRef.current = [];
      flushingRef.current = null;
      chunkSeqRef.current = 0;
      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data && event.data.size > 0) {
          mediaChunksRef.current.push(event.data);
          pendingChunksRef.current.push(event.data);
          void flushPendingChunks();
        }
      };
      mediaRecorderRef.current = recorder;
    } catch {
      mediaRecorderRef.current = null;
      stopStream();
      const message = 'Không thể khởi tạo bộ ghi âm. Vui lòng thử lại.';
      useAppStore.getState().setErrorMessage(message);
      toast.error(message);
      return;
    }

    let session: LiveSessionResponse;
    try {
      const state = useAppStore.getState();
      session = await createLiveSession.mutateAsync({
        language: 'auto',
        source: 'microphone',
        template: state.template,
        participants: state.participants.trim(),
        title: 'New Recording',
      });
    } catch (error) {
      mediaRecorderRef.current = null;
      stopStream();
      const message = toErrorMessage(error, 'Không thể tạo phiên ghi âm.');
      useAppStore.getState().setErrorMessage(message);
      toast.error(message);
      return;
    }

    liveSessionRef.current = session;
    wsReadyRef.current = false;
    stopWaitRef.current = null;
    useAppStore.getState().setWsStatus('connecting');
    try {
      const ws = new WebSocket(wsUrl(`/ws/live/${session.session_id}`));
      wsRef.current = ws;
      ws.onmessage = (event: MessageEvent) => {
        if (typeof event.data !== 'string') return;
        let message: unknown;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!isRecord(message) || typeof message.type !== 'string') return;
        if (message.type === 'ready') {
          wsReadyRef.current = true;
          useAppStore.getState().setWsStatus('ready');
          void flushPendingChunks();
        } else if (message.type === 'finalizing' || message.type === 'completed') {
          stopWaitRef.current?.();
        }
      };
      ws.onerror = () => {
        wsReadyRef.current = false;
        useAppStore.getState().setWsStatus('offline');
      };
      ws.onclose = () => {
        wsReadyRef.current = false;
        if (useAppStore.getState().recording) {
          useAppStore.getState().setWsStatus('offline');
        }
        stopWaitRef.current?.();
      };
    } catch {
      wsRef.current = null;
      useAppStore.getState().setWsStatus('offline');
    }

    try {
      recorder.start(2000);
    } catch {
      try {
        wsRef.current?.close();
      } catch {
        // ignore close errors
      }
      wsRef.current = null;
      wsReadyRef.current = false;
      liveSessionRef.current = null;
      mediaRecorderRef.current = null;
      stopStream();
      useAppStore.getState().setWsStatus('idle');
      const message = 'Không thể bắt đầu ghi âm. Vui lòng thử lại.';
      useAppStore.getState().setErrorMessage(message);
      toast.error(message);
      return;
    }

    finalTranscriptRef.current = '';
    liveSegmentsRef.current = [];
    recordingStartTimeRef.current = Date.now();
    stopRequestedRef.current = false;
    interimRef.current = '';
    const store = useAppStore.getState();
    store.setFinalLines([]);
    store.setInterimText('');
    store.setRecordingTime(0);
    store.setErrorMessage('');
    store.setCaptionsUnavailable(!SpeechRecognitionCtor);
    store.setShowCaptions(true);
    store.setShowNew(false);
    store.setRecording(true);
    recordingRef.current = true;

    const nav = navigator as unknown as {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    if (nav.wakeLock?.request) {
      nav.wakeLock
        .request('screen')
        .then((lock) => {
          wakeLockRef.current = lock;
        })
        .catch(() => {});
    }

    if (SpeechRecognitionCtor) {
      const recognition = new SpeechRecognitionCtor();
      recognition.continuous = true;
      recognition.interimResults = true;
      const browserLanguage = (navigator.language || 'en-US').toLowerCase();
      recognition.lang = browserLanguage.startsWith('vi') ? 'vi-VN' : 'en-US';
      recognition.maxAlternatives = 1;
      recognition.onresult = (event: SpeechRecognitionEventLike) => {
        if (stopRequestedRef.current) return;
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          if (!result) continue;
          const alternative = result[0];
          if (!alternative) continue;
          const chunk = alternative.transcript;
          if (result.isFinal) {
            const trimmed = chunk.trim();
            if (trimmed) {
              finalTranscriptRef.current += `${trimmed} `;
              useAppStore.getState().appendFinalLine(trimmed);
              const elapsed = Math.max(0, (Date.now() - recordingStartTimeRef.current) / 1000);
              const prevSegments = liveSegmentsRef.current;
              const previousEnd =
                prevSegments.length > 0 ? (prevSegments[prevSegments.length - 1]?.end ?? 0) : 0;
              liveSegmentsRef.current.push({
                start: Math.round(previousEnd * 10) / 10,
                end: Math.round(elapsed * 10) / 10,
                text: trimmed,
              });
            }
          } else {
            interim += chunk;
          }
        }
        interimRef.current = interim;
        useAppStore.getState().setInterimText(interim);
      };
      recognition.onerror = (event) => {
        if (event.error !== 'no-speech' && event.error !== 'aborted') {
          useAppStore.getState().setCaptionsUnavailable(true);
          useAppStore.getState().setErrorMessage(`Speech error: ${event.error}`);
        }
      };
      recognition.onend = () => {
        if (recordingRef.current) {
          try {
            recognition.start();
          } catch {
            // already restarted
          }
        }
      };
      recognitionRef.current = recognition;
      try {
        recognition.start();
      } catch {
        recognitionRef.current = null;
        useAppStore.getState().setCaptionsUnavailable(true);
      }
    }

    let tick = 0;
    timerRef.current = setInterval(() => {
      tick += 1;
      useAppStore.getState().setRecordingTime(tick);
      if (tick % 5 === 0 && finalTranscriptRef.current.trim()) {
        writeDraft(tick);
      }
    }, 1000);
  };

  const stopMediaCapture = (): Promise<Blob | null> =>
    new Promise((resolve) => {
      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state === 'inactive') {
        stopStream();
        mediaRecorderRef.current = null;
        resolve(null);
        return;
      }
      recorder.onstop = () => {
        const blob = new Blob(mediaChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        stopStream();
        mediaRecorderRef.current = null;
        resolve(blob.size > 0 ? blob : null);
      };
      recorder.stop();
    });

  const stopRecording = async (): Promise<void> => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    stopRequestedRef.current = true;
    recordingRef.current = false;
    if (recognitionRef.current) {
      recognitionRef.current.onend = null;
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore stop errors
      }
      recognitionRef.current = null;
    }
    const store = useAppStore.getState();
    store.setRecording(false);
    store.setShowCaptions(false);
    if (wakeLockRef.current) {
      wakeLockRef.current.release().catch(() => {});
      wakeLockRef.current = null;
    }

    const pendingInterim = interimRef.current.trim();
    if (pendingInterim) {
      finalTranscriptRef.current += `${pendingInterim} `;
      const elapsed = Math.max(0, (Date.now() - recordingStartTimeRef.current) / 1000);
      const prevSegments = liveSegmentsRef.current;
      const previousEnd =
        prevSegments.length > 0 ? (prevSegments[prevSegments.length - 1]?.end ?? 0) : 0;
      liveSegmentsRef.current.push({
        start: Math.round(previousEnd * 10) / 10,
        end: Math.round(elapsed * 10) / 10,
        text: pendingInterim,
      });
      store.appendFinalLine(pendingInterim);
    }
    interimRef.current = '';
    store.setInterimText('');

    const audioBlob = await stopMediaCapture();
    const durationSeconds = Math.max(
      1,
      Math.round((Date.now() - recordingStartTimeRef.current) / 1000),
    );
    const session = liveSessionRef.current;
    const ws = wsRef.current;
    if (audioBlob) writeDraft(durationSeconds);

    let handedOff = false;
    if (session && ws && ws.readyState === WebSocket.OPEN && wsReadyRef.current) {
      try {
        await flushPendingChunks();
        const finalized = new Promise<void>((resolve) => {
          stopWaitRef.current = resolve;
          window.setTimeout(resolve, 1500);
        });
        ws.send(JSON.stringify({ type: 'stop' }));
        await finalized;
        handedOff = true;
      } catch {
        handedOff = false;
      }
    }

    const resetTransport = () => {
      try {
        ws?.close();
      } catch {
        // ignore close errors
      }
      wsRef.current = null;
      wsReadyRef.current = false;
      liveSessionRef.current = null;
      stopWaitRef.current = null;
      pendingChunksRef.current = [];
      useAppStore.getState().setWsStatus('idle');
    };

    if (handedOff && session) {
      const meetingId = session.meeting_id;
      try {
        const data = await queryClient.fetchQuery({
          queryKey: meetingKeys.detail(meetingId),
          queryFn: () => fetchMeeting(meetingId),
        });
        resetTransport();
        queryClient.setQueryData(meetingKeys.detail(data.id), data);
        const current = useAppStore.getState();
        current.selectMeeting(data.id);
        current.setProcessing(isActiveStatus(data.status));
        void queryClient.invalidateQueries({ queryKey: meetingKeys.lists });
        void queryClient.invalidateQueries({ queryKey: usageKeys.all });
        try {
          window.localStorage.removeItem(DRAFT_STORAGE_KEY);
        } catch {
          // ignore storage errors
        }
        current.setDraftMeeting(null);
        return;
      } catch (error) {
        useAppStore.getState().setErrorMessage(toErrorMessage(error));
      }
    }

    resetTransport();
    if (audioBlob) {
      const accepted = await uploadBlob(audioBlob, 'live-recording.webm', durationSeconds);
      if (accepted) {
        try {
          window.localStorage.removeItem(DRAFT_STORAGE_KEY);
        } catch {
          // ignore storage errors
        }
        useAppStore.getState().setDraftMeeting(null);
      }
      return;
    }
    const message = 'Không có file audio để tải lên; bản nháp transcript đã được giữ lại.';
    useAppStore.getState().setErrorMessage(message);
    toast.error(message);
  };

  return { startRecording, stopRecording, uploadBlob };
}
