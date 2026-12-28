'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, X } from 'lucide-react';
import { toast } from 'sonner';
import FoldersView from '@/components/FoldersView';
import LiveCaptions from '@/components/LiveCaptions';
import MeetingDetail from '@/components/MeetingDetail';
import MeetingList from '@/components/MeetingList';
import NewRecordingModal from '@/components/NewRecordingModal';
import SettingsView from '@/components/SettingsView';
import SharedView from '@/components/SharedView';
import Sidebar from '@/components/Sidebar';
import TaskView from '@/components/TaskView';
import TemplatesView from '@/components/TemplatesView';
import VoiceKeyboardView from '@/components/VoiceKeyboardView';
import { RecordDock } from '@/components/recording/RecordDock';
import { useRecorder } from '@/hooks/use-recorder';
import { fmtDuration } from '@/lib/api';
import { getT } from '@/lib/i18n';
import {
  folderKeys,
  meetingKeys,
  usageKeys,
  useMeeting,
  useMeetings,
  useWebSpeechFinalize,
} from '@/lib/queries';
import {
  DRAFT_STORAGE_KEY,
  TEMPLATE_STORAGE_KEY,
  useAppStore,
  type DraftMeeting,
} from '@/store/useAppStore';
import { isActiveStatus, isRecord, toErrorMessage } from '@/lib/utils';
import type { Language, Meeting, NavView, Segment, TemplateId } from '@/types/meeting';
import { Button } from '@/components/ui/button';

function asTemplateId(value: unknown): TemplateId | null {
  return value === 'standard' || value === 'minutes' || value === 'actions' || value === 'brief'
    ? value
    : null;
}

function asLanguage(value: unknown): Language {
  return value === 'vi' || value === 'en' || value === 'auto' ? value : 'auto';
}

function parseDraft(raw: string): DraftMeeting | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.text !== 'string' || parsed.text.trim().length <= 10) {
    return null;
  }
  const segments: Segment[] = [];
  if (Array.isArray(parsed.segments)) {
    for (const item of parsed.segments) {
      if (
        isRecord(item) &&
        typeof item.start === 'number' &&
        typeof item.end === 'number' &&
        typeof item.text === 'string'
      ) {
        segments.push({
          start: item.start,
          end: item.end,
          text: item.text,
          speaker: typeof item.speaker === 'string' ? item.speaker : null,
        });
      }
    }
  }
  return {
    text: parsed.text,
    segments,
    duration_seconds: typeof parsed.duration_seconds === 'number' ? parsed.duration_seconds : 0,
    language: asLanguage(parsed.language),
    template: asTemplateId(parsed.template) ?? 'standard',
    participants: typeof parsed.participants === 'string' ? parsed.participants : '',
    saved_at: typeof parsed.saved_at === 'string' ? parsed.saved_at : undefined,
  };
}

