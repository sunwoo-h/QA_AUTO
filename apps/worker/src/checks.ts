/**
 * 페이지 1개에 대한 L0~L4 검사 실행 엔진 (FR-4.x)
 * 판정(Pass/Fail)은 전부 이 파일의 규칙 코드가 수행한다 — AI 개입 없음 (NG2).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import {
  rateWebVital,
  validateL4Scenario,
  WEB_VITAL_THRESHOLDS,
  type CheckLevel,
  type CheckScenarios,
  type L4Step,
  type PageInstance,
  type PageTemplate,
  type SiteProfile,
  type Verdict,
  type WebVitalMetric,
  type WebVitalRating,
} from '@oneweb-qa/shared';
import { computeFingerprint } from './fingerprint.js';
import { autoScroll, dismissConsentBanners, expandListContent, PLACEHOLDER_SRC } from './explore.js';
import { exploreOverlays } from './overlay-check.js';
import { collectSectionInteractions, MAX_STATES_PER_SECTION } from './guide-section-interact.js';

/** 구성 화면(Configurator Build Yours 등)에서 섹션당 눌러 보는 화면 수 */
const APP_LAYOUT_STATES_PER_SECTION = 6;
import {
  collectGuideEvidence,
  collectSectionEvidence,
  guideCoverageFinding,
  guideScreensOf,
  judgeGuideByDocument,
  mapDocsToSections,
  SECTION_MAX_CHUNKS,
  isAppLayout,
  type GuideDoc,
  type GuideEvidence,
  type SectionMapping,
} from './guide-check.js';

export interface PendingFinding {
  level: CheckLevel;
  checkId: string;
  verdict: Verdict;
  detail: Record<string, unknown>;
  traceKey?: string | null;
  screenshotKey?: string | null;
}

export interface PageQAResult {
  findings: PendingFinding[];
  levelsExecuted: CheckLevel[];
  skippedUnchanged: boolean;
  fingerprint: string | null;
  /** 프로덕트 가이드 검사의 H-Chat 실측 토큰 (이 페이지 1회분) — qa-runner가 런 단위로 합산 */
  guideUsage?: { inputTokens: number; outputTokens: number; calls: number };
}

export interface PageQAOptions {
  context: BrowserContext;
  instance: PageInstance;
  template: PageTemplate;
  profile: SiteProfile;
  levels: CheckLevel[];
  runId: string;
  jobId: string;
  storageDir: string;
  skipUnchanged: boolean;
  /** '더보기'류 버튼 최대 클릭 수 (0 = 펼치지 않음). 템플릿 대표 인스턴스만 크게 받는다. */
  maxExpandClicks: number;
  /** 오버레이(모달) 탐색 검사 수행 여부 — 템플릿 대표 인스턴스에서만 true */
  exploreOverlays?: boolean;
  /** Run 전역 공유: 이미 탐색한 오버레이 버튼 텍스트 (공통 컴포넌트 중복 탐색 방지) */
  overlaySeenTexts?: Set<string>;
  /** 정밀 재검사 모드: 응답시간 3회 측정, PASS여도 스크린샷·Trace 상시 저장 */
  deepMode?: boolean;
  /** AI 가이드 검사용 가이드 원문 — qa-runner가 이 유형에 바인딩된 가이드를 매칭해 전달.
   *  비어 있으면 AI_GUIDE 레벨은 실행되지 않는다. */
  guideDocs?: GuideDoc[];
  /** 이 페이지가 유형의 대표로 뽑혀 검사되는 경우: 유형 전체 페이지 수와 대표 수 (결과 화면 표시용) */
  guideRepresentative?: { total: number; chosen: number; templateName: string };
  /** 프로덕트 가이드 검사 진행 상황 알림 (실행 화면의 진행 로그에 표시) */
  onGuideProgress?: (message: string) => void;
}

/** 통화 형식 검증 정규식 (locale 기반, FR-4.2 rule: "currency:EUR" 등) */
const CURRENCY_PATTERNS: Record<string, RegExp> = {
  EUR: /(€\s?\d{1,3}(?:[.\s]\d{3})*(?:,\d{1,2})?)|(\d{1,3}(?:[.\s]\d{3})*(?:,\d{1,2})?\s?€)/,
  USD: /\$\s?\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?/,
  KRW: /(₩\s?\d{1,3}(?:,\d{3})*)|(\d{1,3}(?:,\d{3})*\s?원)/,
  GBP: /£\s?\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?/,
};

/* ---------- Web Vitals 수집 (브라우저 표준 API — 사이트 무관 범용) ----------
   LCP/CLS는 PerformanceObserver를 내비게이션 전에 심어야(buffered 포함) 정확하다.
   페이지 안에서 실행되는 코드는 tsx(esbuild) 헬퍼 주입 문제를 피하기 위해 문자열로 전달. */
const VITALS_INIT_SOURCE = `
(() => {
  if (window.__qaVitals) return;
  const v = { lcp: null, cls: 0 };
  window.__qaVitals = v;
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        v.lcp = e.renderTime || e.loadTime || e.startTime;
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch (err) {}
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      for (let i = 0; i < entries.length; i++) {
        // hadRecentInput: 사용자(또는 자동화) 입력 직후 발생한 이동은 CLS에서 제외 (표준 정의)
        if (!entries[i].hadRecentInput) v.cls += entries[i].value;
      }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch (err) {}
})();
`;

/** 수집 시점에 지표를 읽는다 — 스크롤·펼치기 등 검사 상호작용 전에 호출해야 오염이 없다. */
const VITALS_COLLECT_SOURCE = `
(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  const ttfb = nav && nav.responseStart > 0 ? nav.responseStart : null;
  const fcpEntries = performance.getEntriesByName('first-contentful-paint');
  const fcp = fcpEntries.length ? fcpEntries[0].startTime : null;
  const v = window.__qaVitals || { lcp: null, cls: null };
  return {
    ttfbMs: ttfb === null ? null : Math.round(ttfb),
    fcpMs: fcp === null ? null : Math.round(fcp),
    lcpMs: v.lcp === null ? null : Math.round(v.lcp),
    clsScore: v.cls === null ? null : Math.round(v.cls * 1000) / 1000,
  };
})()
`;

