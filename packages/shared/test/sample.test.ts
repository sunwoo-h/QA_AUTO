import { describe, expect, it } from 'vitest';
import { stableHash } from '../src/normalize.js';
import { rateWebVital, WEB_VITAL_THRESHOLDS } from '../src/webvitals.js';

describe('stableHash (표본 추출용 결정적 해시)', () => {
  it('같은 입력이면 항상 같은 값', () => {
    expect(stableHash('https://a.com/p?x=1')).toBe(stableHash('https://a.com/p?x=1'));
  });

  it('32비트 부호 없는 정수 범위', () => {
    for (const s of ['', 'a', 'https://example.com/very/long/path?q=1']) {
      const h = stableHash(s);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(0xffffffff);
    }
  });

  it('해시 순서는 알파벳 순서와 다르게 분산된다', () => {
    const urls = Array.from({ length: 30 }, (_, i) => `https://site.com/item?id=${String(i).padStart(2, '0')}`);
    const byHash = [...urls].sort((a, b) => stableHash(a) - stableHash(b));
    // 완전히 동일한 순서(알파벳=해시)면 편향 제거 효과가 없다
    expect(byHash).not.toEqual(urls);
    // 결정적: 두 번 정렬해도 같은 순서
    expect([...urls].sort((a, b) => stableHash(a) - stableHash(b))).toEqual(byHash);
  });
});

describe('rateWebVital (Google 공식 기준 등급 판정)', () => {
  it('LCP: 2.5초 이하 good, 4초 이하 needsImprovement, 초과 poor', () => {
    expect(rateWebVital('lcp', 2500)).toBe('good');
    expect(rateWebVital('lcp', 2501)).toBe('needsImprovement');
    expect(rateWebVital('lcp', 4000)).toBe('needsImprovement');
    expect(rateWebVital('lcp', 4001)).toBe('poor');
  });

  it('CLS: 0.1 이하 good, 0.25 초과 poor', () => {
    expect(rateWebVital('cls', 0.05)).toBe('good');
    expect(rateWebVital('cls', 0.2)).toBe('needsImprovement');
    expect(rateWebVital('cls', 0.3)).toBe('poor');
  });

  it('모든 지표에 good < poor 경계가 정의되어 있다', () => {
    for (const t of Object.values(WEB_VITAL_THRESHOLDS)) {
      expect(t.good).toBeLessThan(t.poor);
    }
  });
});
