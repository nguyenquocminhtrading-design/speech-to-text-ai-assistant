'use client';

import { useState, type ReactNode } from 'react';
import { CheckCircle2, Lightbulb, Scale, Sparkles, Target } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { Translation } from '@/lib/i18n';
import type { Meeting } from '@/types/meeting';

interface MindMapViewProps {
  t: Translation;
  meeting: Meeting | null;
}

interface BranchProps {
  id: string;
  title: string;
  count?: number;
  tone: 'amber' | 'emerald' | 'violet' | 'sky';
  icon: ReactNode;
  collapsed: boolean;
  onToggle: (id: string) => void;
  children: ReactNode;
}

const TONE_CLASSES: Record<BranchProps['tone'], { dot: string; icon: string }> = {
  amber: { dot: 'bg-amber-400', icon: 'bg-amber-50 text-amber-600' },
  emerald: { dot: 'bg-emerald-400', icon: 'bg-emerald-50 text-emerald-600' },
  violet: { dot: 'bg-violet-400', icon: 'bg-violet-50 text-violet-600' },
  sky: { dot: 'bg-sky-400', icon: 'bg-sky-50 text-sky-600' },
};

function Branch({ id, title, count, tone, icon, collapsed, onToggle, children }: BranchProps) {
  return (
    <div className="rounded-2xl border border-slate-200/80 bg-white p-3 shadow-card">
      <button
        type="button"
        onClick={() => onToggle(id)}
        aria-expanded={!collapsed}
        className="flex w-full items-center gap-2.5 rounded-lg px-1 py-0.5 text-left"
      >
        <span className={cn('flex h-7 w-7 items-center justify-center rounded-lg', TONE_CLASSES[tone].icon)}>
          {icon}
        </span>
        <span className={cn('h-2 w-2 shrink-0 rounded-full', TONE_CLASSES[tone].dot)} />
        <span className="flex-1 text-sm font-semibold text-slate-900">
          {title}
          {typeof count === 'number' && (
            <span className="ml-1.5 text-xs font-medium text-slate-400">({count})</span>
          )}
        </span>
        <span className="text-lg leading-none text-slate-400">{collapsed ? '+' : '−'}</span>
      </button>
      {!collapsed && <div className="mt-2.5 space-y-2 border-l-2 border-slate-100 pl-3">{children}</div>}
    </div>
  );
}

export default function MindMapView({ t, meeting }: MindMapViewProps) {
  const [collapsedBranches, setCollapsedBranches] = useState<Record<string, boolean>>({});

  if (!meeting) {
    return <div className="p-8 text-center text-sm text-slate-500">{t.unavailable}</div>;
  }

  const toggleBranch = (key: string): void => {
    setCollapsedBranches((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const title = meeting.title || 'Meeting';
  const summary = meeting.summary || '';
  const actionItems = meeting.action_items ?? [];
  const decisions = meeting.decisions ?? [];
  const topics = meeting.topics ?? [];

  return (
    <div className="mx-auto max-w-4xl space-y-3">
      <div className="rounded-2xl bg-gradient-to-r from-blue-600 via-indigo-600 to-violet-600 p-5 text-white shadow-lg">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/15">
            <Target className="h-5 w-5" />
          </span>
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wider text-white/70">
              {t.mindMap}
            </p>
            <h2 className="text-base font-semibold">{title}</h2>
          </div>
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {summary && (
          <Branch
            id="overview"
            title={t.overview}
            tone="amber"
            icon={<Sparkles className="h-4 w-4" />}
            collapsed={Boolean(collapsedBranches.overview)}
            onToggle={toggleBranch}
          >
            <p className="rounded-lg bg-slate-50 p-2.5 text-sm leading-relaxed text-slate-600">
              {summary}
            </p>
          </Branch>
        )}

        {actionItems.length > 0 && (
          <Branch
            id="actions"
            title={t.actionItems}
            count={actionItems.length}
            tone="emerald"
            icon={<CheckCircle2 className="h-4 w-4" />}
            collapsed={Boolean(collapsedBranches.actions)}
            onToggle={toggleBranch}
          >
            {actionItems.map((act, index) => (
              <div key={index} className="rounded-lg bg-slate-50 p-2.5 text-sm text-slate-700">
                {act.owner && <strong className="font-semibold text-slate-900">{act.owner}: </strong>}
                <span>{act.task || String(act)}</span>
                {act.deliverable && (
                  <div className="mt-1 text-xs text-slate-500">📦 {act.deliverable}</div>
                )}
              </div>
            ))}
          </Branch>
        )}

        {topics.length > 0 && (
          <Branch
            id="topics"
            title={t.topicsTitle}
            count={topics.length}
            tone="violet"
            icon={<Lightbulb className="h-4 w-4" />}
            collapsed={Boolean(collapsedBranches.topics)}
            onToggle={toggleBranch}
          >
            <div className="flex flex-wrap gap-1.5">
              {topics.map((topic, index) => (
                <span
                  key={index}
                  className="rounded-full border border-violet-200 bg-violet-50 px-2.5 py-1 text-xs font-medium text-violet-700"
                >
                  #{topic}
                </span>
              ))}
            </div>
          </Branch>
        )}

        {decisions.length > 0 && (
          <Branch
            id="decisions"
            title={t.decisions}
            count={decisions.length}
            tone="sky"
            icon={<Scale className="h-4 w-4" />}
            collapsed={Boolean(collapsedBranches.decisions)}
            onToggle={toggleBranch}
          >
            {decisions.map((decision, index) => (
              <div key={index} className="rounded-lg bg-slate-50 p-2.5 text-sm text-slate-700">
                • {decision}
              </div>
            ))}
          </Branch>
        )}
      </div>

      {!summary && actionItems.length === 0 && topics.length === 0 && decisions.length === 0 && (
        <div className="rounded-2xl border border-dashed border-slate-200 p-8 text-center text-sm text-slate-500">
          {t.unavailable}
        </div>
      )}
    </div>
  );
}
