'use client';

import { Copy, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { fmtDuration } from '@/lib/api';
import type { Translation } from '@/lib/i18n';
import type { RefObject } from 'react';
import { Waveform } from './recording/Waveform';

interface LiveCaptionsProps {
  t: Translation;
  finalLines: string[];
  interimText: string;
  recordingTime: number;
  recording: boolean;
  onCopy: () => void;
  onStop: () => void;
  bodyRef: RefObject<HTMLDivElement | null>;
}

export default function LiveCaptions({
  t,
  finalLines,
  interimText,
  recordingTime,
  recording,
  onCopy,
  onStop,
  bodyRef,
}: LiveCaptionsProps) {
  return (
    <div className="fixed bottom-28 left-1/2 z-30 w-[min(620px,calc(100vw-2rem))] -translate-x-1/2 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-panel animate-in fade-in-0 slide-in-from-bottom-2">
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-70" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-500" />
          </span>
          {t.live}
        </div>
        <button
          type="button"
          onClick={onCopy}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800"
        >
          <Copy className="h-3.5 w-3.5" />
          {t.copy}
        </button>
      </div>

      <div className="bg-slate-50 px-4 py-2 text-[11px] text-slate-500">🌐 {t.liveLanguageNote}</div>

      <div ref={bodyRef} className="max-h-48 overflow-y-auto px-4 py-3">
        {finalLines.length === 0 && !interimText ? (
          <div className="py-4 text-center text-sm text-slate-500">
            {t.transcribing}
            <p className="mt-1 text-xs text-slate-400">{t.trySaying}</p>
          </div>
        ) : (
          <div className="space-y-1.5">
            {finalLines.map((line, index) => (
              <p key={index} className="text-sm leading-relaxed text-slate-800">
                {line}
              </p>
            ))}
            {interimText && (
              <p className="text-sm italic leading-relaxed text-slate-400">{interimText}</p>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center gap-3 border-t border-slate-200 px-4 py-3">
        <Waveform active={recording} className="text-rose-500" bars={8} />
        <span className="font-mono text-sm font-semibold tabular-nums text-slate-700">
          {fmtDuration(recordingTime)}
        </span>
        <Button variant="danger" size="sm" onClick={onStop} className="ml-auto rounded-full">
          <Square className="h-3 w-3 fill-current" />
          {t.stopRec}
        </Button>
      </div>
    </div>
  );
}
