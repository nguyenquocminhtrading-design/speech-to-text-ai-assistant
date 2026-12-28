'use client';

import { useMemo } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  Clock,
  FileAudio,
  Folder,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Share2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { StatusBadge } from '@/components/recording/StatusBadge';
import { SkeletonList } from '@/components/recording/SkeletonList';
import { fmtDuration } from '@/lib/api';
import type { Translation } from '@/lib/i18n';
import type { Meeting, UiLang } from '@/types/meeting';

interface MeetingListProps {
  t: Translation;
  uiLang: UiLang;
  meetings: Meeting[];
  loading: boolean;
  fetching: boolean;
  errorMessage: string | null;
  search: string;
  onSearchChange: (value: string) => void;
  onNew: () => void;
  onOpen: (meeting: Meeting) => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  processing: boolean;
}

export function MeetingCard({
  t,
  uiLang,
  meeting,
  onOpen,
}: {
  t: Translation;
  uiLang: UiLang;
  meeting: Meeting;
  onOpen: (meeting: Meeting) => void;
}) {
  const title = meeting.title || meeting.filename || t.untitled;
  const preview = (meeting.summary || meeting.transcribed_text || t.noPreview).slice(0, 200);
  const timeLabel = meeting.created_at
    ? new Date(meeting.created_at).toLocaleTimeString(uiLang === 'vi' ? 'vi-VN' : 'en-US', {
        hour: '2-digit',
        minute: '2-digit',
      })
    : '';
  return (
    <button
      type="button"
      onClick={() => onOpen(meeting)}
      className="group w-full rounded-2xl border border-slate-200/80 bg-white p-4 text-left shadow-card transition-all hover:-translate-y-0.5 hover:border-blue-200 hover:shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
            <FileAudio className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-slate-900">{title}</h3>
            <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500">{preview}</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1.5">
          <StatusBadge status={meeting.status} stage={meeting.pipeline_stage} t={t} showStage />
          {timeLabel && <time className="text-[11px] text-slate-400">{timeLabel}</time>}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-1.5 pl-12">
        {meeting.duration_seconds ? (
          <Badge variant="secondary">
            <Clock className="h-3 w-3" />
            {fmtDuration(meeting.duration_seconds)}
          </Badge>
        ) : null}
        {meeting.language ? <Badge variant="outline">{meeting.language.toUpperCase()}</Badge> : null}
        {meeting.provider_used ? (
          <Badge variant="outline">
            {meeting.provider_used}
            {meeting.device_used ? ` · ${meeting.device_used}` : ''}
          </Badge>
        ) : null}
        {meeting.folder ? (
          <Badge variant="info">
            <Folder className="h-3 w-3" />
            {meeting.folder}
          </Badge>
        ) : null}
        {meeting.is_shared ? (
          <Badge variant="violet">
            <Share2 className="h-3 w-3" />
            {t.shared}
          </Badge>
        ) : null}
      </div>
    </button>
  );
}

export default function MeetingList({
  t,
  uiLang,
  meetings,
  loading,
  fetching,
  errorMessage,
  search,
  onSearchChange,
  onNew,
  onOpen,
  onRefresh,
  onLoadMore,
  hasMore,
  loadingMore,
  processing,
}: MeetingListProps) {
  const locale = uiLang === 'vi' ? 'vi-VN' : 'en-US';

  const groups = useMemo(() => {
    const map = new Map<string, Meeting[]>();
    for (const item of meetings) {
      const key = item.created_at
        ? new Date(item.created_at).toLocaleDateString(locale, {
            month: 'long',
            day: 'numeric',
            year: 'numeric',
          })
        : '?';
      const existing = map.get(key);
      if (existing) existing.push(item);
      else map.set(key, [item]);
    }
    return Array.from(map.entries()).map(([label, items]) => ({ label, items }));
  }, [meetings, locale]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 border-b border-slate-200/70 bg-white/80 px-6 py-4 backdrop-blur lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t.meetings}</h1>
            <p className="mt-0.5 text-xs text-slate-400">
              {meetings.length} {t.meetingCountLabel}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input
                value={search}
                onChange={(event) => onSearchChange(event.target.value)}
                placeholder={t.search}
                aria-label={t.search}
                className="h-10 w-56 rounded-xl pl-9 pr-8 lg:w-72"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => onSearchChange('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
                  aria-label={t.clear}
                >
                  <span aria-hidden="true" className="block text-sm leading-none">
                    ×
                  </span>
                </button>
              )}
            </div>
            <Button onClick={onNew} className="h-10 rounded-xl px-4">
              <Plus className="h-4 w-4" />
              {t.newNote}
            </Button>
          </div>
        </div>
      </header>

      <section className="flex-1 overflow-y-auto px-6 py-6 lg:px-8">
        <div className="mb-6 flex items-center gap-3 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-4 py-3 text-xs text-slate-500">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-slate-400 ring-1 ring-slate-200">
            <CalendarClock className="h-4 w-4" />
          </span>
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              {t.coming}
            </p>
            <p className="mt-0.5 text-slate-600">{t.upcomingEmpty}</p>
          </div>
        </div>

        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            {t.past}
          </h2>
          <Button
            variant="ghost"
            size="sm"
            onClick={onRefresh}
            disabled={fetching || processing}
            className="h-8 rounded-lg text-slate-500"
          >
            <RefreshCw className={fetching ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} />
            {t.refresh}
          </Button>
        </div>

        {loading ? (
          <SkeletonList />
        ) : errorMessage && meetings.length === 0 ? (
          <EmptyState
            icon={<AlertTriangle className="h-5 w-5 text-rose-500" />}
            title={errorMessage}
            action={
              <Button variant="outline" size="sm" onClick={onRefresh}>
                <RefreshCw className="h-3.5 w-3.5" />
                {t.refresh}
              </Button>
            }
          />
        ) : groups.length === 0 ? (
          <EmptyState
            icon={<FileAudio className="h-5 w-5" />}
            title={search.trim() ? t.noSearchResults : t.noMeetings}
            description={search.trim() ? undefined : t.upcomingEmpty}
            action={
              !search.trim() ? (
                <Button size="sm" onClick={onNew}>
                  <Plus className="h-4 w-4" />
                  {t.newNote}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="space-y-7">
            {groups.map((group) => (
              <div key={group.label}>
                <h3 className="mb-2.5 text-xs font-semibold text-slate-500">{group.label}</h3>
                <div className="grid gap-3 xl:grid-cols-2">
                  {group.items.map((item) => (
                    <MeetingCard
                      key={item.id}
                      t={t}
                      uiLang={uiLang}
                      meeting={item}
                      onOpen={onOpen}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}

        {hasMore && (
          <div className="mt-6 flex justify-center">
            <Button variant="outline" onClick={onLoadMore} disabled={loadingMore}>
              {loadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
              {t.loadMore}
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
