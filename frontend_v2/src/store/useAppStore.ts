'use client';

import { create } from 'zustand';
import type { DetailTab, Language, NavView, Segment, TemplateId, UiLang } from '@/types/meeting';

export const DRAFT_STORAGE_KEY = 'stt_meeting_draft';
export const TEMPLATE_STORAGE_KEY = 'stt_template';

export interface DraftMeeting {
  text: string;
  segments?: Segment[];
  duration_seconds?: number;
  language?: Language;
  template?: TemplateId;
  participants?: string;
  saved_at?: string;
}

export type WsStatus = 'idle' | 'connecting' | 'ready' | 'offline';

interface AppState {
  // Preferences / navigation
  uiLang: UiLang;
  navView: NavView;
  view: 'list' | 'detail';
  activeTab: DetailTab;
  selectedMeetingId: number | null;
  search: string;

  // New recording modal / processing
  showNew: boolean;
  processing: boolean;
  participants: string;
  template: TemplateId;
  templateSaved: boolean;

  // Live recording UI state
  recording: boolean;
  recordingTime: number;
  showCaptions: boolean;
  captionsUnavailable: boolean;
  wsStatus: WsStatus;
  finalLines: string[];
  interimText: string;

  // Local recovery draft and global error banner
  draftMeeting: DraftMeeting | null;
  errorMessage: string;

  // Actions
  setUiLang: (lang: UiLang) => void;
  toggleUiLang: () => void;
  setNavView: (navView: NavView) => void;
  setView: (view: 'list' | 'detail') => void;
  setActiveTab: (tab: DetailTab) => void;
  selectMeeting: (id: number) => void;
  clearSelectedMeeting: () => void;
  setSearch: (search: string) => void;
  setShowNew: (show: boolean) => void;
  setProcessing: (processing: boolean) => void;
  setParticipants: (participants: string) => void;
  setTemplate: (template: TemplateId) => void;
  setTemplateSaved: (saved: boolean) => void;
  setRecording: (recording: boolean) => void;
  setRecordingTime: (seconds: number) => void;
  setShowCaptions: (show: boolean) => void;
  setCaptionsUnavailable: (unavailable: boolean) => void;
  setWsStatus: (status: WsStatus) => void;
  setFinalLines: (lines: string[]) => void;
  appendFinalLine: (line: string) => void;
  setInterimText: (text: string) => void;
  resetRecordingState: () => void;
  setDraftMeeting: (draft: DraftMeeting | null) => void;
  setErrorMessage: (message: string) => void;
  hydratePreferences: (template: TemplateId | null, draft: DraftMeeting | null) => void;
}

export const useAppStore = create<AppState>((set) => ({
  uiLang: 'vi',
  navView: 'meetings',
  view: 'list',
  activeTab: 'notes',
  selectedMeetingId: null,
  search: '',

  showNew: false,
  processing: false,
  participants: '',
  template: 'standard',
  templateSaved: false,

  recording: false,
  recordingTime: 0,
  showCaptions: false,
  captionsUnavailable: false,
  wsStatus: 'idle',
  finalLines: [],
  interimText: '',

  draftMeeting: null,
  errorMessage: '',

  setUiLang: (uiLang) => set({ uiLang }),
  toggleUiLang: () => set((state) => ({ uiLang: state.uiLang === 'vi' ? 'en' : 'vi' })),
  setNavView: (navView) => set({ navView }),
  setView: (view) => set({ view }),
  setActiveTab: (activeTab) => set({ activeTab }),
  selectMeeting: (id) =>
    set({ selectedMeetingId: id, view: 'detail', activeTab: 'notes', errorMessage: '' }),
  clearSelectedMeeting: () => set({ selectedMeetingId: null, view: 'list' }),
  setSearch: (search) => set({ search }),
  setShowNew: (showNew) => set({ showNew }),
  setProcessing: (processing) => set({ processing }),
  setParticipants: (participants) => set({ participants }),
  setTemplate: (template) => {
    set({ template, templateSaved: true });
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(TEMPLATE_STORAGE_KEY, template);
      } catch {
        // localStorage unavailable
      }
    }
  },
  setTemplateSaved: (templateSaved) => set({ templateSaved }),
  setRecording: (recording) => set({ recording }),
  setRecordingTime: (recordingTime) => set({ recordingTime }),
  setShowCaptions: (showCaptions) => set({ showCaptions }),
  setCaptionsUnavailable: (captionsUnavailable) => set({ captionsUnavailable }),
  setWsStatus: (wsStatus) => set({ wsStatus }),
  setFinalLines: (finalLines) => set({ finalLines }),
  appendFinalLine: (line) => set((state) => ({ finalLines: [...state.finalLines, line] })),
  setInterimText: (interimText) => set({ interimText }),
  resetRecordingState: () =>
    set({ finalLines: [], interimText: '', recordingTime: 0, wsStatus: 'idle' }),
  setDraftMeeting: (draftMeeting) => set({ draftMeeting }),
  setErrorMessage: (errorMessage) => set({ errorMessage }),
  hydratePreferences: (template, draft) =>
    set((state) => ({
      template: template ?? state.template,
      draftMeeting: draft,
    })),
}));