export async function executePageQA(opts: PageQAOptions): Promise<PageQAResult> {
  const { context, instance, template, profile, levels, storageDir } = opts;
  const findings: PendingFinding[] = [];
  const levelsExecuted: CheckLevel[] = [];
  const url = instance.normalizedUrl;

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedResources: { url: string; status: number; type: string }[] = [];

  const wantL4 = levels.includes('L4') && (template.checkScenarios.L4?.length ?? 0) > 0;
  const wantTrace = wantL4 || !!opts.deepMode; // 정밀 재검사는 항상 Trace 저장
  if (wantTrace) {
    await context.tracing.start({ screenshots: true, snapshots: true });
  }

  const page = await context.newPage();
  // Web Vitals 옵저버는 내비게이션 전에 설치해야 초기 로드 구간(LCP/CLS)을 관측할 수 있다
  await page.addInitScript({ content: VITALS_INIT_SOURCE }).catch(() => {});
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 500));
  });
  page.on('pageerror', (err) => pageErrors.push(String(err).slice(0, 500)));
  page.on('response', (res) => {
    const type = res.request().resourceType();
    if (res.status() >= 400 && ['script', 'stylesheet', 'image', 'font'].includes(type)) {
      failedResources.push({ url: res.url().slice(0, 300), status: res.status(), type });
    }
  });

  let fingerprint: string | null = null;
  let guideUsage: { inputTokens: number; outputTokens: number; calls: number } | undefined;
  let skippedUnchanged = false;

  try {
    /* ---------- L0: 도달성 ---------- */
    levelsExecuted.push('L0');
    const t0 = Date.now();
    let response;
    try {
      response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch (err) {
      findings.push({
        level: 'L0',
        checkId: 'http.reachable',
        verdict: 'FAIL',
        detail: { url, error: (err as Error).message, note: 'L0 실패 → L1~L4 스킵' },
      });
      return await finish();
    }
    const responseTimeMs = Date.now() - t0;
    const status = response?.status() ?? 0;

    // 리다이렉트 체인 기록
    const redirectChain: string[] = [];
    let req = response?.request();
    while (req?.redirectedFrom()) {
      req = req.redirectedFrom()!;
      redirectChain.unshift(req.url());
    }

    const statusOk = status >= 200 && status < 300;

    // 정밀 재검사: 응답 시간을 2회 추가 측정해 3회 중앙값으로 판정 (일시적 느림 vs 상습 느림 구분)
    let navStart = t0; // load 완료 시간 계산 기준 (마지막 내비게이션 시작 시각)
    let responseForVerdict = responseTimeMs;
    let responseSamples: number[] | null = null;
    if (opts.deepMode && statusOk) {
      responseSamples = [responseTimeMs];
      for (let i = 0; i < 2; i++) {
        // 이전 로드에서 누적된 로그를 비워, 최종적으로 "마지막 로드 기준"으로 L1을 판정
        consoleErrors.length = 0;
        pageErrors.length = 0;
        failedResources.length = 0;
        try {
          const ts = Date.now();
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
          responseSamples.push(Date.now() - ts);
          navStart = ts;
        } catch {
          break;
        }
      }
      const sorted = [...responseSamples].sort((a, b) => a - b);
      responseForVerdict = sorted[Math.floor(sorted.length / 2)];
      // 마지막 로드의 네트워크 응답이 다 들어오도록 잠시 대기
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    }

    findings.push({
      level: 'L0',
      checkId: 'http.status',
      verdict: statusOk ? 'PASS' : 'FAIL',
      detail: { url, status, expected: '2xx' },
    });
    findings.push({
      level: 'L0',
      checkId: 'http.redirects',
      verdict: redirectChain.length > 3 ? 'NEEDS_REVIEW' : 'PASS',
      detail: { redirectCount: redirectChain.length, chain: redirectChain, threshold: 3 },
    });
    findings.push({
      level: 'L0',
      checkId: 'http.responseTime',
      verdict: responseForVerdict > profile.safetyCaps.responseTimeThresholdMs ? 'NEEDS_REVIEW' : 'PASS',
      detail: {
        responseTimeMs: responseForVerdict,
        thresholdMs: profile.safetyCaps.responseTimeThresholdMs,
        ...(responseSamples ? { samples: responseSamples, note: '정밀 재검사: 3회 측정 중앙값으로 판정' } : {}),
      },
    });

    if (!statusOk) {
      findings.push({
        level: 'L0',
        checkId: 'levels.skipped',
        verdict: 'NEEDS_REVIEW',
        detail: { note: `L0 실패(HTTP ${status})로 상위 레벨 스킵`, skipped: levels.filter((l) => l !== 'L0') },
      });
      return await finish();
    }

    /* ---------- L1: 렌더링 건전성 ---------- */
    if (levels.includes('L1')) {
      levelsExecuted.push('L1');
      let loadReached = true;
      await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {
        loadReached = false;
      });
      // 내비게이션 시작 기준 load 완료까지 걸린 시간 — 실행 내 비교 시각화용
      const loadTimeMs = loadReached ? Date.now() - navStart : null;
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});

      findings.push({
        level: 'L1',
        checkId: 'page.loadEvent',
        verdict: loadReached ? 'PASS' : 'FAIL',
        detail: { loadReached, timeoutMs: 15000, ...(loadTimeMs !== null ? { loadTimeMs } : {}) },
      });
      findings.push({
        level: 'L1',
        checkId: 'js.exception',
        verdict: pageErrors.length > 0 ? 'FAIL' : 'PASS',
        detail: { count: pageErrors.length, samples: pageErrors.slice(0, 5) },
      });
      findings.push({
        level: 'L1',
        checkId: 'console.error',
        verdict: consoleErrors.length > 0 ? 'NEEDS_REVIEW' : 'PASS',
        detail: { count: consoleErrors.length, samples: consoleErrors.slice(0, 5) },
      });
      findings.push({
        level: 'L1',
        checkId: 'resource.failed',
        verdict: failedResources.length > 0 ? 'FAIL' : 'PASS',
        detail: { count: failedResources.length, samples: failedResources.slice(0, 10) },
      });
    }

    /* ---------- 쿠키 동의 배너 해제 ----------
       잡마다 새 컨텍스트라 페이지마다 배너가 새로 뜬다. 해제하지 않으면 스크린샷을
       가리고 상호작용(더보기·모달 탐색)도 방해하므로 검사 전에 닫는다 (범용 패턴 기반). */
    await dismissConsentBanners(page);
    await page.waitForTimeout(300);

    /* ---------- Web Vitals (Google 공식 기준 판정) ----------
       스크롤·펼치기 등 검사 상호작용이 시작되기 전에 읽어야 초기 로드 지표가 오염되지 않는다.
       공식 기준은 실사용자 75퍼센타일 판정용이고 여기는 랩 1회 측정이므로,
       Poor 초과는 '결함 발견'이 아닌 '확인 필요'로만 매핑한다. */
    if (levels.includes('L1')) {
      try {
        const vitals = (await page.evaluate(VITALS_COLLECT_SOURCE)) as {
          ttfbMs: number | null;
          fcpMs: number | null;
          lcpMs: number | null;
          clsScore: number | null;
        };
        const values: Record<WebVitalMetric, number | null> = {
          lcp: vitals.lcpMs,
          cls: vitals.clsScore,
          fcp: vitals.fcpMs,
          ttfb: vitals.ttfbMs,
        };
        const ratings: Partial<Record<WebVitalMetric, WebVitalRating>> = {};
        const poorMetrics: WebVitalMetric[] = [];
        for (const m of Object.keys(WEB_VITAL_THRESHOLDS) as WebVitalMetric[]) {
          const val = values[m];
          if (val === null) continue;
          const r = rateWebVital(m, val);
          ratings[m] = r;
          if (r === 'poor') poorMetrics.push(m);
        }
        const measuredAny = Object.keys(ratings).length > 0;
        findings.push({
          level: 'L1',
          checkId: 'page.webVitals',
          verdict: poorMetrics.length > 0 ? 'NEEDS_REVIEW' : 'PASS',
          detail: {
            ...vitals,
            ratings,
            poorMetrics,
            thresholds: WEB_VITAL_THRESHOLDS,
            source: 'Google Web Vitals 공식 기준 (https://web.dev/articles/vitals)',
            ...(measuredAny ? {} : { note: '이 페이지에서는 성능 지표를 측정하지 못했습니다 (브라우저 API 미지원 또는 항목 없음)' }),
          },
        });
      } catch {
        // 측정 실패는 finding을 남기지 않는다 — 판정 왜곡 방지
      }
    }

    /* ---------- 콘텐츠 지문 + 변경 감지 (FR-6.1~6.2) ---------- */
    try {
      const bodyText: string = await page.evaluate(() => document.body?.innerText ?? '');
      fingerprint = computeFingerprint(bodyText);
    } catch {
      fingerprint = null;
    }
    if (
      opts.skipUnchanged &&
      fingerprint &&
      instance.contentFingerprint === fingerprint &&
      !findings.some((f) => f.verdict === 'FAIL')
    ) {
      skippedUnchanged = true;
      findings.push({
        level: 'L1',
        checkId: 'change.unchanged',
        verdict: 'PASS',
        detail: { note: '콘텐츠 지문 동일 → L2 이상 스킵 (skipUnchanged)', fingerprint },
      });
      return await finish();
    }

    /* ---------- 목록 펼치기 + 지연 로딩 렌더 (L2/L3 정확도 확보) ----------
       '더보기'류 버튼 뒤에 숨은 콘텐츠와 lazy-load 이미지까지 화면에 렌더링시킨 뒤
       구조·콘텐츠 검사를 수행한다. 펼치기 예산(maxExpandClicks)은 잡 계획에서
       템플릿 대표 인스턴스만 크게 받는다 (중복 펼치기 낭비 방지). */
    let expandClicks = 0;
    if (levels.includes('L2') || levels.includes('L3')) {
      if (opts.maxExpandClicks > 0) {
        expandClicks = await expandListContent(page, opts.maxExpandClicks);
      }
      // 펼침 이후 레이아웃을 확정하고 나서 검사·좌표 측정 (스크린샷과 동일 상태 보장)
      await stabilizeLayout(page);
    }

    /* ---------- L2: 구조 검사 ---------- */
    if (levels.includes('L2')) {
      levelsExecuted.push('L2');
      await runL2(page, template.checkScenarios, profile, findings);
    }

    /* ---------- L3: 콘텐츠 검사 ---------- */
    if (levels.includes('L3')) {
      levelsExecuted.push('L3');
      await runL3(page, template.checkScenarios, profile, findings, expandClicks, {
        storageDir,
        runId: opts.runId,
        jobId: opts.jobId,
      });
    }

    /* ---------- AI_GUIDE: 프로덕트 가이드 적합성 (AI 트랙) ----------
       이 페이지 유형에 가이드가 바인딩된 경우에만 실행된다 (opts.guideDocs는 qa-runner가
       바인딩 매칭 후 전달). 규칙 검사와 독립 - H-Chat이 가이드+화면 증거로 조항별 판정.
       L4 동선 시나리오보다 먼저 실행한다: 시나리오가 다른 페이지로 이동한 채 끝나면
       엉뚱한 화면이 가이드 판정에 들어가기 때문. */
    if (opts.guideDocs?.length) {
      levelsExecuted.push('AI_GUIDE');
      try {
        opts.onGuideProgress?.(`검사 시작 - 가이드 문서 ${opts.guideDocs.length}건 기준, 화면 캡처 중`);
        const docs = opts.guideDocs;
        const saveShot = (buf: Buffer, name: string): string => {
          const key = path.join('screenshots', opts.runId, `${opts.jobId}-guide-${name}.png`).replace(/\\/g, '/');
          const fp = path.join(storageDir, key);
          fs.mkdirSync(path.dirname(fp), { recursive: true });
          fs.writeFileSync(fp, buf);
          return key;
        };
        // 섹션 단위 캡처 → 가이드 문서와 짝짓기 → 문서별 판정에는 자기 섹션 화면만 보낸다.
        // 구획을 찾지 못한 페이지는 기존 방식(900px 슬라이스 전체를 모든 문서에)으로 폴백한다.
        const sections = await collectSectionEvidence(page).catch(() => []);
        const sliceKeys: string[] = [];
        const sliceLabels: string[] = [];
        let mapping: SectionMapping[] | null = null;
        let mapUsage = { inputTokens: 0, outputTokens: 0, calls: 0 };
        let evidenceFor: ((doc: GuideDoc, i: number) => GuideEvidence | null) | undefined;
        let sharedEvidence: GuideEvidence | undefined;
        // 본문 섹션 안에서 눌러 본 요소 (결과 화면 표시용)
        const interactionLog: string[] = [];
        let interactionNote: string | undefined;
        if (sections.length >= 2) {
          // 화면을 전부 저장해 두고(전체 목록), 각 판정이 근거로 삼은 화면을 finding에 연결한다
          const flat: { sectionNo: number; label: string; buf: Buffer; revealed?: string[] }[] = [];
          for (const sec of sections) {
            sec.images.forEach((buf, k) => {
              flat.push({
                sectionNo: sec.no,
                label: `섹션 ${sec.no}${sec.heading ? ` - ${sec.heading}` : ''}${sec.images.length > 1 ? ` (${k + 1}/${sec.images.length})` : ''}`,
                buf,
              });
            });
          }
          flat.forEach((f, i) => {
            sliceKeys.push(saveShot(f.buf, `sec${f.sectionNo}-${i + 1}`));
            sliceLabels.push(f.label);
          });
          opts.onGuideProgress?.(`섹션 ${sections.length}개 캡처 - 가이드 문서 ${docs.length}건과 짝짓는 중`);
          const mapped = await mapDocsToSections({ url, docs, sections });
          mapping = mapped.mapping;
          mapUsage = mapped.usage;
          const nComp = mapping.filter((m) => m.kind === 'component').length;
          const nAbsent = mapping.filter((m) => m.kind === 'absent').length;
          opts.onGuideProgress?.(`짝짓기 완료 - 섹션 지정 ${nComp}건 · 전체 화면 ${docs.length - nComp - nAbsent}건 · 이 페이지에 없음 ${nAbsent}건`);
          // ---- 섹션 안 조작: 컴포넌트와 짝지어진 섹션의 탭·캐러셀·툴팁/모달 버튼을 눌러 본 화면을 추가한다 ----
          // (검사 중인 페이지 상태를 건드리지 않도록 새 페이지에서 수행 — guide-section-interact.ts)
          const baseCount = flat.length;
          const targetNos = [...new Set(mapping.flatMap((m) => (m.kind === 'component' ? m.sections : [])))].sort((a, b) => a - b);
          const appLayout = await isAppLayout(page);
          if (targetNos.length > 0) {
            opts.onGuideProgress?.(`섹션 ${targetNos.length}곳의 탭·버튼을 눌러 펼친 화면 캡처 중`);
            const explored = await collectSectionInteractions({
              context,
              url,
              expected: sections,
              sectionNos: targetNos,
              expandClicks: opts.maxExpandClicks,
              // 구성 화면(안쪽 스크롤을 푼 앱 형태)은 버튼이 매우 많으므로 섹션당 화면 수를 제한한다.
              // 값 고르기(트림·색상·옵션 등)는 누르지 않으므로 섹션 간 상태가 섞이지 않는다.
              ...(appLayout ? { maxPerSection: APP_LAYOUT_STATES_PER_SECTION } : {}),
            }).catch((err) => ({ interactions: [], truncated: false, skippedReason: `조작 탐색 오류: ${(err as Error).message.slice(0, 120)}` }));
            for (const x of explored.interactions) {
              const sec = sections.find((sc) => sc.no === x.sectionNo);
              const label = `섹션 ${x.sectionNo}${sec?.heading ? ` - ${sec.heading}` : ''} · '${x.control}' 누른 뒤`;
              flat.push({ sectionNo: x.sectionNo, label, buf: x.image, revealed: x.revealed });
              sliceKeys.push(saveShot(x.image, `sec${x.sectionNo}-int${flat.length}`));
              sliceLabels.push(label);
              interactionLog.push(`섹션 ${x.sectionNo}${sec?.heading ? `(${sec.heading})` : ''} '${x.control}'`);
            }
            interactionNote = explored.skippedReason ?? (explored.truncated ? '안전장치 한도(화면 수·시간)에 도달해 일부 요소는 눌러 보지 못했습니다' : undefined);
            opts.onGuideProgress?.(`펼친 화면 ${explored.interactions.length}장 캡처${interactionNote ? ` (${interactionNote})` : ''}`);
          }
          evidenceFor = (_doc, i) => {
            const m = mapping![i];
            if (m.kind === 'absent') return null;
            if (m.kind === 'component') {
              const mine = flat.map((f, idx) => ({ ...f, idx })).filter((f) => m.sections.includes(f.sectionNo));
              // 기본 화면(섹션당 최대 SECTION_MAX_CHUNKS장) + 그 섹션에서 눌러 본 뒤의 화면 전부 (안전장치 한도까지)
              const picked = [...mine.filter((f) => f.idx < baseCount).slice(0, SECTION_MAX_CHUNKS * Math.max(1, m.sections.length)), ...mine.filter((f) => f.idx >= baseCount).slice(0, MAX_STATES_PER_SECTION)];
              const secs = sections.filter((sec) => m.sections.includes(sec.no));
              const hasInteractions = picked.some((f) => f.idx >= baseCount);
              return {
                slices: picked.map((f) => f.buf),
                labels: picked.map((f) => f.label),
                ids: picked.map((f) => f.idx),
                topText: [
                  ...secs.map((sec) => `[섹션 ${sec.no} 기본 상태] ${sec.texts.join(' · ')}`),
                  ...picked.filter((f) => f.idx >= baseCount).map((f) => `[${f.label}] 새로 보인 내용: ${(f.revealed ?? []).join(' · ') || '(화면 참조)'}`),
                ],
                intro:
                  `검사 대상 페이지(${url})에서 이 가이드 문서의 컴포넌트에 해당하는 섹션의 화면과 그 섹션의 텍스트입니다 (라벨 참조). 페이지의 다른 영역은 포함되어 있지 않습니다.` +
                  (hasInteractions
                    ? ` 라벨에 "누른 뒤"가 붙은 화면은 그 섹션 안의 탭·캐러셀·버튼을 하나씩 누른 뒤의 상태입니다 - 기본 상태에서 보이지 않던 내용(다른 탭, 다음 슬라이드, 툴팁·모달)을 확인하는 데 쓰세요.`
                    : ''),
              };
            }
            // 페이지 전체에 적용되는 문서: 섹션마다 첫 화면 1장씩 (최대 10장)
            const picked = flat.map((f, idx) => ({ ...f, idx })).filter((f, idx, arr) => idx < baseCount && arr.findIndex((x) => x.sectionNo === f.sectionNo) === idx).slice(0, 10);
            return {
              slices: picked.map((f) => f.buf),
              labels: picked.map((f) => f.label),
              ids: picked.map((f) => f.idx),
              topText: sections.map((sec) => `[섹션 ${sec.no}] ${sec.texts.slice(0, 15).join(' · ')}`),
              intro: `검사 대상 페이지(${url})의 본문을 위에서 아래로 섹션 단위로 나눈 화면과 섹션별 텍스트입니다 (라벨 참조).`,
            };
          };
        } else {
          const evidence = await collectGuideEvidence(page);
          evidence.slices.forEach((buf, i) => sliceKeys.push(saveShot(buf, `s${i + 1}`)));
          sharedEvidence = evidence;
        }
        const guideShotKey = sliceKeys[0] ?? null;
        const outcome = await judgeGuideByDocument({
          url,
          docs,
          evidence: sharedEvidence,
          evidenceFor,
          scope: 'page',
          onDoc: (done, total, title) => opts.onGuideProgress?.(`AI 판정 ${done}/${total} 완료 - ${title}`),
        });
        if (outcome) {
          outcome.usage.inputTokens += mapUsage.inputTokens;
          outcome.usage.outputTokens += mapUsage.outputTokens;
          outcome.usage.calls += mapUsage.calls;
        }
        opts.onGuideProgress?.(
          outcome ? `검사 완료 - 조항 ${outcome.results.length}건 판정, 화면 검증 불가 ${outcome.notVerifiable.length}건` : '검사 실패 - AI 판정을 받지 못했습니다',
        );
        const results = outcome?.results ?? null;
        if (outcome) {
          guideUsage = outcome.usage;
          const cov = guideCoverageFinding(outcome, 'page', url);
          findings.push({
            level: 'AI_GUIDE',
            checkId: cov.checkId,
            verdict: cov.verdict,
            detail: {
              ...cov.detail,
              ...(opts.guideRepresentative ? { representativeOf: opts.guideRepresentative } : {}),
              ...(mapping
                ? {
                    sectionCount: sections.length,
                    // 본문 섹션 안에서 눌러 본 요소 (헤더·푸터의 menusOpened와 같은 자리)
                    menusOpened: interactionLog,
                    ...(interactionNote ? { interactionNote } : {}),
                    // 어느 문서를 어느 섹션 화면으로 판정했는지 (결과 검토·디버깅용)
                    sectionMapping: mapping.map((m, i) => ({ guideTitle: docs[i].title, kind: m.kind, sections: m.sections, reason: m.reason })),
                    absentDocs: mapping.flatMap((m, i) => (m.kind === 'absent' ? [{ guideTitle: docs[i].title, guideLabel: docs[i].guideLabel, reason: m.reason }] : [])),
                  }
                : { sectionCount: 0, note2: '본문 구획을 찾지 못해 전체 화면을 모든 문서 판정에 사용' }),
            },
          });
          if (outcome.failedDocs.length > 0) {
            findings.push({
              level: 'AI_GUIDE',
              checkId: 'guide.judge',
              verdict: 'NEEDS_REVIEW',
              detail: { failedDocs: outcome.failedDocs, note: `가이드 문서 ${outcome.failedDocs.length}건의 AI 판정 실패 (${outcome.failedDocs.join(', ').slice(0, 300)}) - 이 문서들은 수동 확인 필요` },
              screenshotKey: guideShotKey,
            });
          }
        }
        if (results) {
          for (const r of results) {
            findings.push({
              level: 'AI_GUIDE',
              checkId: r.checkId,
              verdict: r.verdict,
              // screens: 이 판정과 관련된 화면 전부 (지목된 화면 먼저) — 결과 모달에서 좌우로 넘겨 본다
              detail: { ...r.detail, screens: guideScreensOf(r, sliceKeys, (k) => sliceLabels[k] ?? `화면 ${k + 1}`) },
              screenshotKey: r.verdict === 'PASS' && !r.detail.adminDeviation ? null : (r.sliceIndex ? sliceKeys[r.sliceIndex - 1] : null) ?? guideShotKey,
            });
          }
        } else {
          findings.push({
            level: 'AI_GUIDE',
            checkId: 'guide.judge',
            verdict: 'NEEDS_REVIEW',
            detail: { note: 'AI 판정 실패(모델 거절 또는 응답 파싱 불가) - 수동 확인 필요' },
            screenshotKey: guideShotKey,
          });
        }
      } catch (err) {
        findings.push({
          level: 'AI_GUIDE',
          checkId: 'guide.judge',
          verdict: 'NEEDS_REVIEW',
          // 화면 캡처·페이지 조작 단계의 오류에는 H-Chat 안내를 붙이지 않는다 (원인이 다른데 연결 문제로 오해하게 된다)
          detail: {
            note: (() => {
              const msg = (err as Error).message.replace(/\u001b\[[0-9;]*m/g, '').split('\n')[0].slice(0, 200);
              return /^page\.|^locator\.|screenshot|Timeout \d+ms/.test(msg) ? `프로덕트 가이드 검사 오류 (화면 캡처 단계): ${msg}` : `프로덕트 가이드 검사 오류: ${msg} - H-Chat 연결(사무실망) 확인`;
            })(),
          },
        });
      }
    }

    /* ---------- L4: 동선 검사 ---------- */
    if (levels.includes('L4')) {
      levelsExecuted.push('L4');
      await runL4(page, template.checkScenarios, findings);
    }

    /* ---------- DATA_ISSUE 시그니처 (FR-5.1~5.2) ---------- */
    await applyDataIssueSignatures(page, profile, findings);

    /* ---------- 오버레이(모달) 탐색 검사 ----------
       버튼을 눌러야 열리는 모달 속 콘텐츠(예: 필터의 차종 이미지 목록)를 검사한다.
       템플릿 대표 인스턴스에서만 수행하고, Run 전역에서 같은 버튼은 1회만 탐색한다. */
    if (opts.exploreOverlays && levels.includes('L3')) {
      const overlayResult = await exploreOverlays({
        page,
        seenTexts: opts.overlaySeenTexts ?? new Set(),
        saveScreenshot: async (suffix) => {
          const key = path.join('screenshots', opts.runId, `${opts.jobId}-${suffix}.png`).replace(/\\/g, '/');
          const filePath = path.join(storageDir, key);
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          await page.screenshot({ path: filePath, timeout: 10000, animations: 'disabled' });
          return key;
        },
      }).catch(() => null);
      if (overlayResult) {
        for (const f of overlayResult.findings) {
          findings.push({
            level: 'L3',
            checkId: f.checkId,
            verdict: f.verdict,
            detail: f.detail,
            screenshotKey: f.screenshotKey ?? null,
          });
        }
        if (overlayResult.buttonsTried > 0 && overlayResult.findings.length === 0) {
          findings.push({
            level: 'L3',
            checkId: 'overlay.explored',
            verdict: 'PASS',
            detail: {
              buttonsTried: overlayResult.buttonsTried,
              overlaysOpened: overlayResult.overlaysOpened,
              note: '버튼으로 열리는 오버레이(모달) 콘텐츠 검사 - 문제 없음',
            },
          });
        }
      }
    }

    return await finish();
  } finally {
    await page.close().catch(() => {});
  }

  async function finish(): Promise<PageQAResult> {
    // FAIL/DATA_ISSUE/NEEDS_REVIEW 발생 시 전체 페이지 스크린샷 (FR-4.3) — 정밀 재검사는 항상
    const needEvidence = opts.deepMode ? findings.length > 0 : findings.some((f) => f.verdict !== 'PASS');
    if (needEvidence) {
      try {
        // 로딩 중간 상태가 찍히지 않도록 캡처 직전 레이아웃 안정화 + 애니메이션 정지
        await stabilizeLayout(page);
        const key = path.join('screenshots', opts.runId, `${opts.jobId}.png`);
        const filePath = path.join(storageDir, key);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        await page.screenshot({ path: filePath, fullPage: true, timeout: 15000, animations: 'disabled' });
        for (const f of findings) {
          // 결함별 전용 증적(요소 중심 캡처)이 이미 있으면 유지하고, 없는 것만 전체 캡처를 배정
          // (정밀 재검사는 PASS 항목에도 증적 배정)
          if (!f.screenshotKey && (opts.deepMode || f.verdict !== 'PASS')) f.screenshotKey = key.replace(/\\/g, '/');
        }
      } catch {
        /* 스크린샷 실패는 치명적이지 않음 */
      }
    }
    // L4 Trace 저장 (FR-4.3) — 정밀 재검사는 전 항목에 Trace 연결
    if (wantTrace) {
      const key = path.join('traces', opts.runId, `${opts.jobId}.zip`);
      const filePath = path.join(storageDir, key);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      try {
        await opts.context.tracing.stop({ path: filePath });
        for (const f of findings) {
          if (f.level === 'L4' || opts.deepMode) f.traceKey = key.replace(/\\/g, '/');
        }
      } catch {
        await opts.context.tracing.stop().catch(() => {});
      }
    }
    return { findings, levelsExecuted, skippedUnchanged, fingerprint, guideUsage };
  }
}

