'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { Clock, Copy, Download, FileJson, FileText, Pencil, Search } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { downloadTextFile, fmtDuration } from '@/lib/api';
import { formatMessage, type Translation } from '@/lib/i18n';
import { useRenameSpeaker } from '@/lib/queries';
import { cn, toErrorMessage } from '@/lib/utils';
import type { Meeting } from '@/types/meeting';

interface TranscriptViewerProps {
  t: Translation;
  meeting: Meeting | null;
  seek?: (seconds: number) => void;
}

const SPEAKER_COLORS = [
  'bg-blue-100 text-blue-700 border-blue-200',
  'bg-violet-100 text-violet-700 border-violet-200',
  'bg-emerald-100 text-emerald-700 border-emerald-200',
  'bg-amber-100 text-amber-700 border-amber-200',
  'bg-rose-100 text-rose-700 border-rose-200',
];
const DEFAULT_SPEAKER_COLOR = 'bg-slate-100 text-slate-700 border-slate-200';

export default function TranscriptViewer({ t, meeting, seek }: TranscriptViewerProps) {
  const [filterQuery, setFilterQuery] = useState('');
  const [viewMode, setViewMode] = useState<'segments' | 'text'>('segments');
  const [editingSpeaker, setEditingSpeaker] = useState<string | null>(null);
  const [newSpeakerName, setNewSpeakerName] = useState('');
  const renameSpeaker = useRenameSpeaker();

  const rawSegments = useMemo(() => {
    if (!meeting) return [];
    return Array.isArray(meeting.segments) ? meeting.segments : [];
  }, [meeting]);

  const effectiveViewMode = rawSegments.length === 0 ? 'text' : viewMode;

  const speakerColorMap = useMemo(() => {
    const map: Record<string, number> = {};
    let index = 0;
    for (const segment of rawSegments) {
      const speaker = segment.speaker || 'Speaker 1';
      if (!(speaker in map)) {
        map[speaker] = index % SPEAKER_COLORS.length;
        index += 1;
      }
    }
    return map;
  }, [rawSegments]);

  const filteredSegments = useMemo(() => {
    if (!filterQuery.trim()) return rawSegments;
    const query = filterQuery.toLowerCase();
    return rawSegments.filter((segment) => (segment.text || '').toLowerCase().includes(query));
  }, [rawSegments, filterQuery]);

  if (!meeting) {
    return <div className="p-6 text-center text-sm text-slate-500">{t.unavailable}</div>;
  }

  const highlightText = (text: string, query: string): ReactNode => {
    if (!query.trim() || !text) return text;
    const escaped = query.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
    const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
    return parts.map((part, index) =>
      part.toLowerCase() === query.toLowerCase() ? (
        <mark key={index} className="rounded bg-amber-200 px-0.5 text-slate-900">
          {part}
        </mark>
      ) : (
        part
      ),
    );
  };

  const copyAll = async (): Promise<void> => {
    const text = meeting.transcribed_text || rawSegments.map((segment) => segment.text).join('\n');
    if (navigator.clipboard && text) {
      try {
        await navigator.clipboard.writeText(text);
        toast.success(t.copiedAll);
      } catch {
        toast.error(t.askFailed);
      }
    }
  };

  const exportTxt = (): void => {
    const text =
      rawSegments.length > 0
        ? rawSegments
            .map((segment) => `[${fmtDuration(segment.start)} - ${fmtDuration(segment.end)}] ${segment.text}`)
            .join('\n\n')
        : meeting.transcribed_text || '';
    downloadTextFile(text, `${meeting.title || 'transcript'}.txt`);
    toast.success(t.exportedTxt);
  };

  const exportJson = (): void => {
    const data = {
      title: meeting.title,
      created_at: meeting.created_at,
      language: meeting.language,
      duration_seconds: meeting.duration_seconds,
      transcribed_text: meeting.transcribed_text,
      segments: rawSegments,
      summary: meeting.summary,
      key_points: meeting.key_points,
      decisions: meeting.decisions,
      action_items: meeting.action_items,
      topics: meeting.topics,
      sentiment: meeting.sentiment,
      next_meeting_agenda: meeting.next_meeting_agenda,
      meeting_minute: meeting.meeting_minute,
    };
    downloadTextFile(
      JSON.stringify(data, null, 2),
      `${meeting.title || 'transcript'}.json`,
      'application/json;charset=utf-8',
    );
    toast.success(t.exportedJson);
  };

  const handleRenameSpeaker = async (oldSpeaker: string): Promise<void> => {
    const trimmed = newSpeakerName.trim();
    setEditingSpeaker(null);
    if (!trimmed || trimmed === oldSpeaker) return;
    try {
      await renameSpeaker.mutateAsync({ id: meeting.id, oldSpeaker, newSpeaker: trimmed });
      toast.success(formatMessage(t.renamedSpeaker, { name: trimmed }));
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  };

  const startRename = (speaker: string): void => {
    setEditingSpeaker(speaker);
    setNewSpeakerName(speaker);
  };

  const hasTranscript = Boolean(meeting.transcribed_text) || rawSegments.length > 0;

  return (
    <div className="flex flex-col gap-3">
      <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/60 p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <Input
            placeholder={t.searchInMeeting}
            value={filterQuery}
            onChange={(event) => setFilterQuery(event.target.value)}
            className="h-9 rounded-full pl-8 pr-14"
          />
          {filterQuery && (
            <button
              type="button"
              onClick={() => setFilterQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded px-2 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-slate-100"
            >
              {t.clear}
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-lg bg-slate-200/70 p-0.5">
            <button
              type="button"
              className={cn(
                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                effectiveViewMode === 'segments'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-800',
              )}
              onClick={() => rawSegments.length > 0 && setViewMode('segments')}
              disabled={rawSegments.length === 0}
            >
              {t.timestamps}
            </button>
            <button
              type="button"
              className={cn(
                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                effectiveViewMode === 'text'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-800',
              )}
              onClick={() => setViewMode('text')}
            >
              {t.textOnly}
            </button>
          </div>

          <Button variant="outline" size="sm" onClick={() => void copyAll()} className="h-7 text-xs">
            <Copy className="h-3.5 w-3.5" />
            {t.copyAll}
          </Button>
          <Button variant="outline" size="sm" onClick={exportTxt} className="h-7 text-xs">
            <Download className="h-3.5 w-3.5" />
            {t.exportTxt}
          </Button>
          <Button variant="outline" size="sm" onClick={exportJson} className="h-7 text-xs">
            <FileJson className="h-3.5 w-3.5" />
            {t.exportJson}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
        <span className="inline-flex items-center gap-1">
          <FileText className="h-3.5 w-3.5 text-slate-400" />
          {t.segmentsCount}: <strong className="text-slate-700">{filteredSegments.length}</strong> /{' '}
          {rawSegments.length}
        </span>
        {meeting.language && (
          <span>
            {t.language}: <strong className="text-slate-700">{meeting.language.toUpperCase()}</strong>
          </span>
        )}
        {meeting.duration_seconds ? (
          <span className="inline-flex items-center gap-1">
            <Clock className="h-3.5 w-3.5 text-slate-400" />
            {t.duration}: <strong className="text-slate-700">{fmtDuration(meeting.duration_seconds)}</strong>
          </span>
        ) : null}
      </div>

      {effectiveViewMode === 'segments' && rawSegments.length > 0 ? (
        <div className="space-y-2.5">
          {filteredSegments.length > 0 ? (
            filteredSegments.map((segment, index) => {
              const speaker = segment.speaker || 'Speaker 1';
              const matchesFilter =
                Boolean(filterQuery) &&
                (segment.text || '').toLowerCase().includes(filterQuery.toLowerCase());
              const colorIndex = speakerColorMap[speaker] ?? 0;
              const colorClass = SPEAKER_COLORS[colorIndex] ?? DEFAULT_SPEAKER_COLOR;
              return (
                <div
                  key={index}
                  className={cn(
                    'rounded-xl border bg-white p-3 transition-colors',
                    matchesFilter
                      ? 'border-amber-300 bg-amber-50/40 ring-1 ring-amber-200'
                      : 'border-slate-200/80',
                  )}
                >
                  <div className="flex items-start gap-3">
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-1 rounded-md bg-slate-900 px-2 py-1 font-mono text-[11px] font-medium text-white transition-colors hover:bg-blue-600"
                      onClick={() => seek?.(segment.start)}
                      title={t.tapToSeek}
                    >
                      {fmtDuration(segment.start)}
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {editingSpeaker === speaker ? (
                          <input
                            autoFocus
                            value={newSpeakerName}
                            onChange={(event) => setNewSpeakerName(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') void handleRenameSpeaker(speaker);
                              if (event.key === 'Escape') setEditingSpeaker(null);
                            }}
                            className="h-6 rounded-md border border-blue-300 bg-white px-2 text-xs text-slate-800 outline-none ring-2 ring-blue-500/20"
                            aria-label={t.renameSpeaker}
                          />
                        ) : (
                          <>
                            <button
                              type="button"
                              className={cn(
                                'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold',
                                colorClass,
                              )}
                              onClick={() => startRename(speaker)}
                              title={t.renameSpeaker}
                            >
                              {speaker}
                            </button>
                            <button
                              type="button"
                              onClick={() => startRename(speaker)}
                              className="rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
                              title={t.renameSpeaker}
                              aria-label={`${t.renameSpeaker}: ${speaker}`}
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          </>
                        )}
                      </div>
                      <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-slate-700">
                        {highlightText(segment.text, filterQuery)}
                      </p>
                    </div>
                  </div>
                </div>
              );
            })
          ) : (
            <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-sm text-slate-500">
              {t.noSegmentsFound}
            </div>
          )}
        </div>
      ) : (
        <div className="whitespace-pre-wrap rounded-xl border border-slate-200/80 bg-white p-4 text-sm leading-relaxed text-slate-700">
          {meeting.transcribed_text
            ? highlightText(meeting.transcribed_text, filterQuery)
            : rawSegments.map((segment) => segment.text).join('\n\n')}
        </div>
      )}

      {!hasTranscript && (
        <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-sm text-slate-500">
          {t.noTranscriptData}
        </div>
      )}
    </div>
  );
}
