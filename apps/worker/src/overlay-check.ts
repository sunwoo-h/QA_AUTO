/**
 * 오버레이(모달) 콘텐츠 검사 — 버튼을 눌러야 보이는 화면 속 콘텐츠 검증.
 *
 * 예: 목록 페이지의 "필터" 버튼 → 모달에 차종 이미지 목록 → 그 안의 placeholder,
 * 배경 없는 이미지, 비율이 튀는 이미지 등은 페이지 HTML만 봐서는 잡을 수 없다.
 *
 * 동작: 페이지의 버튼(제출·결제류 제외)을 하나씩 클릭해 보고
 *  - 페이지 이동이 일어나면 즉시 복귀하고 건너뜀 (내비게이션은 다른 검사가 담당)
 *  - 새 오버레이가 열리면: '더보기' 펼치기 → 이미지 검사(깨짐/placeholder/중복/일관성)
 *    → 문제 발견 시 스크린샷 → 닫기
 *
 * 리소스 설계(공통 컴포넌트 중복 방지):
 *  - 템플릿 대표 인스턴스에서만 실행 (qa-runner에서 결정)
 *  - Run 전역에서 같은 버튼 텍스트는 1회만 탐색 (seenTexts 공유) — 필터 모달처럼
 *    여러 페이지에 반복되는 공통 기능을 페이지마다 다시 열지 않는다
 *  - 페이지당 버튼 수·시간 상한
 *
 * 범용 설계: role=dialog/aria-modal/모달류 클래스/화면을 덮는 fixed 요소라는
 * 일반 신호로 오버레이를 감지한다. 특정 사이트 셀렉터는 쓰지 않는다.
 */
import type { Page } from 'playwright';
import type { Verdict } from '@oneweb-qa/shared';
import { DENY_CLICK_TEXT } from './explore.js';

const MAX_BUTTONS_DEFAULT = 8;
const BUDGET_MS_DEFAULT = 90_000;
const OVERLAY_WAIT_MS = 800;

import { LOAD_MORE_TEXT, PLACEHOLDER_SRC } from './explore.js';

const CLOSE_TEXT = /(\bclose\b|chiudi|schließen|fermer|cerrar|닫기|^✕$|^×$|^x$)/i;

export interface OverlayFinding {
  checkId: string;
  verdict: Verdict;
  detail: Record<string, unknown>;
  /** 문제 발견 오버레이의 스크린샷 키 (호출 측에서 채움) */
  wantScreenshot?: boolean;
}

export interface OverlayExploreResult {
  findings: OverlayFinding[];
  buttonsTried: number;
  overlaysOpened: number;
  /** 문제가 발견된 순간의 스크린샷 키들 (findings와 같은 순서로 매칭) */
  screenshotTargets: string[];
}

