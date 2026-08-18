/**
 * URL 정규화 / 링크 분류 / 템플릿 그룹핑 — 순수 함수 (FR-1.x)
 * 외부 의존성 없이 동작하며 단위 테스트 대상.
 */
import type { LinkCategory, ParamRules } from './types.js';

/** noise param 기본 목록 (FR-1.2) */
export const DEFAULT_NOISE_PARAMS = ['utm_*', 'gclid', 'fbclid', 'mc_*', '_ga'];

/** 간단 glob 매칭: `*` 는 임의 문자열, 그 외는 리터럴 (대소문자 무시) */
export function matchGlob(pattern: string, value: string): boolean {
  const regex = new RegExp(
    '^' + pattern.split('*').map(escapeRegExp).join('.*') + '$',
    'i',
  );
  return regex.test(value);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isNoiseParam(key: string, rules?: ParamRules): boolean {
  if (rules?.keepParams?.some((k) => k.toLowerCase() === key.toLowerCase())) return false;
  const patterns = [...DEFAULT_NOISE_PARAMS, ...(rules?.extraNoiseParams ?? [])];
  return patterns.some((p) => matchGlob(p, key));
}

/**
 * URL 정규화 (FR-1.1)
 * - host 소문자화
 * - fragment 제거
 * - trailing slash 제거 (루트 "/" 제외)
 * - noise param 제거
 * - 남은 쿼리 파라미터 키 알파벳순 정렬
 */
export function normalizeUrl(rawUrl: string, rules?: ParamRules): string {
  const url = new URL(rawUrl);
  url.hash = '';
  url.hostname = url.hostname.toLowerCase();

  let path = url.pathname;
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);

  const kept: [string, string][] = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (!isNoiseParam(key, rules)) kept.push([key, value]);
  }
  kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const query = kept.length
    ? '?' + kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
    : '';

  return `${url.protocol}//${url.host.toLowerCase()}${path}${query}`;
}

/** 정규화 URL에서 pathPattern(=pathname) 추출. v1은 쿼리 기반 병합만 지원(오픈 이슈 1). */
export function pathPatternOf(normalizedUrl: string): string {
  return new URL(normalizedUrl).pathname;
}

/** 정규화 URL의 쿼리 파라미터를 객체로 반환 */
export function paramsOf(normalizedUrl: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URL(normalizedUrl).searchParams.entries()) out[k] = v;
  return out;
}

/**
 * identity param 자동 추론 (FR-1.3)
 * 같은 pathPattern에서 같은 param 키에 서로 다른 값이 2개 이상 관측되면 후보로 등록.
 */
export function inferIdentityParams(normalizedUrls: string[]): string[] {
  const valuesByKey = new Map<string, Set<string>>();
  for (const u of normalizedUrls) {
    for (const [k, v] of Object.entries(paramsOf(u))) {
      if (!valuesByKey.has(k)) valuesByKey.set(k, new Set());
      valuesByKey.get(k)!.add(v);
    }
  }
  return [...valuesByKey.entries()]
    .filter(([, values]) => values.size >= 2)
    .map(([k]) => k)
    .sort();
}

export interface LinkClassifyInput {
  url: string;
  baseUrl: string;
  scopeRules: { include: string[]; exclude: string[] };
  legacyDomains: string[];
}

/**
 * 링크 4분류 (FR-2.4)
 * ① ONEWEB_IN_SCOPE: base와 같은 host + include 매칭 + exclude 비매칭 → 재귀 탐색
 * ② ONEWEB_OUT_SCOPE: 같은 host지만 scope 밖
 * ③ LEGACY: legacyDomains 목록의 host
 * ④ EXTERNAL: 그 외
 */
export function classifyLink(input: LinkClassifyInput): LinkCategory {
  let target: URL;
  let base: URL;
  try {
    target = new URL(input.url);
    base = new URL(input.baseUrl);
  } catch {
    return 'EXTERNAL';
  }
  const targetHost = target.hostname.toLowerCase();
  const baseHost = base.hostname.toLowerCase();

  if (input.legacyDomains.some((d) => matchGlob(d, targetHost))) return 'LEGACY';
  if (targetHost !== baseHost) return 'EXTERNAL';

  const path = target.pathname;
  const included =
    input.scopeRules.include.length === 0 ||
    input.scopeRules.include.some((p) => matchGlob(p, path));
  const excluded = input.scopeRules.exclude.some((p) => matchGlob(p, path));

  return included && !excluded ? 'ONEWEB_IN_SCOPE' : 'ONEWEB_OUT_SCOPE';
}

/**
 * 결정적 문자열 해시 (FNV-1a 32bit).
 * 표본 추출(샘플링·상한 자르기·클릭 탐색 순서)에서 "상단/알파벳 편향 없이 무작위처럼,
 * 그러나 실행 간에는 동일하게" 뽑기 위한 정렬 키로 쓴다 — 실행 간 표본이 같아야
 * 직전 실행 대비 diff(신규/해결됨) 비교가 성립한다.
 */
export function stableHash(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** pathPattern에서 사람이 읽을 시맨틱 명칭 초안 생성 (사용자 수정 가능, G4) */
export function suggestSemanticName(pathPattern: string): string {
  const segments = pathPattern.split('/').filter(Boolean);
  if (segments.length === 0) return '홈';
  const known: Record<string, string> = {
    'model-list': '모델 목록 페이지',
    'build-yours': '차량 견적(빌드) 페이지',
    configurator: '컨피규레이터',
    'online-sales': '온라인 판매',
    commerce: '커머스',
  };
  const last = segments[segments.length - 1];
  if (known[last]) return known[last];
  const words = last.replace(/[-_]/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1) + ' 페이지';
}