/* ================= L2 ================= */

/**
 * 시나리오 대상 로케이터 — CSS 셀렉터 또는 "화면에 보이는 텍스트"(targetText)로 지정.
 * targetText는 비개발자용: Playwright 텍스트 엔진이 해당 문구를 담은 가장 작은 요소를 찾는다.
 */
function targetLocator(page: Page, t: { selector?: string; targetText?: string }) {
  if (t.selector) return page.locator(t.selector);
  return page.getByText(t.targetText ?? '', { exact: false });
}

/** finding detail에 대상 지정 방식을 기록 (selector 또는 targetText 중 쓰인 쪽) */
function targetDetail(t: { selector?: string; targetText?: string }): Record<string, string> {
  return { ...(t.selector ? { selector: t.selector } : {}), ...(t.targetText ? { targetText: t.targetText } : {}) };
}

async function runL2(
  page: Page,
  scenarios: CheckScenarios,
  profile: SiteProfile,
  findings: PendingFinding[],
): Promise<void> {
  // 공통 구조 검사: Header / GNB / Footer (셀렉터는 Site Profile에서 오버라이드 가능)
  const structural: { checkId: string; selector: string }[] = [
    { checkId: 'structure.header', selector: profile.selectorOverrides['header'] ?? 'header' },
    { checkId: 'structure.gnb', selector: profile.selectorOverrides['gnb'] ?? 'nav' },
    { checkId: 'structure.footer', selector: profile.selectorOverrides['footer'] ?? 'footer' },
  ];
  for (const check of structural) {
    const count = await page.locator(check.selector).count().catch(() => 0);
    findings.push({
      level: 'L2',
      checkId: check.checkId,
      verdict: count > 0 ? 'PASS' : 'FAIL',
      detail: { selector: check.selector, found: count },
    });
  }
  // 템플릿별 필수 컴포넌트 (선언형, FR-4.2) — 셀렉터 또는 화면 텍스트로 지정
  for (const check of scenarios.L2 ?? []) {
    const count = await targetLocator(page, check).count().catch(() => 0);
    const required = check.required !== false;
    findings.push({
      level: 'L2',
      checkId: check.checkId,
      verdict: count > 0 ? 'PASS' : required ? 'FAIL' : 'NEEDS_REVIEW',
      detail: { ...targetDetail(check), found: count, required },
    });
  }
}

