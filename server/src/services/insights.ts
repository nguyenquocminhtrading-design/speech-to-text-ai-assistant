import type { AppConfig } from '../config.js';
import { VALID_SENTIMENTS } from '../constants.js';
import { isRetryableOverload } from '../lib/errors.js';
import { isRecord, parseJsonRobustly } from './json.js';
import { detectLanguage } from './language.js';
import { isGroqConfig } from './llm.js';
import type {
  ActionItem,
  ChatClient,
  DiscussionNote,
  MeetingMinute,
  NormalizedInsights,
  Segment,
} from '../types.js';

const MAX_DIARIZATION_BATCH = 100;
const INSIGHTS_CHUNK_CHARS = 7500;
const GROQ_INSIGHTS_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'];

const TEMPLATE_DIRECTIVES: Record<string, string> = {
  standard: '',
  minutes:
    "- TEMPLATE 'minutes': Ưu tiên cao nhất việc sinh meeting_minute đầy đủ, chi tiết " +
    '(agenda, discussion_notes theo từng mục có conclusion, resolutions, facilitator, scribe, attendees, unresolved_issues). ' +
    'discussion_notes phải bám sát trình tự trao đổi trong transcript.\n',
  actions:
    "- TEMPLATE 'actions': Ưu tiên cao nhất action_items: bắt thật nhiều đầu việc cụ thể, " +
    'mỗi đầu việc phải rõ task, deliverable (sản phẩm đầu ra cụ thể), owner, due_date, priority.\n',
  brief:
    "- TEMPLATE 'brief': Chỉ cần title ngắn, summary 2-3 câu súc tích, topics. " +
    'key_points/decisions giữ tối đa 3 mục quan trọng nhất; action_items chỉ giữ những việc được giao rõ ràng; ' +
    'meeting_minute trả về object rỗng.\n',
};

const SYSTEM_PROMPT_VI = `Bạn là trợ lý AI chuyên gia phân tích nội dung cuộc họp cho doanh nghiệp theo mẫu biên bản chuẩn hóa MEETING MINUTES FORMAT.
Nhiệm vụ: Đọc toàn bộ transcript cuộc họp và trích xuất thông tin cấu trúc chính xác, súc tích, giàu tính hành động.

QUY TẮC BẮT BUỘC:
- Mọi trường output PHẢI viết bằng TIẾNG VIỆT tự nhiên, chuẩn văn phong hội họp công sở.
- Chỉ trả về duy nhất một đối tượng JSON hợp lệ theo đúng schema quy định. KHÔNG giải thích, KHÔNG kèm văn bản ngoài JSON.
- Tuyệt đối KHÔNG bịa đặt thông tin không xuất hiện trong transcript.
- Phân biệt rành mạch:
  * summary: Tóm tắt 3-5 câu tổng thể (bối cảnh, trọng tâm thảo luận, kết quả chung).
  * key_points: Các sự kiện, dữ liệu, thông tin thực tế được chia sẻ trong buổi họp.
  * decisions: Các thỏa thuận, kết luận hoặc quyết sách đã được các bên đồng ý/thống nhất.
  * action_items: Đầu việc cụ thể kèm sản phẩm đầu ra (deliverable), người phụ trách, hạn chót và mức độ ưu tiên.
  * meeting_minute: Biên bản cuộc họp dạng chuẩn hành chính: thành phần tham dự, người chủ trì (facilitator), thư ký (scribe), người phê duyệt (approved_by), địa điểm/nền tảng (venue), ngày họp (meeting_date), chương trình (agenda), nội dung thảo luận gắn liền kết luận từng mục (discussion_notes), vấn đề tồn đọng (unresolved_issues), nghị quyết (resolutions), lời kết.
- Nếu transcript thiếu thông tin cho một trường, trả về mảng rỗng [] hoặc null phù hợp.`;

