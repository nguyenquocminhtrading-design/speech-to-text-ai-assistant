import asyncio
import json
import logging
import os
import re
import shutil
import tempfile
from pathlib import Path
from typing import Any
from dotenv import load_dotenv
from openai import AsyncOpenAI
from audio_service import process_audio_for_transcription
from stt_providers import TranscriptionUnavailable, transcribe_chunk_with_fallback

load_dotenv()
logger = logging.getLogger(__name__)

# Groq model fallback chain for insights (tried in order if previous is overloaded)
GROQ_INSIGHTS_MODELS = [
    "qwen/qwen3.8-27b",
    "openai/gpt-oss-20b",
    "openai/gpt-oss-120b",
]

def detect_language(text: str) -> str:
    """Detect whether text is predominantly Vietnamese or English."""
    if not text or not text.strip():
        return "vi"
    # Distinct Vietnamese vowels and tone accents
    vn_pattern = re.compile(r"[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]", re.IGNORECASE)
    vn_matches = len(vn_pattern.findall(text))
    words = text.split()
    if vn_matches >= 2 or (len(words) > 0 and (vn_matches / len(words)) > 0.04):
        return "vi"
    vn_words = {
        "và", "là", "của", "có", "trong", "được", "cho", "với", "không", "này",
        "về", "người", "đã", "khi", "để", "thì", "các", "tại", "sẽ", "nhưng",
        "anh", "chị", "em", "tôi", "họ", "mình", "buổi", "họp", "báo", "cáo",
        "thực", "hiện", "tiếp", "tục", "thống", "nhất"
    }
    words_lower = [w.strip().lower() for w in re.findall(r"\w+", text)]
    vn_word_count = sum(1 for w in words_lower if w in vn_words)
    if vn_word_count >= 2:
        return "vi"
    return "en"

def get_client() -> AsyncOpenAI:
    api_key = os.getenv("GROQ_API_KEY") or os.getenv("OPENAI_API_KEY")
    if not api_key:
        raise RuntimeError("No API key configured. Set GROQ_API_KEY or OPENAI_API_KEY in .env")
    base_url = os.getenv("GROQ_BASE_URL")
    timeout = float(os.getenv("OPENAI_TIMEOUT_SECONDS", "120"))
    kwargs: dict[str, Any] = {"api_key": api_key, "timeout": timeout}
    if base_url:
        kwargs["base_url"] = base_url
    return AsyncOpenAI(**kwargs)

def _is_groq() -> bool:
    return "groq" in os.getenv("GROQ_BASE_URL", "").lower()

def _is_retryable_overload(exc: Exception) -> bool:
    status = getattr(exc, "status_code", None)
    message = str(exc).lower()
    return status in {429, 503} or any(term in message for term in ("429", "503", "overload", "rate limit"))

def _parse_json_robustly(content: str) -> dict[str, Any]:
    """
    Parse JSON returned by LLM with automatic repair for markdown fences,
    unclosed brackets, trailing commas, or truncated responses.
    """
    if not content or not content.strip():
        return {}
    text = content.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
        text = text.strip()

    try:
        return json.loads(text)
    except Exception:
        pass

    first_brace = text.find("{")
    last_brace = text.rfind("}")
    if first_brace != -1:
        candidate = text[first_brace:last_brace + 1] if last_brace > first_brace else text[first_brace:]
    else:
        candidate = text

    try:
        return json.loads(candidate)
    except Exception:
        pass

    # Clean trailing commas: e.g. [1, 2, ] -> [1, 2]
    cleaned = re.sub(r",\s*([\]}])", r"\1", candidate)

    # Balance missing brackets or braces if truncated by token limit
    open_sq = cleaned.count("[")
    close_sq = cleaned.count("]")
    if open_sq > close_sq:
        cleaned += "]" * (open_sq - close_sq)

    open_cur = cleaned.count("{")
    close_cur = cleaned.count("}")
    if open_cur > close_cur:
        cleaned += "}" * (open_cur - close_cur)

    try:
        return json.loads(cleaned)
    except Exception as exc:
        logger.warning("Robust JSON parse fallback failed: %s", exc)
        return {}