/* ================= L3 ================= */

/**
 * 레이아웃 안정화 — 좌표 측정·스크린샷 전에 화면 상태를 확정한다.
 * ① 끝까지 스크롤해 lazy 이미지 로드 유발 → ② 모든 이미지 로드 완료 대기
 * → ③ 네트워크 안정 대기 → ④ 맨 위로 복귀 + 전환 애니메이션이 끝날 짧은 대기.
 * 측정과 캡처가 같은 레이아웃에서 이뤄져야 하이라이트 좌표가 어긋나지 않는다.
 */
async function stabilizeLayout(page: Page): Promise<void> {
  await autoScroll(page);
  await page
    .waitForFunction(() => Array.from(document.images).every((img) => !img.src || img.complete), {
      timeout: 5000,
    })
    .catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(300);
}

/**
 * 결함 요소 전용 증적 캡처 — data-qa-ev 마커가 붙은 요소를 화면 중앙으로 스크롤한 뒤
 * "현재 뷰포트"를 캡처하고, 캡처 기준 좌표를 반환한다.
 * 전체 페이지 캡처는 body가 화면 높이로 고정된 "앱 셸" 레이아웃(내부 컨테이너 스크롤)에서
 * 셸만 찍히는 문제가 있는데, scrollIntoView는 내부 스크롤 컨테이너까지 움직이므로
 * 어떤 레이아웃에서든 문제 요소가 보이는 화면을 확보할 수 있다.
 */
