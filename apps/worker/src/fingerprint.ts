/**
 * 콘텐츠 지문 (FR-6.1)
 * 페이지 본문 텍스트/구조에서 동적 값(타임스탬프, 토큰, 난수성 id)을 정규화한 뒤 SHA-256 해시.
 */
import { createHash } from 'node:crypto';

const DYNAMIC_PATTERNS: [RegExp, string][] = [
  // ISO/일반 날짜·시간
  [/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g, '<ts>'],
  [/\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/g, '<date>'],
  // 세션/추적 토큰으로 보이는 긴 hex·base64 문자열
  [/\b[a-f0-9]{16,}\b/gi, '<hex>'],
  [/\b[A-Za-z0-9+/=_-]{24,}\b/g, '<token>'],
  // UUID
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
];

export function normalizeForFingerprint(content: string): string {
  let out = content;
  for (const [pattern, replacement] of DYNAMIC_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function computeFingerprint(content: string): string {
  return createHash('sha256').update(normalizeForFingerprint(content)).digest('hex');
}