export default function Home() {
  const {
    uiLang,
    navView,
    view,
    selectedMeetingId,
    search,
    showNew,
    processing,
    recording,
    recordingTime,
    showCaptions,
    captionsUnavailable,
    wsStatus,
    finalLines,
    interimText,
    participants,
    template,
    draftMeeting,
    errorMessage,
    toggleUiLang,
    setNavView,
    setView,
    selectMeeting,
    clearSelectedMeeting,
    setSearch,
    setShowNew,
    setProcessing,
    setParticipants,
    setTemplate,
    setShowCaptions,
    setDraftMeeting,
    setErrorMessage,
    hydratePreferences,
  } = useAppStore();

  const t = getT(uiLang);
  const queryClient = useQueryClient();
  const recorder = useRecorder();
  const restoreMutation = useWebSpeechFinalize();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lcpBodyRef = useRef<HTMLDivElement | null>(null);
  const [debouncedSearch, setDebouncedSearch] = useState(search);

  const meetingsQuery = useMeetings(debouncedSearch);
  const meetingQuery = useMeeting(selectedMeetingId);
  const meeting = meetingQuery.data ?? null;

  const meetings = useMemo(
    () => meetingsQuery.data?.pages.flat() ?? [],
    [meetingsQuery.data],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let storedTemplate: TemplateId | null = null;
    let storedDraft: DraftMeeting | null = null;
    try {
      const savedTemplate = window.localStorage.getItem(TEMPLATE_STORAGE_KEY);
      storedTemplate = asTemplateId(savedTemplate);
      const rawDraft = window.localStorage.getItem(DRAFT_STORAGE_KEY);
      if (rawDraft) storedDraft = parseDraft(rawDraft);
    } catch {
      // localStorage unavailable
    }
    hydratePreferences(storedTemplate, storedDraft);
  }, [hydratePreferences]);

  useEffect(() => {
    if (lcpBodyRef.current) lcpBodyRef.current.scrollTop = lcpBodyRef.current.scrollHeight;
  }, [finalLines, interimText]);

  const meetingStatus = meetingQuery.data?.status;
  const meetingIdForEffect = meetingQuery.data?.id;
  useEffect(() => {
    if (meetingIdForEffect == null || !meetingStatus || isActiveStatus(meetingStatus)) return;
    useAppStore.getState().setProcessing(false);
    void queryClient.invalidateQueries({ queryKey: meetingKeys.lists });
    void queryClient.invalidateQueries({ queryKey: meetingKeys.shared });
    void queryClient.invalidateQueries({ queryKey: meetingKeys.foldersRoot });
    void queryClient.invalidateQueries({ queryKey: ['tasks'] });
    void queryClient.invalidateQueries({ queryKey: usageKeys.all });
  }, [meetingIdForEffect, meetingStatus, queryClient]);

  const openMeeting = (item: Meeting): void => {
    queryClient.setQueryData(meetingKeys.detail(item.id), item);
    selectMeeting(item.id);
  };

  const handleRefresh = (): void => {
    void meetingsQuery.refetch();
    void queryClient.invalidateQueries({ queryKey: usageKeys.all });
  };

  const handleLoadMore = (): void => {
    if (meetingsQuery.hasNextPage && !meetingsQuery.isFetchingNextPage) {
      void meetingsQuery.fetchNextPage();
    }
  };

  const handleNavigate = (target: NavView): void => {
    setNavView(target);
    setErrorMessage('');
    if (target === 'meetings') setView('list');
    if (target === 'folders') {
      void queryClient.invalidateQueries({ queryKey: folderKeys.all });
      void queryClient.invalidateQueries({ queryKey: meetingKeys.foldersRoot });
    }
    if (target === 'shared') {
      void queryClient.invalidateQueries({ queryKey: meetingKeys.shared });
    }
  };

  const handleDeleted = (): void => {
    clearSelectedMeeting();
    void queryClient.invalidateQueries({ queryKey: meetingKeys.lists });
  };

  const handleVoiceNoteSaved = (data: Meeting): void => {
    queryClient.setQueryData(meetingKeys.detail(data.id), data);
    setNavView('meetings');
    selectMeeting(data.id);
    toast.success(t.keyboardSaved);
  };

  const handleUpload = (file: File, filename: string): void => {
    void recorder.uploadBlob(file, filename);
  };

  const restoreDraft = async (): Promise<void> => {
    if (!draftMeeting) return;
    setProcessing(true);
    setErrorMessage('');
    try {
      const data = await restoreMutation.mutateAsync({
        text: draftMeeting.text,
        language: draftMeeting.language ?? 'auto',
        duration_seconds: draftMeeting.duration_seconds ?? 0,
        title: 'Restored Recording',
        participants: draftMeeting.participants ?? '',
        template: draftMeeting.template ?? template,
        segments: draftMeeting.segments ?? [],
      });
      try {
        window.localStorage.removeItem(DRAFT_STORAGE_KEY);
      } catch {
        // ignore storage errors
      }
      setDraftMeeting(null);
      queryClient.setQueryData(meetingKeys.detail(data.id), data);
      selectMeeting(data.id);
    } catch (error) {
      const message = toErrorMessage(error);
      setErrorMessage(message);
      toast.error(message);
    } finally {
      setProcessing(false);
    }
  };

  const dismissDraft = (): void => {
    try {
      window.localStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    setDraftMeeting(null);
  };

  const seek = (seconds: number): void => {
    const el = audioRef.current;
    if (el) {
      el.currentTime = seconds;
      void el.play().catch(() => {});
    }
  };

  const handleCopyCaptions = (): void => {
    const text = finalLines.join(' ');
    if (!text || !navigator.clipboard) return;
    navigator.clipboard
      .writeText(text)
      .then(() => toast.success(t.copiedAll))
      .catch(() => {});
  };

  const stopRecording = (): void => {
    void recorder.stopRecording();
  };

  const startRecording = (): void => {
    void recorder.startRecording();
  };

  const draftWordCount = draftMeeting
    ? draftMeeting.text.split(/\s+/).filter(Boolean).length
    : 0;

  return (
    <div className="flex h-screen w-full overflow-hidden bg-slate-50 text-slate-900">
      <Sidebar
        t={t}
        uiLang={uiLang}
        onToggleLang={toggleUiLang}
        navView={navView}
        onNavigate={handleNavigate}
      />

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {(draftMeeting || errorMessage) && (
          <div className="shrink-0 space-y-2 px-6 pt-4 lg:px-8">
            {draftMeeting && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                <span className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <span>
                    <strong className="font-semibold">
                      {t.draftFoundTitle} ({draftWordCount} {t.words}):
                    </strong>{' '}
                    {t.draftFoundHint}
                  </span>
                </span>
                <span className="flex items-center gap-2">
                  <Button size="sm" onClick={() => void restoreDraft()} disabled={processing}>
                    {processing ? t.processing : t.restoreSave}
                  </Button>
                  <Button size="sm" variant="outline" onClick={dismissDraft} disabled={processing}>
                    {t.dismiss}
                  </Button>
                </span>
              </div>
            )}
            {errorMessage && (
              <div className="flex items-start justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
                <span className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{errorMessage}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setErrorMessage('')}
                  className="rounded p-1 text-rose-500 transition-colors hover:bg-rose-100"
                  aria-label={t.close}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-hidden">
          {navView === 'meetings' && view === 'list' && (
            <MeetingList
              t={t}
              uiLang={uiLang}
              meetings={meetings}
              loading={meetingsQuery.isLoading}
              fetching={meetingsQuery.isFetching}
              errorMessage={meetingsQuery.isError ? toErrorMessage(meetingsQuery.error) : null}
              search={search}
              onSearchChange={setSearch}
              onNew={() => setShowNew(true)}
              onOpen={openMeeting}
              onRefresh={handleRefresh}
              onLoadMore={handleLoadMore}
              hasMore={Boolean(meetingsQuery.hasNextPage)}
              loadingMore={meetingsQuery.isFetchingNextPage}
              processing={processing}
            />
          )}

          {navView === 'meetings' && view === 'detail' && (
            <MeetingDetail
              key={selectedMeetingId ?? 'none'}
              t={t}
              meeting={meeting}
              loading={selectedMeetingId != null && meetingQuery.isLoading}
              loadError={meetingQuery.isError ? toErrorMessage(meetingQuery.error) : null}
              recording={recording}
              audioRef={audioRef}
              seek={seek}
              onBack={() => setView('list')}
              onNew={() => setShowNew(true)}
              onStop={stopRecording}
              onDeleted={handleDeleted}
            />
          )}

          {navView === 'tasks' && <TaskView t={t} />}

          {navView === 'folders' && <FoldersView t={t} uiLang={uiLang} onOpen={openMeeting} />}

          {navView === 'shared' && <SharedView t={t} uiLang={uiLang} onOpen={openMeeting} />}

          {navView === 'templates' && <TemplatesView t={t} />}

          {navView === 'keyboard' && (
            <VoiceKeyboardView t={t} formLang="auto" onSaved={handleVoiceNoteSaved} />
          )}

          {navView === 'settings' && <SettingsView t={t} />}
        </div>
      </main>

      {recording && (
        <RecordDock
          t={t}
          recordingTime={recordingTime}
          wsStatus={wsStatus}
          captionsAvailable={!captionsUnavailable}
          showCaptions={showCaptions}
          captionsUnavailable={captionsUnavailable}
          onToggleCaptions={() => setShowCaptions(!showCaptions)}
          onStop={stopRecording}
        />
      )}

      {showCaptions && (
        <LiveCaptions
          t={t}
          finalLines={finalLines}
          interimText={interimText}
          recordingTime={recordingTime}
          recording={recording}
          onCopy={handleCopyCaptions}
          onStop={stopRecording}
          bodyRef={lcpBodyRef}
        />
      )}

      {showNew && (
        <NewRecordingModal
          t={t}
          participants={participants}
          onParticipantsChange={setParticipants}
          template={template}
          onTemplateChange={setTemplate}
          error={errorMessage}
          recording={recording}
          recordingTime={recordingTime}
          onStart={startRecording}
          onStop={stopRecording}
          onUpload={handleUpload}
          onClose={() => {
            setShowNew(false);
            setErrorMessage('');
          }}
          processing={processing}
          fmtTime={fmtDuration}
        />
      )}
    </div>
  );
}