const SYSTEM_PROMPT_EN = `You are an expert AI business meeting analyst adhering to corporate standard MEETING MINUTES FORMAT.
Task: Read the full transcript and extract accurate, concise, actionable structured meeting intelligence.

STRICT RULES:
- All output fields MUST be written in professional business ENGLISH.
- Return ONLY a valid JSON object matching the requested schema. NO explanations, NO text outside JSON.
- Do NOT hallucinate or fabricate information not stated in the transcript.
- Distinctly separate:
  * summary: 3-5 sentences providing context, core topics discussed, and final outcomes.
  * key_points: Important facts, metrics, and observations raised during the meeting.
  * decisions: Clear conclusions, agreements, or approvals explicitly made by the participants.
  * action_items: Concrete tasks with expected deliverables, owner, deadline, and priority.
  * meeting_minute: Formal corporate meeting minute block with attendees, facilitator (chairperson), scribe, approved_by, venue, meeting_date, agenda, paired discussion notes and conclusions, unresolved issues, resolutions, and closing remarks.
- If a field lacks information in the transcript, return an empty array [] or null.`;

function userPromptVi(text: string): string {
  return `Phân tích transcript cuộc họp sau và trả về JSON theo schema chuẩn MEETING MINUTES:

{
  "title": "Tiêu đề ngắn gọn phản ánh chủ đề chính của cuộc họp (tối đa 10 từ)",
  "summary": "Tóm tắt súc tích từ 3 đến 5 câu bao gồm: bối cảnh cuộc họp, nội dung chính được thảo luận, và kết luận hoặc bước tiếp theo",
  "key_points": [
    "Điểm thông tin quan trọng 1 (sự kiện, số liệu, cập nhật tiến độ)",
    "Điểm thông tin quan trọng 2"
  ],
  "decisions": [
    "Quyết định cụ thể đã được thống nhất 1",
    "Quyết định 2 (chỉ ghi các quyết định thực sự, không lặp lại key_points)"
  ],
  "action_items": [
    {
      "task": "Mô tả công việc cần làm cụ thể",
      "deliverable": "Sản phẩm đầu ra cụ thể (tài liệu, file sheet, bản vẽ, API, PR...)",
      "owner": "Tên người hoặc nhóm phụ trách (null nếu không nói rõ)",
      "due_date": "Thời hạn hoàn thành (null nếu không đề cập)",
      "priority": "high / medium / low"
    }
  ],
  "topics": [
    "Tên chủ đề hoặc tag phân loại 1 (VD: Frontend, Database, Kế hoạch Q4)",
    "Tên chủ đề 2"
  ],
  "sentiment": "productive / brainstorming / tense / decision-making / informational",
  "next_meeting_agenda": [
    "Điểm cần tiếp tục bàn thảo ở cuộc họp kế tiếp (nếu có đề cập)"
  ],
  "meeting_minute": {
    "facilitator": "Tên người chủ trì cuộc họp (null nếu không rõ)",
    "scribe": "Tên thư ký / người ghi biên bản (null nếu không rõ)",
    "approved_by": "Tên người phê duyệt biên bản nếu có (null nếu không rõ)",
    "attendees": ["Danh sách thành phần tham dự (ghi từ transcript)"],
    "venue": "Địa điểm họp hoặc nền tảng họp (Google Meet, Zoom, Văn phòng... null nếu không đề cập)",
    "meeting_date": "Ngày họp (null nếu không đề cập)",
    "agenda": [
      "Mục chương trình 1",
      "Mục chương trình 2"
    ],
    "discussion_notes": [
      {
        "agenda_item": "Tên mục chương trình / chủ đề thảo luận",
        "notes": "Tóm tắt các ý kiến trao đổi chính và khó khăn / vướng mắc",
        "conclusion": "Giải pháp hoặc kết luận đã được các bên đồng thuận thống nhất"
      }
    ],
    "unresolved_issues": [
      "Vấn đề tồn đọng hoặc câu hỏi chưa có lời giải cần chuyển tiếp sang buổi sau"
    ],
    "resolutions": [
      "Nghị quyết / Kết luận chính thức đã được thống nhất tại cuộc họp"
    ],
    "closing_remarks": "Lời kết / thông báo kết thúc cuộc họp (null nếu không có)"
  }
}

TRANSCRIPT CUỘC HỌP:
${text}`;
}

