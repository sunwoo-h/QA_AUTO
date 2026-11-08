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

/** 정규화 URL에서 pathPattern(=pathname) 추출. 경로 기반 병합은 탐색 완료 후 abstractPathPatterns가 수행. */
export function pathPatternOf(normalizedUrl: string): string {
  return new URL(normalizedUrl).pathname;
}

/** 마지막이 아닌 세그먼트 추상화 임계: 뒤에 고정 세그먼트가 남아 구조가 보증되므로 낮게 */
const MIN_MID_SIBLINGS = 3;
/** 마지막 세그먼트 추상화 임계: 하위 페이지 종류(탭·섹션)가 오병합될 위험이 커서 보수적으로 */
const MIN_LAST_SIBLINGS = 6;

/**
 * 경로 세그먼트 추상화 — 경로 기반 라우팅 유형화 (FR-1.4)
 *
 * 식별자가 쿼리가 아닌 경로 세그먼트에 들어가는 사이트
 * (예: /de/modelle/picanto/entdecken vs /de/modelle/stonic/entdecken)를 위해,
 * 탐색으로 모인 전체 경로 집합을 보고 "형제들 사이에서 값만 바뀌는 자리"를
 * `*` 로 치환한 병합 패턴을 계산한다. 반환 Map에는 병합이 일어난 경로만 담긴다.
 *
 * 범용 규칙 (특정 사이트 가정 없음):
 * - base path와 그 바로 다음 세그먼트(최상위 섹션)는 추상화하지 않는다
 *   (/de/* 로 modelle·servicetermin 같은 다른 섹션이 합쳐지는 것을 방지)
 * - base는 "고정 깊이"가 아니라 각 경로와 실제로 겹치는 접두만 인정한다 —
 *   프로필 base가 /it/it인데 사이트가 /it로 리다이렉트해 콘텐츠가 /it 아래에 있어도
 *   콘텐츠 세그먼트(모델명 등)를 base로 오인해 보호 구역에 넣지 않는다
 * - 한 경로에서 후보 자리가 여럿이면 "서로 다른 값이 가장 많은 자리" 하나만 추상화
 *   (모델×탭 격자에서 값이 많은 축이 데이터(모델), 적은 축이 페이지 종류(탭)라는 경험칙)
 */
export function abstractPathPatterns(patterns: string[], basePath = ''): Map<string, string> {
  const stripHtml = (s: string) => s.replace(/\.html?$/, '');
  const baseSegs = basePath.split('/').filter(Boolean).map(stripHtml);
  const uniq = [...new Set(patterns)];
  const segsOf = (p: string) => p.split('/').filter(Boolean);
  const keyOf = (segs: string[], i: number) =>
    i + '|' + segs.map((s, j) => (j === i ? '*' : s)).join('/');
  /** 이 경로가 base와 실제로 겹치는 접두 세그먼트 수 */
  const skipOf = (segs: string[]): number => {
    let n = 0;
    while (n < baseSegs.length && n < segs.length && stripHtml(segs[n]) === baseSegs[n]) n++;
    return n;
  };

  // 자리별 통계: "그 자리만 비운 나머지 경로"가 같은 형제들이 그 자리에 어떤 값을 갖는지
  const siblingValues = new Map<string, Set<string>>();
  for (const p of uniq) {
    const segs = segsOf(p);
    for (let i = skipOf(segs) + 1; i < segs.length; i++) {
      let set = siblingValues.get(keyOf(segs, i));
      if (!set) siblingValues.set(keyOf(segs, i), (set = new Set()));
      set.add(segs[i]);
    }
  }

  const out = new Map<string, string>();
  for (const p of uniq) {
    const segs = segsOf(p);
    let best: { i: number; count: number } | null = null;
    for (let i = skipOf(segs) + 1; i < segs.length; i++) {
      const count = siblingValues.get(keyOf(segs, i))!.size;
      const min = i === segs.length - 1 ? MIN_LAST_SIBLINGS : MIN_MID_SIBLINGS;
      if (count >= min && (!best || count > best.count)) best = { i, count };
    }
    if (best) out.set(p, '/' + segs.map((s, j) => (j === best!.i ? '*' : s)).join('/'));
  }
  return out;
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

/** 외부 사이트 봇 방어에서 흔한 상태 코드 — 브라우저에선 정상인데 자동화 요청만 거부하는 경우.
 *  400/403/405: 요청 차단, 429: 속도 제한, 999: LinkedIn 등 비표준 차단 코드.
 *  404/410(진짜 없음)과 5xx(서버 장애)는 포함하지 않는다 — 그건 실제 결함이다. */
export const BOT_BLOCK_STATUSES = new Set([400, 403, 405, 429, 999]);

/**
 * 링크 검사 결과가 "외부 사이트의 자동화 차단(봇 방어)"일 가능성이 높은지 판별.
 * 페이스북·인스타그램·링크드인 등은 실제 브라우저가 아닌 HTTP 요청을 무조건 거부하므로,
 * 외부 도메인 + 위 상태 코드 조합은 결함이 아니라 '확인 필요'로 분류한다 (특정 사이트 하드코딩 없음).
 */
export function isLikelyBotBlocked(url: string, baseUrl: string, status: number | null): boolean {
  if (status === null || !BOT_BLOCK_STATUSES.has(status)) return false;
  try {
    return new URL(url).hostname.toLowerCase() !== new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * 경로 병합 그룹의 표시용 패턴 문자열 생성 — 공통 접두 세그먼트를 묶고 나머지를 {a,b}로 나열.
 * 예: ['/de/impressum', '/de/rechtliche-hinweise'] → '/de/{impressum,rechtliche-hinweise}'
 * 결정적(정렬 후 생성)이어서 실행 간 같은 그룹은 항상 같은 pathPattern이 된다.
 */
export function mergeGroupPattern(paths: string[]): string {
  const sorted = [...new Set(paths)].sort();
  if (sorted.length === 0) return '';
  if (sorted.length === 1) return sorted[0];
  const segLists = sorted.map((p) => p.split('/').filter(Boolean));
  let prefixLen = 0;
  while (segLists.every((s) => s.length > prefixLen && s[prefixLen] === segLists[0][prefixLen])) {
    prefixLen++;
  }
  const prefix = segLists[0].slice(0, prefixLen).join('/');
  const rest = segLists.map((s) => s.slice(prefixLen).join('/'));
  return '/' + (prefix ? prefix + '/' : '') + '{' + rest.join(',') + '}';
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
  if (last.startsWith('{')) {
    // 승인된 병합 그룹(/de/{impressum,kontakt} 등): 첫 항목 기준으로 명명
    const first = last.slice(1, -1).split(',')[0].split('/').pop() ?? '';
    const words = first.replace(/[-_]/g, ' ').trim();
    return (words ? words.charAt(0).toUpperCase() + words.slice(1) + ' 외 ' : '') + '병합 그룹';
  }
  if (last === '*') {
    // 경로 추상화 패턴(/pbv/vehicles/* 등): 부모 세그먼트 기준으로 상세 페이지 명명
    const parent = segments[segments.length - 2] ?? '';
    const words = parent.replace(/[-_]/g, ' ').trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) + ' 상세 페이지' : '상세 페이지';
  }
  if (known[last]) return known[last];
  const words = last.replace(/[-_]/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1) + ' 페이지';
}