async def _transcribe_single_audio_file(client: AsyncOpenAI, file_path: str, kwargs: dict[str, Any]) -> dict[str, Any]:
    """Transcribes a single audio chunk with retries."""
    for attempt in range(3):
        try:
            with open(file_path, "rb") as audio_file:
                transcript = await client.audio.transcriptions.create(file=audio_file, **kwargs)
            segments = []
            for seg in (transcript.segments or []):
                text = (seg.text or "").strip()
                if text:
                    segments.append({
                        "start": float(seg.start),
                        "end": float(seg.end),
                        "text": text,
                        "speaker": "Speaker 1",
                    })
            detected_lang = getattr(transcript, "language", None)
            return {
                "text": (transcript.text or "").strip(),
                "segments": segments,
                "language": detected_lang,
            }
        except Exception:
            if attempt == 2:
                logger.exception("Transcription failed for chunk %s after 3 attempts", file_path)
                raise
            wait = 2 ** attempt
            logger.warning("Transcription attempt %d failed, retrying in %ds", attempt + 1, wait)
            await asyncio.sleep(wait)

async def transcribe_audio_file(file_path: str, language: str = "auto", vocabulary_hint: str = "") -> dict[str, Any]:
    """
    Transcribe audio via provider chain (Groq -> local faster-whisper -> Zipformer),
    with per-chunk checkpointing and accurate timestamp offsets.
    """
    if language not in {"vi", "en", "auto"}:
        language = "auto"

    prompt_vi = (
        "Đây là transcript cuộc họp doanh nghiệp tiếng Việt. "
        "Giữ nguyên tên người, tên công ty, số liệu, thuật ngữ kỹ thuật (API, frontend, backend, sprint, bug, deploy...). "
        "Phân đoạn đúng theo câu. Giữ đúng dấu câu và chính tả."
    )
    prompt_en = (
        "This is a business meeting recording. "
        "Preserve proper nouns, company names, numbers, technical terms (API, frontend, backend, sprint, bug, deploy...). "
        "Segment by sentence. Maintain punctuation and speaker changes."
    )
    prompt_auto = (
        "Đây là transcript cuộc họp doanh nghiệp (Corporate meeting recording). "
        "Preserve proper nouns, company names, numbers, technical terms (API, sprint, deploy). "
        "Giữ nguyên tên riêng, số liệu, thuật ngữ kỹ thuật."
    )
    if language == "vi":
        base_prompt = os.getenv("OPENAI_TRANSCRIPTION_PROMPT_VI", prompt_vi)
    elif language == "en":
        base_prompt = os.getenv("OPENAI_TRANSCRIPTION_PROMPT_EN", prompt_en)
    else:
        base_prompt = prompt_auto
    if vocabulary_hint and vocabulary_hint.strip():
        final_prompt = f"{base_prompt} Thành viên tham gia và từ khóa quan trọng: {vocabulary_hint.strip()[:800]}."
    else:
        final_prompt = base_prompt

    source = Path(file_path)
    progress_path = source.with_name(source.name + ".stt_progress.json")
    progress: dict[str, Any] = {}
    try:
        if progress_path.is_file() and source.is_file():
            loaded = json.loads(progress_path.read_text(encoding="utf-8"))
            if (
                loaded.get("source_size") == source.stat().st_size
                and loaded.get("source_mtime") == source.stat().st_mtime
            ):
                progress = loaded
    except Exception:
        progress = {}
    progress.setdefault("chunks", {})
    if source.is_file():
        progress["source_size"] = source.stat().st_size
        progress["source_mtime"] = source.stat().st_mtime

    work_dir = Path(tempfile.mkdtemp(prefix="stt_audio_pipeline_"))
    try:
        chunks = process_audio_for_transcription(file_path, work_dir)
        all_texts: list[str] = []
        all_segments: list[dict[str, Any]] = []
        detected_languages: list[str] = []
        provider_names: list[str] = []
        device_names: list[str] = []
        for chunk_index, chunk_info in enumerate(chunks):
            c_path = str(chunk_info["path"])
            offset = float(chunk_info.get("offset", 0.0))
            key = str(chunk_index)
            cached = progress["chunks"].get(key)
            used_cache = isinstance(cached, dict) and cached.get("text") is not None
            if used_cache:
                chunk_result = cached
            else:
                try:
                    chunk_result = await transcribe_chunk_with_fallback(
                        c_path,
                        language=language,
                        prompt=final_prompt,
                        vocabulary_hint=vocabulary_hint,
                    )
                except TranscriptionUnavailable as exc:
                    raise RuntimeError(f"STT unavailable: {exc}") from exc
                progress["chunks"][key] = chunk_result
                try:
                    progress_path.write_text(json.dumps(progress, ensure_ascii=False), encoding="utf-8")
                except OSError:
                    logger.warning("Could not write STT checkpoint %s", progress_path)
            if chunk_result.get("text"):
                all_texts.append(str(chunk_result["text"]))
            if chunk_result.get("language"):
                detected_languages.append(str(chunk_result["language"]))
            if chunk_result.get("provider"):
                provider_names.append(str(chunk_result["provider"]))
            if chunk_result.get("device"):
                device_names.append(str(chunk_result["device"]))
            for seg in chunk_result.get("segments") or []:
                text = (seg.get("text") or "").strip()
                if not text:
                    continue
                all_segments.append(
                    {
                        "start": round(float(seg.get("start", 0.0)) + offset, 2),
                        "end": round(float(seg.get("end", 0.0)) + offset, 2),
                        "text": text,
                        "speaker": seg.get("speaker", "Speaker 1"),
                    }
                )
            if (
                not used_cache
                and chunk_index + 1 < len(chunks)
                and chunk_result.get("provider") == "groq"
            ):
                await asyncio.sleep(4)

        full_text = " ".join(all_texts).strip()
        if language in {"vi", "en"}:
            resolved_language = language
        elif detected_languages:
            raw_lang = detected_languages[0].lower()
            if "vi" in raw_lang or "viet" in raw_lang:
                resolved_language = "vi"
            elif "en" in raw_lang or "engl" in raw_lang:
                resolved_language = "en"
            else:
                resolved_language = detect_language(full_text)
        else:
            resolved_language = detect_language(full_text)
        try:
            progress_path.unlink(missing_ok=True)
        except OSError:
            pass
        return {
            "text": full_text,
            "segments": all_segments,
            "language": resolved_language,
            "provider_used": ",".join(dict.fromkeys(provider_names)) or None,
            "device_used": ",".join(dict.fromkeys(device_names)) or None,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


MAX_DIARIZATION_BATCH = 100

TEMPLATE_DIRECTIVES = {
    "standard": "",
    "minutes": (
        "- TEMPLATE 'minutes': Ưu tiên cao nhất việc sinh meeting_minute đầy đủ, chi tiết "
        "(agenda, discussion_notes theo từng mục có conclusion, resolutions, facilitator, scribe, attendees, unresolved_issues). "
        "discussion_notes phải bám sát trình tự trao đổi trong transcript.\n"
    ),
    "actions": (
        "- TEMPLATE 'actions': Ưu tiên cao nhất action_items: bắt thật nhiều đầu việc cụ thể, "
        "mỗi đầu việc phải rõ task, deliverable (sản phẩm đầu ra cụ thể), owner, due_date, priority.\n"
    ),
    "brief": (
        "- TEMPLATE 'brief': Chỉ cần title ngắn, summary 2-3 câu súc tích, topics. "
        "key_points/decisions giữ tối đa 3 mục quan trọng nhất; action_items chỉ giữ những việc được giao rõ ràng; "
        "meeting_minute trả về object rỗng.\n"
    ),
}

async def answer_meeting_question(transcribed_text: str, question: str, language: str) -> str:
    """Answer a question about a meeting using only its transcript as context."""
    if language not in {"vi", "en"}:
        language = "vi"
    if language == "vi":
        system_prompt = (
            "Bạn là trợ lý AI trả lời câu hỏi về một cuộc họp dựa trên transcript của cuộc họp đó.\n"
            "QUY TẮC:\n"
            "- CHỈ dùng thông tin có trong transcript. Không bịa đặt.\n"
            "- Nếu transcript không chứa thông tin để trả lời, hãy nói rõ điều đó.\n"
            "- Trả lời ngắn gọn, đúng trọng tâm câu hỏi, bằng tiếng Việt.\n"
            "- Có thể trích dẫn vị trí/nói của ai đó khi hữu ích."
        )
        user_prompt = f"TRANSCRIPT CUỘC HỌP:\n{transcribed_text}\n\nCÂU HỎI: {question}"
    else:
        system_prompt = (
            "You are an AI assistant answering questions about a meeting based on its transcript.\n"
            "RULES:\n"
            "- ONLY use information present in the transcript. Never fabricate.\n"
            "- If the transcript lacks the information, say so clearly.\n"
            "- Answer concisely in English, focused on the question.\n"
            "- Quote speakers when helpful."
        )
        user_prompt = f"MEETING TRANSCRIPT:\n{transcribed_text}\n\nQUESTION: {question}"

    client = get_client()
    models_to_try = GROQ_INSIGHTS_MODELS if _is_groq() else [os.getenv("OPENAI_INSIGHTS_MODEL", "gpt-4o-mini")]
    last_exc: Exception | None = None
    for model in models_to_try:
        for attempt in range(3):
            try:
                response = await client.chat.completions.create(
                    model=model,
                    messages=[
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                    temperature=0.2,
                )
                answer = (response.choices[0].message.content or "").strip()
                if answer:
                    return answer
                last_exc = RuntimeError("Empty answer")
                break
            except Exception as exc:
                last_exc = exc
                if _is_retryable_overload(exc):
                    wait = min(35, 3 * (2 ** attempt))
                    logger.warning("Meeting answer model %s rate limited (attempt %d/3); retry in %ds", model, attempt + 1, wait)
                    await asyncio.sleep(wait)
                    continue
                logger.warning("Meeting answer with %s failed: %s", model, exc)
                break
    raise RuntimeError(str(last_exc or "All models failed"))

async def _diarize_batch(client: AsyncOpenAI, model: str, segments: list[dict[str, Any]], batch_start: int, batch_end: int, participants: str, previous_speaker: str) -> dict[int, str]:
    """Ask the LLM to label one window of the dialogue; returns {global_index: speaker}."""
    lines = [f"[{i}] {segments[i].get('text', '').strip()}" for i in range(batch_start, batch_end)]
    dialogue_block = "\n".join(lines)
    p_hint = f"Danh sách người tham gia cuộc họp nếu có: {participants}." if participants else ""
    system_prompt = (
        "Bạn là chuyên gia phân tích hội thoại và gán nhãn người nói (Speaker Diarization) cho cuộc họp.\n"
        "Nhiệm vụ: Dựa vào ngữ cảnh đối thoại (câu hỏi - câu trả lời, lượt thoại, từ xưng hô 'anh, chị, em, tôi', gọi tên riêng, đổi chủ đề), "
        "hãy gán nhãn người nói cho từng dòng hội thoại theo index [0], [1], [2]...\n"
        "QUY TẮC:\n"
        "- Trả về DUY NHẤT một đối tượng JSON hợp lệ: {\"diarization\": [{\"index\": 0, \"speaker\": \"Tên người hoặc Speaker 1\"}, ...]}\n"
        "- Ưu tiên gán tên thật từ danh sách người tham gia nếu ngữ cảnh chỉ ra rõ ràng ai đang nói.\n"
        "- Nếu không rõ tên riêng cụ thể, dùng 'Speaker 1', 'Speaker 2', 'Speaker 3'... Đảm bảo tính nhất quán (cùng 1 người nói liên tục thì giữ nguyên nhãn).\n"
        f"- Cuộc thoại đang dừng ở người nói: {previous_speaker}. Nếu không chắc ai nói tiếp, hãy giữ nguyên người này.\n"
        "- KHÔNG thêm văn bản ngoài JSON.\n"
        f"{p_hint}"
    )
    user_prompt = f"Phân tích và gán speaker cho các câu sau:\n{dialogue_block}"
    response = await client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        temperature=0.1,
        response_format={"type": "json_object"},
    )
    raw_content = response.choices[0].message.content or "{}"
    data = _parse_json_robustly(raw_content)
    mapping: dict[int, str] = {}
    for item in data.get("diarization", []):
        if "index" not in item:
            continue
        try:
            idx = int(item["index"])
        except (TypeError, ValueError):
            continue
        speaker = str(item.get("speaker") or "").strip()
        if batch_start <= idx < batch_end and speaker:
            mapping[idx] = speaker
    return mapping

async def diarize_segments_with_ai(segments: list[dict[str, Any]], language: str, participants: str = "") -> list[dict[str, Any]]:
    """Analyzes conversation context, dialogue turn-taking, and mentions to assign speakers to each segment."""
    if not segments:
        return []
    if len(segments) == 1:
        spk = participants.split(",")[0].strip() if participants else "Speaker 1"
        segments[0]["speaker"] = spk
        return segments

    client = get_client()
    models_to_try = GROQ_INSIGHTS_MODELS if _is_groq() else [os.getenv("OPENAI_INSIGHTS_MODEL", "gpt-4o-mini")]
    current_speaker = participants.split(",")[0].strip() if participants else "Speaker 1"
    total = len(segments)
    for batch_start in range(0, total, MAX_DIARIZATION_BATCH):
        batch_end = min(batch_start + MAX_DIARIZATION_BATCH, total)
        mapping: dict[int, str] = {}
        for model in models_to_try:
            for attempt in range(3):
                try:
                    mapping = await _diarize_batch(client, model, segments, batch_start, batch_end, participants, current_speaker)
                    if mapping:
                        logger.info("Speaker diarization succeeded with model=%s batch=%d-%d", model, batch_start, batch_end)
                    break
                except Exception as exc:
                    if _is_retryable_overload(exc):
                        wait = min(35, 3 * (2 ** attempt))
                        logger.warning("Diarization model %s rate limited (attempt %d/3); retry in %ds", model, attempt + 1, wait)
                        await asyncio.sleep(wait)
                        continue
                    logger.warning("Diarization attempt with %s failed: %s", model, exc)
                    break
            if mapping:
                break
        for i in range(batch_start, batch_end):
            if i in mapping:
                current_speaker = mapping[i]
            segments[i]["speaker"] = current_speaker
    return segments

SYSTEM_PROMPT_VI = """Bạn là trợ lý AI chuyên gia phân tích nội dung cuộc họp cho doanh nghiệp theo mẫu biên bản chuẩn hóa MEETING MINUTES FORMAT.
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
- Nếu transcript thiếu thông tin cho một trường, trả về mảng rỗng [] hoặc null phù hợp."""

SYSTEM_PROMPT_EN = """You are an expert AI business meeting analyst adhering to corporate standard MEETING MINUTES FORMAT.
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
- If a field lacks information in the transcript, return an empty array [] or null."""

USER_PROMPT_VI = """Phân tích transcript cuộc họp sau và trả về JSON theo schema chuẩn MEETING MINUTES:

{{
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
    {{
      "task": "Mô tả công việc cần làm cụ thể",
      "deliverable": "Sản phẩm đầu ra cụ thể (tài liệu, file sheet, bản vẽ, API, PR...)",
      "owner": "Tên người hoặc nhóm phụ trách (null nếu không nói rõ)",
      "due_date": "Thời hạn hoàn thành (null nếu không đề cập)",
      "priority": "high / medium / low"
    }}
  ],
  "topics": [
    "Tên chủ đề hoặc tag phân loại 1 (VD: Frontend, Database, Kế hoạch Q4)",
    "Tên chủ đề 2"
  ],
  "sentiment": "productive / brainstorming / tense / decision-making / informational",
  "next_meeting_agenda": [
    "Điểm cần tiếp tục bàn thảo ở cuộc họp kế tiếp (nếu có đề cập)"
  ],
  "meeting_minute": {{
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
      {{
        "agenda_item": "Tên mục chương trình / chủ đề thảo luận",
        "notes": "Tóm tắt các ý kiến trao đổi chính và khó khăn / vướng mắc",
        "conclusion": "Giải pháp hoặc kết luận đã được các bên đồng thuận thống nhất"
      }}
    ],
    "unresolved_issues": [
      "Vấn đề tồn đọng hoặc câu hỏi chưa có lời giải cần chuyển tiếp sang buổi sau"
    ],
    "resolutions": [
      "Nghị quyết / Kết luận chính thức đã được thống nhất tại cuộc họp"
    ],
    "closing_remarks": "Lời kết / thông báo kết thúc cuộc họp (null nếu không có)"
  }}
}}

TRANSCRIPT CUỘC HỌP:
{text}"""

USER_PROMPT_EN = """Analyze the following meeting transcript and return JSON adhering to the MEETING MINUTES schema:

{{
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
    {{
      "task": "Concrete task description",
      "deliverable": "Expected clear output (document, spreadsheet, design, prototype, API...)",
      "owner": "Person or team responsible (null if not specified)",
      "due_date": "Target deadline (null if not mentioned)",
      "priority": "high / medium / low"
    }}
  ],
  "topics": [
    "Topic or tag name 1 (e.g., Frontend, Database, Q4 Planning)",
    "Topic 2"
  ],
  "sentiment": "productive / brainstorming / tense / decision-making / informational",
  "next_meeting_agenda": [
    "Topics suggested for the next follow-up meeting (if mentioned)"
  ],
  "meeting_minute": {{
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
      {{
        "agenda_item": "Agenda item name",
        "notes": "Summary of discussion under this agenda item and key constraints",
        "conclusion": "Agreed solution or final consensus reached"
      }}
    ],
    "unresolved_issues": [
      "Points tabled for future review or external input needed"
    ],
    "resolutions": [
      "Formal resolution or conclusion agreed upon at the meeting"
    ],
    "closing_remarks": "Closing statement or announcement to end the meeting (null if absent)"
  }}
}}

MEETING TRANSCRIPT:
{text}"""

def _validate_and_fix_insights(result: dict[str, Any], original_text: str) -> dict[str, Any]:
    title = result.get("title") or "Meeting"
    if len(title) > 80:
        result["title"] = title[:77] + "..."

    summary = result.get("summary") or ""
    if len(summary) < 40 and len(original_text) > 100:
        logger.warning("Summary seems short (%d chars) relative to transcript length", len(summary))

    valid_sentiments = {"productive", "brainstorming", "tense", "decision-making", "informational"}
    sentiment = str(result.get("sentiment") or "").strip().lower()
    if sentiment not in valid_sentiments:
        result["sentiment"] = "productive"
    else:
        result["sentiment"] = sentiment

    return result

def _normalize_meeting_minute(raw: Any) -> dict[str, Any]:
    """Normalize and sanitize the meeting_minute sub-object according to corporate standards."""
    if not isinstance(raw, dict):
        raw = {}

    def strings(v):
        return [str(x).strip() for x in v if str(x).strip()] if isinstance(v, list) else []

    raw_notes = raw.get("discussion_notes", [])
    discussion_notes = []
    if isinstance(raw_notes, list):
        for note in raw_notes:
            if isinstance(note, dict):
                discussion_notes.append({
                    "agenda_item": str(note.get("agenda_item") or note.get("topic") or "").strip(),
                    "notes": str(note.get("notes") or note.get("discussion_summary") or "").strip(),
                    "conclusion": str(note.get("conclusion") or note.get("decision_consensus") or "").strip(),
                })
    return {
        "facilitator": raw.get("facilitator") or None,
        "scribe": raw.get("scribe") or None,
        "approved_by": raw.get("approved_by") or None,
        "attendees": strings(raw.get("attendees")),
        "venue": raw.get("venue") or None,
        "meeting_date": raw.get("meeting_date") or None,
        "agenda": strings(raw.get("agenda")),
        "discussion_notes": discussion_notes,
        "unresolved_issues": strings(raw.get("unresolved_issues")),
        "resolutions": strings(raw.get("resolutions")),
        "closing_remarks": raw.get("closing_remarks") or None,
    }

def _normalize_insights(result: dict) -> dict[str, Any]:
    actions = result.get("action_items", [])
    if not isinstance(actions, list):
        actions = [actions]
    normalized = []
    for action in actions:
        if isinstance(action, dict):
            prio = str(action.get("priority", "medium")).lower().strip()
            if prio not in {"high", "medium", "low"}:
                prio = "medium"
            deliverable = str(action.get("deliverable", action.get("expected_deliverable", "")) or "").strip()
            normalized.append({
                "task": str(action.get("task", action.get("description", ""))).strip(),
                "deliverable": deliverable or None,
                "owner": action.get("owner") if action.get("owner") else None,
                "due_date": action.get("due_date") if action.get("due_date") else None,
                "priority": prio,
            })
        elif str(action).strip():
            normalized.append({"task": str(action).strip(), "deliverable": None, "owner": None, "due_date": None, "priority": "medium"})

    def strings(v):
        return [str(x).strip() for x in v if str(x).strip()] if isinstance(v, list) else []

    res = {
        "title": str(result.get("title") or "Meeting").strip(),
        "summary": str(result.get("summary") or "").strip(),
        "key_points": strings(result.get("key_points")),
        "decisions": strings(result.get("decisions")),
        "action_items": normalized,
        "topics": strings(result.get("topics")),
        "sentiment": str(result.get("sentiment") or "productive"),
        "next_meeting_agenda": strings(result.get("next_meeting_agenda")),
        "meeting_minute": _normalize_meeting_minute(result.get("meeting_minute")),
    }
    return res

async def _request_insights_json(client: AsyncOpenAI, system_prompt: str, user_prompt: str) -> dict[str, Any]:
    """Run the model fallback chain and return a parsed JSON object using the robust parser."""
    models_to_try = GROQ_INSIGHTS_MODELS if _is_groq() else [os.getenv("OPENAI_INSIGHTS_MODEL", "gpt-4o-mini")]
    user_override = os.getenv("OPENAI_INSIGHTS_MODEL")
    if user_override:
        models_to_try = [user_override] + [m for m in GROQ_INSIGHTS_MODELS if m != user_override]
    last_exc: Exception | None = None
    for model in models_to_try:
        for attempt in range(3):
            try:
                response = await client.chat.completions.create(
                    model=model,
                    messages=[
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                    temperature=0.15,
                    response_format={"type": "json_object"},
                )
                raw_text = response.choices[0].message.content or "{}"
                result = _parse_json_robustly(raw_text)
                if result:
                    logger.info("Insights generated successfully with model=%s", model)
                    return result
                raise ValueError("Parsed JSON is empty")
            except Exception as exc:
                last_exc = exc
                if _is_retryable_overload(exc):
                    backoff = min(35, 3 * (2 ** attempt))
                    logger.warning("Model %s rate limited (attempt %d/3), backoff %ds: %s", model, attempt + 1, backoff, exc)
                    await asyncio.sleep(backoff)
                    continue
                logger.warning("Model %s failed: %s", model, exc)
                break
    raise RuntimeError(str(last_exc or "All insight models failed"))

INSIGHTS_CHUNK_CHARS = 7500

def _chunk_text(text: str, size: int = INSIGHTS_CHUNK_CHARS) -> list[str]:
    """Split long text on sentence boundaries into roughly equal chunks."""
    chunks = []
    start = 0
    length = len(text)
    while start < length:
        end = min(start + size, length)
        if end < length:
            cut = max(text.rfind('.', start, end), text.rfind('?', start, end), text.rfind('!', start, end))
            if cut > start + size // 2:
                end = cut + 1
        chunks.append(text[start:end].strip())
        start = end
    return [chunk for chunk in chunks if chunk]

async def generate_insights(transcribed_text: str, language: str = "auto", template: str = "standard") -> dict[str, Any]:
    text = transcribed_text.strip()
    if language not in {"vi", "en"}:
        language = detect_language(text)

    short_title = "Am thanh ngan" if language == "vi" else "Short Audio"
    short_msg = "Audio qua ngan de tom tat." if language == "vi" else "Audio too short to summarize."
    _empty_minute = _normalize_meeting_minute({})
    if len(text) < 10:
        return {
            "title": short_title,
            "summary": short_msg,
            "key_points": [],
            "decisions": [],
            "action_items": [],
            "topics": [],
            "sentiment": "informational",
            "next_meeting_agenda": [],
            "meeting_minute": _empty_minute,
        }

    client = get_client()
    system_prompt = SYSTEM_PROMPT_VI if language == "vi" else SYSTEM_PROMPT_EN
    directive = TEMPLATE_DIRECTIVES.get(template if template in TEMPLATE_DIRECTIVES else "standard", "")
    if directive:
        system_prompt = f"{system_prompt}\n{directive}"

    # Long meetings: map over chunks, then reduce into the final schema.
    if len(text) > INSIGHTS_CHUNK_CHARS:
        return await _generate_insights_long(client, text, language, system_prompt)

    user_template = USER_PROMPT_VI if language == "vi" else USER_PROMPT_EN
    user_prompt = user_template.format(text=text)
    result = await _request_insights_json(client, system_prompt, user_prompt)
    insights = _normalize_insights(result)
    return _validate_and_fix_insights(insights, text)

def _dedupe_strings(items) -> list[str]:
    seen = set()
    out = []
    for item in items:
        text = str(item).strip()
        key = text.lower()
        if text and key not in seen:
            seen.add(key)
            out.append(text)
    return out

def _merge_partial_insights(partials: list[dict]) -> dict[str, Any]:
    """Deterministic local merge when the LLM merge step fails."""
    summaries = [str(p.get("summary") or "").strip() for p in partials if p.get("summary")]
    key_points = _dedupe_strings([kp for p in partials for kp in (p.get("key_points") or [])])
    decisions = _dedupe_strings([d for p in partials for d in (p.get("decisions") or [])])
    seen_tasks = set()
    action_items = []
    for p in partials:
        for action in (p.get("action_items") or []):
            if isinstance(action, dict):
                task = str(action.get("task") or action.get("description") or "").strip()
                if task and task.lower() not in seen_tasks:
                    seen_tasks.add(task.lower())
                    action_items.append(action)
            elif str(action).strip():
                action_items.append({"task": str(action).strip(), "deliverable": None, "owner": None, "due_date": None, "priority": "medium"})
    topics = _dedupe_strings([t for p in partials for t in (p.get("topics") or [])])
    sentiments = [str(p.get("sentiment")).strip() for p in partials if p.get("sentiment")]
    sentiment = max(set(sentiments), key=sentiments.count) if sentiments else "productive"
    next_agenda = _dedupe_strings([a for p in partials for a in (p.get("next_meeting_agenda") or [])])

    minutes = [p.get("meeting_minute") for p in partials if isinstance(p.get("meeting_minute"), dict)]
    def first_field(field):
        for m in minutes:
            value = m.get(field)
            if value:
                return value
        return None

    discussion_notes = []
    seen_notes = set()
    for m in minutes:
        for note in (m.get("discussion_notes") or []):
            if isinstance(note, dict):
                key = str(note.get("agenda_item") or "").strip().lower()
                if key and key not in seen_notes:
                    seen_notes.add(key)
                    discussion_notes.append({
                        "agenda_item": str(note.get("agenda_item") or "").strip(),
                        "notes": str(note.get("notes") or "").strip(),
                        "conclusion": str(note.get("conclusion") or "").strip(),
                    })

    title_source = topics[0] if topics else (summaries[0][:60] if summaries else "Meeting")
    return {
        "title": title_source,
        "summary": " ".join(summaries).strip(),
        "key_points": key_points,
        "decisions": decisions,
        "action_items": action_items,
        "topics": topics,
        "sentiment": sentiment,
        "next_meeting_agenda": next_agenda,
        "meeting_minute": {
            "facilitator": first_field("facilitator"),
            "scribe": first_field("scribe"),
            "approved_by": first_field("approved_by"),
            "attendees": _dedupe_strings([a for m in minutes for a in (m.get("attendees") or [])]),
            "venue": first_field("venue"),
            "meeting_date": first_field("meeting_date"),
            "agenda": _dedupe_strings([a for m in minutes for a in (m.get("agenda") or [])]),
            "discussion_notes": discussion_notes,
            "unresolved_issues": _dedupe_strings([u for m in minutes for u in (m.get("unresolved_issues") or [])]),
            "resolutions": _dedupe_strings([r for m in minutes for r in (m.get("resolutions") or [])]),
            "closing_remarks": first_field("closing_remarks"),
        },
    }

async def _generate_insights_long(client, text: str, language: str, system_prompt: str) -> dict[str, Any]:
    """Map-reduce insights for transcripts that exceed the single-request context."""
    vi = language == "vi"
    chunks = _chunk_text(text)
    logger.info("Long transcript (%d chars) split into %d chunks for insights", len(text), len(chunks))

    part_schema = """{{
  "summary": "...",
  "key_points": ["..."],
  "decisions": ["..."],
  "action_items": [{{"task": "...", "deliverable": "...", "owner": null, "due_date": null, "priority": "medium"}}],
  "topics": ["..."],
  "sentiment": "productive / brainstorming / tense / decision-making / informational",
  "next_meeting_agenda": ["..."],
  "meeting_minute": {{
    "facilitator": null, "scribe": null, "approved_by": null, "attendees": [], "venue": null, "meeting_date": null,
    "agenda": ["..."], "discussion_notes": [{{"agenda_item": "...", "notes": "...", "conclusion": "..."}}],
    "unresolved_issues": ["..."], "resolutions": ["..."], "closing_remarks": null
  }}
}}"""
    partials = []
    for index, chunk in enumerate(chunks, start=1):
        if vi:
            part_prompt = (
                f"Đây là PHẦN {index}/{len(chunks)} của transcript cuộc họp dài. "
                f"Trích xuất thông tin của PHẦN NÀY theo đúng JSON schema (không cần title):\n{part_schema}\n\n"
                f"NỘI DUNG PHẦN {index}:\n{chunk}"
            )
        else:
            part_prompt = (
                f"This is PART {index}/{len(chunks)} of a long meeting transcript. "
                f"Extract information from THIS PART only, following the JSON schema (no title needed):\n{part_schema}\n\n"
                f"PART {index} CONTENT:\n{chunk}"
            )
        try:
            partial = await _request_insights_json(client, system_prompt, part_prompt)
            partials.append(partial)
        except Exception:
            logger.exception("Insights chunk %d/%d failed", index, len(chunks))
        if index < len(chunks):
            await asyncio.sleep(4)
    if not partials:
        raise RuntimeError("All insight chunks failed")

    merged_json = json.dumps(partials, ensure_ascii=False)
    if vi:
        merge_prompt = (
            f"Dưới đây là các phần kết quả đã trích xuất từ {len(partials)} phần của một cuộc họp dài (dạng JSON array). "
            "Hợp nhất chúng thành MỘT đối tượng JSON hoàn chỉnh theo schema đầy đủ (bao gồm title, summary tổng thể 3-5 câu, "
            "key_points gộp không trùng, decisions gộp, action_items gộp (giữ deliverable), topics gộp, sentiment tổng hợp, "
            "next_meeting_agenda gộp, meeting_minute tổng hợp có discussion_notes gắn kèm conclusion, unresolved_issues). Chỉ trả về JSON.\n\n"
            f"CÁC PHẦN:\n{merged_json}"
        )
    else:
        merge_prompt = (
            f"Below are extracted results from {len(partials)} parts of a long meeting (as a JSON array). "
            "Merge them into ONE complete JSON object following the full schema (including title, an overall 3-5 sentence summary, "
            "deduplicated key_points, merged decisions, merged action_items with deliverables, merged topics, overall sentiment, "
            "merged next_meeting_agenda, and a synthesized meeting_minute with discussion_notes containing conclusions and unresolved_issues). Return JSON only.\n\n"
            f"PARTS:\n{merged_json}"
        )
    try:
        result = await _request_insights_json(client, system_prompt, merge_prompt)
    except Exception:
        logger.exception("LLM merge failed; falling back to local merge of %d partials", len(partials))
        result = _merge_partial_insights(partials)
    result.setdefault("title", result.get("title") or "Meeting")
    insights = _normalize_insights(result)
    return _validate_and_fix_insights(insights, text)
