"""Generate a formal meeting-minute .docx following the enterprise
MEETING MINUTES FORMAT: overview table, discussion/conclusion table,
action items tracker, and next steps / sign-off block."""
import io
from docx import Document
from docx.shared import Inches, Pt, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls

DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

OVERVIEW_FIELDS = [
    ("Meeting Title / Subject", "title"),
    ("Date & Time", "datetime"),
    ("Location / Platform", "venue"),
    ("Chairperson", "facilitator"),
    ("Note-Taker (Minute Keeper)", "scribe"),
    ("Attendees", "attendees"),
    ("Language / Duration", "lang_duration"),
    ("Meeting Sentiment", "sentiment"),
]

def _set_cell_background(cell, fill_hex="F1F5F9") -> None:
    """Set background color for a table cell."""
    try:
        shading = parse_xml(f'<w:shd {nsdecls("w")} w:fill="{fill_hex}"/>')
        cell._tc.get_or_add_tcPr().append(shading)
    except Exception:
        pass

def _cell_text(cell, value, bold=False, color=None) -> None:
    cell.text = str(value if value not in (None, "") else "—")
    if cell.paragraphs:
        p = cell.paragraphs[0]
        p.paragraph_format.space_before = Pt(2)
        p.paragraph_format.space_after = Pt(2)
        for run in p.runs:
            run.font.name = "Calibri"
            run.font.size = Pt(10)
            if bold:
                run.font.bold = True
            if color:
                run.font.color.rgb = color

def _add_table(doc, headers, col_widths=None):
    table = doc.add_table(rows=1, cols=len(headers))
    table.style = "Table Grid"
    table.autofit = False

    header_row = table.rows[0]
    for i, header in enumerate(headers):
        cell = header_row.cells[i]
        _cell_text(cell, header, bold=True)
        _set_cell_background(cell, "E2E8F0")

    if col_widths and len(col_widths) == len(headers):
        for row in table.rows:
            for i, w in enumerate(col_widths):
                row.cells[i].width = Inches(w)

    return table

