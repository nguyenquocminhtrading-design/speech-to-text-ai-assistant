'use client';

import { useState, type RefObject } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CalendarDays,
  Check,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  FileText,
  Folder,
  ListChecks,
  Loader2,
  Network,
  Pencil,
  RefreshCw,
  ScrollText,
  Share2,
  Square,
  StickyNote,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import FloatingDockPlayer from './FloatingDockPlayer';
import MeetingMinute from './MeetingMinute';
import MindMapView from './MindMapView';
import Report from './Report';
import TranscriptDrawer from './TranscriptDrawer';
import { StatusBadge, isPipelineStage, stageLabel } from '@/components/recording/StatusBadge';
import { apiUrl, fmtDuration } from '@/lib/api';
import { formatMessage, type Translation } from '@/lib/i18n';
import {
  useAskMeeting,
  useDeleteMeeting,
  useRetryInsights,
  useRetryTranscription,
  useTasks,
  useToggleTask,
  useUpdateMeeting,
} from '@/lib/queries';
import { useAppStore } from '@/store/useAppStore';
import { cn, isActiveStatus, toErrorMessage } from '@/lib/utils';
import type { DetailTab, Meeting, TaskItem } from '@/types/meeting';

interface MeetingDetailProps {
  t: Translation;
  meeting: Meeting | null;
  loading: boolean;
  loadError: string | null;
  recording: boolean;
  audioRef: RefObject<HTMLAudioElement | null>;
  seek: (seconds: number) => void;
  onBack: () => void;
  onNew: () => void;
  onStop: () => void;
  onDeleted: () => void;
}

function isDetailTab(value: string): value is DetailTab {
  return value === 'notes' || value === 'tasks' || value === 'mindmap' || value === 'minute';
}

const STAGE_STEP_LABELS = ['stageQueued', 'stageTranscribing', 'stageAnalyzing', 'stageCompleted'] as const;

function stageStep(meeting: Meeting): number {
  const stage = meeting.pipeline_stage;
  if (meeting.status === 'uploaded' || stage === 'queued' || stage === 'recording') return 0;
  if (stage === 'transcribing' || stage === 'diarizing') return 1;
  if (stage === 'analyzing') return 2;
  if (stage === 'completed' || meeting.status === 'completed') return 3;
  return 0;
}

