'use client';

import { useEffect, useState, type ChangeEvent, type FormEvent, type RefObject } from 'react';
import { Loader2, Pause, Play, Send, Sparkles, FileText, Mic, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { Translation } from '@/lib/i18n';

interface FloatingDockPlayerProps {
  t: Translation;
  audioRef: RefObject<HTMLAudioElement | null>;
  audioUrl: string | null;
  duration: number | null | undefined;
  onRecord: () => void;
  onToggleTranscript: () => void;
  isTranscriptOpen: boolean;
  onAsk: (question: string) => void;
  asking: boolean;
  answer: string;
  askError?: string;
  onDismissAnswer?: () => void;
}

function fmtClock(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const m = Math.floor(safe / 60);
  const r = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export default function FloatingDockPlayer({
  t,
  audioRef,
  audioUrl,
  duration,
  onRecord,
  onToggleTranscript,
  isTranscriptOpen,
  onAsk,
  asking,
  answer,
  askError,
  onDismissAnswer,
}: FloatingDockPlayerProps) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [question, setQuestion] = useState('');
  const [dismissedAnswer, setDismissedAnswer] = useState<string | null>(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;

    const handlePlay = () => setIsPlaying(true);
    const handlePause = () => setIsPlaying(false);
    const handleTime = () => setCurrentTime(el.currentTime || 0);
    const handleEnded = () => setIsPlaying(false);
    const handleLoaded = () =>
      setMediaDuration(Number.isFinite(el.duration) ? el.duration : 0);

    el.addEventListener('play', handlePlay);
    el.addEventListener('pause', handlePause);
    el.addEventListener('timeupdate', handleTime);
    el.addEventListener('ended', handleEnded);
    el.addEventListener('loadedmetadata', handleLoaded);

    return () => {
      el.removeEventListener('play', handlePlay);
      el.removeEventListener('pause', handlePause);
      el.removeEventListener('timeupdate', handleTime);
      el.removeEventListener('ended', handleEnded);
      el.removeEventListener('loadedmetadata', handleLoaded);
    };
  }, [audioRef]);

  const showAnswer = Boolean(answer) && dismissedAnswer !== answer;

  const togglePlay = (): void => {
    const el = audioRef.current;
    if (!el) return;
    if (isPlaying) {
      el.pause();
    } else {
      void el.play().catch(() => {});
    }
  };

  const cycleSpeed = (): void => {
    const speeds = [1, 1.25, 1.5, 2];
    const nextIdx = (speeds.indexOf(speed) + 1) % speeds.length;
    const nextSpeed = speeds[nextIdx] ?? 1;
    setSpeed(nextSpeed);
    if (audioRef.current) {
      audioRef.current.playbackRate = nextSpeed;
    }
  };

  const seekPlayback = (event: ChangeEvent<HTMLInputElement>): void => {
    const nextTime = Number(event.target.value);
    if (audioRef.current && Number.isFinite(nextTime)) {
      audioRef.current.currentTime = nextTime;
      setCurrentTime(nextTime);
    }
  };

  const handleAskSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const q = question.trim();
    if (!q || asking) return;
    onAsk(q);
    setQuestion('');
  };

  const totalDuration = duration || mediaDuration || 0;
  const closeAnswer = (): void => {
    setDismissedAnswer(answer);
    onDismissAnswer?.();
  };

  return (
    <>
      {showAnswer && answer && (
        <div className="fixed bottom-24 left-1/2 z-30 w-[min(680px,calc(100vw-2rem))] -translate-x-1/2 animate-in fade-in-0 slide-in-from-bottom-2 rounded-2xl border border-slate-200 bg-white p-4 shadow-panel">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Sparkles className="h-4 w-4 text-violet-500" />
              {t.aiAssistant}
            </div>
            <button
              type="button"
              onClick={closeAnswer}
              className="rounded-lg p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
              aria-label={t.closeAnswer}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="max-h-64 overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed text-slate-700">
            {answer}
          </div>
        </div>
      )}

      {askError && !answer && (
        <div className="fixed bottom-24 left-1/2 z-30 w-[min(520px,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700 shadow-panel">
          {askError}
        </div>
      )}

      <div className="fixed bottom-5 left-1/2 z-30 flex w-[min(980px,calc(100vw-2rem))] -translate-x-1/2 items-center gap-2 rounded-2xl border border-slate-200 bg-white/95 px-3 py-2.5 shadow-dock backdrop-blur">
        <Button
          variant="default"
          size="icon"
          onClick={togglePlay}
          disabled={!audioUrl}
          className="h-10 w-10 shrink-0 rounded-full"
          title={isPlaying ? t.pauseAudio : t.playAudio}
          aria-label={isPlaying ? t.pauseAudio : t.playAudio}
        >
          {isPlaying ? (
            <Pause className="h-4 w-4 fill-current" />
          ) : (
            <Play className="h-4 w-4 fill-current" />
          )}
        </Button>

        <div className="hidden min-w-[86px] shrink-0 text-center font-mono text-[11px] tabular-nums text-slate-500 sm:block">
          {fmtClock(currentTime)} / {fmtClock(totalDuration)}
        </div>

        <input
          className="h-1.5 min-w-[60px] flex-1 cursor-pointer appearance-none rounded-full bg-slate-200 accent-blue-600 disabled:cursor-not-allowed disabled:opacity-50"
          type="range"
          min={0}
          max={totalDuration || 0}
          step={0.1}
          value={Math.min(currentTime, totalDuration || currentTime)}
          onChange={seekPlayback}
          disabled={!audioUrl || !totalDuration}
          aria-label={t.audioProgress}
        />

        <Button
          variant="ghost"
          size="sm"
          onClick={cycleSpeed}
          className="w-12 shrink-0 px-1 font-mono text-xs"
          title={t.playbackSpeed}
        >
          {speed}x
        </Button>

        <Button
          variant="danger"
          size="sm"
          onClick={onRecord}
          className="shrink-0 rounded-full px-3"
          title={t.recordNewMeeting}
        >
          <span className="h-2 w-2 rounded-full bg-white/90" />
          <span className="hidden md:inline">{t.record}</span>
          <Mic className="h-3.5 w-3.5 md:hidden" />
        </Button>

        <span className="mx-0.5 h-6 w-px shrink-0 bg-slate-200" aria-hidden="true" />

        <Button
          variant={isTranscriptOpen ? 'default' : 'ghost'}
          size="sm"
          onClick={onToggleTranscript}
          aria-pressed={isTranscriptOpen}
          title={t.toggleTranscript}
          className={cn('shrink-0', isTranscriptOpen ? 'bg-slate-900 hover:bg-slate-800' : '')}
        >
          <FileText className="h-3.5 w-3.5" />
          <span className="hidden lg:inline">{t.transcriptBtn}</span>
        </Button>

        <form onSubmit={handleAskSubmit} className="relative min-w-[120px] flex-1">
          <Sparkles className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-violet-400" />
          <Input
            placeholder={t.askMeetingPrompt}
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            disabled={asking}
            className="h-9 rounded-full border-slate-200 bg-slate-50 pl-8 pr-10 text-xs focus-visible:bg-white"
            aria-label={t.ask}
          />
          <button
            type="submit"
            disabled={asking || !question.trim()}
            aria-label={t.askButton}
            className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full bg-blue-600 text-white transition-colors hover:bg-blue-700 disabled:opacity-40"
          >
            {asking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
          </button>
        </form>
      </div>
    </>
  );
}