def generate_meeting_minute_docx(meeting: dict) -> bytes:
    minute = meeting.get("meeting_minute") or {}
    action_items = meeting.get("action_items") or []
    topics = meeting.get("topics") or []

    doc = Document()

    # Document margins
    sections = doc.sections
    for section in sections:
        section.top_margin = Inches(0.8)
        section.bottom_margin = Inches(0.8)
        section.left_margin = Inches(0.8)
        section.right_margin = Inches(0.8)

    # Document Header
    title_p = doc.add_heading("MEETING MINUTES", level=1)
    title_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    for r in title_p.runs:
        r.font.name = "Calibri"
        r.font.size = Pt(20)
        r.font.bold = True
        r.font.color.rgb = RGBColor(0x0F, 0x17, 0x2A)

    sub_p = doc.add_paragraph(meeting.get("title") or "Untitled Meeting")
    sub_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    for r in sub_p.runs:
        r.font.name = "Calibri"
        r.font.size = Pt(12)
        r.font.italic = True
        r.font.color.rgb = RGBColor(0x47, 0x55, 0x69)

    doc.add_paragraph()  # Spacing

    # --- 1. Meeting Overview ---
    h1 = doc.add_heading("Meeting Overview", level=2)
    for r in h1.runs:
        r.font.name = "Calibri"
        r.font.size = Pt(14)
        r.font.color.rgb = RGBColor(0x1E, 0x29, 0x3B)

    created = (meeting.get("created_at") or "")[:10]
    duration = meeting.get("duration_seconds")
    duration_text = f"{duration // 60}m {duration % 60}s" if duration else "—"

    date_str = minute.get("meeting_date") or created or "—"
    if minute.get("start_time") and minute.get("end_time"):
        date_str += f" | {minute.get('start_time')} - {minute.get('end_time')}"

    values = {
        "title": meeting.get("title") or "Untitled",
        "datetime": date_str,
        "venue": minute.get("venue"),
        "facilitator": minute.get("facilitator"),
        "scribe": minute.get("scribe"),
        "attendees": ", ".join(minute.get("attendees") or []) or "—",
        "lang_duration": f"{(meeting.get('language') or 'vi').upper()} / {duration_text}",
        "sentiment": meeting.get("sentiment") or "—",
    }
    overview = _add_table(doc, ["Field", "Details"], col_widths=[2.2, 4.6])
    for label, key in OVERVIEW_FIELDS:
        row = overview.add_row()
        _cell_text(row.cells[0], label, bold=True)
        _cell_text(row.cells[1], values.get(key))
    if topics:
        row = overview.add_row()
        _cell_text(row.cells[0], "Topics & Tags", bold=True)
        _cell_text(row.cells[1], ", ".join(f"#{topic}" for topic in topics))

    doc.add_paragraph()

    # --- 2. Key Discussions & Final Conclusions ---
    h2 = doc.add_heading("Key Discussions & Final Conclusions", level=2)
    for r in h2.runs:
        r.font.name = "Calibri"
        r.font.size = Pt(14)
        r.font.color.rgb = RGBColor(0x1E, 0x29, 0x3B)

    notes = minute.get("discussion_notes") or []
    agenda = minute.get("agenda") or []
    resolutions = minute.get("resolutions") or []
    rows = notes if notes else [{"agenda_item": item, "notes": "", "conclusion": ""} for item in agenda]

    if rows or resolutions:
        discussions = _add_table(doc, ["No.", "Agenda & Discussion Summary", "Decision / Final Conclusion"], col_widths=[0.6, 3.8, 2.4])
        for index, item in enumerate(rows, start=1):
            row = discussions.add_row()
            _cell_text(row.cells[0], f"{index:02d}", bold=True)

            summary = (item.get("agenda_item") or "").strip()
            note = (item.get("notes") or "").strip()
            summary_content = f"{summary}\n{note}".strip() if note else summary
            _cell_text(row.cells[1], summary_content)

            # Matched conclusion or fallback to resolutions list
            conclusion = (item.get("conclusion") or "").strip()
            if not conclusion and index <= len(resolutions):
                conclusion = resolutions[index - 1]
            _cell_text(row.cells[2], conclusion or "—")

        # Any extra resolutions that were not attached to an agenda item
        for extra_index in range(len(rows), len(resolutions)):
            row = discussions.add_row()
            _cell_text(row.cells[0], f"{extra_index + 1:02d}", bold=True)
            _cell_text(row.cells[1], "—")
            _cell_text(row.cells[2], resolutions[extra_index])
    else:
        doc.add_paragraph("No discussion content was captured in the transcript.")

    doc.add_paragraph()

    # --- 3. Action Items Tracker ---
    h3 = doc.add_heading("Action Items Tracker", level=2)
    for r in h3.runs:
        r.font.name = "Calibri"
        r.font.size = Pt(14)
        r.font.color.rgb = RGBColor(0x1E, 0x29, 0x3B)

    if action_items:
        tracker = _add_table(doc, ["No.", "Action Item / Specific Task", "Expected Deliverable", "PIC (Owner)", "Deadline"], col_widths=[0.5, 2.5, 1.8, 1.1, 0.9])
        for index, action in enumerate(action_items, start=1):
            task = action.get("task") if isinstance(action, dict) else str(action)
            deliverable = action.get("deliverable") or action.get("expected_deliverable") if isinstance(action, dict) else None
            priority = (action.get("priority") or "").strip() if isinstance(action, dict) else ""
            row = tracker.add_row()
            _cell_text(row.cells[0], str(index), bold=True)
            _cell_text(row.cells[1], f"{task}{' [' + priority.upper() + ']' if priority else ''}")
            _cell_text(row.cells[2], deliverable or "—")
            _cell_text(row.cells[3], action.get("owner") if isinstance(action, dict) else None)
            _cell_text(row.cells[4], action.get("due_date") if isinstance(action, dict) else None)
    else:
        doc.add_paragraph("No action items were extracted from this meeting.")

    doc.add_paragraph()

    # --- 4. Next Steps & Adjournment ---
    h4 = doc.add_heading("Next Steps & Adjournment", level=2)
    for r in h4.runs:
        r.font.name = "Calibri"
        r.font.size = Pt(14)
        r.font.color.rgb = RGBColor(0x1E, 0x29, 0x3B)

    unresolved = minute.get("unresolved_issues") or minute.get("next_meeting_agenda") or meeting.get("next_meeting_agenda") or []
    approved_by = minute.get("approved_by") or minute.get("facilitator") or "N/A"
    scribe = minute.get("scribe") or "N/A"
    closing = minute.get("closing_remarks")

    footer = _add_table(doc, ["Field", "Details"], col_widths=[2.2, 4.6])
    row = footer.add_row()
    _cell_text(row.cells[0], "Unresolved Issues / Notes", bold=True)
    _cell_text(row.cells[1], "\n".join(f"• {item}" for item in unresolved) or "—")

    row = footer.add_row()
    _cell_text(row.cells[0], "Sign-off / Verification", bold=True)
    sign_off = f"Minute Prepared by: {scribe} | Approved by: {approved_by}"
    if closing:
        sign_off += f"\nClosing Remarks: {closing}"
    _cell_text(row.cells[1], sign_off)

    buffer = io.BytesIO()
    doc.save(buffer)
    return buffer.getvalue()
