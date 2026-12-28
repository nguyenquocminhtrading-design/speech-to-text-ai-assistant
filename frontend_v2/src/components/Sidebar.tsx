'use client';

import { useState, type ReactNode } from 'react';
import {
  AudioLines,
  Folder,
  Keyboard,
  Languages,
  ListChecks,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Sparkles,
  Users,
  Video,
} from 'lucide-react';
import { Progress } from '@/components/ui/progress';
import { useTasks, useUsage } from '@/lib/queries';
import type { Translation } from '@/lib/i18n';
import type { NavView, UiLang } from '@/types/meeting';
import { cn } from '@/lib/utils';

interface SidebarProps {
  t: Translation;
  uiLang: UiLang;
  onToggleLang: () => void;
  navView: NavView;
  onNavigate: (target: NavView) => void;
}

interface NavItem {
  id: NavView;
  label: string;
  icon: ReactNode;
  count?: number;
  special?: boolean;
}

export default function Sidebar({ t, uiLang, onToggleLang, navView, onNavigate }: SidebarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const usageQuery = useUsage();
  const openTasksQuery = useTasks('open');
  const openTaskCount = openTasksQuery.data?.length ?? 0;

  const items: NavItem[] = [
    { id: 'meetings', label: t.meetings, icon: <Video className="h-[18px] w-[18px]" /> },
    {
      id: 'tasks',
      label: t.tasks,
      icon: <ListChecks className="h-[18px] w-[18px]" />,
      count: openTaskCount,
    },
    { id: 'shared', label: t.shared, icon: <Users className="h-[18px] w-[18px]" /> },
    { id: 'folders', label: t.folders, icon: <Folder className="h-[18px] w-[18px]" /> },
    { id: 'templates', label: t.templates, icon: <Sparkles className="h-[18px] w-[18px]" /> },
    {
      id: 'keyboard',
      label: t.keyboard,
      icon: <Keyboard className="h-[18px] w-[18px]" />,
      special: true,
    },
    { id: 'settings', label: t.settings, icon: <Settings className="h-[18px] w-[18px]" /> },
  ];

  const minutesUsed = usageQuery.data?.minutes_used ?? 0;
  const minutesLimit = usageQuery.data?.minutes_limit ?? 300;
  const usagePercent = minutesLimit > 0 ? Math.min(100, Math.round((minutesUsed / minutesLimit) * 100)) : 0;

  return (
    <aside
      className={cn(
        'flex h-full shrink-0 flex-col border-r border-slate-200/80 bg-white/95 transition-[width] duration-200',
        collapsed ? 'w-[72px]' : 'w-[256px]',
      )}
    >
      <div className="flex items-center justify-between gap-2 px-4 pb-4 pt-5">
        <button
          type="button"
          onClick={() => onNavigate('meetings')}
          className={cn(
            'flex items-center gap-2.5 rounded-lg text-left',
            collapsed && 'mx-auto',
          )}
          aria-label="Laxis"
        >
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-sky-400 to-blue-700 text-white shadow-sm">
            <AudioLines className="h-5 w-5" />
          </span>
          {!collapsed && (
            <span className="flex flex-col leading-none">
              <span className="text-lg font-bold tracking-tight text-slate-900">Laxis</span>
              <span className="mt-1 text-[10px] font-medium uppercase tracking-wider text-slate-400">
                AI Meeting
              </span>
            </span>
          )}
        </button>
        {!collapsed && (
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
            title={t.collapseSidebar}
            aria-label={t.collapseSidebar}
            aria-expanded={!collapsed}
          >
            <PanelLeftClose className="h-[18px] w-[18px]" />
          </button>
        )}
      </div>

      {collapsed && (
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="mx-auto mb-3 rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
          title={t.expandSidebar}
          aria-label={t.expandSidebar}
          aria-expanded={!collapsed}
        >
          <PanelLeftOpen className="h-[18px] w-[18px]" />
        </button>
      )}

      <nav className="flex flex-1 flex-col gap-1 overflow-y-auto px-3" aria-label="Main navigation">
        {items.map((item) => {
          const isActive = navView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onNavigate(item.id)}
              aria-current={isActive ? 'page' : undefined}
              title={collapsed ? item.label : undefined}
              className={cn(
                'group flex min-h-[40px] w-full items-center gap-3 rounded-xl px-3 text-sm font-medium transition-colors',
                collapsed && 'justify-center px-0',
                item.special && !isActive && 'bg-gradient-to-r from-blue-50 to-violet-50 text-blue-700',
                isActive
                  ? 'bg-blue-600 text-white shadow-sm hover:bg-blue-600'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900',
              )}
            >
              <span
                className={cn(
                  'flex shrink-0 items-center justify-center',
                  isActive ? 'text-white' : item.special ? 'text-blue-600' : 'text-slate-400 group-hover:text-slate-600',
                )}
              >
                {item.icon}
              </span>
              {!collapsed && <span className="flex-1 truncate text-left">{item.label}</span>}
              {!collapsed && typeof item.count === 'number' && item.count > 0 && (
                <span
                  className={cn(
                    'rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none',
                    isActive ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600',
                  )}
                >
                  {item.count}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="space-y-3 border-t border-slate-100 p-3">
        {!collapsed && (
          <div className="rounded-xl bg-slate-50 p-3 ring-1 ring-slate-200/80">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                {t.basicPlan}
              </span>
              <span className="text-[11px] font-medium text-slate-400">{usagePercent}%</span>
            </div>
            {usageQuery.isError ? (
              <p className="text-xs text-slate-400">{t.usageUnavailable}</p>
            ) : (
              <>
                <Progress value={usagePercent} className="h-1.5" />
                <p className="mt-2 text-xs text-slate-600">
                  <span className="font-semibold text-slate-800">{minutesUsed}</span> / {minutesLimit}{' '}
                  {t.minutesUsed}
                </p>
              </>
            )}
          </div>
        )}

        <div
          className={cn(
            'flex items-center gap-2.5 rounded-xl px-1.5 py-1',
            collapsed && 'flex-col px-0',
          )}
        >
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-slate-900 text-xs font-semibold text-white">
            LM
          </span>
          {!collapsed && (
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold text-slate-800">
                {t.localUser}
              </span>
              <span className="block truncate text-[11px] text-slate-400">{t.localWorkspace}</span>
            </span>
          )}
          <button
            type="button"
            onClick={onToggleLang}
            className="flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 transition-colors hover:border-blue-300 hover:text-blue-700"
            title={t.switchLanguage}
            aria-label={t.switchLanguage}
          >
            <Languages className="h-3.5 w-3.5" />
            {uiLang.toUpperCase()}
          </button>
        </div>
      </div>
    </aside>
  );
}
