import type BetterSqlite3 from 'better-sqlite3';
import type { NormalizedInsights } from '../types.js';

function nowIso(): string {
  return new Date().toISOString();
}

/** Port of backend/main.py `create_tasks` (dedupe by trimmed lowercase task text per meeting). */
export function createTasksForMeeting(
  sqlite: BetterSqlite3.Database,
  meetingId: number,
  items: unknown[],
): void {
  const existingRows = sqlite
    .prepare('SELECT task FROM tasks WHERE meeting_id = ?')
    .all(meetingId) as Array<{ task: string | null }>;
  const existing = new Set(
    existingRows.map((row) => String(row.task ?? '').trim().toLowerCase()),
  );
  const insert = sqlite.prepare(
    `INSERT INTO tasks (meeting_id, task, deliverable, owner, due_date, status, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?, NULL)`,
  );
  const now = nowIso();
  for (const item of items) {
    let taskText: string;
    let deliverable: string | null;
    let owner: string | null;
    let dueDate: string | null;
    if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      taskText = String(record.task ?? '').trim();
      deliverable =
        String(record.deliverable || record.expected_deliverable || '').trim() || null;
      owner =
        record.owner === null || record.owner === undefined ? null : String(record.owner);
      dueDate =
        record.due_date === null || record.due_date === undefined
          ? null
          : String(record.due_date);
    } else {
      taskText = String(item).trim();
      deliverable = null;
      owner = null;
      dueDate = null;
    }
    if (!taskText || existing.has(taskText.toLowerCase())) continue;
    insert.run(meetingId, taskText, deliverable, owner, dueDate, now);
    existing.add(taskText.toLowerCase());
  }
}

/** Writes normalized insights onto a transcription row, mirroring `_apply_insights`. */
export function applyInsightsToTranscription(
  sqlite: BetterSqlite3.Database,
  transcriptionId: number,
  insights: NormalizedInsights,
): void {
  sqlite
    .prepare(
      `UPDATE transcriptions SET
         title = ?,
         summary = ?,
         key_points = ?,
         decisions = ?,
         action_items = ?,
         topics = ?,
         sentiment = ?,
         next_meeting_agenda = ?,
         meeting_minute = ?,
         updated_at = ?
       WHERE id = ?`,
    )
    .run(
      insights.title,
      insights.summary,
      JSON.stringify(insights.key_points),
      JSON.stringify(insights.decisions),
      JSON.stringify(insights.action_items),
      JSON.stringify(insights.topics),
      insights.sentiment,
      JSON.stringify(insights.next_meeting_agenda),
      JSON.stringify(insights.meeting_minute ?? null),
      nowIso(),
      transcriptionId,
    );
}
