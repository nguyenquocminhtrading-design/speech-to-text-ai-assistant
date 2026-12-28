import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import type { SerializedMeeting, SerializedTask } from '../types.js';
import { isRecord } from './json.js';
import { generateMeetingMinuteDocx } from './minute-docx.js';

export function safeFileTitle(raw: string | null | undefined, fallback: string): string {
  const source = raw || 'meeting';
  // ASCII-only so Node's HTTP header validation accepts Content-Disposition filenames.
  const cleaned = Array.from(source)
    .map((ch) => (/[A-Za-z0-9]/.test(ch) ? ch : '-'))
    .join('')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

export function buildReportMarkdown(payload: SerializedMeeting): string {
  const lines: string[] = [
    `# ${payload.title || 'Meeting'}`,
    '',
    `- Ngôn ngữ: ${payload.language || ''}`,
    `- Thời lượng (giây): ${String(payload.duration_seconds)}`,
    `- Ngày tạo: ${payload.created_at || ''}`,
    `- Provider: ${payload.provider_used || 'n/a'} / ${payload.device_used || 'n/a'}`,
    '',
    '## Tóm tắt',
    payload.summary || '_Chưa có_',
    '',
    '## Điểm chính',
    ...payload.key_points.map((item) => `- ${String(item)}`),
    '',
    '## Quyết định',
    ...payload.decisions.map((item) => `- ${String(item)}`),
    '',
    '## Action items',
  ];
  for (const action of payload.action_items) {
    if (isRecord(action)) {
      lines.push(
        `- ${String(action.task ?? '')} | owner: ${String(action.owner)} | due: ${String(
          action.due_date,
        )} | priority: ${String(action.priority)}`,
      );
    } else {
      lines.push(`- ${String(action)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export interface RecordExportResult {
  buffer: Buffer;
  filename: string;
}

export async function buildRecordExport(args: {
  payload: SerializedMeeting;
  audioPath: string | null;
  tasks: SerializedTask[];
}): Promise<RecordExportResult> {
  const { payload, audioPath, tasks } = args;
  const zip = new AdmZip();

  if (audioPath && fs.existsSync(audioPath)) {
    const audioExt = path.extname(audioPath) || '.webm';
    zip.addFile(`audio${audioExt}`, fs.readFileSync(audioPath));
  }
  zip.addFile('transcript.json', Buffer.from(JSON.stringify(payload, null, 2), 'utf8'));
  zip.addFile('transcript.txt', Buffer.from(payload.transcribed_text || '', 'utf8'));
  zip.addFile('report.md', Buffer.from(buildReportMarkdown(payload), 'utf8'));
  if (payload.meeting_minute) {
    try {
      const docx = await generateMeetingMinuteDocx(payload);
      zip.addFile('minute.docx', docx);
    } catch {
      // minute docx failure must not abort export
    }
  }
  zip.addFile('tasks.json', Buffer.from(JSON.stringify(tasks, null, 2), 'utf8'));

  const safeTitle = safeFileTitle(payload.title, String(payload.id));
  return {
    buffer: zip.toBuffer(),
    filename: `record-${safeTitle}.zip`,
  };
}