export default function MeetingDetail({
  t,
  meeting,
  loading,
  loadError,
  recording,
  audioRef,
  seek,
  onBack,
  onNew,
  onStop,
  onDeleted,
}: MeetingDetailProps) {
  const activeTab = useAppStore((state) => state.activeTab);
  const setActiveTab = useAppStore((state) => state.setActiveTab);
  const uiLang = useAppStore((state) => state.uiLang);
  const locale = uiLang === 'vi' ? 'vi-VN' : 'en-US';

  const [retrying, setRetrying] = useState(false);
  const [retryingTranscription, setRetryingTranscription] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [folderEditing, setFolderEditing] = useState(false);
  const [folderDraft, setFolderDraft] = useState('');
  const [isTranscriptOpen, setIsTranscriptOpen] = useState(false);
  const [answer, setAnswer] = useState('');
  const [askError, setAskError] = useState('');

  const meetingId = meeting?.id ?? null;
  const tasksQuery = useTasks('all', meetingId, { enabled: meetingId != null });
  const updateMeeting = useUpdateMeeting();
  const deleteMeeting = useDeleteMeeting();
  const retryInsightsMutation = useRetryInsights();
  const retryTranscriptionMutation = useRetryTranscription();
  const askMutation = useAskMeeting();
  const toggleTask = useToggleTask();

  if (!meeting) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <header className="shrink-0 border-b border-slate-200/70 bg-white/85 px-6 py-4 lg:px-8">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-blue-700"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t.back}
          </button>
        </header>
        <div className="flex-1 overflow-y-auto px-6 py-6 lg:px-8">
          <div className="mx-auto max-w-5xl">
            {loading ? (
              <div className="space-y-4">
                <Skeleton className="h-9 w-2/3" />
                <div className="flex gap-2">
                  <Skeleton className="h-6 w-24 rounded-full" />
                  <Skeleton className="h-6 w-24 rounded-full" />
                  <Skeleton className="h-6 w-24 rounded-full" />
                </div>
                <Skeleton className="h-36 w-full rounded-2xl" />
                <Skeleton className="h-64 w-full rounded-2xl" />
              </div>
            ) : (
              <EmptyState
                icon={<AlertTriangle className="h-5 w-5 text-amber-500" />}
                title={loadError || t.unavailable}
                action={
                  <Button variant="outline" size="sm" onClick={onBack}>
                    <ArrowLeft className="h-3.5 w-3.5" />
                    {t.back}
                  </Button>
                }
              />
            )}
          </div>
        </div>
      </div>
    );
  }

  const folder = meeting.folder || '';
  const actionItems = meeting.action_items ?? [];
  const dbTasks = tasksQuery.data ?? [];
  const isActive = isActiveStatus(meeting.status);
  const hasTranscript =
    Boolean(meeting.transcribed_text) || (meeting.segments?.length ?? 0) > 0;
  const showInsightsError = Boolean(meeting.error_message && meeting.transcribed_text);
  const audioUrl = meeting.audio_url ? apiUrl(meeting.audio_url) : null;
  const step = stageStep(meeting);
  const progressPercent = [12, 45, 80, 100][step] ?? 12;
  const stageText =
    meeting.pipeline_stage && isPipelineStage(meeting.pipeline_stage)
      ? stageLabel(t, meeting.pipeline_stage)
      : meeting.pipeline_stage ?? '';

  const startRename = (): void => {
    setTitleDraft(meeting.title || '');
    setRenaming(true);
  };

  const commitRename = async (): Promise<void> => {
    setRenaming(false);
    const next = titleDraft.trim();
    if (!next || next === meeting.title) return;
    try {
      await updateMeeting.mutateAsync({ id: meeting.id, updates: { title: next } });
      toast.success(formatMessage(t.titleRenamed, { name: next }));
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  };

  const startFolderEdit = (): void => {
    setFolderDraft(folder);
    setFolderEditing(true);
  };

  const commitFolder = async (): Promise<void> => {
    setFolderEditing(false);
    const next = folderDraft.trim();
    if (next === folder) return;
    try {
      await updateMeeting.mutateAsync({ id: meeting.id, updates: { folder: next || null } });
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (deleteMeeting.isPending) return;
    if (!window.confirm(t.deleteConfirm)) return;
    try {
      await deleteMeeting.mutateAsync(meeting.id);
      toast.success(t.deleted);
      onDeleted();
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  };

  const toggleShare = async (): Promise<void> => {
    const nextShared = !meeting.is_shared;
    try {
      await updateMeeting.mutateAsync({ id: meeting.id, updates: { is_shared: nextShared } });
      if (nextShared) {
        const link = `${window.location.origin}/?meeting=${meeting.id}`;
        if (navigator.clipboard) {
          navigator.clipboard.writeText(link).catch(() => {});
        }
        toast.success(t.sharedOn);
      } else {
        toast.success(t.sharedOff);
      }
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  };

  const retryInsights = async (): Promise<void> => {
    setRetrying(true);
    try {
      await retryInsightsMutation.mutateAsync(meeting.id);
      toast.success(t.retryStarted);
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      setRetrying(false);
    }
  };

  const retryTranscription = async (): Promise<void> => {
    setRetryingTranscription(true);
    try {
      await retryTranscriptionMutation.mutateAsync(meeting.id);
      toast.success(t.retryStarted);
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      setRetryingTranscription(false);
    }
  };

  const askAI = async (questionOverride: string): Promise<void> => {
    const trimmed = questionOverride.trim();
    if (!trimmed || askMutation.isPending) return;
    if (!meeting.transcribed_text) {
      setAskError(t.noTranscriptForAsk);
      toast.error(t.noTranscriptForAsk);
      return;
    }
    setAskError('');
    setAnswer('');
    try {
      const data = await askMutation.mutateAsync({ id: meeting.id, question: trimmed });
      setAnswer(data.answer);
    } catch (error) {
      const message = toErrorMessage(error, t.askFailed);
      setAskError(message);
      toast.error(message);
    }
  };

  const handleToggleTask = (task: TaskItem): void => {
    void toggleTask.mutateAsync(task).catch((error: unknown) => {
      toast.error(toErrorMessage(error));
    });
  };

  const taskCount = dbTasks.length || actionItems.length;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 border-b border-slate-200/70 bg-white/85 px-6 py-4 backdrop-blur lg:px-8">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={onBack}
              className="mb-1.5 inline-flex items-center gap-1 text-xs font-medium text-slate-500 transition-colors hover:text-blue-700"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {t.back}
            </button>

            {renaming ? (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  autoFocus
                  value={titleDraft}
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void commitRename();
                    if (event.key === 'Escape') setRenaming(false);
                  }}
                  className="h-9 min-w-[220px] flex-1 rounded-lg border border-blue-300 bg-white px-3 text-lg font-semibold text-slate-900 outline-none ring-2 ring-blue-500/20"
                  aria-label={t.renameTitle}
                />
                <Button size="sm" onClick={() => void commitRename()}>
                  {t.save}
                </Button>
                <Button size="sm" variant="outline" onClick={() => setRenaming(false)}>
                  {t.cancel}
                </Button>
              </div>
            ) : (
              <button
                type="button"
                onClick={startRename}
                title={t.renameTitle}
                className="group flex max-w-full items-center gap-2 text-left"
              >
                <h1 className="truncate text-xl font-bold tracking-tight text-slate-900">
                  {meeting.title || t.untitled}
                </h1>
                <Pencil className="h-3.5 w-3.5 shrink-0 text-slate-300 transition-colors group-hover:text-slate-500" />
              </button>
            )}

            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
              <StatusBadge status={meeting.status} stage={meeting.pipeline_stage} t={t} showStage />
              {meeting.created_at && (
                <span className="inline-flex items-center gap-1">
                  <CalendarDays className="h-3.5 w-3.5 text-slate-400" />
                  {new Date(meeting.created_at).toLocaleString(locale)}
                </span>
              )}
              {meeting.duration_seconds ? (
                <Badge variant="secondary">
                  <Clock className="h-3 w-3" />
                  {fmtDuration(meeting.duration_seconds)}
                </Badge>
              ) : null}
              {meeting.language && <Badge variant="outline">{meeting.language.toUpperCase()}</Badge>}
              {meeting.provider_used && (
                <Badge variant="outline">
                  <Cpu className="h-3 w-3" />
                  {meeting.provider_used}
                  {meeting.device_used ? ` / ${meeting.device_used}` : ''}
                </Badge>
              )}
              {folderEditing ? (
                <span className="inline-flex items-center gap-1.5">
                  <input
                    autoFocus
                    value={folderDraft}
                    placeholder={t.folderPlaceholder}
                    onChange={(event) => setFolderDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') void commitFolder();
                      if (event.key === 'Escape') setFolderEditing(false);
                    }}
                    className="h-6 rounded-md border border-blue-300 bg-white px-2 text-xs text-slate-800 outline-none ring-2 ring-blue-500/20"
                    aria-label={t.folderLabel}
                  />
                  <button
                    type="button"
                    className="text-xs font-semibold text-blue-600 hover:underline"
                    onClick={() => void commitFolder()}
                  >
                    {t.save}
                  </button>
                  <button
                    type="button"
                    className="text-xs text-slate-500 hover:underline"
                    onClick={() => setFolderEditing(false)}
                  >
                    {t.cancel}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={startFolderEdit}
                  title={t.editFolder}
                  className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 transition-colors hover:border-blue-300 hover:text-blue-700"
                >
                  <Folder className="h-3 w-3" />
                  {folder || `+ ${t.folderLabel}`}
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {recording && (
              <Button variant="danger" size="sm" onClick={onStop} className="rounded-full">
                <Square className="h-3 w-3 fill-current" />
                {t.stopRec}
              </Button>
            )}
            <Button variant="outline" size="sm" asChild>
              <a href={apiUrl(`/api/transcriptions/${meeting.id}/export`)} download>
                <Download className="h-3.5 w-3.5" />
                {t.exportZip}
              </a>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void toggleShare()}
              className={cn(
                meeting.is_shared && 'border-violet-200 bg-violet-50 text-violet-700 hover:bg-violet-100',
              )}
            >
              <Share2 className="h-3.5 w-3.5" />
              {meeting.is_shared ? t.sharedOff : t.share}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleDelete()}
              disabled={deleteMeeting.isPending}
              className="text-rose-600 hover:bg-rose-50 hover:text-rose-700"
            >
              {deleteMeeting.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              {t.delete}
            </Button>
          </div>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-6 pb-28 pt-5 lg:px-8">
        <div className="mx-auto max-w-5xl space-y-4">
          {isActive && (
            <Card className="border-blue-200 bg-blue-50/50">
              <CardContent className="space-y-3 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="flex items-center gap-2 text-sm font-semibold text-blue-800">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t.processing}
                    {stageText ? ` · ${stageText}` : ''}
                  </p>
                  <div className="flex items-center gap-2">
                    {hasTranscript && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setIsTranscriptOpen(true)}
                        className="h-7 border-blue-200 bg-white text-xs text-blue-700"
                      >
                        <FileText className="h-3.5 w-3.5" />
                        {t.transcriptBtn}
                      </Button>
                    )}
                    <span className="text-xs font-semibold text-blue-700">{progressPercent}%</span>
                  </div>
                </div>
                <Progress
                  value={progressPercent}
                  className="bg-blue-100"
                  indicatorClassName="bg-blue-600"
                />
                <div className="flex flex-wrap gap-1.5">
                  {STAGE_STEP_LABELS.map((labelKey, index) => (
                    <span
                      key={labelKey}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                        index < step
                          ? 'bg-emerald-100 text-emerald-700'
                          : index === step
                            ? 'bg-blue-600 text-white'
                            : 'bg-white text-slate-400 ring-1 ring-slate-200',
                      )}
                    >
                      {index < step && <Check className="h-3 w-3" />}
                      {t[labelKey]}
                    </span>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {meeting.status === 'failed' && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
              <span className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{meeting.error_message || t.insightsFailed}</span>
              </span>
              {meeting.audio_url && (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => void retryTranscription()}
                  disabled={retryingTranscription}
                >
                  {retryingTranscription ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  {retryingTranscription ? t.processing : t.retryTranscription}
                </Button>
              )}
            </div>
          )}

          {showInsightsError && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              <span className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  {t.insightsFailed} {meeting.error_message}
                </span>
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void retryInsights()}
                disabled={retrying}
                className="border-amber-300 bg-white text-amber-800 hover:bg-amber-100"
              >
                {retrying ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {retrying ? t.processing : t.retryInsights}
              </Button>
            </div>
          )}

          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              if (isDetailTab(value)) setActiveTab(value);
            }}
          >
            <TabsList className="flex w-full flex-wrap justify-start sm:w-auto">
              <TabsTrigger value="notes">
                <StickyNote className="h-3.5 w-3.5" />
                {t.notes}
              </TabsTrigger>
              <TabsTrigger value="tasks">
                <ListChecks className="h-3.5 w-3.5" />
                {t.taskTab}
                {taskCount > 0 && (
                  <span className="ml-1 rounded-full bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-slate-600">
                    {taskCount}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="mindmap">
                <Network className="h-3.5 w-3.5" />
                {t.mindMap}
              </TabsTrigger>
              <TabsTrigger value="minute">
                <ScrollText className="h-3.5 w-3.5" />
                {t.minute}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="notes">
              <Report t={t} meeting={meeting} />
            </TabsContent>

            <TabsContent value="tasks">
              <section className="space-y-2.5">
                {tasksQuery.isLoading ? (
                  <div className="space-y-2">
                    <Skeleton className="h-14 w-full rounded-xl" />
                    <Skeleton className="h-14 w-full rounded-xl" />
                  </div>
                ) : dbTasks.length > 0 ? (
                  dbTasks.map((task) => {
                    const isDone = task.status === 'done';
                    return (
                      <label
                        key={task.id}
                        className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200/80 bg-white px-4 py-3 shadow-card"
                      >
                        <input
                          type="checkbox"
                          checked={isDone}
                          disabled={toggleTask.isPending}
                          onChange={() => handleToggleTask(task)}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
                        />
                        <span className="min-w-0 flex-1">
                          <span
                            className={
                              isDone
                                ? 'block text-sm text-slate-400 line-through'
                                : 'block text-sm text-slate-800'
                            }
                          >
                            {task.task}
                          </span>
                          {(task.owner || task.due_date) && (
                            <span className="mt-1.5 flex flex-wrap gap-1.5">
                              {task.owner && (
                                <Badge variant="info">
                                  {t.owner}: {task.owner}
                                </Badge>
                              )}
                              {task.due_date && (
                                <Badge variant="warning">
                                  {t.due}: {task.due_date}
                                </Badge>
                              )}
                            </span>
                          )}
                        </span>
                      </label>
                    );
                  })
                ) : actionItems.length > 0 ? (
                  actionItems.map((task, index) => (
                    <div
                      key={index}
                      className="flex items-start gap-3 rounded-xl border border-slate-200/80 bg-white px-4 py-3 text-sm text-slate-700 shadow-card"
                    >
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
                      <span>
                        {task.owner && <strong className="font-semibold">{task.owner}: </strong>}
                        {task.task || String(task)}
                      </span>
                    </div>
                  ))
                ) : (
                  <EmptyState icon={<ListChecks className="h-5 w-5" />} title={t.unavailable} />
                )}
              </section>
            </TabsContent>

            <TabsContent value="mindmap">
              <MindMapView t={t} meeting={meeting} />
            </TabsContent>

            <TabsContent value="minute">
              <MeetingMinute t={t} meeting={meeting} />
            </TabsContent>
          </Tabs>
        </div>
      </div>

      {isTranscriptOpen && (
        <TranscriptDrawer
          t={t}
          meeting={meeting}
          open={isTranscriptOpen}
          onOpenChange={setIsTranscriptOpen}
          seek={seek}
        />
      )}

      {!recording && (
        <FloatingDockPlayer
          t={t}
          audioRef={audioRef}
          audioUrl={audioUrl}
          duration={meeting.duration_seconds}
          onRecord={onNew}
          onToggleTranscript={() => setIsTranscriptOpen((open) => !open)}
          isTranscriptOpen={isTranscriptOpen}
          onAsk={(question) => void askAI(question)}
          asking={askMutation.isPending}
          answer={answer}
          askError={askError}
        />
      )}

      <audio ref={audioRef} src={audioUrl ?? undefined} preload="metadata" className="hidden" />
    </div>
  );
}
