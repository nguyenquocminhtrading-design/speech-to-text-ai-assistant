export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tryParseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Port of backend/stt_service.py `_parse_json_robustly`:
 * repairs markdown fences, surrounding text, trailing commas and truncated brackets.
 */
export function parseJsonRobustly(content: string): Record<string, unknown> {
  if (!content || !content.trim()) return {};
  let text = content.trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*/i, '');
    text = text.replace(/\s*```$/, '');
    text = text.trim();
  }

  const direct = tryParseObject(text);
  if (direct) return direct;

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  let candidate: string;
  if (firstBrace !== -1) {
    candidate =
      lastBrace > firstBrace ? text.slice(firstBrace, lastBrace + 1) : text.slice(firstBrace);
  } else {
    candidate = text;
  }

  const candidateParsed = tryParseObject(candidate);
  if (candidateParsed) return candidateParsed;

  let cleaned = candidate.replace(/,\s*([\]}])/g, '$1');
  const openSq = (cleaned.match(/\[/g) ?? []).length;
  const closeSq = (cleaned.match(/\]/g) ?? []).length;
  if (openSq > closeSq) {
    cleaned += ']'.repeat(openSq - closeSq);
  }
  const openCur = (cleaned.match(/\{/g) ?? []).length;
  const closeCur = (cleaned.match(/\}/g) ?? []).length;
  if (openCur > closeCur) {
    cleaned += '}'.repeat(openCur - closeCur);
  }

  return tryParseObject(cleaned) ?? {};
}
