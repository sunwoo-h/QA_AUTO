/**
 * Web Vitals 공식 기준값 (Google web.dev)
 *
 * 판정 근거를 임의 수치가 아닌 공식 문서에 두기 위한 모듈.
 * - Core Web Vitals: LCP, CLS (INP는 실사용자 상호작용이 필요해 자동화 측정 제외)
 * - 진단 지표: FCP, TTFB
 *
 * 출처:
 * - https://web.dev/articles/vitals (Core Web Vitals)
 * - https://web.dev/articles/lcp  — Good ≤2.5s / Poor >4.0s
 * - https://web.dev/articles/cls  — Good ≤0.1  / Poor >0.25
 * - https://web.dev/articles/fcp  — Good ≤1.8s / Poor >3.0s
 * - https://web.dev/articles/ttfb — Good ≤0.8s / Poor >1.8s
 *
 * 주의: 공식 기준은 실사용자(필드) 데이터의 75퍼센타일 판정용이다.
 * 본 서비스는 랩(1회 자동 측정) 방식이므로 Poor 초과를 '결함 발견'이 아닌
 * '확인 필요(NEEDS_REVIEW)'로 매핑한다 — 네트워크/머신 상태에 따른 오탐 방지.
 */

export type WebVitalMetric = 'lcp' | 'cls' | 'fcp' | 'ttfb';
export type WebVitalRating = 'good' | 'needsImprovement' | 'poor';

export interface WebVitalThreshold {
  /** 이 값 이하 = good */
  good: number;
  /** 이 값 초과 = poor (good~poor 사이 = needsImprovement) */
  poor: number;
  /** 표시 단위: ms(밀리초) 또는 score(무단위 점수) */
  unit: 'ms' | 'score';
  /** 사람이 읽는 지표 이름 */
  label: string;
}

export const WEB_VITAL_THRESHOLDS: Record<WebVitalMetric, WebVitalThreshold> = {
  lcp: { good: 2500, poor: 4000, unit: 'ms', label: 'LCP (최대 콘텐츠 표시)' },
  cls: { good: 0.1, poor: 0.25, unit: 'score', label: 'CLS (레이아웃 흔들림)' },
  fcp: { good: 1800, poor: 3000, unit: 'ms', label: 'FCP (첫 콘텐츠 표시)' },
  ttfb: { good: 800, poor: 1800, unit: 'ms', label: 'TTFB (서버 첫 응답)' },
};

/** 측정값을 Google 공식 3단계 등급으로 판정한다. */
export function rateWebVital(metric: WebVitalMetric, value: number): WebVitalRating {
  const t = WEB_VITAL_THRESHOLDS[metric];
  if (value <= t.good) return 'good';
  if (value <= t.poor) return 'needsImprovement';
  return 'poor';
}
