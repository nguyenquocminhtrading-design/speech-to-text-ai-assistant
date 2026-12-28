'use client';

import { FileAudio } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { MeetingCard } from '@/components/MeetingList';
import type { Translation } from '@/lib/i18n';
import type { Meeting, UiLang } from '@/types/meeting';

interface MeetingCardsProps {
  t: Translation;
  uiLang: UiLang;
  meetings: Meeting[];
  onOpen: (meeting: Meeting) => void;
  emptyText: string;
}

export default function MeetingCards({ t, uiLang, meetings, onOpen, emptyText }: MeetingCardsProps) {
  if (!meetings.length) {
    return <EmptyState icon={<FileAudio className="h-5 w-5" />} title={emptyText} />;
  }
  return (
    <div className="grid gap-3 xl:grid-cols-2">
      {meetings.map((item) => (
        <MeetingCard key={item.id} t={t} uiLang={uiLang} meeting={item} onOpen={onOpen} />
      ))}
    </div>
  );
}
