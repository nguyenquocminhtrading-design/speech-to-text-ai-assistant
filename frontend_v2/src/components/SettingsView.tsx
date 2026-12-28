'use client';

import { useEffect } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  FolderOpen,
  HardDrive,
  Info,
  RefreshCw,
  Server,
  ShieldCheck,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { useHealth } from '@/lib/queries';
import { toErrorMessage } from '@/lib/utils';
import type { Translation } from '@/lib/i18n';

interface SettingsViewProps {
  t: Translation;
}

function formatMb(mb: number | null | undefined): string {
  if (typeof mb !== 'number' || !Number.isFinite(mb)) return '—';
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function providerName(id: string, t: Translation): string {
  if (id === 'groq') return 'Groq';
  if (id === 'local_whisper') return t.healthLocalWhisper;
  if (id === 'local_zipformer') return t.healthLocalZipformer;
  return id;
}

export default function SettingsView({ t }: SettingsViewProps) {
  const healthQuery = useHealth();
  const { refetch } = healthQuery;
  const health = healthQuery.data;

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refetch();
    };
    const onFocus = () => {
      void refetch();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, [refetch]);

  const stt = health?.stt;
  const order = stt?.order ?? [];
  const groqConfigured = stt?.groq_configured ?? health?.stt_configured ?? false;
  const gpu = stt?.gpu;
  const whisper = stt?.local_whisper;
  const zipformer = stt?.local_zipformer;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-200/70 bg-white/80 px-6 py-5 backdrop-blur lg:px-8">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t.settings}</h1>
          <p className="mt-0.5 text-xs text-slate-400">{t.settingsSubtitle}</p>
        </div>
        <Button
          variant="outline"
          onClick={() => void refetch()}
          disabled={healthQuery.isFetching}
        >
          <RefreshCw className={healthQuery.isFetching ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
          {t.refresh}
        </Button>
      </header>

      <section className="flex-1 overflow-y-auto px-6 py-6 lg:px-8">
        <div className="mx-auto max-w-5xl space-y-4">
          {healthQuery.isLoading ? (
            <div className="grid gap-4 lg:grid-cols-2">
              <Skeleton className="h-44 w-full rounded-2xl" />
              <Skeleton className="h-44 w-full rounded-2xl" />
              <Skeleton className="h-44 w-full rounded-2xl" />
              <Skeleton className="h-44 w-full rounded-2xl" />
            </div>
          ) : healthQuery.isError && !health ? (
            <EmptyState
              icon={<AlertTriangle className="h-5 w-5 text-rose-500" />}
              title={t.healthError}
              description={toErrorMessage(healthQuery.error)}
              action={
                <Button variant="outline" size="sm" onClick={() => void refetch()}>
                  <RefreshCw className="h-3.5 w-3.5" />
                  {t.refresh}
                </Button>
              }
            />
          ) : health ? (
            <>
              {healthQuery.isError && (
                <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-sm text-amber-800">
                  <AlertTriangle className="h-4 w-4" />
                  {t.healthError}
                </div>
              )}

              <div className="grid gap-4 lg:grid-cols-2">
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="flex items-center gap-2">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
                        <Server className="h-4 w-4" />
                      </span>
                      {t.healthTitle}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50/60 px-3.5 py-2.5">
                      <span className="flex items-center gap-2 text-sm text-slate-700">
                        <Activity className="h-4 w-4 text-emerald-600" />
                        {t.healthBackend}
                      </span>
                      <Badge variant="success">
                        <CheckCircle2 className="h-3 w-3" />
                        {t.healthOnline} · {health.status}
                      </Badge>
                    </div>
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-slate-50/50 px-3.5 py-2.5">
                      <span className="flex items-center gap-2 text-sm text-slate-700">
                        <ShieldCheck className="h-4 w-4 text-slate-400" />
                        {t.healthSttConfigured}
                      </span>
                      <Badge variant={health.stt_configured ? 'success' : 'warning'}>
                        {health.stt_configured ? t.yes : t.no}
                      </Badge>
                    </div>
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-slate-50/50 px-3.5 py-2.5">
                      <span className="flex items-center gap-2 text-sm text-slate-700">
                        <FolderOpen className="h-4 w-4 text-slate-400" />
                        {t.healthDataWritable}
                      </span>
                      <Badge variant={health.data_dir_writable ? 'success' : 'danger'}>
                        {health.data_dir_writable ? t.yes : t.no}
                      </Badge>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="flex items-center gap-2">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-violet-50 text-violet-600">
                        <Activity className="h-4 w-4" />
                      </span>
                      {t.healthProviderOrder}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {stt?.error ? (
                      <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
                        {stt.error}
                      </div>
                    ) : null}
                    {order.length === 0 ? (
                      <p className="text-sm text-slate-400">{t.noData}</p>
                    ) : (
                      <ol className="space-y-2">
                        {order.map((provider, index) => (
                          <li
                            key={provider}
                            className="flex items-center gap-2.5 rounded-xl border border-slate-200/80 bg-slate-50/50 px-3.5 py-2.5"
                          >
                            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white text-[11px] font-semibold text-slate-500 ring-1 ring-slate-200">
                              {index + 1}
                            </span>
                            <span className="flex-1 text-sm font-medium text-slate-700">
                              {providerName(provider, t)}
                            </span>
                            {provider === 'groq' && (
                              <Badge variant={groqConfigured ? 'success' : 'warning'}>
                                {groqConfigured ? t.healthGroqConfigured : t.healthGroqMissing}
                              </Badge>
                            )}
                          </li>
                        ))}
                      </ol>
                    )}
                    {stt?.groq_models && stt.groq_models.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {stt.groq_models.map((model) => (
                          <Badge key={model} variant="outline">
                            {model}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="flex items-center gap-2">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600">
                        <Cpu className="h-4 w-4" />
                      </span>
                      {t.healthGpu}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2.5">
                    <Badge variant={gpu?.available ? 'success' : 'secondary'}>
                      {gpu?.available ? t.healthGpuAvailable : t.healthGpuUnavailable}
                    </Badge>
                    {gpu?.available ? (
                      <>
                        <p className="text-sm font-medium text-slate-800">{gpu.name || 'GPU'}</p>
                        <div className="grid grid-cols-2 gap-2">
                          <div className="rounded-xl bg-slate-50 px-3 py-2 ring-1 ring-slate-200/80">
                            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                              {t.healthVram}
                            </p>
                            <p className="mt-0.5 text-sm font-semibold text-slate-800">
                              {formatMb(gpu.vram_total_mb)}
                            </p>
                          </div>
                          <div className="rounded-xl bg-slate-50 px-3 py-2 ring-1 ring-slate-200/80">
                            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                              {t.healthFree}
                            </p>
                            <p className="mt-0.5 text-sm font-semibold text-slate-800">
                              {formatMb(gpu.vram_free_mb)}
                            </p>
                          </div>
                        </div>
                      </>
                    ) : (
                      <p className="text-sm text-slate-500">{t.healthGpuUnavailable}</p>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="flex items-center gap-2">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-50 text-amber-600">
                        <HardDrive className="h-4 w-4" />
                      </span>
                      {t.healthLocalWhisper}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-sm">
                    <div className="flex flex-wrap gap-1.5">
                      <Badge variant={whisper?.installed ? 'success' : 'secondary'}>
                        {whisper?.installed ? t.healthInstalled : t.healthNotInstalled}
                      </Badge>
                      <Badge variant={whisper?.model_cached ? 'success' : 'warning'}>
                        {whisper?.model_cached ? t.healthModelCached : t.healthModelMissing}
                      </Badge>
                    </div>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                      <dt className="text-slate-400">{t.healthModel}</dt>
                      <dd className="font-medium text-slate-700">{whisper?.model ?? '—'}</dd>
                      <dt className="text-slate-400">{t.healthDevice}</dt>
                      <dd className="font-medium text-slate-700">{whisper?.device ?? '—'}</dd>
                      <dt className="text-slate-400">{t.healthCompute}</dt>
                      <dd className="font-medium text-slate-700">{whisper?.compute_type ?? '—'}</dd>
                      <dt className="text-slate-400">CUDA</dt>
                      <dd className="font-medium text-slate-700">
                        {typeof whisper?.cuda_device_count === 'number'
                          ? whisper.cuda_device_count
                          : '—'}
                      </dd>
                    </dl>
                    {whisper?.error && (
                      <p className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
                        {whisper.error}
                      </p>
                    )}
                  </CardContent>
                </Card>

                <Card className="lg:col-span-2">
                  <CardHeader className="pb-3">
                    <CardTitle className="flex items-center gap-2">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-sky-50 text-sky-600">
                        <HardDrive className="h-4 w-4" />
                      </span>
                      {t.healthLocalZipformer}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-sm">
                    <div className="flex flex-wrap gap-1.5">
                      <Badge variant={zipformer?.installed ? 'success' : 'secondary'}>
                        {zipformer?.installed ? t.healthInstalled : t.healthNotInstalled}
                      </Badge>
                      <Badge variant={zipformer?.model_cached ? 'success' : 'warning'}>
                        {zipformer?.model_cached ? t.healthModelCached : t.healthModelMissing}
                      </Badge>
                    </div>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                      <dt className="text-slate-400">{t.healthModel}</dt>
                      <dd className="font-medium text-slate-700">{zipformer?.model ?? '—'}</dd>
                      {zipformer?.model_dir && (
                        <>
                          <dt className="text-slate-400">{t.folderLabel}</dt>
                          <dd className="break-all font-mono text-[11px] text-slate-600">
                            {zipformer.model_dir}
                          </dd>
                        </>
                      )}
                    </dl>
                    {zipformer?.error && (
                      <p className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
                        {zipformer.error}
                      </p>
                    )}
                  </CardContent>
                </Card>
              </div>

              <Card className="border-blue-100 bg-blue-50/40">
                <CardContent className="flex items-start gap-2.5 p-4 text-sm text-slate-600">
                  <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-500" />
                  <p>{t.dataDirHint}</p>
                </CardContent>
              </Card>
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}
