/**
 * Global Template(GT) 카탈로그 + 콘텐츠 기반 판정기 (순수 함수)
 *
 * 설계 원칙 (v2 — 콘텐츠 기반 개편):
 * - GT는 1차/전체 구분 없이 17종 전부 "GT" 단일 판정이다.
 * - 판단 어휘는 내부 기준표의 공식 텍스트(유형명 + 비고)에서만 나온다.
 *   특정 마켓 탐색에서 주운 URL 키워드는 쓰지 않는다 — 나라마다 URL 정책이 달라
 *   정합성 편차의 주범이었기 때문.
 * - 판정은 URL이 아니라 페이지 내부 콘텐츠(제목·H1·H2·빵부스러기·본문 CTA)로 한다.
 *   위치별 가중치: 페이지가 스스로를 뭐라고 부르는가(title/H1)가 가장 강한 증거다.
 *   공통 영역(헤더·GNB·푸터)의 텍스트는 시그널 수집 단계에서 이미 배제되어 있다.
 * - 유일한 구조적 예외: 기준 주소 그 자체는 Home (언어·URL 정책과 무관한 범용 기준).
 * - 다국어는 프로필별 "현지어 사전"(AI 번역·유의어 확장, 1회 생성 후 캐시)으로 대응한다.
 *   사전 생성에만 AI를 쓰고, 판정 자체는 항상 결정적 규칙이다.
 */

export interface GtTypeDef {
  id: string;
  /** 내부 기준 표의 명칭 */
  name: string;
  /** 내부 기준 표(17종)의 순번 */
  tableNo: number;
  /** 내부 기준 표의 비고 (하위 상세 페이지 참고용) — 판단 어휘의 원천 */
  remarks?: string;
  /** 판단 어휘 시드 (영어): 유형명 + 비고를 구문 단위로 분해한 것. 임의 추가 금지 */
  vocabulary: string[];
}

/** 비고 문자열을 구문 목록으로 분해 (쉼표·슬래시 구분) */
const split = (s: string): string[] =>
  s
    .split(/[,/]/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 3);

export const GT_CATALOG: GtTypeDef[] = [
  { id: 'home', name: 'Home', tableNo: 1, vocabulary: [] }, // 기준 주소 구조 판정 전용
  {
    id: 'pip',
    name: 'Product Information Page (PIP)',
    tableNo: 2,
    // PIP(모델 상세)는 제목에 모델명이 와서 유형명 매칭이 안 된다 — 대신 모델 상세 페이지에
    // 보편적으로 등장하는 섹션 어휘(제원·하이라이트·갤러리·색상·트림)로 판단한다.
    // 이 어휘도 현지어 사전 번역 대상이라 언어와 무관하게 확장된다.
    vocabulary: ['Highlights', 'Specifications', 'Specs', 'Technical data', 'Gallery', 'Colours', 'Colors', 'Trims', 'Dimensions', 'Discover'],
  },
  {
    id: 'plp',
    name: 'Product List Page',
    tableNo: 3,
    remarks: 'Vehicle list, Specific vehicle lineup',
    vocabulary: ['Product List', ...split('Vehicle list, Specific vehicle lineup')],
  },
  { id: 'configurator', name: 'Configurator', tableNo: 4, vocabulary: ['Configurator'] },
  { id: 'online-sales', name: 'Online Sales', tableNo: 5, vocabulary: ['Online Sales'] },
  { id: 'stock-locator', name: 'Stock Locator', tableNo: 6, vocabulary: ['Stock Locator'] },
  { id: 'test-drive', name: 'Test Drive', tableNo: 7, vocabulary: ['Test Drive'] },
  { id: 'find-a-dealer', name: 'Find a Dealer', tableNo: 8, vocabulary: ['Find a Dealer'] },
  {
    id: 'warranty',
    name: 'Warranty',
    tableNo: 9,
    remarks:
      'Warranty, Recalls, Extended Warranty, Limited Battery Warranty, Shopper Assurance, Owner Assurance, Right to Repair',
    vocabulary: split(
      'Warranty, Recalls, Extended Warranty, Limited Battery Warranty, Shopper Assurance, Owner Assurance, Right to Repair',
    ),
  },
  {
    id: 'brochure',
    name: 'Download Brochure',
    tableNo: 10,
    remarks: 'Brochure, E-Brochure, Download Brochure',
    vocabulary: split('Brochure, E-Brochure, Download Brochure'),
  },
  {
    id: 'electric',
    name: 'Electric',
    tableNo: 11,
    remarks:
      'EV Experience, EV Benefits, EV Services, About EV Life, About Concept EV Cars, Electric, Hybrid, Plug-in Hybrid, EV Range, Electromobility, Subsidy / Subsidies for EV, EV Consultant, EV Owners, EV Edge, AER Calculator, EV TCO Calculator',
    vocabulary: split(
      'EV Experience, EV Benefits, EV Services, About EV Life, About Concept EV Cars, Electric, Hybrid, Plug-in Hybrid, EV Range, Electromobility, Subsidy, Subsidies for EV, EV Consultant, EV Owners, EV Edge, AER Calculator, EV TCO Calculator',
    ),
  },
  {
    id: 'branding',
    name: 'Branding Overview',
    tableNo: 12,
    remarks:
      'About Brand, Our Movement, Brand Campaign, Our Company, Future / Pursue, Corporate philosophy, Compliance, Brand Manifesto, Brand Ambassador, Vision and Value, Related to Brand Events, Future Mobility, Brand History, IR / Investor, Kia EV Day, Hyundai Universe',
    vocabulary: split(
      'About Brand, Our Movement, Brand Campaign, Our Company, Corporate philosophy, Compliance, Brand Manifesto, Brand Ambassador, Vision and Value, Brand Events, Future Mobility, Brand History, Investor',
    ),
  },
  {
    id: 'app-intro',
    name: 'App Intro',
    tableNo: 13,
    remarks:
      'App Introduction, Connected Service Overview, Connectivity, Phone Projection, Phone Connectivity, Bluetooth, Apps, Connectivity Support, Digital Key, Connect Store, OTA (Over-The-Air), Navigation, Software Update, In-car services, IoT Experience, Connected Service Subscription',
    vocabulary: split(
      'App Introduction, Connected Service, Connectivity, Phone Projection, Phone Connectivity, Bluetooth, Digital Key, Connect Store, Over-The-Air, Software Update, In-car services, IoT Experience',
    ),
  },
  { id: 'newsroom', name: 'Newsroom', tableNo: 14, vocabulary: ['Newsroom'] },
  { id: 'after-service', name: 'After Service', tableNo: 15, vocabulary: ['After Service'] },
  { id: 'owners-manual', name: 'Owners Manual', tableNo: 16, vocabulary: ['Owners Manual', 'Owner Manual'] },
  {
    id: 'contact-us',
    name: 'Contact Us',
    tableNo: 17,
    remarks: 'Contact Us, Call Center, Contact, Communication, Customer Service',
    vocabulary: split('Contact Us, Call Center, Contact, Communication, Customer Service'),
  },
];

