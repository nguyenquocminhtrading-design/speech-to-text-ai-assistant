'use client';

import type { ReactNode } from 'react';
import {
  Download,
  FileText,
  CalendarDays,
  MapPin,
  UserRound,
  PenLine,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { downloadBinaryFile, downloadTextFile } from '@/lib/api';
import { toErrorMessage } from '@/lib/utils';
import type { Translation } from '@/lib/i18n';
import type { Meeting, MeetingMinute as MeetingMinuteData } from '@/types/meeting';

interface MeetingMinuteProps {
  t: Translation;
  meeting: Meeting | null;
}

function isMinuteEmpty(minute: MeetingMinuteData): boolean {
  return (
    !minute.facilitator &&
    !minute.attendees?.length &&
    !minute.agenda?.length &&
    !minute.discussion_notes?.length &&
    !minute.resolutions?.length
  );
}

function InfoTile({
  icon,
  label,
  value,
}: {
  icon: ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-start gap-2.5 rounded-xl border border-slate-200/80 bg-white p-3">
      <span className="mt-0.5 text-slate-400">{icon}</span>
      <div className="min-w-0">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          {label}
        </p>
        <p className="mt-0.5 truncate text-sm font-medium text-slate-800">{value}</p>
      </div>
    </div>
  );
}

export default function MeetingMinute({ t, meeting }: MeetingMinuteProps) {
  if (!meeting) {
    return <div className="p-8 text-center text-sm text-slate-500">{t.unavailable}</div>;
  }
  const minute = meeting.meeting_minute;
  if (!minute || isMinuteEmpty(minute)) {
    return (
      <Card className="mx-auto max-w-3xl">
        <CardContent className="p-8 text-center">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-slate-100 text-slate-400">
            <FileText className="h-5 w-5" />
          </div>
          <h3 className="text-base font-semibold text-slate-900">{t.minute}</h3>
          <p className="mx-auto mt-1.5 max-w-xl text-sm text-slate-500">{t.minuteEmpty}</p>
        </CardContent>
      </Card>
    );
  }

  const attendees = minute.attendees ?? [];
  const agenda = minute.agenda ?? [];
  const discussionNotes = minute.discussion_notes ?? [];
  const resolutions = minute.resolutions ?? [];
  const unresolved = minute.unresolved_issues ?? minute.next_meeting_agenda ?? [];
  const actionItems = meeting.action_items ?? [];

  const exportMinute = (): void => {
    const lines = [
      'BIEN BAN CUOC HOP (MEETING MINUTES)',
      '==================================',
      '',
      `Tieu de    : ${meeting.title || 'Untitled'}`,
      `Ngay hop   : ${minute.meeting_date || 'Khong ro'}`,
      `Dia diem   : ${minute.venue || 'Khong ro'}`,
      `Chu tri    : ${minute.facilitator || 'Khong ro'}`,
      `Thu ky     : ${minute.scribe || 'Khong ro'}`,
      `Phe duyet  : ${minute.approved_by || 'Khong ro'}`,
      `Thanh vien : ${attendees.join(', ') || 'Khong ro'}`,
      '',
      'I. CHUONG TRINH CUOC HOP',
      ...agenda.map((item, index) => `  ${index + 1}. ${item}`),
      '',
      'II. NOI DUNG THAO LUAN & KET LUAN',
      ...discussionNotes
        .flatMap((note, index) => [
          `  ${index + 1}. ${note.agenda_item}`,
          `     - Thao luan: ${note.notes}`,
          note.conclusion ? `     - Ket luan : ${note.conclusion}` : '',
          '',
        ])
        .filter(Boolean),
      'III. ACTION ITEMS TRACKER',
      ...actionItems.map((action, index) => {
        const deliverable = action.deliverable ? ` [Deliverable: ${action.deliverable}]` : '';
        const owner = action.owner ? ` [PIC: ${action.owner}]` : '';
        const due = action.due_date ? ` [Deadline: ${action.due_date}]` : '';
        return `  ${index + 1}. ${action.task}${deliverable}${owner}${due}`;
      }),
      '',
      'IV. VAN DE TON DONG & BUOI HOP TIEP THEO',
      ...unresolved.map((item) => `  - ${item}`),
      '',
      minute.closing_remarks ? `Loi ket: ${minute.closing_remarks}` : '',
      `Bien ban xuat luc: ${new Date().toLocaleString('vi-VN')}`,
    ].join('\n');
    downloadTextFile(
      lines,
      `bien-ban-${(meeting.title || 'cuoc-hop').replace(/\s+/g, '-')}.txt`,
    );
    toast.success(t.exportedMinute);
  };

  const exportMarkdown = (): void => {
    let md = '# BIÊN BẢN CUỘC HỌP\n\n';
    md += `**Chủ đề:** ${meeting.title || 'Untitled'}\n\n`;
    md += '| Thông tin | Chi tiết |\n|---|---|\n';
    md += `| **Ngày & Giờ** | ${minute.meeting_date || '—'} |\n`;
    md += `| **Địa điểm / Nền tảng** | ${minute.venue || '—'} |\n`;
    md += `| **Chủ trì (Chairperson)** | ${minute.facilitator || '—'} |\n`;
    md += `| **Thư ký (Scribe)** | ${minute.scribe || '—'} |\n`;
    md += `| **Người phê duyệt (Approved by)** | ${minute.approved_by || '—'} |\n`;
    md += `| **Thành viên tham dự** | ${attendees.join(', ') || '—'} |\n\n`;

    if (agenda.length > 0) {
      md += '## I. Chương trình cuộc họp (Agenda)\n';
      agenda.forEach((item, i) => {
        md += `${i + 1}. ${item}\n`;
      });
      md += '\n';
    }

    if (discussionNotes.length > 0) {
      md += '## II. Nội dung thảo luận & Kết luận\n\n';
      md += '| STT | Chương trình & Tóm tắt thảo luận | Quyết định / Kết luận |\n|---|---|---|\n';
      discussionNotes.forEach((note, i) => {
        const num = String(i + 1).padStart(2, '0');
        const summary = `**${note.agenda_item}**<br/>${note.notes || ''}`;
        const conc = note.conclusion || '—';
        md += `| ${num} | ${summary} | ${conc} |\n`;
      });
      md += '\n';
    }

    if (actionItems.length > 0) {
      md += '## III. Action Items Tracker\n\n';
      md +=
        '| STT | Công việc cụ thể | Sản phẩm bàn giao | Người phụ trách | Hạn chót |\n|---|---|---|---|---|\n';
      actionItems.forEach((a, i) => {
        md += `| ${i + 1} | ${a.task} | ${a.deliverable || '—'} | ${a.owner || '—'} | ${a.due_date || '—'} |\n`;
      });
      md += '\n';
    }

    if (unresolved.length > 0) {
      md += '## IV. Vấn đề tồn đọng / Buổi họp tiếp theo\n';
      unresolved.forEach((u) => {
        md += `- ${u}\n`;
      });
      md += '\n';
    }

    if (minute.closing_remarks) {
      md += `> **Lời kết:** ${minute.closing_remarks}\n\n`;
    }

    downloadTextFile(md, `bien-ban-${(meeting.title || 'cuoc-hop').replace(/\s+/g, '-')}.md`);
    toast.success(t.exportedMarkdown);
  };

  const exportDocx = async (): Promise<void> => {
    try {
      await downloadBinaryFile(
        `/api/transcriptions/${meeting.id}/minute.docx`,
        `meeting-minute-${meeting.id}.docx`,
      );
      toast.success(t.exportedDocx);
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  };

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <Card className="bg-gradient-to-br from-blue-50/80 via-white to-indigo-50/60">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-100 text-blue-700">
                <FileText className="h-4 w-4" />
              </span>
              {t.minute}
            </CardTitle>
            {attendees.length > 0 && (
              <Badge variant="info">
                <Users className="h-3 w-3" />
                {attendees.length} {t.attendees}
              </Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            <InfoTile
              icon={<CalendarDays className="h-4 w-4" />}
              label={t.meetingDate}
              value={minute.meeting_date || '—'}
            />
            <InfoTile
              icon={<MapPin className="h-4 w-4" />}
              label={t.venue}
              value={minute.venue || '—'}
            />
            <InfoTile
              icon={<UserRound className="h-4 w-4" />}
              label={t.facilitator}
              value={minute.facilitator || '—'}
            />
            <InfoTile
              icon={<PenLine className="h-4 w-4" />}
              label={t.scribe}
              value={minute.scribe || '—'}
            />
            <InfoTile
              icon={<ShieldCheck className="h-4 w-4" />}
              label={t.signoff}
              value={minute.approved_by || '—'}
            />
          </div>

          {attendees.length > 0 && (
            <div>
              <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                {t.attendees}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {attendees.map((name, index) => (
                  <Badge key={index} variant="secondary">
                    {name}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap gap-2 pt-1">
            <Button variant="outline" size="sm" onClick={exportMinute}>
              <Download className="h-3.5 w-3.5" />
              {t.exportMinute} (.txt)
            </Button>
            <Button variant="outline" size="sm" onClick={exportMarkdown}>
              <Download className="h-3.5 w-3.5" />
              {t.exportMarkdown}
            </Button>
            <Button size="sm" onClick={() => void exportDocx()}>
              <Download className="h-3.5 w-3.5" />
              {t.exportDocx} (.docx)
            </Button>
          </div>
        </CardContent>
      </Card>

      {agenda.length > 0 && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle>{t.minuteAgenda}</CardTitle>
          </CardHeader>
          <CardContent>
            <ol className="space-y-2">
              {agenda.map((item, index) => (
                <li key={index} className="flex items-start gap-2.5 text-sm text-slate-700">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-50 text-[11px] font-semibold text-blue-700">
                    {index + 1}
                  </span>
                  <span>{item}</span>
                </li>
              ))}
            </ol>
          </CardContent>
        </Card>
      )}

      {discussionNotes.length > 0 && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle>{t.discussionTitle}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {discussionNotes.map((note, index) => (
              <div
                key={index}
                className="rounded-xl border border-slate-200/80 bg-slate-50/40 p-3.5"
              >
                <div className="flex items-start gap-2">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-slate-200 text-[11px] font-semibold text-slate-600">
                    {index + 1}
                  </span>
                  <p className="text-sm font-semibold text-slate-900">{note.agenda_item}</p>
                </div>
                <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-slate-600">
                  {note.notes}
                </p>
                {note.conclusion && (
                  <div className="mt-2.5 rounded-lg border-l-[3px] border-emerald-500 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
                    <strong className="font-semibold">✓ {t.conclusionLabel}:</strong>{' '}
                    {note.conclusion}
                  </div>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {unresolved.length > 0 && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle>{t.unresolvedTitle}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1.5">
              {unresolved.map((item, index) => (
                <li key={index} className="flex items-start gap-2 text-sm text-slate-600">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {resolutions.length > 0 && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle>{t.resolutions}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1.5">
              {resolutions.map((item, index) => (
                <li key={index} className="flex items-start gap-2 text-sm text-slate-600">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {minute.closing_remarks && (
        <Card className="border-blue-100 bg-blue-50/40">
          <CardHeader className="pb-2">
            <CardTitle>{t.closing}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-700">
              {minute.closing_remarks}
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
