'use client';

import { Captions, Loader2, Square, WifiOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { fmtDuration } from '@/lib/api';
import type { Translation } from '@/lib/i18n';
import type { WsStatus } from '@/store/useAppStore';
import { cn } from '@/lib/utils';
import { Waveform } from './Waveform';

interface RecordDockProps {
  t: Translation;
  recordingTime: number;
  wsStatus: WsStatus;
  captionsAvailable: boolean;
  showCaptions: boolean;
  captionsUnavailable: boolean;
  onToggleCaptions: () => void;
  onStop: () => void;
}

export function RecordDock({
  t,
  recordingTime,
  wsStatus,
  captionsAvailable,
  showCaptions,
  captionsUnavailable,
  onToggleCaptions,
  onStop,
}: RecordDockProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-5 left-1/2 z-40 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-3 rounded-2xl border border-slate-700/70 bg-slate-900 px-4 py-3 text-white shadow-dock sm:flex-nowrap"
    >
      <div className="flex items-center gap-2.5">
        <span className="relative flex h-2.5 w-2.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-70" />
          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-500" />
        </span>
        <span className="text-xs font-semibold uppercase tracking-wide text-rose-200">
          {t.recording}
        </span>
        <span className="font-mono text-lg font-semibold tabular-nums">
          {fmtDuration(recordingTime)}
        </span>
      </div>

      <Waveform active className="text-rose-400" />

      <div className="flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-medium">
        {wsStatus === 'ready' && (
          <>
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            <span className="text-emerald-200">{t.recordingReady}</span>
          </>
        )}
        {wsStatus === 'connecting' && (
          <>
            <Loader2 className="h-3 w-3 animate-spin text-amber-300" />
            <span className="text-amber-200">{t.recordingConnecting}</span>
          </>
        )}
        {wsStatus === 'offline' && (
          <>
            <WifiOff className="h-3 w-3 text-rose-300" />
            <span className="text-rose-200">{t.recordingOffline}</span>
          </>
        )}
        {wsStatus === 'idle' && <span className="text-slate-300">{t.processing}</span>}
      </div>

      {captionsAvailable ? (
        <button
          type="button"
          onClick={onToggleCaptions}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors',
            showCaptions
              ? 'bg-white/15 text-white hover:bg-white/20'
              : 'text-slate-300 hover:bg-white/10 hover:text-white',
          )}
          aria-pressed={showCaptions}
        >
          <Captions className="h-3.5 w-3.5" />
          {showCaptions ? t.captionsToggleHide : t.captionsToggleShow}
        </button>
      ) : (
        captionsUnavailable && (
          <span className="max-w-[220px] text-[11px] leading-tight text-slate-400">
            {t.captionsUnavailableHint}
          </span>
        )
      )}

      <Button variant="danger" size="sm" onClick={onStop} className="rounded-full px-3.5">
        <Square className="h-3.5 w-3.5 fill-current" />
        {t.stopRec}
      </Button>
    </div>
  );
}