/** 페이지 컨텍스트 헬퍼 — 문자열 소스 (tsx/esbuild __name 직렬화 문제 회피) */
const PAGE_FN = `((arg) => {
  const vis = (el) => {
    if (el.checkVisibility) {
      try { if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch {}
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const labelOf = (el) => {
    const aria = norm(el.getAttribute('aria-label') || '');
    const text = norm(el.textContent || '');
    // aria-label과 텍스트가 같으면 중복 결합("Altro Altro") 방지
    const combined = aria && text && aria !== text ? aria + ' ' + text : aria || text;
    return combined.slice(0, 40);
  };
  const OVERLAY_SEL = '[role="dialog"], [aria-modal="true"], [class*="modal"], [class*="overlay"], [class*="drawer"], [class*="popup"]';
  const bigFixed = (el) => {
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed') return false;
    const r = el.getBoundingClientRect();
    return r.width * r.height > window.innerWidth * window.innerHeight * 0.3;
  };

  if (arg.mode === 'markKnown') {
    let n = 0;
    document.querySelectorAll(OVERLAY_SEL).forEach((el) => { if (vis(el)) { el.setAttribute('data-qa-known-overlay', '1'); n++; } });
    return n;
  }
  if (arg.mode === 'findNew') {
    for (const el of document.querySelectorAll(OVERLAY_SEL)) {
      if (el.hasAttribute('data-qa-known-overlay')) continue;
      if (!vis(el)) continue;
      el.setAttribute('data-qa-overlay-root', '1');
      return true;
    }
    // 폴백: 화면 30% 이상을 덮는 새 fixed 요소
    for (const el of document.body.querySelectorAll('div, section, aside')) {
      if (el.hasAttribute('data-qa-known-overlay') || el.closest('[data-qa-known-overlay]')) continue;
      if (!vis(el) || !bigFixed(el)) continue;
      el.setAttribute('data-qa-overlay-root', '1');
      return true;
    }
    return false;
  }
  const isDummyAnchor = (a) => {
    const raw = a.getAttribute('href') || '';
    if (raw === '#' || raw.indexOf('javascript:') === 0) return true;
    try { return a.href.split('#')[0] === location.href.split('#')[0]; } catch (e) { return false; }
  };
  const inRealAnchor = (el) => {
    const anchor = el.closest('a[href]');
    return !!(anchor && !isDummyAnchor(anchor));
  };
  if (arg.mode === 'candidates') {
    const seen = new Set();
    const out = [];
    document.querySelectorAll('button, [role="button"], a[href]').forEach((el) => {
      if (el.closest('nav, header, footer, form, [role="dialog"]')) return;
      if (inRealAnchor(el)) return; // 진짜 링크는 내비게이션 검사 담당
      if (el.tagName === 'A' && !isDummyAnchor(el)) return;
      if (!vis(el)) return;
      const text = labelOf(el);
      if (!text || text.length < 2 || seen.has(text)) return;
      seen.add(text);
      out.push(text);
    });
    return out;
  }
  if (arg.mode === 'clickByText') {
    for (const el of document.querySelectorAll('button, [role="button"], a[href]')) {
      if (el.closest('nav, header, footer, form, [role="dialog"]')) continue;
      if (inRealAnchor(el)) continue;
      if (el.tagName === 'A' && !isDummyAnchor(el)) continue;
      if (!vis(el)) continue;
      if (labelOf(el) !== arg.text) continue;
      const opts = { bubbles: true, cancelable: true, view: window };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.click();
      return true;
    }
    return false;
  }
  if (arg.mode === 'rootVisible') {
    const root = document.querySelector('[data-qa-overlay-root]');
    return !!(root && vis(root));
  }
  if (arg.mode === 'closeRoot') {
    const root = document.querySelector('[data-qa-overlay-root]');
    if (!root) return false;
    for (const el of root.querySelectorAll('button, [role="button"], [aria-label]')) {
      const t = labelOf(el);
      // 닫기류 단어를 "포함"하는 짧은 라벨 (예: "chiudi il popup")
      if (t.length <= 30 && ${CLOSE_TEXT.toString()}.test(t)) { el.click(); return true; }
    }
    return false;
  }
  if (arg.mode === 'scanImages') {
    const root = document.querySelector('[data-qa-overlay-root]');
    if (!root) return { images: [] };
    const cardEls = [];
    const images = [];
    for (const img of root.querySelectorAll('img')) {
      const r = img.getBoundingClientRect();
      if (r.width < 48 || r.height < 32) continue;
      if (img.closest('[aria-hidden="true"], [class*="duplicate"]')) continue; // 캐러셀 복제 제외
      const src = (img.currentSrc || img.src || '').slice(0, 300);
      if (!src || src.startsWith('data:')) continue;
      let card = img.closest('li, article, [class*="card"], [class*="item"], [class*="tile"], label');
      if (!card) card = img.parentElement;
      let cardIdx = cardEls.indexOf(card);
      if (cardIdx === -1) { cardEls.push(card); cardIdx = cardEls.length - 1; }
      const cardText = card ? norm(card.textContent).slice(0, 300) : '';
      let label = (img.getAttribute('alt') || img.getAttribute('title') || '').trim().slice(0, 40);
      if (!label && card) label = cardText.slice(0, 40);
      const broken = img.complete && img.naturalWidth === 0;
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      const aspect = img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : null;
      // 배경 샘플링: 모서리 4점 평균 (CORS 오염 시 null)
      let bg = null;
      if (!broken && img.naturalWidth > 0) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 10; canvas.height = 10;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, 10, 10);
          const data = ctx.getImageData(0, 0, 10, 10).data;
          let r0 = 0, g0 = 0, b0 = 0, a0 = 0;
          for (const [x, y] of [[0, 0], [9, 0], [0, 9], [9, 9]]) {
            const o = (y * 10 + x) * 4;
            r0 += data[o]; g0 += data[o + 1]; b0 += data[o + 2]; a0 += data[o + 3];
          }
          bg = [Math.round(r0 / 4), Math.round(g0 / 4), Math.round(b0 / 4), Math.round(a0 / 4)];
        } catch (e) { bg = null; }
      }
      images.push({ src, label, cardIdx, cardText, broken, aspect, nw, nh, bg });
      if (images.length >= 60) break;
    }
    return { images };
  }
  if (arg.mode === 'cleanup') {
    document.querySelectorAll('[data-qa-overlay-root], [data-qa-known-overlay]').forEach((el) => {
      el.removeAttribute('data-qa-overlay-root');
      el.removeAttribute('data-qa-known-overlay');
    });
    return true;
  }
  return null;
})`;

