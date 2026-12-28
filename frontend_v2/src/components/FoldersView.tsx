'use client';

import { useState } from 'react';
import { Folder, FolderOpen } from 'lucide-react';
import MeetingCards from './MeetingCards';
import { EmptyState } from '@/components/ui/empty-state';
import { SkeletonList } from '@/components/recording/SkeletonList';
import { useFolderMeetings, useFolders } from '@/lib/queries';
import { cn, toErrorMessage } from '@/lib/utils';
import type { Translation } from '@/lib/i18n';
import type { Meeting, UiLang } from '@/types/meeting';

interface FoldersViewProps {
  t: Translation;
  uiLang: UiLang;
  onOpen: (meeting: Meeting) => void;
}

export default function FoldersView({ t, uiLang, onOpen }: FoldersViewProps) {
  const [activeFolder, setActiveFolder] = useState<string | null>(null);
  const foldersQuery = useFolders();
  const meetingsQuery = useFolderMeetings(activeFolder);
  const folders = foldersQuery.data ?? [];

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 border-b border-slate-200/70 bg-white/80 px-6 py-5 backdrop-blur lg:px-8">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t.foldersTitle}</h1>
      </header>
      <section className="flex-1 overflow-y-auto px-6 py-6 lg:px-8">
        <div className="mx-auto max-w-5xl space-y-5">
          {foldersQuery.isLoading ? (
            <SkeletonList count={2} />
          ) : foldersQuery.isError ? (
            <EmptyState
              icon={<Folder className="h-5 w-5" />}
              title={toErrorMessage(foldersQuery.error)}
            />
          ) : folders.length === 0 ? (
            <EmptyState
              icon={<FolderOpen className="h-5 w-5" />}
              title={t.noFolders}
            />
          ) : (
            <>
              <div className="flex flex-wrap gap-2">
                {folders.map((entry) => {
                  const isActive = activeFolder === entry.folder;
                  return (
                    <button
                      key={entry.folder}
                      type="button"
                      onClick={() => setActiveFolder(entry.folder)}
                      className={cn(
                        'inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm font-medium transition-colors',
                        isActive
                          ? 'border-blue-600 bg-blue-600 text-white shadow-sm'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:text-blue-700',
                      )}
                    >
                      <Folder className="h-3.5 w-3.5" />
                      {entry.folder}
                      <span
                        className={cn(
                          'rounded-full px-1.5 py-0.5 text-[10px] font-semibold',
                          isActive ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600',
                        )}
                      >
                        {entry.count}
                      </span>
                    </button>
                  );
                })}
              </div>

              {activeFolder && (
                <div className="space-y-3">
                  <h2 className="text-sm font-semibold text-slate-700">{activeFolder}</h2>
                  {meetingsQuery.isLoading ? (
                    <SkeletonList count={3} />
                  ) : (
                    <MeetingCards
                      t={t}
                      uiLang={uiLang}
                      meetings={meetingsQuery.data ?? []}
                      onOpen={onOpen}
                      emptyText={t.noMeetingsInFolder}
                    />
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  );
}
