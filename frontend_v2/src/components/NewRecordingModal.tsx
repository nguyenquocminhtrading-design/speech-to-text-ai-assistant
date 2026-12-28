'use client';

import { AlertCircle, Globe2, Loader2, Mic, Square, Upload, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import type { Translation } from '@/lib/i18n';
import type { TemplateId } from '@/types/meeting';

interface NewRecordingModalProps {
  t: Translation;
  participants: string;
  onParticipantsChange: (value: string) => void;
  template: TemplateId;
  onTemplateChange: (template: TemplateId) => void;
  error: string;
  recording: boolean;
  recordingTime: number;
  onStart: () => void;
  onStop: () => void;
  onUpload: (file: File, filename: string) => void;
  onClose: () => void;
  processing: boolean;
  fmtTime: (seconds: number) => string;
}

const TEMPLATE_IDS: readonly TemplateId[] = ['standard', 'minutes', 'actions', 'brief'];

function isTemplateId(value: string): value is TemplateId {
  return (TEMPLATE_IDS as readonly string[]).includes(value);
}

export default function NewRecordingModal({
  t,
  participants,
  onParticipantsChange,
  template,
  onTemplateChange,
  error,
  recording,
  recordingTime,
  onStart,
  onStop,
  onUpload,
  onClose,
  processing,
  fmtTime,
}: NewRecordingModalProps) {
  const templates: Array<{ id: TemplateId; name: string }> = [
    { id: 'standard', name: t.templateStandard },
    { id: 'minutes', name: t.templateMinutes },
    { id: 'actions', name: t.templateActions },
    { id: 'brief', name: t.templateBrief },
  ];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent showClose={false} className="max-w-[480px] gap-0 overflow-hidden p-0">
        <div className="relative bg-gradient-to-br from-blue-600 via-blue-600 to-indigo-700 px-6 py-5 text-white">
          <DialogTitle className="text-lg font-semibold text-white">{t.newNote}</DialogTitle>
          <DialogDescription className="mt-1 flex items-center gap-1.5 text-xs text-blue-100/90">
            <Globe2 className="h-3.5 w-3.5" />
            {t.autoLang}
          </DialogDescription>
          <DialogClose
            className="absolute right-4 top-4 rounded-lg p-1.5 text-blue-100 transition-colors hover:bg-white/15 hover:text-white"
            aria-label={t.close}
          >
            <X className="h-4 w-4" />
          </DialogClose>
        </div>

        <div className="space-y-4 px-6 py-5">
          <div>
            <label
              htmlFor="recording-template"
              className="mb-1.5 block text-xs font-semibold text-slate-600"
            >
              {t.templateLabel}
            </label>
            <Select
              id="recording-template"
              value={template}
              onChange={(event) => {
                if (isTemplateId(event.target.value)) onTemplateChange(event.target.value);
              }}
            >
              {templates.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <label
              htmlFor="recording-participants"
              className="mb-1.5 block text-xs font-semibold text-slate-600"
            >
              {t.participants}
            </label>
            <Input
              id="recording-participants"
              placeholder={t.participantsHint}
              value={participants}
              onChange={(event) => onParticipantsChange(event.target.value)}
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm text-rose-700">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {recording ? (
            <div className="flex items-center gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3.5">
              <span className="relative flex h-3 w-3 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-70" />
                <span className="relative inline-flex h-3 w-3 rounded-full bg-rose-500" />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold uppercase tracking-wide text-rose-600">
                  {t.recording}
                </p>
                <p className="font-mono text-xl font-semibold tabular-nums text-rose-900">
                  {fmtTime(recordingTime)}
                </p>
              </div>
              <Button variant="danger" onClick={onStop} className="ml-auto rounded-full">
                <Square className="h-3.5 w-3.5 fill-current" />
                {t.stop}
              </Button>
            </div>
          ) : (
            <Button
              size="lg"
              className="w-full rounded-xl bg-rose-600 text-white hover:bg-rose-700"
              onClick={onStart}
              disabled={processing}
            >
              <Mic className="h-4 w-4" />
              {t.record}
            </Button>
          )}

          <label className="flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-4 py-4 text-center transition-colors hover:border-blue-300 hover:bg-blue-50/40">
            <Upload className="h-4 w-4 text-slate-400" />
            <span className="text-sm font-medium text-slate-700">{t.upload}</span>
            <span className="text-[11px] text-slate-400">{t.uploadAudio}</span>
            <input
              type="file"
              accept="audio/*"
              className="sr-only"
              disabled={processing || recording}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) onUpload(file, file.name);
                event.target.value = '';
              }}
            />
          </label>

          {processing && (
            <p className="flex items-center justify-center gap-2 text-sm font-medium text-blue-600">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t.processing}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
