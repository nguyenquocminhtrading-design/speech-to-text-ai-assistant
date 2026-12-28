export const VALID_TEMPLATES = ['standard', 'minutes', 'actions', 'brief'] as const;
export type TemplateId = (typeof VALID_TEMPLATES)[number];

export type Language = 'vi' | 'en' | 'auto';

export const DEFAULT_GROQ_MODELS = ['whisper-large-v3-turbo', 'whisper-large-v3'] as const;

export const DEFAULT_PROVIDER_ORDER = ['groq', 'local_worker'] as const;

export const DEFAULT_INSIGHTS_MODELS = [
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
] as const;

export const DEFAULT_ZIPFORMER_MODEL = 'sherpa-onnx-zipformer-vi-30M-int8-2026-02-09';

export const ZIPFORMER_FILES = [
  'encoder.int8.onnx',
  'decoder.onnx',
  'joiner.int8.onnx',
  'tokens.txt',
] as const;

export const VALID_SENTIMENTS = new Set([
  'productive',
  'brainstorming',
  'tense',
  'decision-making',
  'informational',
]);

export const ALLOWED_AUDIO_TYPES = new Set([
  'audio/webm',
  'audio/wav',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/ogg',
  'audio/oga',
  'audio/mpga',
]);

export const ALLOWED_AUDIO_EXTENSIONS = new Set([
  '.webm',
  '.wav',
  '.mp3',
  '.m4a',
  '.mp4',
  '.ogg',
  '.oga',
  '.mpeg',
  '.mpga',
]);

export const EXTENSION_AUDIO_TYPES: Record<string, string> = {
  '.webm': 'audio/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.mpeg': 'audio/mpeg',
  '.mpga': 'audio/mpga',
};

export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export const GROQ_WHISPER_PROMPT_VI =
  'Đây là transcript cuộc họp doanh nghiệp tiếng Việt. ' +
  'Giữ nguyên tên người, tên công ty, số liệu, thuật ngữ kỹ thuật (API, frontend, backend, sprint, bug, deploy...). ' +
  'Phân đoạn đúng theo câu. Giữ đúng dấu câu và chính tả.';

export const GROQ_WHISPER_PROMPT_EN =
  'This is a business meeting recording. ' +
  'Preserve proper nouns, company names, numbers, technical terms (API, frontend, backend, sprint, bug, deploy...). ' +
  'Segment by sentence. Maintain punctuation and speaker changes.';

export const GROQ_WHISPER_PROMPT_AUTO =
  'Đây là transcript cuộc họp doanh nghiệp (Corporate meeting recording). ' +
  'Preserve proper nouns, company names, numbers, technical terms (API, sprint, deploy). ' +
  'Giữ nguyên tên riêng, số liệu, thuật ngữ kỹ thuật.';
