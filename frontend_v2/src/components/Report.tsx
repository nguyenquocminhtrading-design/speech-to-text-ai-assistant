'use client';

import { CheckCircle2, Circle, Lightbulb, ListChecks, Sparkles, Tag } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useTasks, useToggleTask } from '@/lib/queries';
import { toErrorMessage } from '@/lib/utils';
import type { Translation } from '@/lib/i18n';
import type { Meeting, TaskItem } from '@/types/meeting';

interface ReportProps {
  t: Translation;
  meeting: Meeting | null;
}

interface TopicSection {
  title: string;
  bullets: string[];
}

export default function Report({ t, meeting }: ReportProps) {
  const meetingId = meeting?.id ?? null;
  const tasksQuery = useTasks('all', meetingId, { enabled: meetingId != null });
  const toggleTask = useToggleTask();

  if (!meeting) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-200 p-8 text-center text-sm text-slate-500">
        {t.unavailable}
      </div>
    );
  }

  const summary = meeting.summary ?? '';
  const actionItems = meeting.action_items ?? [];
  const topics = meeting.topics ?? [];
  const keyPoints = meeting.key_points ?? [];
  const decisions = meeting.decisions ?? [];
  const discussionNotes = meeting.meeting_minute?.discussion_notes ?? [];
  const dbTasks = tasksQuery.data ?? [];

  const handleToggle = (task: TaskItem): void => {
    void toggleTask.mutateAsync(task).catch((error: unknown) => {
      toast.error(toErrorMessage(error));
    });
  };

  const topicSections: TopicSection[] = topics.map((topicName, idx) => {
    const lowerTopic = topicName.toLowerCase();
    const matchedNote = discussionNotes.find((note) => {
      if (!note.agenda_item) return false;
      const lowerAgenda = note.agenda_item.toLowerCase();
      return lowerAgenda.includes(lowerTopic) || lowerTopic.includes(lowerAgenda);
    });

    let bullets: string[] = [];
    if (matchedNote) {
      if (matchedNote.notes) bullets.push(matchedNote.notes);
      if (matchedNote.conclusion) bullets.push(matchedNote.conclusion);
    } else {
      const sliceStart = idx * 2;
      const slicedPoints = keyPoints.slice(sliceStart, sliceStart + 2);
      if (slicedPoints.length > 0) {
        bullets = slicedPoints;
      } else {
        const single = keyPoints[idx];
        if (single) bullets = [single];
      }
    }

    return {
      title: topicName,
      bullets:
        bullets.length > 0
          ? bullets
          : [
              meeting.language === 'en'
                ? 'Related discussion points were not captured in the report.'
                : 'Chưa có nội dung thảo luận chi tiết cho chủ đề này.',
            ],
    };
  });

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-50 text-amber-600">
                <Sparkles className="h-4 w-4" />
              </span>
              {t.overview}
            </CardTitle>
            <div className="flex flex-wrap items-center gap-1.5">
              {meeting.language && <Badge variant="outline">{meeting.language.toUpperCase()}</Badge>}
              {meeting.sentiment && <Badge variant="success">{meeting.sentiment}</Badge>}
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-700">
            {summary || t.unavailable}
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600">
              <ListChecks className="h-4 w-4" />
            </span>
            {t.actionItems}
            {(dbTasks.length > 0 || actionItems.length > 0) && (
              <Badge variant="secondary">{dbTasks.length || actionItems.length}</Badge>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {dbTasks.length > 0 ? (
            <ul className="space-y-2">
              {dbTasks.map((task) => {
                const isDone = task.status === 'done';
                return (
                  <li
                    key={task.id}
                    className="flex items-start gap-3 rounded-xl border border-slate-200/80 bg-slate-50/50 px-3 py-2.5"
                  >
                    <input
                      type="checkbox"
                      checked={isDone}
                      disabled={toggleTask.isPending}
                      onChange={() => handleToggle(task)}
                      aria-label={task.task}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
                    />
                    <div className="min-w-0 flex-1">
                      <p
                        className={
                          isDone
                            ? 'text-sm text-slate-400 line-through'
                            : 'text-sm text-slate-800'
                        }
                      >
                        {task.task}
                      </p>
                      <div className="mt-1 flex flex-wrap gap-1.5">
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
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : actionItems.length > 0 ? (
            <ul className="space-y-2.5">
              {actionItems.map((act, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2.5 rounded-xl border border-slate-200/80 bg-slate-50/50 px-3 py-2.5 text-sm text-slate-700"
                >
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
                  <span>
                    {act.owner && <strong className="font-semibold text-slate-900">{act.owner}: </strong>}
                    {act.task || String(act)}
                    {act.deliverable && (
                      <span className="text-slate-500">
                        {' '}
                        (<em>Deliverable:</em> {act.deliverable})
                      </span>
                    )}
                    {act.due_date && (
                      <span className="ml-1 text-amber-700">
                        [{t.due}: {act.due_date}]
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-slate-400">{t.unavailable}</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-violet-50 text-violet-600">
              <Tag className="h-4 w-4" />
            </span>
            {t.topicsTitle}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {topicSections.length > 0 ? (
            <div className="space-y-4">
              {topicSections.map((section, idx) => (
                <div key={idx} className="rounded-xl border border-slate-200/80 p-3.5">
                  <h3 className="mb-2 text-sm font-semibold text-slate-900">{section.title}</h3>
                  <ul className="space-y-1.5">
                    {section.bullets.map((bullet, bulletIdx) => (
                      <li key={bulletIdx} className="flex items-start gap-2 text-sm text-slate-600">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-violet-400" />
                        <span>{bullet}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ) : keyPoints.length > 0 ? (
            <div>
              <h3 className="mb-2 text-sm font-semibold text-slate-900">{t.points}</h3>
              <ul className="space-y-1.5">
                {keyPoints.map((point, idx) => (
                  <li key={idx} className="flex items-start gap-2 text-sm text-slate-600">
                    <Circle className="mt-1 h-2.5 w-2.5 shrink-0 fill-violet-300 text-violet-300" />
                    <span>{point}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-sm text-slate-400">{t.unavailable}</p>
          )}
        </CardContent>
      </Card>

      {decisions.length > 0 && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-sky-50 text-sky-600">
                <Lightbulb className="h-4 w-4" />
              </span>
              {t.decisions}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1.5">
              {decisions.map((decision, idx) => (
                <li key={idx} className="flex items-start gap-2 text-sm text-slate-700">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-sky-500" />
                  <span>{decision}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
