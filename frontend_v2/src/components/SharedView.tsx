'use client';

import { Share2 } from 'lucide-react';
import MeetingCards from './MeetingCards';
import { EmptyState } from '@/components/ui/empty-state';
import { SkeletonList } from '@/components/recording/SkeletonList';
import { useSharedMeetings } from '@/lib/queries';
import { toErrorMessage } from '@/lib/utils';
import type { Translation } from '@/lib/i18n';
import type { Meeting, UiLang } from '@/types/meeting';

interface SharedViewProps {
  t: Translation;
  uiLang: UiLang;
  onOpen: (meeting: Meeting) => void;
}

export default function SharedView({ t, uiLang, onOpen }: SharedViewProps) {
  const meetingsQuery = useSharedMeetings();
  const meetings = meetingsQuery.data ?? [];

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 border-b border-slate-200/70 bg-white/80 px-6 py-5 backdrop-blur lg:px-8">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t.sharedTitle}</h1>
      </header>
      <section className="flex-1 overflow-y-auto px-6 py-6 lg:px-8">
        <div className="mx-auto max-w-5xl">
          {meetingsQuery.isLoading ? (
            <SkeletonList count={4} />
          ) : meetingsQuery.isError ? (
            <EmptyState
              icon={<Share2 className="h-5 w-5" />}
              title={toErrorMessage(meetingsQuery.error)}
            />
          ) : (
            <MeetingCards
              t={t}
              uiLang={uiLang}
              meetings={meetings}
              onOpen={onOpen}
              emptyText={t.noShared}
            />
          )}
        </div>
      </section>
    </div>
  );
}
