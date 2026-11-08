import { describe, expect, it } from 'vitest';
import {
  classifyGtContent,
  GT_CATALOG,
  gtSeedDictionary,
  isHomeUrl,
  type GtDictionary,
} from '../src/gt-catalog.js';

const seed = gtSeedDictionary();

describe('GT 카탈로그 (v2 — 콘텐츠 기반)', () => {
  it('17종 전부 단일 GT 체계다 (1차/전체 구분 없음)', () => {
    expect(GT_CATALOG).toHaveLength(17);
    expect(GT_CATALOG.map((d) => d.tableNo).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 17 }, (_, i) => i + 1),
    );
  });

  it('판단 어휘는 기준표의 유형명·비고에서만 나온다 (마켓 탐색에서 주운 URL 키워드 없음)', () => {
    const all = GT_CATALOG.flatMap((d) => d.vocabulary.map((v) => v.toLowerCase()));
    // 과거 URL 키워드의 대표 사례들이 어휘에 없어야 한다
    for (const banned of ['probefahrt', 'entdecken', 'haendlersuche', 'bilmodeller', 'konfigurator', 'broschuere']) {
      expect(all, `금지 어휘 발견: ${banned}`).not.toContain(banned);
    }
  });
});

describe('isHomeUrl (구조적 Home 판정 — 언어·URL 정책 무관)', () => {
  it('기준 주소 그 자체(변형 포함)만 Home이다', () => {
    expect(isHomeUrl('https://www.kia.com/de', 'https://www.kia.com/de/')).toBe(true);
    expect(isHomeUrl('https://www.hyundai.com/de/de.html', 'https://www.hyundai.com/de/de')).toBe(true);
    expect(isHomeUrl('https://www.kia.com/de/probefahrt', 'https://www.kia.com/de')).toBe(false);
  });
});

describe('classifyGtContent — 콘텐츠 가중 판정', () => {
  it('H1이 유형 어휘와 일치하면 GT (영어 시드)', () => {
    const c = classifyGtContent({ title: 'Book a Test Drive | Kia UK', h1: 'Test Drive' }, seed);
    expect(c.kind).toBe('GT');
    expect(c.typeId).toBe('test-drive');
    expect(c.matched).toContain('Test Drive');
  });

  it('현지어 사전이 있으면 해당 언어 콘텐츠도 판정된다 (URL과 무관)', () => {
    const de: GtDictionary = { ...seed, 'test-drive': [...seed['test-drive'], 'Probefahrt'] };
    const c = classifyGtContent(
      { title: 'Probefahrt vereinbaren | Kia Deutschland', h1: 'Jetzt Probefahrt vereinbaren' },
      de,
    );
    expect(c.kind).toBe('GT');
    expect(c.typeId).toBe('test-drive');
  });

  it('본문 CTA에만 있는 약한 신호는 임계 미달로 Local', () => {
    const c = classifyGtContent(
      { title: 'Kia Sportage 2026', h1: 'Sportage', ctas: ['Test Drive', 'Download Brochure'] },
      seed,
    );
    expect(c.kind).toBe('LOCAL');
    expect(c.matched).toContain('약한 신호');
  });

  it('여러 위치에서 일관된 유형이 단발 매칭을 이긴다', () => {
    const c = classifyGtContent(
      {
        title: 'Warranty | Kia',
        h1: '7 Year Warranty',
        h2: ['Extended Warranty', 'Recalls'],
        ctas: ['Contact Us'],
      },
      seed,
    );
    expect(c.typeId).toBe('warranty');
  });

  it('짧은 어휘(EV)는 단어 경계 일치만 인정한다', () => {
    const noMatch = classifyGtContent({ title: 'Seven Seater SUV', h1: 'Seven reasons' }, seed);
    expect(noMatch.typeId).not.toBe('electric');
    const match = classifyGtContent({ title: 'EV Benefits', h1: 'EV Experience' }, seed);
    expect(match.typeId).toBe('electric');
  });

  it('모델 상세 레이아웃(제원·갤러리·색상 등 3개↑)이면 PIP로 판정한다 (어휘 무관)', () => {
    const c = classifyGtContent(
      { title: 'Kia Picanto', h1: 'Picanto', layout: { specTable: true, gallery: true, colorSwatch: true } },
      seed,
    );
    expect(c.typeId).toBe('pip');
    expect(c.matched).toContain('레이아웃');
  });

  it('전기차 모델 상세도 구조가 있으면 Electric이 아니라 PIP다', () => {
    const c = classifyGtContent(
      { title: 'IONIQ 5 Elektro', h1: 'IONIQ 5', layout: { specTable: true, gallery: true, trim: true, priceOrConfig: true } },
      seed,
    );
    expect(c.typeId).toBe('pip');
  });

  it('전기차 소개(구조 없음)는 Electric으로 남는다', () => {
    const c = classifyGtContent({ title: 'Electric Mobility', h1: 'EV Experience' }, seed);
    expect(c.typeId).toBe('electric');
  });

  it('프로모션 페이지는 차량 갤러리·표가 있어도 PIP가 아니다 (제목이 캠페인이라 말함)', () => {
    const c = classifyGtContent(
      { title: 'IONIQ 5 Kampanjepris', h1: 'Kampanje', layout: { specTable: true, gallery: true, colorSwatch: true } },
      seed,
    );
    expect(c.typeId).not.toBe('pip');
  });

  it('목록/개요 페이지도 차량 이미지가 있어도 PIP가 아니다', () => {
    const c = classifyGtContent(
      { title: 'Zubehör Übersicht', h1: 'Übersicht', layout: { specTable: true, gallery: true } },
      seed,
    );
    expect(c.typeId).not.toBe('pip');
  });

  it('시그널이 없으면(빈 문서) Local 미분류로 남는다', () => {
    expect(classifyGtContent(null, seed).kind).toBe('LOCAL');
    expect(classifyGtContent({}, seed).kind).toBe('LOCAL');
  });

  it('동점이면 기준표 순번이 앞선 유형이 이긴다', () => {
    // Electric(11)과 Contact Us(17) 어휘가 각각 title에만 매칭되는 동점 상황
    const c = classifyGtContent({ title: 'Electric Contact' }, { ...seed });
    expect(c.typeId).toBe('electric');
  });
});