/** typeId → 판단 어휘 목록. 프로필별 현지어 사전의 기본값(영어 시드) */
export type GtDictionary = Record<string, string[]>;

export function gtSeedDictionary(): GtDictionary {
  const dict: GtDictionary = {};
  for (const def of GT_CATALOG) dict[def.id] = [...def.vocabulary];
  return dict;
}

/** 탐색 때 수집하는 페이지 시그널 번들 (공통 영역 제외, 본문 중심) */
export interface GtPageSignals {
  title?: string;
  h1?: string;
  h2?: string[];
  breadcrumb?: string;
  ctas?: string[];
  formFields?: number;
  /** 레이아웃 구조 신호 — 어휘로 안 잡히는 유형(PIP 등)을 구조 지문으로 식별 */
  layout?: {
    specTable?: boolean;
    gallery?: boolean;
    colorSwatch?: boolean;
    trim?: boolean;
    priceOrConfig?: boolean;
  };
}

/** 모델 상세(PIP) 레이아웃 지문 판정 — 언어·URL 무관.
 *  제원 표를 필수 앵커로 두고(모델 상세의 결정적 특징), 갤러리·색상·트림 중 하나 이상이
 *  함께 있을 때만 PIP로 본다. priceOrConfig(가격·kr·from 등)는 너무 흔해 노이즈이므로
 *  단독 근거로는 쓰지 않고 보조 신호로만 둔다 — 일반 페이지 오발동을 막기 위함. */
function isPipLayout(layout: GtPageSignals['layout']): boolean {
  if (!layout?.specTable) return false;
  return Boolean(layout.gallery || layout.colorSwatch || layout.trim);
}

/** PIP 레이아웃이 있어도 제목/빵부스러기가 이 어휘를 담으면 모델 상세가 아니다 —
 *  차량 이미지·표를 포함하는 프로모션·목록·개요·상담·연락 페이지를 걸러낸다 (다국어). */
const PIP_BLOCKERS =
  /(kampanj|promo|angebot|offer|tilbud|überblick|uebersicht|overview|oversikt|lineup|list|gebrauchtwagen|used|brukt|kontakt|contact|leasing|finanz|zubehör|zubehor|accessor|tilbehør|compliance|karriere|career|gewerbe|business|fleet|beratung)/i;

