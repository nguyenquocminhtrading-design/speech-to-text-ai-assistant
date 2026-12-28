'use client';

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { isActiveStatus } from '@/lib/utils';
import type {
  AskResponse,
  FolderEntry,
  HealthResponse,
  LiveSessionPayload,
  LiveSessionResponse,
  Meeting,
  MeetingUpdatePayload,
  TaskFilter,
  TaskItem,
  UploadAudioPayload,
  UsageResponse,
  WebSpeechFinalizePayload,
} from '@/types/meeting';

export const PAGE_SIZE = 50;

export const meetingKeys = {
  all: ['meetings'] as const,
  lists: ['meetings', 'list'] as const,
  list: (search: string) => ['meetings', 'list', search] as const,
  detail: (id: number) => ['meetings', 'detail', id] as const,
  shared: ['meetings', 'shared'] as const,
  foldersRoot: ['meetings', 'folder'] as const,
  folder: (folder: string) => ['meetings', 'folder', folder] as const,
};

export const taskKeys = {
  all: ['tasks'] as const,
  list: (status: TaskFilter | 'all', meetingId: number | null) =>
    ['tasks', status, meetingId] as const,
};

export const usageKeys = {
  all: ['usage'] as const,
};

export const healthKeys = {
  all: ['health'] as const,
};

export const folderKeys = {
  all: ['folders'] as const,
};

export const fetchMeeting = (id: number): Promise<Meeting> =>
  apiFetch<Meeting>(`/api/transcriptions/${id}`);

function invalidateMeetingLists(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: meetingKeys.lists });
  void queryClient.invalidateQueries({ queryKey: meetingKeys.shared });
  void queryClient.invalidateQueries({ queryKey: meetingKeys.foldersRoot });
}

export function useMeetings(search: string) {
  return useInfiniteQuery({
    queryKey: meetingKeys.list(search),
    queryFn: ({ pageParam }) =>
      apiFetch<Meeting[]>(
        `/api/transcriptions?limit=${PAGE_SIZE}&offset=${pageParam}&search=${encodeURIComponent(search)}`,
      ),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      if (lastPage.length < PAGE_SIZE) return undefined;
      return allPages.reduce((total, page) => total + page.length, 0);
    },
    staleTime: 5_000,
    retry: 1,
  });
}

export function useMeeting(id: number | null) {
  return useQuery({
    queryKey: meetingKeys.detail(id ?? -1),
    queryFn: () => {
      if (id == null) throw new Error('Meeting id is required');
      return fetchMeeting(id);
    },
    enabled: id != null,
    refetchInterval: (query) => (isActiveStatus(query.state.data?.status) ? 1500 : false),
    retry: 1,
  });
}

export function useUsage() {
  return useQuery({
    queryKey: usageKeys.all,
    queryFn: () => apiFetch<UsageResponse>('/api/usage'),
    staleTime: 30_000,
    retry: 1,
  });
}

export function useHealth() {
  return useQuery({
    queryKey: healthKeys.all,
    queryFn: () => apiFetch<HealthResponse>('/health'),
    staleTime: 10_000,
    retry: 1,
  });
}

export function useFolders() {
  return useQuery({
    queryKey: folderKeys.all,
    queryFn: () => apiFetch<FolderEntry[]>('/api/folders'),
    staleTime: 10_000,
    retry: 1,
  });
}

export function useSharedMeetings() {
  return useQuery({
    queryKey: meetingKeys.shared,
    queryFn: () => apiFetch<Meeting[]>('/api/transcriptions?shared=true&limit=100'),
    staleTime: 10_000,
    retry: 1,
  });
}

export function useFolderMeetings(folder: string | null) {
  return useQuery({
    queryKey: meetingKeys.folder(folder ?? ''),
    queryFn: () => {
      if (!folder) throw new Error('Folder is required');
      return apiFetch<Meeting[]>(`/api/transcriptions?folder=${encodeURIComponent(folder)}`);
    },
    enabled: folder != null && folder !== '',
    staleTime: 10_000,
    retry: 1,
  });
}

