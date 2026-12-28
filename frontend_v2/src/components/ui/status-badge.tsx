import {
  CheckCircle2,
  Clock,
  Loader2,
  Radio,
  UploadCloud,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { Translation, TranslationKey } from '@/lib/i18n';
import type { MeetingStatus, PipelineStage } from '@/types/meeting';

const STATUS_KEYS: Record<MeetingStatus, TranslationKey> = {
  recording: 'statusRecording',
  uploaded: 'statusUploaded',
  queued: 'statusQueued',
  processing: 'statusProcessing',
  completed: 'statusCompleted',
  failed: 'statusFailed',
};

const STAGE_KEYS: Record<PipelineStage, TranslationKey> = {
  recording: 'stageRecording',
  queued: 'stageQueued',
  transcribing: 'stageTranscribing',
  diarizing: 'stageDiarizing',
  analyzing: 'stageAnalyzing',
  completed: 'stageCompleted',
  failed: 'stageFailed',
};

const STATUS_CLASSES: Record<MeetingStatus, string> = {
  recording: 'border-rose-200 bg-rose-50 text-rose-700',
  uploaded: 'border-sky-200 bg-sky-50 text-sky-700',
  queued: 'border-amber-200 bg-amber-50 text-amber-700',
  processing: 'border-blue-200 bg-blue-50 text-blue-700',
  completed: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  failed: 'border-rose-200 bg-rose-50 text-rose-700',
};

export function isPipelineStage(value: string | null | undefined): value is PipelineStage {
  return typeof value === 'string' && value in STAGE_KEYS;
}

export function statusLabel(t: Translation, status: MeetingStatus): string {
  return t[STATUS_KEYS[status]];
}

export function stageLabel(t: Translation, stage: PipelineStage | null | undefined): string {
  if (!stage) return '';
  const key = STAGE_KEYS[stage];
  return key ? t[key] : stage;
}

function StatusIcon({ status }: { status: MeetingStatus }) {
  switch (status) {
    case 'recording':
      return <Radio className="h-3 w-3 animate-pulse" />;
    case 'uploaded':
      return <UploadCloud className="h-3 w-3" />;
    case 'queued':
      return <Clock className="h-3 w-3" />;
    case 'processing':
      return <Loader2 className="h-3 w-3 animate-spin" />;
    case 'completed':
      return <CheckCircle2 className="h-3 w-3" />;
    case 'failed':
      return <XCircle className="h-3 w-3" />;
    default:
      return null;
  }
}

export interface StatusBadgeProps {
  status: MeetingStatus;
  stage?: PipelineStage | null;
  t: Translation;
  showStage?: boolean;
  className?: string;
}

export function StatusBadge({ status, stage, t, showStage = false, className }: StatusBadgeProps) {
  const stageSuffix =
    showStage && stage && status !== 'completed' && status !== 'failed'
      ? ` · ${stageLabel(t, stage)}`
      : '';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4',
        STATUS_CLASSES[status],
        className,
      )}
    >
      <StatusIcon status={status} />
      {statusLabel(t, status)}
      {stageSuffix}
    </span>
  );
}