async function captureElementEvidence(
  page: Page,
  ev: { storageDir: string; runId: string; jobId: string },
  marker: string,
): Promise<{ key: string; rects: { x: number; y: number; width: number; height: number }[] } | null> {
  try {
    const found = (await page.evaluate((m) => {
      const el = document.querySelector('[data-qa-ev="' + m + '"]');
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      return true;
    }, marker)) as boolean;
    if (!found) return null;
    await page.waitForTimeout(300);
    // 같은 마커가 붙은 "모든" 문제 요소 중, 현재 뷰포트에 보이는 것들의 좌표를 수집 (다중 하이라이트)
    const rects = (await page.evaluate((m) => {
      const out: { x: number; y: number; width: number; height: number }[] = [];
      for (const el of Array.from(document.querySelectorAll('[data-qa-ev="' + m + '"]'))) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        // 뷰포트와 겹치는 요소만 (캡처 이미지 안에 보이는 것)
        if (r.x + r.width < 0 || r.y + r.height < 0 || r.x > innerWidth || r.y > innerHeight) continue;
        out.push({ x: r.x, y: r.y, width: r.width, height: r.height });
        if (out.length >= 12) break;
      }
      return out;
    }, marker)) as { x: number; y: number; width: number; height: number }[];
    if (rects.length === 0) return null;
    const key = path.join('screenshots', ev.runId, `${ev.jobId}-${marker}.png`).replace(/\\/g, '/');
    const filePath = path.join(ev.storageDir, key);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    await page.screenshot({ path: filePath, timeout: 10000, animations: 'disabled' });
    return { key, rects };
  } catch {
    return null;
  }
}

