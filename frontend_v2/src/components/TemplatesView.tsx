'use client';

import { CheckCircle2, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useAppStore } from '@/store/useAppStore';
import { cn } from '@/lib/utils';
import type { Translation } from '@/lib/i18n';
import type { TemplateId } from '@/types/meeting';

interface TemplatesViewProps {
  t: Translation;
}

export default function TemplatesView({ t }: TemplatesViewProps) {
  const selected = useAppStore((state) => state.template);
  const saved = useAppStore((state) => state.templateSaved);
  const setTemplate = useAppStore((state) => state.setTemplate);

  const templates: Array<{ id: TemplateId; name: string; description: string }> = [
    { id: 'standard', name: t.templateStandard, description: t.templateStandardDesc },
    { id: 'minutes', name: t.templateMinutes, description: t.templateMinutesDesc },
    { id: 'actions', name: t.templateActions, description: t.templateActionsDesc },
    { id: 'brief', name: t.templateBrief, description: t.templateBriefDesc },
  ];

  const handleSelect = (id: TemplateId): void => {
    setTemplate(id);
    toast.success(t.templateSaved);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 border-b border-slate-200/70 bg-white/80 px-6 py-5 backdrop-blur lg:px-8">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t.templatesTitle}</h1>
      </header>
      <section className="flex-1 overflow-y-auto px-6 py-6 lg:px-8">
        <div className="mx-auto max-w-5xl space-y-4">
          <p className="text-sm text-slate-500">{t.templateLabel}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {templates.map((template) => {
              const isActive = selected === template.id;
              return (
                <button
                  key={template.id}
                  type="button"
                  onClick={() => handleSelect(template.id)}
                  aria-pressed={isActive}
                  className={cn(
                    'rounded-2xl border bg-white p-4 text-left shadow-card transition-all hover:-translate-y-0.5 hover:shadow-md',
                    isActive
                      ? 'border-blue-500 ring-2 ring-blue-500/20'
                      : 'border-slate-200/80 hover:border-blue-200',
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                      <span
                        className={cn(
                          'flex h-7 w-7 items-center justify-center rounded-lg',
                          isActive ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-500',
                        )}
                      >
                        <Sparkles className="h-4 w-4" />
                      </span>
                      {template.name}
                    </span>
                    {isActive && <CheckCircle2 className="h-4 w-4 shrink-0 text-blue-600" />}
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-slate-500">
                    {template.description}
                  </p>
                </button>
              );
            })}
          </div>
          {saved && (
            <Card className="border-emerald-200 bg-emerald-50/60">
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2 text-sm text-emerald-800">
                  <CheckCircle2 className="h-4 w-4" />
                  {t.templateSaved}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <CardDescription className="text-xs text-emerald-700">
                  {templates.find((item) => item.id === selected)?.name ?? ''}
                </CardDescription>
              </CardContent>
            </Card>
          )}
        </div>
      </section>
    </div>
  );
}