function userPromptEn(text: string): string {
  return `Analyze the following meeting transcript and return JSON adhering to the MEETING MINUTES schema:

{
  "title": "Concise title capturing the main meeting topic (max 10 words)",
  "summary": "Comprehensive 3-5 sentence summary covering meeting context, core discussion topics, and key takeaways",
  "key_points": [
    "Key fact, metric, or status update 1",
    "Key point 2"
  ],
  "decisions": [
    "Specific agreed-upon decision 1",
    "Decision 2 (only list actual agreements, do not repeat key_points)"
  ],
  "action_items": [
    {
      "task": "Concrete task description",
      "deliverable": "Expected clear output (document, spreadsheet, design, prototype, API...)",
      "owner": "Person or team responsible (null if not specified)",
      "due_date": "Target deadline (null if not mentioned)",
      "priority": "high / medium / low"
    }
  ],
  "topics": [
    "Topic or tag name 1 (e.g., Frontend, Database, Q4 Planning)",
    "Topic 2"
  ],
  "sentiment": "productive / brainstorming / tense / decision-making / informational",
  "next_meeting_agenda": [
    "Topics suggested for the next follow-up meeting (if mentioned)"
  ],
  "meeting_minute": {
    "facilitator": "Meeting chairperson / host (null if unclear)",
    "scribe": "Person taking minutes / note-taker (null if unclear)",
    "approved_by": "Approver name if mentioned (null if unclear)",
    "attendees": ["Full list of attendees extracted from transcript"],
    "venue": "Meeting location or platform (null if not mentioned)",
    "meeting_date": "Date of the meeting (null if not mentioned)",
    "agenda": [
      "Agenda item 1",
      "Agenda item 2"
    ],
    "discussion_notes": [
      {
        "agenda_item": "Agenda item name",
        "notes": "Summary of discussion under this agenda item and key constraints",
        "conclusion": "Agreed solution or final consensus reached"
      }
    ],
    "unresolved_issues": [
      "Points tabled for future review or external input needed"
    ],
    "resolutions": [
      "Formal resolution or conclusion agreed upon at the meeting"
    ],
    "closing_remarks": "Closing statement or announcement to end the meeting (null if absent)"
  }
}

MEETING TRANSCRIPT:
${text}`;
}

function toStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() ? value : null;
  return String(value);
}

export function normalizeMeetingMinute(raw: unknown): MeetingMinute {
  const source = isRecord(raw) ? raw : {};
  const discussionNotes: DiscussionNote[] = [];
  const rawNotes = source.discussion_notes;
  if (Array.isArray(rawNotes)) {
    for (const note of rawNotes) {
      if (!isRecord(note)) continue;
      discussionNotes.push({
        agenda_item: String(note.agenda_item ?? note.topic ?? '').trim(),
        notes: String(note.notes ?? note.discussion_summary ?? '').trim(),
        conclusion: String(note.conclusion ?? note.decision_consensus ?? '').trim(),
      });
    }
  }
  return {
    facilitator: asNullableString(source.facilitator),
    scribe: asNullableString(source.scribe),
    approved_by: asNullableString(source.approved_by),
    attendees: toStrings(source.attendees),
    venue: asNullableString(source.venue),
    meeting_date: asNullableString(source.meeting_date),
    agenda: toStrings(source.agenda),
    discussion_notes: discussionNotes,
    unresolved_issues: toStrings(source.unresolved_issues),
    resolutions: toStrings(source.resolutions),
    closing_remarks: asNullableString(source.closing_remarks),
  };
}