async function runL3(
  page: Page,
  scenarios: CheckScenarios,
  profile: SiteProfile,
  findings: PendingFinding[],
  expandClicks = 0,
  ev?: { storageDir: string; runId: string; jobId: string },
): Promise<void> {
  // 이미지 실제 로딩 검사 (naturalWidth > 0) — 문제 요소 전체(최대 10개)의 좌표를 증적용으로 기록
  const brokenReport = (await page.evaluate(() => {
    const broken: string[] = [];
    const rects: { x: number; y: number; width: number; height: number }[] = [];
    for (const img of Array.from(document.images)) {
      if (!img.src || img.loading === 'lazy') continue;
      const style = window.getComputedStyle(img);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (img.complete && img.naturalWidth === 0) {
        broken.push(img.src.slice(0, 300));
        if (rects.length < 10) {
          const r = img.getBoundingClientRect();
          rects.push({ x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height });
          img.setAttribute('data-qa-ev', 'image_loaded');
        }
      }
    }
    return { broken: broken.slice(0, 20), rects };
  })) as { broken: string[]; rects: { x: number; y: number; width: number; height: number }[] };
  const brokenFinding: PendingFinding = {
    level: 'L3',
    checkId: 'image.loaded',
    verdict: brokenReport.broken.length > 0 ? 'FAIL' : 'PASS',
    detail: {
      brokenCount: brokenReport.broken.length,
      samples: brokenReport.broken,
      ...(brokenReport.rects.length ? { evidenceRect: brokenReport.rects[0], evidenceRects: brokenReport.rects } : {}),
    },
  };
  findings.push(brokenFinding);
  if (brokenReport.rects.length && ev) {
    const cap = await captureElementEvidence(page, ev, 'image_loaded');
    if (cap) {
      brokenFinding.screenshotKey = cap.key;
      brokenFinding.detail.evidenceRect = cap.rects[0];
      brokenFinding.detail.evidenceRects = cap.rects;
    }
  }

  // placeholder 이미지 검사: 로드는 됐지만 실제 콘텐츠 대신 대체 이미지가 노출되는 경우.
  // ① src가 placeholder 관례 파일명(no-image 등)이면 FAIL
  // ② 서로 다른 항목(카드) 3곳 이상이 같은 이미지를 쓰면 NEEDS_REVIEW (이름 없는 placeholder 의심)
  //    — 같은 카드 안의 캐러셀 복제는 카드 수 1로 집계되므로 걸리지 않는다
  // 중복 판정은 이미지 단독이 아니라 "컴포넌트(카드) 전체가 동일한가"로 본다:
  // 같은 이미지 + 카드 텍스트(가격·위치 등)까지 동일한 카드가 서로 다른 위치에 3개 이상일 때만 의심.
  // (같은 모델 이미지를 쓰는 서로 다른 매물처럼, 이미지만 같고 내용이 다른 경우는 정상)
  const imageReport = (await page
    .evaluate((pattern) => {
      const re = new RegExp(pattern, 'i');
      const keywordHits: { src: string; label: string }[] = [];
      const keywordRects: { x: number; y: number; width: number; height: number }[] = [];
      const metas: {
        src: string;
        cardIdx: number;
        cardText: string;
        label: string;
        rect: { x: number; y: number; width: number; height: number };
      }[] = [];
      const cardEls: (Element | null)[] = [];
      for (const img of Array.from(document.images)) {
        const rect = img.getBoundingClientRect();
        if (rect.width < 96 || rect.height < 64) continue;
        if (!img.complete || img.naturalWidth === 0) continue; // 깨진 이미지는 image.loaded 담당
        // 캐러셀 복제 슬라이드(aria-hidden, *duplicate* 클래스)는 중복 판정에서 제외
        if (img.closest('[aria-hidden="true"], [class*="duplicate"]')) continue;
        const src = (img.currentSrc || img.src || '').slice(0, 300);
        if (!src || src.startsWith('data:')) continue;
        const pageRect = { x: rect.x + scrollX, y: rect.y + scrollY, width: rect.width, height: rect.height };
        let card: Element | null = img.closest('li, article, [class*="card"], [class*="item"], [class*="tile"]');
        if (!card) card = img.parentElement;
        let cardIdx = cardEls.indexOf(card);
        if (cardIdx === -1) {
          cardEls.push(card);
          cardIdx = cardEls.length - 1;
        }
        const cardText = card ? (card.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
        let label = (img.getAttribute('alt') || img.getAttribute('title') || '').trim().slice(0, 40);
        if (card) {
          const heading = card.querySelector('h1,h2,h3,h4,h5,strong,[class*="title"]');
          const headingText = (heading?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
          if (headingText) label = label ? label + ' / ' + headingText : headingText;
        }
        if (re.test(src)) {
          keywordHits.push({ src, label });
          if (keywordRects.length < 10) {
            keywordRects.push(pageRect);
            img.setAttribute('data-qa-ev', 'image_placeholder');
          }
        }
        metas.push({ src, cardIdx, cardText, label, rect: pageRect });
      }
      // CSS background-image로 그려지는 placeholder — <img>가 아니어서 빠지던 사각지대
      // (차량 히어로 이미지처럼 배경으로 렌더링되는 콘텐츠 이미지 대응, 범용 스캔)
      let bgScanned = 0;
      for (const el of Array.from(document.querySelectorAll('div, section, figure, span, a, li, picture'))) {
        if (bgScanned++ > 5000) break;
        if (el.closest('[aria-hidden="true"], [class*="duplicate"]')) continue;
        const bgDecl = getComputedStyle(el).backgroundImage;
        if (!bgDecl || bgDecl === 'none') continue;
        const bgMatch = bgDecl.match(/url\(["']?([^"')]+)["']?\)/);
        if (!bgMatch || !re.test(bgMatch[1])) continue;
        const bgRect = el.getBoundingClientRect();
        if (bgRect.width < 96 || bgRect.height < 64) continue;
        let bgLabel = (el.getAttribute('aria-label') || '').trim().slice(0, 40);
        if (!bgLabel) {
          const bgCard = el.closest('li, article, [class*="card"], [class*="item"], [class*="tile"]');
          const bgHeading = bgCard ? bgCard.querySelector('h1,h2,h3,h4,h5,strong,[class*="title"]') : null;
          bgLabel = (bgHeading && bgHeading.textContent ? bgHeading.textContent : '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 40);
        }
        keywordHits.push({ src: bgMatch[1].slice(0, 300), label: bgLabel || '(배경 이미지)' });
        if (keywordRects.length < 10) {
          keywordRects.push({ x: bgRect.x + scrollX, y: bgRect.y + scrollY, width: bgRect.width, height: bgRect.height });
          el.setAttribute('data-qa-ev', 'image_placeholder');
        }
      }
      // src + 카드텍스트가 모두 동일한 "동일 컴포넌트" 그룹 집계
      const byComponent: Record<
        string,
        { src: string; text: string; cardIdx: number[]; labels: string[]; rect: { x: number; y: number; width: number; height: number } }
      > = {};
      for (const m of metas) {
        if (re.test(m.src)) continue; // placeholder 키워드 건은 FAIL로 이미 보고
        if (m.cardText.length < 10) continue; // 텍스트가 거의 없는 카드는 장식성 반복일 수 있어 제외
        const key = m.src + '||' + m.cardText;
        if (!byComponent[key]) byComponent[key] = { src: m.src, text: m.cardText, cardIdx: [], labels: [], rect: m.rect };
        if (!byComponent[key].cardIdx.includes(m.cardIdx)) byComponent[key].cardIdx.push(m.cardIdx);
        if (m.label && !byComponent[key].labels.includes(m.label)) byComponent[key].labels.push(m.label);
      }
      const duplicated: { src: string; cardCount: number; labels: string[]; sampleText: string }[] = [];
      const duplicatedRects: { x: number; y: number; width: number; height: number }[] = [];
      const flaggedKeys = new Set<string>();
      for (const key in byComponent) {
        const g = byComponent[key];
        if (g.cardIdx.length >= 3) {
          duplicated.push({ src: g.src, cardCount: g.cardIdx.length, labels: g.labels.slice(0, 5), sampleText: g.text.slice(0, 100) });
          flaggedKeys.add(key);
        }
      }
      // 증적 마커: 중복으로 판정된 컴포넌트의 "모든" 이미지 (최대 10개)
      if (flaggedKeys.size > 0) {
        for (const m of metas) {
          if (duplicatedRects.length >= 10) break;
          if (!flaggedKeys.has(m.src + '||' + m.cardText)) continue;
          duplicatedRects.push(m.rect);
        }
        for (const img of Array.from(document.images)) {
          const src = (img.currentSrc || img.src || '').slice(0, 300);
          let card: Element | null = img.closest('li, article, [class*="card"], [class*="item"], [class*="tile"]');
          if (!card) card = img.parentElement;
          const cardText = card ? (card.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
          if (flaggedKeys.has(src + '||' + cardText)) img.setAttribute('data-qa-ev', 'image_duplicate');
        }
      }
      return {
        keywordHits: keywordHits.slice(0, 20),
        keywordRects,
        duplicated: duplicated.slice(0, 10),
        duplicatedRects,
      };
    }, PLACEHOLDER_SRC.source)
    .catch(() => ({ keywordHits: [], keywordRects: [], duplicated: [], duplicatedRects: [] }))) as {
    keywordHits: { src: string; label: string }[];
    keywordRects: { x: number; y: number; width: number; height: number }[];
    duplicated: { src: string; cardCount: number; labels: string[]; sampleText: string }[];
    duplicatedRects: { x: number; y: number; width: number; height: number }[];
  };
  const placeholderFinding: PendingFinding = {
    level: 'L3',
    checkId: 'image.placeholder',
    verdict: imageReport.keywordHits.length > 0 ? 'FAIL' : 'PASS',
    detail: {
      count: imageReport.keywordHits.length,
      samples: imageReport.keywordHits,
      expandClicks,
      ...(imageReport.keywordRects.length
        ? { evidenceRect: imageReport.keywordRects[0], evidenceRects: imageReport.keywordRects }
        : {}),
      note: '실제 콘텐츠 대신 placeholder 이미지가 노출되는지 검사 (배경 이미지 포함, 더보기 펼침 후)',
    },
  };
  findings.push(placeholderFinding);
  if (imageReport.keywordRects.length && ev) {
    const cap = await captureElementEvidence(page, ev, 'image_placeholder');
    if (cap) {
      placeholderFinding.screenshotKey = cap.key;
      placeholderFinding.detail.evidenceRect = cap.rects[0];
      placeholderFinding.detail.evidenceRects = cap.rects;
    }
  }
  if (imageReport.duplicated.length > 0) {
    const duplicateFinding: PendingFinding = {
      level: 'L3',
      checkId: 'image.duplicate',
      verdict: 'NEEDS_REVIEW',
      detail: {
        groups: imageReport.duplicated,
        expandClicks,
        ...(imageReport.duplicatedRects.length
          ? { evidenceRect: imageReport.duplicatedRects[0], evidenceRects: imageReport.duplicatedRects }
          : {}),
        note: '이미지와 텍스트가 완전히 동일한 컴포넌트(카드)가 3곳 이상 반복 - 데이터 중복 또는 렌더링 오류 가능성',
      },
    };
    findings.push(duplicateFinding);
    if (ev) {
      const cap = await captureElementEvidence(page, ev, 'image_duplicate');
      if (cap) {
        duplicateFinding.screenshotKey = cap.key;
        duplicateFinding.detail.evidenceRect = cap.rects[0];
        duplicateFinding.detail.evidenceRects = cap.rects;
      }
    }
  }

  // placeholder 미노출 검사: {{...}}, 노출된 undefined/null/NaN 텍스트 — 첫 문제 위치 좌표 기록
  /* placeholder "의심" 검사 (파일명 무관, 픽셀 기반) — 서버가 정상 파일명으로
     placeholder 그림(실루엣 + "이미지 준비 중" 등)을 반환하는 경우를 잡는다.
     대형 콘텐츠 이미지를 요소 캡처 → 데이터 URL → 캔버스 다운샘플 분석:
     색 다양성 극히 낮음 + 단일색 지배 + 무채색이면 실사진이 아닐 가능성이 높다.
     휴리스틱이므로 FAIL이 아닌 NEEDS_REVIEW로 보고한다. (CORS 무관 동작) */
  const suspectCandidates = (await page
    .evaluate(() => {
      const out: { idx: number; src: string; label: string }[] = [];
      let idx = 0;
      for (const img of Array.from(document.images)) {
        if (idx >= 8) break;
        if (!img.complete || img.naturalWidth === 0) continue;
        const src = img.currentSrc || img.src || '';
        if (!src || src.startsWith('data:')) continue;
        const r = img.getBoundingClientRect();
        if (r.width < 240 || r.height < 140) continue;
        if (img.closest('[aria-hidden="true"], [class*="duplicate"]')) continue;
        if (img.hasAttribute('data-qa-ev')) continue; // 파일명으로 이미 잡힌 것 제외
        img.setAttribute('data-qa-cand', String(idx));
        out.push({ idx, src: src.slice(0, 300), label: (img.getAttribute('alt') || '').slice(0, 40) });
        idx++;
      }
      let scanned = 0;
      for (const el of Array.from(document.querySelectorAll('div, section, figure'))) {
        if (idx >= 8 || scanned++ > 3000) break;
        const bgDecl = getComputedStyle(el).backgroundImage;
        if (!bgDecl || bgDecl === 'none') continue;
        const bgMatch = bgDecl.match(/url\(["']?([^"')]+)["']?\)/);
        if (!bgMatch || bgMatch[1].startsWith('data:')) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 240 || r.height < 140) continue;
        if (el.closest('[aria-hidden="true"], [class*="duplicate"]')) continue;
        if (el.hasAttribute('data-qa-ev') || el.hasAttribute('data-qa-cand')) continue;
        el.setAttribute('data-qa-cand', String(idx));
        out.push({ idx, src: bgMatch[1].slice(0, 300), label: (el.getAttribute('aria-label') || '').slice(0, 40) });
        idx++;
      }
      return out;
    })
    .catch(() => [])) as { idx: number; src: string; label: string }[];

  const suspects: { src: string; label: string; distinctColors: number; dominantShare: number; avgSaturation: number }[] = [];
  const suspectRects: { x: number; y: number; width: number; height: number }[] = [];
  for (const cand of suspectCandidates) {
    try {
      const buf = await page.locator(`[data-qa-cand="${cand.idx}"]`).first().screenshot({ timeout: 5000, animations: 'disabled' });
      const dataUrl = 'data:image/png;base64,' + buf.toString('base64');
      const stats = (await page.evaluate(async (du) => {
        const probe = new Image();
        probe.src = du;
        await new Promise((resolveLoad, rejectLoad) => {
          probe.onload = resolveLoad;
          probe.onerror = rejectLoad;
        });
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(probe, 0, 0, 24, 24);
        const data = ctx.getImageData(0, 0, 24, 24).data;
        const counts: Record<string, number> = {};
        let satSum = 0;
        for (let p = 0; p < data.length; p += 4) {
          const rV = data[p];
          const gV = data[p + 1];
          const bV = data[p + 2];
          const q = (rV >> 5) + '-' + (gV >> 5) + '-' + (bV >> 5);
          counts[q] = (counts[q] || 0) + 1;
          const mx = Math.max(rV, gV, bV);
          const mn = Math.min(rV, gV, bV);
          satSum += mx === 0 ? 0 : (mx - mn) / mx;
        }
        const total = data.length / 4;
        let dominant = 0;
        let distinct = 0;
        for (const k in counts) {
          distinct++;
          if (counts[k] > dominant) dominant = counts[k];
        }
        return { distinct, dominantShare: dominant / total, avgSat: satSum / total };
      }, dataUrl)) as { distinct: number; dominantShare: number; avgSat: number } | null;
      if (!stats) continue;
      const suspicious =
        (stats.distinct <= 6 && stats.dominantShare >= 0.5) ||
        (stats.avgSat < 0.06 && stats.distinct <= 12 && stats.dominantShare >= 0.4);
      if (suspicious) {
        suspects.push({
          src: cand.src,
          label: cand.label,
          distinctColors: stats.distinct,
          dominantShare: Number(stats.dominantShare.toFixed(2)),
          avgSaturation: Number(stats.avgSat.toFixed(3)),
        });
        const marked = (await page.evaluate((i) => {
          const el = document.querySelector('[data-qa-cand="' + i + '"]');
          if (!el) return null;
          el.setAttribute('data-qa-ev', 'image_suspect');
          const r = el.getBoundingClientRect();
          return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height };
        }, cand.idx)) as { x: number; y: number; width: number; height: number } | null;
        if (marked && suspectRects.length < 10) suspectRects.push(marked);
      }
    } catch {
      /* 후보 하나 실패는 무시 */
    }
  }
  await page
    .evaluate(() => {
      document.querySelectorAll('[data-qa-cand]').forEach((el) => el.removeAttribute('data-qa-cand'));
    })
    .catch(() => {});
  if (suspects.length > 0) {
    const suspectFinding: PendingFinding = {
      level: 'L3',
      checkId: 'image.suspect',
      verdict: 'NEEDS_REVIEW',
      detail: {
        count: suspects.length,
        samples: suspects,
        ...(suspectRects.length ? { evidenceRect: suspectRects[0], evidenceRects: suspectRects } : {}),
        note: '파일명은 정상이지만 내용이 단색/실루엣형이라 placeholder로 의심되는 대형 이미지 (픽셀 분석 기반)',
      },
    };
    findings.push(suspectFinding);
    if (ev) {
      const cap = await captureElementEvidence(page, ev, 'image_suspect');
      if (cap) {
        suspectFinding.screenshotKey = cap.key;
        suspectFinding.detail.evidenceRect = cap.rects[0];
        suspectFinding.detail.evidenceRects = cap.rects;
      }
    }
  }

  const textReport = (await page.evaluate(() => {
    const hits: string[] = [];
    const rects: { x: number; y: number; width: number; height: number }[] = [];
    const bodyText = document.body?.innerText ?? '';
    const mustache = bodyText.match(/\{\{[^}]{0,80}\}\}/g);
    if (mustache) hits.push(...mustache.slice(0, 10));
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    let scanned = 0;
    while ((node = walker.nextNode()) && scanned < 5000) {
      scanned++;
      const text = (node.textContent ?? '').trim();
      const isBad = text === 'undefined' || text === 'null' || text === 'NaN' || /\{\{[^}]{0,80}\}\}/.test(text);
      if (!isBad) continue;
      const parentEl = node.parentElement;
      const parent = (parentEl?.tagName ?? '').toLowerCase();
      if (['script', 'style', 'noscript'].includes(parent)) continue;
      if (!/\{\{/.test(text)) hits.push(`<${parent}>${text}`);
      if (rects.length < 10 && parentEl) {
        const r = parentEl.getBoundingClientRect();
        if (r.width > 0) {
          rects.push({ x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height });
          parentEl.setAttribute('data-qa-ev', 'text_placeholder');
        }
      }
    }
    return { hits: hits.slice(0, 20), rects };
  })) as { hits: string[]; rects: { x: number; y: number; width: number; height: number }[] };
  const textFinding: PendingFinding = {
    level: 'L3',
    checkId: 'text.placeholder',
    verdict: textReport.hits.length > 0 ? 'FAIL' : 'PASS',
    detail: {
      count: textReport.hits.length,
      samples: textReport.hits,
      ...(textReport.rects.length ? { evidenceRect: textReport.rects[0], evidenceRects: textReport.rects } : {}),
    },
  };
  findings.push(textFinding);
  if (textReport.rects.length && ev) {
    const cap = await captureElementEvidence(page, ev, 'text_placeholder');
    if (cap) {
      textFinding.screenshotKey = cap.key;
      textFinding.detail.evidenceRect = cap.rects[0];
      textFinding.detail.evidenceRects = cap.rects;
    }
  }
  // 증적 마커 정리
  await page
    .evaluate(() => {
      document.querySelectorAll('[data-qa-ev]').forEach((el) => el.removeAttribute('data-qa-ev'));
    })
    .catch(() => {});

  // 템플릿별 선언형 L3 검사 — 대상은 셀렉터 또는 화면 텍스트로 지정
  for (const check of scenarios.L3 ?? []) {
    if ((!check.selector && !check.targetText) || !check.rule) {
      findings.push({
        level: 'L3',
        checkId: check.checkId,
        verdict: 'NEEDS_REVIEW',
        detail: { note: '대상(selector/targetText) 또는 rule 미정의 - 자동 판정 불가', check },
      });
      continue;
    }
    const texts: string[] = await targetLocator(page, check)
      .allInnerTexts()
      .catch(() => [] as string[]);

    if (check.rule.startsWith('currency:')) {
      const currency = check.rule.split(':')[1]?.toUpperCase();
      const pattern = CURRENCY_PATTERNS[currency];
      if (!pattern) {
        findings.push({
          level: 'L3',
          checkId: check.checkId,
          verdict: 'NEEDS_REVIEW',
          detail: { note: `지원하지 않는 통화 규칙: ${check.rule}` },
        });
        continue;
      }
      if (texts.length === 0) {
        findings.push({
          level: 'L3',
          checkId: check.checkId,
          verdict: 'FAIL',
          detail: { ...targetDetail(check), note: '가격 요소를 찾지 못함' },
        });
        continue;
      }
      const invalid = texts.filter((t) => t.trim() && !pattern.test(t));
      findings.push({
        level: 'L3',
        checkId: check.checkId,
        verdict: invalid.length > 0 ? 'FAIL' : 'PASS',
        detail: { rule: check.rule, checked: texts.length, invalidSamples: invalid.slice(0, 5) },
      });
    } else if (check.rule === 'notEmpty') {
      const empty = texts.length === 0 || texts.every((t) => !t.trim());
      findings.push({
        level: 'L3',
        checkId: check.checkId,
        verdict: empty ? 'FAIL' : 'PASS',
        detail: { ...targetDetail(check), found: texts.length },
      });
    } else {
      findings.push({
        level: 'L3',
        checkId: check.checkId,
        verdict: 'NEEDS_REVIEW',
        detail: { note: `알 수 없는 규칙: ${check.rule} - 자동 판정 불가 (FR-5.1)` },
      });
    }
  }
}

/* ================= L4 ================= */

async function runL4(page: Page, scenarios: CheckScenarios, findings: PendingFinding[]): Promise<void> {
  for (const scenario of scenarios.L4 ?? []) {
    // 방어적 재검증: 저장 시 검증됐어도 실행 직전 한 번 더 (NFR-1)
    const validation = validateL4Scenario(scenario);
    if (!validation.ok) {
      findings.push({
        level: 'L4',
        checkId: `scenario.${scenario.scenario}`,
        verdict: 'NEEDS_REVIEW',
        detail: { note: '시나리오 스키마 검증 실패', errors: validation.errors },
      });
      continue;
    }
    let failedStep: { index: number; step: L4Step; error: string } | null = null;
    for (let i = 0; i < scenario.steps.length; i++) {
      const step = scenario.steps[i];
      try {
        await executeStep(page, step);
      } catch (err) {
        failedStep = { index: i, step, error: (err as Error).message.slice(0, 500) };
        break;
      }
    }
    findings.push({
      level: 'L4',
      checkId: `scenario.${scenario.scenario}`,
      verdict: failedStep ? 'FAIL' : 'PASS',
      detail: failedStep
        ? { stepIndex: failedStep.index + 1, step: failedStep.step, error: failedStep.error, totalSteps: scenario.steps.length }
        : { totalSteps: scenario.steps.length, note: '전 스텝 완료 (제출 없음, read-only)' },
    });
  }
}

async function executeStep(page: Page, step: L4Step): Promise<void> {
  const timeout = step.timeoutMs ?? 10000;
  // 대상은 CSS 셀렉터 또는 화면 텍스트(targetText)로 지정된다
  const target = () => targetLocator(page, step).first();
  const targetLabel = step.selector ?? `텍스트 "${step.targetText}"`;
  switch (step.action) {
    case 'click':
      await target().click({ timeout });
      break;
    case 'hover':
      await target().hover({ timeout });
      break;
    case 'waitForUrl':
      await page.waitForURL(step.pattern!, { timeout });
      break;
    case 'waitForSelector':
      await target().waitFor({ state: 'visible', timeout });
      break;
    case 'assertVisible': {
      const visible = await target().isVisible();
      if (!visible) throw new Error(`요소가 보이지 않음: ${targetLabel}`);
      break;
    }
    case 'assertText': {
      const text = await target().innerText({ timeout });
      if (!text.includes(step.text!)) {
        throw new Error(`텍스트 불일치: "${step.text}" not in "${text.slice(0, 100)}"`);
      }
      break;
    }
    case 'scrollIntoView':
      await target().scrollIntoViewIfNeeded({ timeout });
      break;
    default:
      // 화이트리스트 밖 액션은 여기 도달 전 검증에서 걸러지지만 이중 방어
      throw new Error(`허용되지 않은 액션: ${(step as { action: string }).action}`);
  }
}

/* ================= DATA_ISSUE ================= */

async function applyDataIssueSignatures(
  page: Page,
  profile: SiteProfile,
  findings: PendingFinding[],
): Promise<void> {
  const matched: { id: string; via: string; value: string }[] = [];
  let bodyText = '';
  try {
    bodyText = await page.evaluate(() => document.body?.innerText ?? '');
  } catch {
    return;
  }
  for (const sig of profile.dataIssueSignatures) {
    if (sig.text && bodyText.includes(sig.text)) {
      matched.push({ id: sig.id, via: 'text', value: sig.text });
      continue;
    }
    if (sig.selector) {
      const count = await page.locator(sig.selector).count().catch(() => 0);
      if (count > 0) matched.push({ id: sig.id, via: 'selector', value: sig.selector });
    }
  }
  if (matched.length === 0) return;

  findings.push({
    level: 'L3',
    checkId: 'data.signature',
    verdict: 'DATA_ISSUE',
    detail: { matched, note: '테스트 데이터 부족 시그니처 검출 - 사이트 결함 아님 (FR-5.1)' },
  });
  // 데이터 부족 상황에서 발생한 L2/L3 FAIL은 DATA_ISSUE로 재분류 (AC-5)
  for (const f of findings) {
    if ((f.level === 'L2' || f.level === 'L3') && f.verdict === 'FAIL') {
      f.verdict = 'DATA_ISSUE';
      f.detail = { ...f.detail, reclassified: 'DATA_ISSUE 시그니처 검출로 재분류됨' };
    }
  }
}
