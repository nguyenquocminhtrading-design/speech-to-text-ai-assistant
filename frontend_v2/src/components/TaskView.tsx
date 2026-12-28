'use client';

import { useState } from 'react';
import { CheckCircle2, ListChecks, Loader2, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useAddTask, useTasks, useToggleTask } from '@/lib/queries';
import { toErrorMessage } from '@/lib/utils';
import type { Translation } from '@/lib/i18n';
import type { TaskFilter, TaskItem } from '@/types/meeting';

interface TaskViewProps {
  t: Translation;
}

export default function TaskView({ t }: TaskViewProps) {
  const [filter, setFilter] = useState<TaskFilter>('open');
  const [newTask, setNewTask] = useState('');
  const tasksQuery = useTasks(filter);
  const addTask = useAddTask();
  const toggleTask = useToggleTask();
  const tasks = tasksQuery.data ?? [];

  const handleAdd = async (): Promise<void> => {
    const text = newTask.trim();
    if (!text || addTask.isPending) return;
    try {
      await addTask.mutateAsync({ task: text });
      setNewTask('');
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  };

  const handleToggle = (task: TaskItem): void => {
    void toggleTask.mutateAsync(task).catch((error: unknown) => {
      toast.error(toErrorMessage(error));
    });
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-200/70 bg-white/80 px-6 py-5 backdrop-blur lg:px-8">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t.tasks}</h1>
          <p className="mt-0.5 text-xs text-slate-400">
            {tasks.length} {t.taskTab.toLowerCase()}
          </p>
        </div>
        <div className="inline-flex rounded-xl bg-slate-100 p-1">
          <button
            type="button"
            onClick={() => setFilter('open')}
            className={
              filter === 'open'
                ? 'rounded-lg bg-white px-3.5 py-1.5 text-sm font-semibold text-slate-900 shadow-sm'
                : 'rounded-lg px-3.5 py-1.5 text-sm font-medium text-slate-500 hover:text-slate-800'
            }
          >
            {t.open}
          </button>
          <button
            type="button"
            onClick={() => setFilter('done')}
            className={
              filter === 'done'
                ? 'rounded-lg bg-white px-3.5 py-1.5 text-sm font-semibold text-slate-900 shadow-sm'
                : 'rounded-lg px-3.5 py-1.5 text-sm font-medium text-slate-500 hover:text-slate-800'
            }
          >
            {t.done}
          </button>
        </div>
      </header>

      <section className="flex-1 overflow-y-auto px-6 py-6 lg:px-8">
        <div className="mx-auto max-w-3xl space-y-4">
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void handleAdd();
            }}
          >
            <Input
              value={newTask}
              onChange={(event) => setNewTask(event.target.value)}
              placeholder={t.taskPlaceholder}
              className="h-10 rounded-xl"
              aria-label={t.taskPlaceholder}
            />
            <Button type="submit" disabled={!newTask.trim() || addTask.isPending} className="h-10 rounded-xl">
              {addTask.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              {t.add}
            </Button>
          </form>

          {tasksQuery.isLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 4 }, (_, index) => (
                <Skeleton key={index} className="h-14 w-full rounded-xl" />
              ))}
            </div>
          ) : tasksQuery.isError ? (
            <EmptyState
              icon={<ListChecks className="h-5 w-5" />}
              title={toErrorMessage(tasksQuery.error)}
              action={
                <Button variant="outline" size="sm" onClick={() => void tasksQuery.refetch()}>
                  {t.refresh}
                </Button>
              }
            />
          ) : tasks.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 className="h-5 w-5" />}
              title={filter === 'open' ? t.taskEmptyOpen : t.taskEmptyDone}
            />
          ) : (
            <div className="space-y-2">
              {tasks.map((task) => {
                const isDone = task.status === 'done';
                return (
                  <label
                    key={task.id}
                    className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200/80 bg-white px-4 py-3 shadow-card transition-colors hover:border-blue-200"
                  >
                    <input
                      type="checkbox"
                      checked={isDone}
                      onChange={() => handleToggle(task)}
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
                          {task.owner && <Badge variant="info">{task.owner}</Badge>}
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
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
