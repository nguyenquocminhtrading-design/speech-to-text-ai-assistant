import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  convertInchesToTwip,
} from 'docx';
import type { SerializedMeeting } from '../types.js';
import { isRecord } from './json.js';

const OVERVIEW_FIELDS: Array<[string, string]> = [
  ['Meeting Title / Subject', 'title'],
  ['Date & Time', 'datetime'],
  ['Location / Platform', 'venue'],
  ['Chairperson', 'facilitator'],
  ['Note-Taker (Minute Keeper)', 'scribe'],
  ['Attendees', 'attendees'],
  ['Language / Duration', 'lang_duration'],
  ['Meeting Sentiment', 'sentiment'],
];

interface CellStyle {
  bold?: boolean;
  color?: string;
  fill?: string;
  width?: number;
}

function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.length > 0 ? value.map(String).join(', ') : '—';
  return String(value);
}

function makeParagraphs(text: string, style: { bold?: boolean; color?: string } = {}): Paragraph[] {
  const lines = text.split('\n');
  return lines.map(
    (line) =>
      new Paragraph({
        spacing: { before: 40, after: 40 },
        children: [
          new TextRun({
            text: line,
            font: 'Calibri',
            size: 20,
            bold: style.bold ?? false,
            color: style.color,
          }),
        ],
      }),
  );
}

function makeCell(value: unknown, style: CellStyle = {}): TableCell {
  const text = displayValue(value);
  return new TableCell({
    width: style.width
      ? { size: convertInchesToTwip(style.width), type: WidthType.DXA }
      : undefined,
    shading: style.fill
      ? { type: ShadingType.CLEAR, color: 'auto', fill: style.fill }
      : undefined,
    children: makeParagraphs(text, { bold: style.bold, color: style.color }),
  });
}

function makeHeaderRow(headers: string[], widths: number[]): TableRow {
  return new TableRow({
    tableHeader: true,
    children: headers.map(
      (header, index) =>
        makeCell(header, {
          bold: true,
          fill: 'E2E8F0',
          width: widths[index],
        }),
    ),
  });
}

function makeTable(headers: string[], rows: TableRow[], widths: number[]): Table {
  const border = { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' };
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    columnWidths: widths.map((width) => convertInchesToTwip(width)),
    borders: {
      top: border,
      bottom: border,
      left: border,
      right: border,
      insideHorizontal: border,
      insideVertical: border,
    },
    rows: [makeHeaderRow(headers, widths), ...rows],
  });
}

function makeHeading(text: string): Paragraph {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    children: [
      new TextRun({
        text,
        font: 'Calibri',
        size: 28,
        color: '1E293B',
      }),
    ],
  });
}