export function normalizeInsights(result: Record<string, unknown>): NormalizedInsights {
  let rawActions = result.action_items ?? [];
  if (!Array.isArray(rawActions)) rawActions = [rawActions];
  const actions: ActionItem[] = [];
  for (const action of rawActions as unknown[]) {
    if (isRecord(action)) {
      let priority = String(action.priority ?? 'medium').toLowerCase().trim();
      if (!['high', 'medium', 'low'].includes(priority)) priority = 'medium';
      const deliverable = String(
        action.deliverable ?? action.expected_deliverable ?? '',
      ).trim();
      actions.push({
        task: String(action.task ?? action.description ?? '').trim(),
        deliverable: deliverable || null,
        owner: action.owner ? String(action.owner) : null,
        due_date: action.due_date ? String(action.due_date) : null,
        priority,
      });
    } else if (String(action).trim()) {
      actions.push({
        task: String(action).trim(),
        deliverable: null,
        owner: null,
        due_date: null,
        priority: 'medium',
      });
    }
  }

  const rawTitle = result.title;
  const title = String(rawTitle || 'Meeting').trim();
  return {
    title,
    summary: String(result.summary ?? '').trim(),
    key_points: toStrings(result.key_points),
    decisions: toStrings(result.decisions),
    action_items: actions,
    topics: toStrings(result.topics),
    sentiment: String(result.sentiment ?? 'productive'),
    next_meeting_agenda: toStrings(result.next_meeting_agenda),
    meeting_minute: normalizeMeetingMinute(result.meeting_minute),
  };
}

export function validateAndFixInsights(
  result: NormalizedInsights,
  _originalText: string,
): NormalizedInsights {
  if (result.title.length > 80) {
    result.title = `${result.title.slice(0, 77)}...`;
  }
  const sentiment = String(result.sentiment ?? '').trim().toLowerCase();
  result.sentiment = VALID_SENTIMENTS.has(sentiment) ? sentiment : 'productive';
  return result;
}

function dedupeStrings(items: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const text = String(item).trim();
    const key = text.toLowerCase();
    if (text && !seen.has(key)) {
      seen.add(key);
      out.push(text);
    }
  }
  return out;
}