function evalPage(page: Page, arg: Record<string, unknown>): Promise<unknown> {
  return page.evaluate(`${PAGE_FN}(${JSON.stringify(arg)})`);
}

interface ScannedImage {
  src: string;
  label: string;
  cardIdx: number;
  cardText: string;
  broken: boolean;
  aspect: number | null;
  nw: number;
  nh: number;
  bg: [number, number, number, number] | null;
}

/** 오버레이 이미지 목록을 분석해 문제 유형별로 분류 (Node 측 규칙) */
export function analyzeOverlayImages(images: ScannedImage[]): {
  broken: ScannedImage[];
  keyword: ScannedImage[];
  duplicated: { src: string; cardCount: number; labels: string[]; sampleText: string }[];
  aspectOutliers: { src: string; label: string; aspect: number; median: number }[];
  backgroundOutliers: { src: string; label: string; reason: string }[];
  dimensionOutliers: { src: string; label: string; size: string; majority: string }[];
} {
  const broken = images.filter((i) => i.broken).slice(0, 10);
  const keyword = images.filter((i) => !i.broken && PLACEHOLDER_SRC.test(i.src)).slice(0, 10);

  // "동일 컴포넌트" 중복: 같은 이미지 + 카드 텍스트까지 동일한 카드가 3곳 이상일 때만
  // (이미지만 같고 내용이 다른 카드는 정상 — 예: 같은 모델의 서로 다른 매물)
  const byComponent = new Map<string, { src: string; text: string; cards: Set<number>; labels: Set<string> }>();
  for (const img of images) {
    if (img.broken || PLACEHOLDER_SRC.test(img.src)) continue;
    if (img.cardText.length < 10) continue; // 텍스트 없는 장식성 반복 제외
    const key = `${img.src}||${img.cardText}`;
    let e = byComponent.get(key);
    if (!e) byComponent.set(key, (e = { src: img.src, text: img.cardText, cards: new Set(), labels: new Set() }));
    e.cards.add(img.cardIdx);
    if (img.label) e.labels.add(img.label);
  }
  const duplicated = [...byComponent.values()]
    .filter((e) => e.cards.size >= 3)
    .map((e) => ({ src: e.src, cardCount: e.cards.size, labels: [...e.labels].slice(0, 5), sampleText: e.text.slice(0, 100) }))
    .slice(0, 5);

  // 비율(aspect) 일관성: 4장 이상일 때 중앙값에서 35% 이상 벗어나면 이탈
  const normal = images.filter((i) => !i.broken && i.aspect !== null && !PLACEHOLDER_SRC.test(i.src));
  const aspectOutliers: { src: string; label: string; aspect: number; median: number }[] = [];
  if (normal.length >= 4) {
    const sorted = normal.map((i) => i.aspect as number).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    for (const img of normal) {
      const ratio = (img.aspect as number) / median;
      if (ratio > 1.35 || ratio < 0.74) {
        aspectOutliers.push({ src: img.src, label: img.label, aspect: Number((img.aspect as number).toFixed(2)), median: Number(median.toFixed(2)) });
      }
    }
  }

  // 배경 일관성: 다수(60%+)가 비슷한 배경일 때, 투명↔불투명 또는 색이 크게 다른 이미지 이탈
  const withBg = normal.filter((i) => i.bg !== null);
  const backgroundOutliers: { src: string; label: string; reason: string }[] = [];
  if (withBg.length >= 4) {
    const alphas = withBg.map((i) => (i.bg as number[])[3]);
    const opaqueCount = alphas.filter((a) => a > 200).length;
    const transparentCount = alphas.filter((a) => a < 50).length;
    const majorityOpaque = opaqueCount / withBg.length >= 0.6;
    const majorityTransparent = transparentCount / withBg.length >= 0.6;
    for (const img of withBg) {
      const [r, g, b, a] = img.bg as number[];
      if (majorityOpaque && a < 50) {
        backgroundOutliers.push({ src: img.src, label: img.label, reason: '다른 이미지들과 달리 배경이 투명(배경색 없음)' });
      } else if (majorityTransparent && a > 200) {
        backgroundOutliers.push({ src: img.src, label: img.label, reason: '다른 이미지들과 달리 배경이 채워져 있음' });
      } else if (majorityOpaque && a > 200) {
        // 다수 불투명일 때 색상 거리 비교
        const opaque = withBg.filter((i) => (i.bg as number[])[3] > 200);
        const med = [0, 1, 2].map((ch) => {
          const vals = opaque.map((i) => (i.bg as number[])[ch]).sort((x, y) => x - y);
          return vals[Math.floor(vals.length / 2)];
        });
        const dist = Math.sqrt((r - med[0]) ** 2 + (g - med[1]) ** 2 + (b - med[2]) ** 2);
        if (dist > 120) {
          backgroundOutliers.push({ src: img.src, label: img.label, reason: `배경색이 다른 이미지들과 크게 다름 (rgb ${r},${g},${b})` });
        }
      }
    }
  }

  // 해상도(원본 크기) 일관성: 다수(60%+)가 동일 해상도인데 다른 해상도가 섞이면 이탈
  // — 수동 업로드본처럼 규격이 다른 이미지를 잡는다 (픽셀 접근이 막힌 cross-origin에도 동작)
  const dimensionOutliers: { src: string; label: string; size: string; majority: string }[] = [];
  const withDims = normal.filter((i) => i.nw > 0 && i.nh > 0);
  if (withDims.length >= 5) {
    const countBySize = new Map<string, number>();
    for (const img of withDims) {
      const key = `${img.nw}x${img.nh}`;
      countBySize.set(key, (countBySize.get(key) ?? 0) + 1);
    }
    const [majoritySize, majorityCount] = [...countBySize.entries()].sort((a, b) => b[1] - a[1])[0];
    if (majorityCount / withDims.length >= 0.6) {
      for (const img of withDims) {
        const size = `${img.nw}x${img.nh}`;
        if (size !== majoritySize) dimensionOutliers.push({ src: img.src, label: img.label, size, majority: majoritySize });
      }
    }
  }

  return {
    broken,
    keyword,
    duplicated,
    aspectOutliers,
    backgroundOutliers: backgroundOutliers.slice(0, 10),
    dimensionOutliers: dimensionOutliers.slice(0, 10),
  };
}