export function useTasks(
  status: TaskFilter | 'all',
  meetingId: number | null = null,
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: taskKeys.list(status, meetingId),
    queryFn: () => {
      const params = new URLSearchParams({ status });
      if (meetingId != null) params.set('meeting_id', String(meetingId));
      return apiFetch<TaskItem[]>(`/api/tasks?${params.toString()}`);
    },
    enabled: options?.enabled ?? true,
    staleTime: 5_000,
    retry: 1,
  });
}

export function useUpdateMeeting() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, updates }: { id: number; updates: MeetingUpdatePayload }) =>
      apiFetch<Meeting>(`/api/transcriptions/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(meetingKeys.detail(updated.id), updated);
      invalidateMeetingLists(queryClient);
    },
  });
}

export function useDeleteMeeting() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<null>(`/api/transcriptions/${id}`, { method: 'DELETE' }),
    onSuccess: (_data, id) => {
      queryClient.removeQueries({ queryKey: meetingKeys.detail(id) });
      invalidateMeetingLists(queryClient);
      void queryClient.invalidateQueries({ queryKey: taskKeys.all });
      void queryClient.invalidateQueries({ queryKey: usageKeys.all });
      void queryClient.invalidateQueries({ queryKey: folderKeys.all });
    },
  });
}

export function useRetryInsights() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<Meeting>(`/api/transcriptions/${id}/retry-insights`, { method: 'POST' }),
    onSuccess: (updated) => {
      queryClient.setQueryData(meetingKeys.detail(updated.id), updated);
      invalidateMeetingLists(queryClient);
    },
  });
}

export function useRetryTranscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<Meeting>(`/api/transcriptions/${id}/retry-transcription`, { method: 'POST' }),
    onSuccess: (updated) => {
      queryClient.setQueryData(meetingKeys.detail(updated.id), updated);
      invalidateMeetingLists(queryClient);
    },
  });
}

export function useRenameSpeaker() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      oldSpeaker,
      newSpeaker,
    }: {
      id: number;
      oldSpeaker: string;
      newSpeaker: string;
    }) =>
      apiFetch<Meeting>(`/api/transcriptions/${id}/rename-speaker`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ old_speaker: oldSpeaker, new_speaker: newSpeaker }),
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(meetingKeys.detail(updated.id), updated);
      invalidateMeetingLists(queryClient);
    },
  });
}

export function useAskMeeting() {
  return useMutation({
    mutationFn: ({ id, question }: { id: number; question: string }) =>
      apiFetch<AskResponse>(`/api/transcriptions/${id}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question }),
      }),
  });
}

export function useCreateUpload() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: UploadAudioPayload) => {
      const body = new FormData();
      body.append('file', payload.blob, payload.filename || 'recording.webm');
      body.append('language', payload.language);
      body.append('template', payload.template);
      if (payload.durationSeconds) body.append('duration_seconds', String(payload.durationSeconds));
      if (payload.participants?.trim()) body.append('participants', payload.participants.trim());
      return apiFetch<Meeting>('/api/transcriptions', { method: 'POST', body });
    },
    onSuccess: (created) => {
      queryClient.setQueryData(meetingKeys.detail(created.id), created);
      invalidateMeetingLists(queryClient);
      void queryClient.invalidateQueries({ queryKey: usageKeys.all });
    },
  });
}

export function useWebSpeechFinalize() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: WebSpeechFinalizePayload) =>
      apiFetch<Meeting>('/api/web-speech-finalize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    onSuccess: (created) => {
      queryClient.setQueryData(meetingKeys.detail(created.id), created);
      invalidateMeetingLists(queryClient);
      void queryClient.invalidateQueries({ queryKey: usageKeys.all });
    },
  });
}

export function useCreateLiveSession() {
  return useMutation({
    mutationFn: (payload: LiveSessionPayload) =>
      apiFetch<LiveSessionResponse>('/api/live-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
  });
}

export function useAddTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ task, meetingId }: { task: string; meetingId?: number | null }) =>
      apiFetch<TaskItem>('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task, meeting_id: meetingId ?? null }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.all });
    },
  });
}

export function useToggleTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (task: TaskItem) =>
      apiFetch<TaskItem>(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: task.status === 'done' ? 'open' : 'done' }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.all });
      void queryClient.invalidateQueries({ queryKey: usageKeys.all });
    },
  });
}
