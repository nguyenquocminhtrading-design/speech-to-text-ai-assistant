'use client';

import { useEffect, useRef, useState } from 'react';
import { Copy, Download, Loader2, Mic, Save, Square } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { downloadTextFile } from '@/lib/api';
import { useWebSpeechFinalize } from '@/lib/queries';
import { toErrorMessage } from '@/lib/utils';
import {
  getSpeechRecognitionCtor,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
} from '@/types/speech';
import type { Translation } from '@/lib/i18n';
import type { Language, Meeting } from '@/types/meeting';

interface VoiceKeyboardViewProps {
  t: Translation;
  formLang: Language;
  onSaved: (meeting: Meeting) => void;
}

export default function VoiceKeyboardView({ t, formLang, onSaved }: VoiceKeyboardViewProps) {
  const [dictating, setDictating] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState('');
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const finalTextRef = useRef('');
  const interimRef = useRef('');
  const finalizeMutation = useWebSpeechFinalize();
  const saving = finalizeMutation.isPending;

  const flushInterim = (): void => {
    const text = interimRef.current.trim();
    if (!text) return;
    finalTextRef.current += `${text}\n`;
    interimRef.current = '';
    setLines((prev) => [...prev, text]);
    setInterim('');
  };

  useEffect(
    () => () => {
      if (recognitionRef.current) {
        recognitionRef.current.onend = null;
        try {
          recognitionRef.current.stop();
        } catch {
          // ignore stop error during cleanup
        }
      }
    },
    [],
  );

  const startDictation = (): void => {
    const SpeechRecognitionCtor = getSpeechRecognitionCtor();
    if (!SpeechRecognitionCtor) {
      setError(t.keyboardUnsupported);
      return;
    }
    setError('');
    finalTextRef.current = '';
    setLines([]);
    setInterim('');
    const recognition = new SpeechRecognitionCtor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = (navigator.language || 'en-US').toLowerCase().startsWith('vi')
      ? 'vi-VN'
      : 'en-US';
    recognition.onresult = (event: SpeechRecognitionEventLike) => {
      let interimText = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (!result) continue;
        const alternative = result[0];
        if (!alternative) continue;
        const chunk = alternative.transcript;
        if (result.isFinal) {
          const trimmed = chunk.trim();
          if (trimmed) {
            finalTextRef.current += `${trimmed}\n`;
            setLines((prev) => [...prev, trimmed]);
          }
        } else {
          interimText += chunk;
        }
      }
      interimRef.current = interimText;
      setInterim(interimText);
    };
    recognition.onerror = () => {};
    recognition.onend = () => {
      if (recognitionRef.current === recognition) {
        try {
          recognition.start();
        } catch {
          // stopped
        }
      }
    };
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setDictating(true);
    } catch {
      recognitionRef.current = null;
      setError(t.keyboardUnsupported);
    }
  };

  const stopDictation = (): void => {
    flushInterim();
    if (recognitionRef.current) {
      recognitionRef.current.onend = null;
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore stop error
      }
      recognitionRef.current = null;
    }
    setDictating(false);
    setInterim('');
  };

  const saveAsMeeting = async (): Promise<void> => {
    flushInterim();
    const text = finalTextRef.current.trim();
    if (!text || saving) return;
    setError('');
    try {
      const data = await finalizeMutation.mutateAsync({
        text,
        language: formLang,
        duration_seconds: 0,
        title: `Voice Note ${new Date().toLocaleDateString('vi-VN')}`,
        source: 'keyboard',
      });
      stopDictation();
      setLines([]);
      finalTextRef.current = '';
      onSaved(data);
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const copyText = (): void => {
    const text = finalTextRef.current.trim();
    if (text && navigator.clipboard) {
      navigator.clipboard
        .writeText(text)
        .then(() => toast.success(t.copied))
        .catch(() => toast.error(t.askFailed));
    }
  };

  const exportNote = (): void => {
    const text = finalTextRef.current.trim();
    if (text) {
      downloadTextFile(text, `voice-note-${Date.now()}.txt`);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-200/70 bg-white/80 px-6 py-5 backdrop-blur lg:px-8">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t.keyboardTitle}</h1>
        </div>
        {dictating ? (
          <Button variant="danger" onClick={stopDictation} disabled={saving} className="rounded-full">
            <Square className="h-3.5 w-3.5 fill-current" />
            {t.keyboardStop}
          </Button>
        ) : (
          <Button onClick={startDictation} disabled={saving} className="rounded-full">
            <Mic className="h-4 w-4" />
            {t.keyboardStart}
          </Button>
        )}
      </header>

      <section className="flex-1 overflow-y-auto px-6 py-6 lg:px-8">
        <div className="mx-auto max-w-3xl space-y-4">
          <p className="text-sm text-slate-500">{t.keyboardIntro}</p>
          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
              {error}
            </div>
          )}
          <Card className="min-h-[280px] p-5">
            {lines.length === 0 && !interim ? (
              <p className="text-sm text-slate-400">{t.keyboardEmpty}</p>
            ) : (
              <div className="space-y-1.5">
                {lines.map((line, index) => (
                  <p key={index} className="text-sm leading-relaxed text-slate-800">
                    {line}
                  </p>
                ))}
                {interim && (
                  <p className="text-sm italic leading-relaxed text-slate-400">{interim}</p>
                )}
              </div>
            )}
          </Card>

          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={copyText}
              disabled={!lines.length || saving}
            >
              <Copy className="h-4 w-4" />
              {t.keyboardCopy}
            </Button>
            <Button
              variant="outline"
              onClick={exportNote}
              disabled={!lines.length || saving}
            >
              <Download className="h-4 w-4" />
              {t.exportTxt}
            </Button>
            <Button
              onClick={() => void saveAsMeeting()}
              disabled={!lines.length || saving}
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              {saving ? t.processing : t.keyboardSave}
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