function firstNonEmptyList(...candidates: unknown[]): unknown[] {
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) return candidate;
  }
  return [];
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Port of backend/report_docx.py `generate_meeting_minute_docx` using the `docx` package. */
export async function generateMeetingMinuteDocx(meeting: SerializedMeeting): Promise<Buffer> {
  const minute = isRecord(meeting.meeting_minute) ? meeting.meeting_minute : {};
  const actionItems = Array.isArray(meeting.action_items) ? meeting.action_items : [];
  const topics = Array.isArray(meeting.topics) ? meeting.topics : [];
  const nextAgenda = Array.isArray(meeting.next_meeting_agenda)
    ? meeting.next_meeting_agenda
    : [];

  const children: Array<Paragraph | Table> = [];

  const titleParagraph = new Paragraph({
    heading: HeadingLevel.HEADING_1,
    alignment: AlignmentType.CENTER,
    children: [
      new TextRun({
        text: 'MEETING MINUTES',
        font: 'Calibri',
        size: 40,
        bold: true,
        color: '0F172A',
      }),
    ],
  });
  children.push(titleParagraph);

  const subtitle = new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [
      new TextRun({
        text: meeting.title || 'Untitled Meeting',
        font: 'Calibri',
        size: 24,
        italics: true,
        color: '475569',
      }),
    ],
  });
  children.push(subtitle);
  children.push(new Paragraph({ text: '' }));

  // --- 1. Meeting Overview ---
  children.push(makeHeading('Meeting Overview'));

  const created = (meeting.created_at || '').slice(0, 10);
  const duration = meeting.duration_seconds;
  const durationText = duration
    ? `${Math.floor(duration / 60)}m ${duration % 60}s`
    : '—';
  let dateStr = minute.meeting_date ? String(minute.meeting_date) : created || '—';
  if (minute.start_time && minute.end_time) {
    dateStr += ` | ${String(minute.start_time)} - ${String(minute.end_time)}`;
  }
  const attendeesList = Array.isArray(minute.attendees) ? minute.attendees : [];
  const values: Record<string, unknown> = {
    title: meeting.title || 'Untitled',
    datetime: dateStr,
    venue: minute.venue,
    facilitator: minute.facilitator,
    scribe: minute.scribe,
    attendees: attendeesList.map(String).join(', ') || '—',
    lang_duration: `${(meeting.language || 'vi').toUpperCase()} / ${durationText}`,
    sentiment: meeting.sentiment || '—',
  };
  const overviewRows: TableRow[] = OVERVIEW_FIELDS.map(
    ([label, key]) =>
      new TableRow({
        children: [
          makeCell(label, { bold: true, width: 2.2 }),
          makeCell(values[key], { width: 4.6 }),
        ],
      }),
  );
  if (topics.length > 0) {
    overviewRows.push(
      new TableRow({
        children: [
          makeCell('Topics & Tags', { bold: true, width: 2.2 }),
          makeCell(
            topics.map((topic) => `#${String(topic)}`).join(', '),
            { width: 4.6 },
          ),
        ],
      }),
    );
  }
  children.push(makeTable(['Field', 'Details'], overviewRows, [2.2, 4.6]));
  children.push(new Paragraph({ text: '' }));

  // --- 2. Key Discussions & Final Conclusions ---
  children.push(makeHeading('Key Discussions & Final Conclusions'));
  const discussionNotes = Array.isArray(minute.discussion_notes)
    ? minute.discussion_notes
    : [];
  const agenda = Array.isArray(minute.agenda) ? minute.agenda : [];
  const resolutions = Array.isArray(minute.resolutions) ? minute.resolutions : [];
  const rows: Array<Record<string, unknown>> =
    discussionNotes.length > 0
      ? discussionNotes.filter(isRecord)
      : agenda.map((item) => ({ agenda_item: item, notes: '', conclusion: '' }));

  if (rows.length > 0 || resolutions.length > 0) {
    const discussionRows: TableRow[] = rows.map((item, index) => {
      const summary = String(item.agenda_item ?? '').trim();
      const note = String(item.notes ?? '').trim();
      const summaryContent = note ? `${summary}\n${note}`.trim() : summary;
      let conclusion = String(item.conclusion ?? '').trim();
      if (!conclusion && index + 1 <= resolutions.length) {
        conclusion = String(resolutions[index] ?? '');
      }
      return new TableRow({
        children: [
          makeCell(pad2(index + 1), { bold: true, width: 0.6 }),
          makeCell(summaryContent, { width: 3.8 }),
          makeCell(conclusion || '—', { width: 2.4 }),
        ],
      });
    });
    for (let extraIndex = rows.length; extraIndex < resolutions.length; extraIndex += 1) {
      discussionRows.push(
        new TableRow({
          children: [
            makeCell(pad2(extraIndex + 1), { bold: true, width: 0.6 }),
            makeCell('—', { width: 3.8 }),
            makeCell(resolutions[extraIndex], { width: 2.4 }),
          ],
        }),
      );
    }
    children.push(
      makeTable(
        ['No.', 'Agenda & Discussion Summary', 'Decision / Final Conclusion'],
        discussionRows,
        [0.6, 3.8, 2.4],
      ),
    );
  } else {
    children.push(
      new Paragraph({ text: 'No discussion content was captured in the transcript.' }),
    );
  }
  children.push(new Paragraph({ text: '' }));

  // --- 3. Action Items Tracker ---
  children.push(makeHeading('Action Items Tracker'));
  if (actionItems.length > 0) {
    const actionRows = actionItems.map((action, index) => {
      const record = isRecord(action) ? action : null;
      const task = record ? String(record.task ?? '') : String(action);
      const deliverable = record
        ? String(record.deliverable || record.expected_deliverable || '')
        : '';
      const priority = record ? String(record.priority ?? '').trim() : '';
      return new TableRow({
        children: [
          makeCell(String(index + 1), { bold: true, width: 0.5 }),
          makeCell(
            `${task}${priority ? ` [${priority.toUpperCase()}]` : ''}`,
            { width: 2.5 },
          ),
          makeCell(deliverable || '—', { width: 1.8 }),
          makeCell(record ? record.owner : null, { width: 1.1 }),
          makeCell(record ? record.due_date : null, { width: 0.9 }),
        ],
      });
    });
    children.push(
      makeTable(
        [
          'No.',
          'Action Item / Specific Task',
          'Expected Deliverable',
          'PIC (Owner)',
          'Deadline',
        ],
        actionRows,
        [0.5, 2.5, 1.8, 1.1, 0.9],
      ),
    );
  } else {
    children.push(new Paragraph({ text: 'No action items were extracted from this meeting.' }));
  }
  children.push(new Paragraph({ text: '' }));

  // --- 4. Next Steps & Adjournment ---
  children.push(makeHeading('Next Steps & Adjournment'));
  const unresolved = firstNonEmptyList(
    minute.unresolved_issues,
    minute.next_meeting_agenda,
    nextAgenda,
  );
  const approvedBy = String(minute.approved_by || minute.facilitator || 'N/A');
  const scribe = String(minute.scribe || 'N/A');
  const closing = minute.closing_remarks;
  const unresolvedText =
    unresolved.length > 0
      ? unresolved.map((item) => `• ${String(item)}`).join('\n')
      : '—';
  let signOff = `Minute Prepared by: ${scribe} | Approved by: ${approvedBy}`;
  if (closing) {
    signOff += `\nClosing Remarks: ${String(closing)}`;
  }
  const footerRows = [
    new TableRow({
      children: [
        makeCell('Unresolved Issues / Notes', { bold: true, width: 2.2 }),
        makeCell(unresolvedText, { width: 4.6 }),
      ],
    }),
    new TableRow({
      children: [
        makeCell('Sign-off / Verification', { bold: true, width: 2.2 }),
        makeCell(signOff, { width: 4.6 }),
      ],
    }),
  ];
  children.push(makeTable(['Field', 'Details'], footerRows, [2.2, 4.6]));

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: {
              top: convertInchesToTwip(0.8),
              bottom: convertInchesToTwip(0.8),
              left: convertInchesToTwip(0.8),
              right: convertInchesToTwip(0.8),
            },
          },
        },
        children,
      },
    ],
  });
  return Buffer.from(await Packer.toBuffer(doc));
}