/** '더보기' 버튼 펼치기 (오버레이가 열린 상태에서 문서 전역 대상 — checks.ts와 동일 원리) */
async function expandInOverlay(page: Page, maxClicks: number): Promise<number> {
  let clicks = 0;
  while (clicks < maxClicks) {
    const before = (await page.evaluate(() => document.getElementsByTagName('*').length).catch(() => 0)) as number;
    const clicked = (await page
      .evaluate((pattern) => {
        const re = new RegExp(pattern, 'i');
        // 오버레이 "안쪽"의 더보기만 클릭 — 배경 페이지의 더보기를 누르면 안 됨
        const root = document.querySelector('[data-qa-overlay-root]');
        if (!root) return false;
        for (const el of Array.from(root.querySelectorAll('button, a, [role="button"]'))) {
          // aria-label과 텍스트를 각각 검사 (이어붙이면 "Altro Altro"가 되어 매칭 실패)
          const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (!re.test(text) && !re.test(aria)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          (el as HTMLElement).click();
          return true;
        }
        return false;
      }, LOAD_MORE_TEXT.source)
      .catch(() => false)) as boolean;
    if (!clicked) break;
    clicks++;
    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(250);
    const after = (await page.evaluate(() => document.getElementsByTagName('*').length).catch(() => 0)) as number;
    if (after <= before) break;
  }
  return clicks;
}

export async function exploreOverlays(opts: {
  page: Page;
  /** Run 전역 공유 — 이미 탐색한 버튼 텍스트 (공통 컴포넌트 중복 탐색 방지) */
  seenTexts: Set<string>;
  maxButtons?: number;
  budgetMs?: number;
  /** 문제 발견 시 스크린샷 저장 콜백 → 저장 키 반환 (실패 시 null) */
  saveScreenshot?: (suffix: string) => Promise<string | null>;
}): Promise<{ findings: (OverlayFinding & { screenshotKey?: string | null })[]; buttonsTried: number; overlaysOpened: number }> {
  const { page, seenTexts } = opts;
  const maxButtons = opts.maxButtons ?? MAX_BUTTONS_DEFAULT;
  const budgetMs = opts.budgetMs ?? BUDGET_MS_DEFAULT;
  const startedAt = Date.now();
  const findings: (OverlayFinding & { screenshotKey?: string | null })[] = [];
  let buttonsTried = 0;
  let overlaysOpened = 0;
  const urlBefore = page.url();

  const candidates = ((await evalPage(page, { mode: 'candidates' }).catch(() => [])) as string[])
    .filter((t) => !DENY_CLICK_TEXT.test(t) && !LOAD_MORE_TEXT.test(t))
    .filter((t) => !seenTexts.has(t))
    .slice(0, maxButtons);

  for (const text of candidates) {
    if (Date.now() - startedAt > budgetMs) break;
    seenTexts.add(text);
    await evalPage(page, { mode: 'markKnown' }).catch(() => {});
    if (!((await evalPage(page, { mode: 'clickByText', text }).catch(() => false)) as boolean)) continue;
    buttonsTried++;
    await page.waitForTimeout(OVERLAY_WAIT_MS);

    // 페이지 이동이 일어났으면 복귀하고 건너뜀 (내비게이션 검증은 다른 검사 담당)
    if (page.url() !== urlBefore) {
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
      continue;
    }

    const opened = (await evalPage(page, { mode: 'findNew' }).catch(() => false)) as boolean;
    if (!opened) {
      await page.keyboard.press('Escape').catch(() => {});
      continue;
    }
    overlaysOpened++;

    // 오버레이 안 '더보기' 펼치기 → 이미지 스캔 → 분석
    const expandClicks = await expandInOverlay(page, 10);
    const scan = (await evalPage(page, { mode: 'scanImages' }).catch(() => ({ images: [] }))) as {
      images: ScannedImage[];
    };
    const report = analyzeOverlayImages(scan.images);
    const hasIssue =
      report.broken.length +
        report.keyword.length +
        report.duplicated.length +
        report.aspectOutliers.length +
        report.backgroundOutliers.length +
        report.dimensionOutliers.length >
      0;

    let screenshotKey: string | null = null;
    if (hasIssue && opts.saveScreenshot) {
      screenshotKey = await opts.saveScreenshot(`overlay-${overlaysOpened}`).catch(() => null);
    }
    const base = { buttonText: text, imagesScanned: scan.images.length, expandClicks };
    if (report.broken.length) {
      findings.push({
        checkId: `overlay.image.loaded:${text}`,
        verdict: 'FAIL',
        detail: { ...base, count: report.broken.length, samples: report.broken.map((i) => ({ src: i.src, label: i.label })) },
        screenshotKey,
      });
    }
    if (report.keyword.length) {
      findings.push({
        checkId: `overlay.image.placeholder:${text}`,
        verdict: 'FAIL',
        detail: { ...base, count: report.keyword.length, samples: report.keyword.map((i) => ({ src: i.src, label: i.label })) },
        screenshotKey,
      });
    }
    if (report.duplicated.length) {
      findings.push({
        checkId: `overlay.image.duplicate:${text}`,
        verdict: 'NEEDS_REVIEW',
        detail: { ...base, groups: report.duplicated },
        screenshotKey,
      });
    }
    if (report.aspectOutliers.length || report.backgroundOutliers.length || report.dimensionOutliers.length) {
      findings.push({
        checkId: `overlay.image.inconsistent:${text}`,
        verdict: 'NEEDS_REVIEW',
        detail: {
          ...base,
          aspectOutliers: report.aspectOutliers,
          backgroundOutliers: report.backgroundOutliers,
          dimensionOutliers: report.dimensionOutliers,
          note: '같은 그룹 이미지들과 비율·배경·해상도가 다른 이미지 — 시각적 일관성 확인 필요',
        },
        screenshotKey,
      });
    }

    // 닫기: Escape → 닫기 버튼 → 그래도 열려 있으면 탐색 중단 (상태 오염 방지)
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(300);
    if ((await evalPage(page, { mode: 'rootVisible' }).catch(() => false)) as boolean) {
      await evalPage(page, { mode: 'closeRoot' }).catch(() => {});
      await page.waitForTimeout(300);
    }
    const stillOpen = (await evalPage(page, { mode: 'rootVisible' }).catch(() => false)) as boolean;
    await evalPage(page, { mode: 'cleanup' }).catch(() => {});
    if (stillOpen) break;
  }
  await evalPage(page, { mode: 'cleanup' }).catch(() => {});
  return { findings, buttonsTried, overlaysOpened };
}