export interface GtClassification {
  kind: 'GT' | 'LOCAL';
  typeId: string | null;
  typeName: string | null;
  /** 판단 근거 (어느 위치에서 어떤 어휘가 맞았는지) */
  matched: string | null;
}

/** 위치별 가중치 — "페이지가 스스로를 뭐라고 부르는가"가 가장 강한 증거 */
const ZONE_WEIGHTS: [keyof GtPageSignals, number, string][] = [
  ['title', 5, '제목'],
  ['h1', 5, 'H1'],
  ['breadcrumb', 3, '빵부스러기'],
  ['h2', 2, '소제목'],
  ['ctas', 1, 'CTA'],
];

/** GT 판정 임계 점수 — 제목/H1 매칭(5) 하나, 또는 빵부스러기(3)+소제목(2) 조합이면 GT */
const GT_SCORE_THRESHOLD = 5;

const normalize = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** 짧은 단어(단일 토큰 5자 이하)는 단어 경계 일치를 요구 — "EV"가 "seven"에 걸리지 않게 */
function termMatches(zoneText: string, term: string): boolean {
  const t = normalize(term);
  const z = normalize(zoneText);
  if (!t || !z) return false;
  if (t.includes(' ') || t.length > 5) return z.includes(t);
  return new RegExp(`(^|[^a-z0-9\\p{L}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9\\p{L}]|$)`, 'iu').test(
    zoneText,
  );
}

/**
 * 페이지 콘텐츠 시그널을 현지어 사전과 대조해 GT/Local을 판정한다 (결정적).
 * 각 유형에 대해 가장 강한 위치의 매칭 점수를 계산, 최고점 유형이 임계를 넘으면 GT.
 * 동점이면 기준표 순번(tableNo)이 앞선 유형 우선.
 */
export function classifyGtContent(
  signals: GtPageSignals | null | undefined,
  dictionary: GtDictionary,
): GtClassification {
  if (!signals) return { kind: 'LOCAL', typeId: null, typeName: null, matched: null };

  let best: { def: GtTypeDef; score: number; evidence: string } | null = null;
  for (const def of GT_CATALOG) {
    if (def.id === 'home') continue; // Home은 기준 주소 구조 판정 전용
    const terms = dictionary[def.id] ?? def.vocabulary;
    // 위치별 매칭을 합산 (같은 위치는 1회만) — 여러 위치에서 일관되게 나타나는 유형이 이긴다
    let score = 0;
    const parts: string[] = [];
    for (const [zone, weight, zoneLabel] of ZONE_WEIGHTS) {
      const raw = signals[zone];
      const texts = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
      const matchedTerm = terms.find((term) => texts.some((text) => termMatches(text, term)));
      if (matchedTerm !== undefined) {
        score += weight;
        parts.push(`${zoneLabel}:"${matchedTerm}"`);
      }
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { def, score, evidence: parts.join(' + ') };
    }
  }

  // 모델 상세(PIP) 구조 지문 판정 — 어휘로는 제목=모델명이라 안 잡히므로 레이아웃으로 식별.
  // 제원 표 + (갤러리/색상/트림)이면 "차량 상세 구조"다. 다만 프로모션·목록·연락처 페이지도
  // 차량 이미지·표를 포함하므로, 제목/H1/빵부스러기에 "다른 유형을 명시하는 어휘"가 있으면
  // PIP로 보지 않는다 — 페이지가 스스로를 프로모션/목록이라 부르면 그 말을 믿는다.
  if (isPipLayout(signals.layout)) {
    const heading = [signals.title, signals.h1, signals.breadcrumb].filter(Boolean).join(' ');
    if (!PIP_BLOCKERS.test(heading)) {
      const pipDef = GT_CATALOG.find((d) => d.id === 'pip')!;
      return { kind: 'GT', typeId: pipDef.id, typeName: pipDef.name, matched: '모델 상세 레이아웃(제원표+갤러리/색상/트림)' };
    }
  }

  if (!best || best.score < GT_SCORE_THRESHOLD) {
    return { kind: 'LOCAL', typeId: null, typeName: null, matched: best ? `약한 신호(${best.evidence})` : null };
  }
  return { kind: 'GT', typeId: best.def.id, typeName: best.def.name, matched: best.evidence };
}

/** 기준 주소 구조 판정: URL이 프로필 기준 주소 그 자체면 Home (언어·URL 정책 무관 예외) */
export function isHomeUrl(url: string, baseUrl: string): boolean {
  try {
    const clean = (u: string) =>
      new URL(u).pathname.toLowerCase().replace(/\/+$/, '').replace(/\.html?$/, '');
    return clean(url) === clean(baseUrl);
  } catch {
    return false;
  }
}
