const VIETNAMESE_CHAR_RE =
  /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/giu;

const VIETNAMESE_WORDS = new Set([
  'và',
  'là',
  'của',
  'có',
  'trong',
  'được',
  'cho',
  'với',
  'không',
  'này',
  'về',
  'người',
  'đã',
  'khi',
  'để',
  'thì',
  'các',
  'tại',
  'sẽ',
  'nhưng',
  'anh',
  'chị',
  'em',
  'tôi',
  'họ',
  'mình',
  'buổi',
  'họp',
  'báo',
  'cáo',
  'thực',
  'hiện',
  'tiếp',
  'tục',
  'thống',
  'nhất',
]);

/** Port of backend/stt_service.py `detect_language`. */
export function detectLanguage(text: string): 'vi' | 'en' {
  if (!text || !text.trim()) return 'vi';
  const vnMatches = (text.match(VIETNAMESE_CHAR_RE) ?? []).length;
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (vnMatches >= 2 || (words.length > 0 && vnMatches / words.length > 0.04)) {
    return 'vi';
  }
  const lowerWords = (text.match(/\w+/gu) ?? []).map((word) => word.toLowerCase());
  let vnWordCount = 0;
  for (const word of lowerWords) {
    if (VIETNAMESE_WORDS.has(word)) vnWordCount += 1;
  }
  if (vnWordCount >= 2) return 'vi';
  return 'en';
}