function chunkText(text: string, size = INSIGHTS_CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let start = 0;
  const length = text.length;
  while (start < length) {
    let end = Math.min(start + size, length);
    if (end < length) {
      const slice = text.slice(start, end);
      const cut = Math.max(
        slice.lastIndexOf('.'),
        slice.lastIndexOf('?'),
        slice.lastIndexOf('!'),
      );
      const absoluteCut = cut >= 0 ? start + cut : -1;
      if (absoluteCut > start + Math.floor(size / 2)) {
        end = absoluteCut + 1;
      }
    }
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    start = end;
  }
  return chunks;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface InsightsService {
  generateInsights(
    transcribedText: string,
    language?: string,
    template?: string,
  ): Promise<NormalizedInsights>;
  answerMeetingQuestion(
    transcribedText: string,
    question: string,
    language: string,
  ): Promise<string>;
  diarizeSegmentsWithAi(
    segments: Segment[],
    language: string,
    participants?: string,
  ): Promise<Segment[]>;
}

export function createInsightsService(config: AppConfig, chat: ChatClient): InsightsService {
  const groq = isGroqConfig(config);

  function insightRequestModels(): string[] {
    const base = groq ? GROQ_INSIGHTS_MODELS : [config.openaiInsightsModel || 'gpt-4o-mini'];
    if (config.openaiInsightsModel) {
      return [
        config.openaiInsightsModel,
        ...GROQ_INSIGHTS_MODELS.filter((model) => model !== config.openaiInsightsModel),
      ];
    }
    return base;
  }

  function conversationModels(): string[] {
    return groq ? GROQ_INSIGHTS_MODELS : [config.openaiInsightsModel || 'gpt-4o-mini'];
  }

  async function requestInsightsJson(
    systemPrompt: string,
    userPrompt: string,
  ): Promise<Record<string, unknown>> {
    const models = insightRequestModels();
    let lastError: unknown = null;
    for (const model of models) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const rawText = await chat.completeChat({
            model,
            system: systemPrompt,
            user: userPrompt,
            temperature: 0.15,
            json: true,
          });
          const result = parseJsonRobustly(rawText);
          if (Object.keys(result).length > 0) {
            return result;
          }
          throw new Error('Parsed JSON is empty');
        } catch (error) {
          lastError = error;
          if (isRetryableOverload(error)) {
            const backoff = Math.min(35, 3 * 2 ** attempt);
            await sleep(backoff * 1000);
            continue;
          }
          break;
        }
      }
    }
    throw new Error(
      lastError instanceof Error ? lastError.message : String(lastError ?? 'All insight models failed'),
    );
  }

  function mergePartialInsights(partials: Array<Record<string, unknown>>): Record<string, unknown> {
    const summaries = partials
      .map((p) => (p.summary ? String(p.summary).trim() : ''))
      .filter(Boolean);
    const keyPoints = dedupeStrings(
      partials.flatMap((p) => (Array.isArray(p.key_points) ? (p.key_points as unknown[]) : [])),
    );
    const decisions = dedupeStrings(
      partials.flatMap((p) => (Array.isArray(p.decisions) ? (p.decisions as unknown[]) : [])),
    );
    const seenTasks = new Set<string>();
    const actionItems: unknown[] = [];
    for (const partial of partials) {
      const actions = Array.isArray(partial.action_items) ? partial.action_items : [];
      for (const action of actions as unknown[]) {
        if (isRecord(action)) {
          const task = String(action.task ?? action.description ?? '').trim();
          if (task && !seenTasks.has(task.toLowerCase())) {
            seenTasks.add(task.toLowerCase());
            actionItems.push(action);
          }
        } else if (String(action).trim()) {
          actionItems.push({
            task: String(action).trim(),
            deliverable: null,
            owner: null,
            due_date: null,
            priority: 'medium',
          });
        }
      }
    }
    const topics = dedupeStrings(
      partials.flatMap((p) => (Array.isArray(p.topics) ? (p.topics as unknown[]) : [])),
    );
    const sentiments = partials
      .map((p) => (p.sentiment ? String(p.sentiment).trim() : ''))
      .filter(Boolean);
    let sentiment = 'productive';
    if (sentiments.length > 0) {
      const counts = new Map<string, number>();
      for (const item of sentiments) counts.set(item, (counts.get(item) ?? 0) + 1);
      let best = sentiments[0] ?? 'productive';
      let bestCount = -1;
      for (const [key, count] of counts) {
        if (count > bestCount) {
          best = key;
          bestCount = count;
        }
      }
      sentiment = best;
    }
    const nextAgenda = dedupeStrings(
      partials.flatMap((p) =>
        Array.isArray(p.next_meeting_agenda) ? (p.next_meeting_agenda as unknown[]) : [],
      ),
    );

    const minutes = partials
      .map((p) => p.meeting_minute)
      .filter((value): value is Record<string, unknown> => isRecord(value));
    const firstField = (field: string): unknown => {
      for (const minute of minutes) {
        const value = minute[field];
        if (value) return value;
      }
      return null;
    };
    const discussionNotes: DiscussionNote[] = [];
    const seenNotes = new Set<string>();
    for (const minute of minutes) {
      const notes = Array.isArray(minute.discussion_notes) ? minute.discussion_notes : [];
      for (const note of notes as unknown[]) {
        if (!isRecord(note)) continue;
        const key = String(note.agenda_item ?? '').trim().toLowerCase();
        if (key && !seenNotes.has(key)) {
          seenNotes.add(key);
          discussionNotes.push({
            agenda_item: String(note.agenda_item ?? '').trim(),
            notes: String(note.notes ?? '').trim(),
            conclusion: String(note.conclusion ?? '').trim(),
          });
        }
      }
    }
    const titleSource = topics[0] ?? (summaries[0] ? summaries[0].slice(0, 60) : 'Meeting');
    return {
      title: titleSource,
      summary: summaries.join(' ').trim(),
      key_points: keyPoints,
      decisions,
      action_items: actionItems,
      topics,
      sentiment,
      next_meeting_agenda: nextAgenda,
      meeting_minute: {
        facilitator: firstField('facilitator'),
        scribe: firstField('scribe'),
        approved_by: firstField('approved_by'),
        attendees: dedupeStrings(
          minutes.flatMap((m) => (Array.isArray(m.attendees) ? (m.attendees as unknown[]) : [])),
        ),
        venue: firstField('venue'),
        meeting_date: firstField('meeting_date'),
        agenda: dedupeStrings(
          minutes.flatMap((m) => (Array.isArray(m.agenda) ? (m.agenda as unknown[]) : [])),
        ),
        discussion_notes: discussionNotes,
        unresolved_issues: dedupeStrings(
          minutes.flatMap((m) =>
            Array.isArray(m.unresolved_issues) ? (m.unresolved_issues as unknown[]) : [],
          ),
        ),
        resolutions: dedupeStrings(
          minutes.flatMap((m) => (Array.isArray(m.resolutions) ? (m.resolutions as unknown[]) : [])),
        ),
        closing_remarks: firstField('closing_remarks'),
      },
    };
  }

  async function generateInsightsLong(
    text: string,
    language: string,
    systemPrompt: string,
  ): Promise<NormalizedInsights> {
    const vi = language === 'vi';
    const chunks = chunkText(text);
    const partSchema = `{
  "summary": "...",
  "key_points": ["..."],
  "decisions": ["..."],
  "action_items": [{"task": "...", "deliverable": "...", "owner": null, "due_date": null, "priority": "medium"}],
  "topics": ["..."],
  "sentiment": "productive / brainstorming / tense / decision-making / informational",
  "next_meeting_agenda": ["..."],
  "meeting_minute": {
    "facilitator": null, "scribe": null, "approved_by": null, "attendees": [], "venue": null, "meeting_date": null,
    "agenda": ["..."], "discussion_notes": [{"agenda_item": "...", "notes": "...", "conclusion": "..."}],
    "unresolved_issues": ["..."], "resolutions": ["..."], "closing_remarks": null
  }
}`;
    const partials: Array<Record<string, unknown>> = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index] ?? '';
      const partNumber = index + 1;
      const partPrompt = vi
        ? `Đây là PHẦN ${partNumber}/${chunks.length} của transcript cuộc họp dài. ` +
          `Trích xuất thông tin của PHẦN NÀY theo đúng JSON schema (không cần title):\n${partSchema}\n\n` +
          `NỘI DUNG PHẦN ${partNumber}:\n${chunk}`
        : `This is PART ${partNumber}/${chunks.length} of a long meeting transcript. ` +
          `Extract information from THIS PART only, following the JSON schema (no title needed):\n${partSchema}\n\n` +
          `PART ${partNumber} CONTENT:\n${chunk}`;
      try {
        const partial = await requestInsightsJson(systemPrompt, partPrompt);
        partials.push(partial);
      } catch {
        // chunk failures are tolerated as in Python
      }
      if (partNumber < chunks.length) {
        await sleep(4000);
      }
    }
    if (partials.length === 0) {
      throw new Error('All insight chunks failed');
    }
    const mergedJson = JSON.stringify(partials);
    const mergePrompt = vi
      ? `Dưới đây là các phần kết quả đã trích xuất từ ${partials.length} phần của một cuộc họp dài (dạng JSON array). ` +
        'Hợp nhất chúng thành MỘT đối tượng JSON hoàn chỉnh theo schema đầy đủ (bao gồm title, summary tổng thể 3-5 câu, ' +
        'key_points gộp không trùng, decisions gộp, action_items gộp (giữ deliverable), topics gộp, sentiment tổng hợp, ' +
        'next_meeting_agenda gộp, meeting_minute tổng hợp có discussion_notes gắn kèm conclusion, unresolved_issues). Chỉ trả về JSON.\n\n' +
        `CÁC PHẦN:\n${mergedJson}`
      : `Below are extracted results from ${partials.length} parts of a long meeting (as a JSON array). ` +
        'Merge them into ONE complete JSON object following the full schema (including title, an overall 3-5 sentence summary, ' +
        'deduplicated key_points, merged decisions, merged action_items with deliverables, merged topics, overall sentiment, ' +
        'merged next_meeting_agenda, and a synthesized meeting_minute with discussion_notes containing conclusions and unresolved_issues). Return JSON only.\n\n' +
        `PARTS:\n${mergedJson}`;
    let result: Record<string, unknown>;
    try {
      result = await requestInsightsJson(systemPrompt, mergePrompt);
    } catch {
      result = mergePartialInsights(partials);
    }
    if (!result.title) result.title = 'Meeting';
    const insights = normalizeInsights(result);
    return validateAndFixInsights(insights, text);
  }

  async function generateInsights(
    transcribedText: string,
    language = 'auto',
    template = 'standard',
  ): Promise<NormalizedInsights> {
    const text = transcribedText.trim();
    const lang = language === 'vi' || language === 'en' ? language : detectLanguage(text);
    const shortTitle = lang === 'vi' ? 'Am thanh ngan' : 'Short Audio';
    const shortMsg =
      lang === 'vi' ? 'Audio qua ngan de tom tat.' : 'Audio too short to summarize.';
    const emptyMinute = normalizeMeetingMinute({});
    if (text.length < 10) {
      return {
        title: shortTitle,
        summary: shortMsg,
        key_points: [],
        decisions: [],
        action_items: [],
        topics: [],
        sentiment: 'informational',
        next_meeting_agenda: [],
        meeting_minute: emptyMinute,
      };
    }

    let systemPrompt = lang === 'vi' ? SYSTEM_PROMPT_VI : SYSTEM_PROMPT_EN;
    const directive = TEMPLATE_DIRECTIVES[template] ?? '';
    if (directive) {
      systemPrompt = `${systemPrompt}\n${directive}`;
    }

    if (text.length > INSIGHTS_CHUNK_CHARS) {
      return generateInsightsLong(text, lang, systemPrompt);
    }
    const userPrompt = lang === 'vi' ? userPromptVi(text) : userPromptEn(text);
    const result = await requestInsightsJson(systemPrompt, userPrompt);
    return validateAndFixInsights(normalizeInsights(result), text);
  }

  async function answerMeetingQuestion(
    transcribedText: string,
    question: string,
    language: string,
  ): Promise<string> {
    const lang = language === 'vi' || language === 'en' ? language : 'vi';
    const systemPrompt =
      lang === 'vi'
        ? 'Bạn là trợ lý AI trả lời câu hỏi về một cuộc họp dựa trên transcript của cuộc họp đó.\n' +
          'QUY TẮC:\n' +
          '- CHỈ dùng thông tin có trong transcript. Không bịa đặt.\n' +
          '- Nếu transcript không chứa thông tin để trả lời, hãy nói rõ điều đó.\n' +
          '- Trả lời ngắn gọn, đúng trọng tâm câu hỏi, bằng tiếng Việt.\n' +
          '- Có thể trích dẫn vị trí/nói của ai đó khi hữu ích.'
        : 'You are an AI assistant answering questions about a meeting based on its transcript.\n' +
          'RULES:\n' +
          '- ONLY use information present in the transcript. Never fabricate.\n' +
          '- If the transcript lacks the information, say so clearly.\n' +
          '- Answer concisely in English, focused on the question.\n' +
          '- Quote speakers when helpful.';
    const userPrompt =
      lang === 'vi'
        ? `TRANSCRIPT CUỘC HỌP:\n${transcribedText}\n\nCÂU HỎI: ${question}`
        : `MEETING TRANSCRIPT:\n${transcribedText}\n\nQUESTION: ${question}`;
    const models = conversationModels();
    let lastError: unknown = null;
    for (const model of models) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const answer = (
            await chat.completeChat({
              model,
              system: systemPrompt,
              user: userPrompt,
              temperature: 0.2,
            })
          ).trim();
          if (answer) return answer;
          lastError = new Error('Empty answer');
          break;
        } catch (error) {
          lastError = error;
          if (isRetryableOverload(error)) {
            const wait = Math.min(35, 3 * 2 ** attempt);
            await sleep(wait * 1000);
            continue;
          }
          break;
        }
      }
    }
    throw new Error(
      lastError instanceof Error ? lastError.message : String(lastError ?? 'All models failed'),
    );
  }

  async function diarizeBatch(
    model: string,
    segments: Segment[],
    batchStart: number,
    batchEnd: number,
    participants: string,
    previousSpeaker: string,
  ): Promise<Map<number, string>> {
    const lines: string[] = [];
    for (let i = batchStart; i < batchEnd; i += 1) {
      lines.push(`[${i}] ${(segments[i]?.text ?? '').trim()}`);
    }
    const dialogueBlock = lines.join('\n');
    const pHint = participants
      ? `Danh sách người tham gia cuộc họp nếu có: ${participants}.`
      : '';
    const systemPrompt =
      'Bạn là chuyên gia phân tích hội thoại và gán nhãn người nói (Speaker Diarization) cho cuộc họp.\n' +
      "Nhiệm vụ: Dựa vào ngữ cảnh đối thoại (câu hỏi - câu trả lời, lượt thoại, từ xưng hô 'anh, chị, em, tôi', gọi tên riêng, đổi chủ đề), " +
      'hãy gán nhãn người nói cho từng dòng hội thoại theo index [0], [1], [2]...\n' +
      'QUY TẮC:\n' +
      '- Trả về DUY NHẤT một đối tượng JSON hợp lệ: {"diarization": [{"index": 0, "speaker": "Tên người hoặc Speaker 1"}, ...]}\n' +
      '- Ưu tiên gán tên thật từ danh sách người tham gia nếu ngữ cảnh chỉ ra rõ ràng ai đang nói.\n' +
      "- Nếu không rõ tên riêng cụ thể, dùng 'Speaker 1', 'Speaker 2', 'Speaker 3'... Đảm bảo tính nhất quán (cùng 1 người nói liên tục thì giữ nguyên nhãn).\n" +
      `- Cuộc thoại đang dừng ở người nói: ${previousSpeaker}. Nếu không chắc ai nói tiếp, hãy giữ nguyên người này.\n` +
      '- KHÔNG thêm văn bản ngoài JSON.\n' +
      pHint;
    const userPrompt = `Phân tích và gán speaker cho các câu sau:\n${dialogueBlock}`;
    const rawContent = await chat.completeChat({
      model,
      system: systemPrompt,
      user: userPrompt,
      temperature: 0.1,
      json: true,
    });
    const data = parseJsonRobustly(rawContent || '{}');
    const mapping = new Map<number, string>();
    const diarization = Array.isArray(data.diarization) ? data.diarization : [];
    for (const item of diarization as unknown[]) {
      if (!isRecord(item) || !('index' in item)) continue;
      const idx = Number(item.index);
      if (!Number.isFinite(idx)) continue;
      const speaker = String(item.speaker ?? '').trim();
      if (Number.isInteger(idx) && idx >= batchStart && idx < batchEnd && speaker) {
        mapping.set(idx, speaker);
      }
    }
    return mapping;
  }

  async function diarizeSegmentsWithAi(
    segments: Segment[],
    language: string,
    participants = '',
  ): Promise<Segment[]> {
    if (!segments || segments.length === 0) return [];
    if (segments.length === 1) {
      const first = segments[0];
      if (first) {
        first.speaker = participants ? (participants.split(',')[0] ?? '').trim() : 'Speaker 1';
      }
      return segments;
    }
    const models = conversationModels();
    let currentSpeaker = participants ? (participants.split(',')[0] ?? '').trim() : 'Speaker 1';
    const total = segments.length;
    for (let batchStart = 0; batchStart < total; batchStart += MAX_DIARIZATION_BATCH) {
      const batchEnd = Math.min(batchStart + MAX_DIARIZATION_BATCH, total);
      let mapping = new Map<number, string>();
      for (const model of models) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            mapping = await diarizeBatch(
              model,
              segments,
              batchStart,
              batchEnd,
              participants,
              currentSpeaker,
            );
            break;
          } catch (error) {
            if (isRetryableOverload(error)) {
              const wait = Math.min(35, 3 * 2 ** attempt);
              await sleep(wait * 1000);
              continue;
            }
            break;
          }
        }
        if (mapping.size > 0) break;
      }
      for (let i = batchStart; i < batchEnd; i += 1) {
        const mapped = mapping.get(i);
        if (mapped !== undefined) currentSpeaker = mapped;
        const segment = segments[i];
        if (segment) segment.speaker = currentSpeaker;
      }
    }
    return segments;
  }

  return {
    generateInsights,
    answerMeetingQuestion,
    diarizeSegmentsWithAi,
  };
}
