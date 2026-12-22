/**
 * 프로덕트 가이드 검사 — 펼쳐서 검사하는 공통 영역(헤더·푸터). 영역별 Run당 1회.
 *
 * 배경: 페이지 단위 가이드 검사(checks.ts의 AI_GUIDE)는 정적 화면만 보므로, 호버·클릭해야
 * 보이는 내용(헤더의 메가메뉴·유틸리티 패널, 푸터의 툴팁·국가 선택 팝업 등)에 관한 가이드 조항은
 * 검증할 수 없다. 헤더·푸터는 모든 페이지에 공통이므로 대표 페이지 한 곳에서 요소를 하나씩 펼쳐
 * 화면을 찍고, 그 화면들을 가이드와 함께 H-Chat에 보내 해당 영역의 조항을 판정한다.
 *
 * 헤더의 메뉴 후보 판정·호버 마킹은 공통 영역 링크 검사(chrome-check)와 같은 헬퍼를 쓰고,
 * 푸터는 footer/contentinfo 안의 버튼형 요소(진짜 링크 제외)를 후보로 삼는다 (범용 시맨틱 기반).
 * 안전 원칙: 제출·결제·인증류 버튼은 클릭하지 않고(DENY_CLICK_TEXT), 클릭으로 페이지 이동이
 * 일어나면 요청을 차단해 페이지를 떠나지 않는다.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page, Route } from 'playwright';
import type { PageInstance, SiteProfile } from '@oneweb-qa/shared';
import { QA_USER_AGENT } from './ua.js';
import type { WorkerDeps } from './deps.js';
import { installSafeguards } from './safeguard.js';
import { autoScroll, dismissConsentBanners, DENY_CLICK_TEXT } from './explore.js';
import { evalChromePage } from './chrome-check.js';
import { guideCoverageFinding, guideScreensOf, judgeGuideByDocument, mapDocsToSections, type GuideDoc, type GuideEvidence, type SectionMapping } from './guide-check.js';

const MAX_MENU_SHOTS = 12;
const MAX_CANDIDATES = 30;
const COLLECT_BUDGET_MS = 180_000;
const HOVER_WAIT_MS = 500;
const CLICK_WAIT_MS = 800;

/** 펼쳐서 검사하는 공통 영역 */
export type GuideRegion = 'header' | 'footer';
const REGION_KO: Record<GuideRegion, string> = { header: '헤더', footer: '푸터' };

/**
 * 푸터의 펼침 후보: footer/contentinfo 안에서 보이는 버튼형 요소 (문자열 소스 — tsx/esbuild __name 문제 회피).
 * 다른 주소로 가는 진짜 링크는 제외한다 (링크 도달성은 공통 영역 링크 검사 담당) — #·javascript: 위장 앵커는 포함.
 * mode: 'candidates' → 라벨 목록 / 'mark' → 해당 라벨 요소에 마커를 달고 화면 중앙으로 스크롤 / 'click' → 마커 요소 클릭
 */
const FOOTER_FN = `((arg) => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const labelOf = (el) => { const a = norm(el.getAttribute('aria-label')); const t = norm(el.textContent); return (a || t).slice(0, 40); };
  const isReal = (el) => { const a = el.closest('a[href]'); if (!a) return false; const h = a.getAttribute('href') || '';
    if (h === '#' || h.indexOf('javascript:') === 0) return false;
    try { return a.href.split('#')[0] !== location.href.split('#')[0]; } catch (e) { return true; } };
  const list = () => {
    const out = []; const seen = new Set();
    for (const el of document.querySelectorAll('footer button, footer [role="button"], footer summary, footer [aria-expanded], footer [aria-haspopup], footer a, [role="contentinfo"] button, [role="contentinfo"] [role="button"], [role="contentinfo"] a')) {
      if (isReal(el) || el.closest('form')) continue;
      const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
      const text = labelOf(el); if (!text || text.length < 2 || seen.has(text)) continue;
      seen.add(text); out.push({ text: text, tag: el.tagName, el: el });
    }
    return out;
  };
  if (arg.mode === 'candidates') return list().map((c) => ({ text: c.text, tag: c.tag }));
  if (arg.mode === 'mark') {
    const hit = list().find((c) => c.text === arg.text); if (!hit) return false;
    hit.el.setAttribute('data-qa-hover-target', '1'); hit.el.setAttribute('data-qa-click-target', '1');
    hit.el.scrollIntoView({ block: 'center' }); return true;
  }
  return null;
})`;

export interface HeaderMenuEvidence {
  slices: Buffer[];
  labels: string[];
  topText: string[];
  /** 화면별로 새로 드러난 항목 텍스트 (0번 = 기본 상태라 빈 배열) — 문서별로 화면을 골라 보낼 때 다시 조립한다 */
  items: string[][];
  /** 짝짓기용 축소 이미지 (JPEG, 가로 480px) */
  thumbs: (Buffer | null)[];
}

/**
 * "지금 화면 맨 위에 실제로 보이는" 헤더·팝업 계층의 텍스트 목록 (문자열 소스 — tsx/esbuild __name 문제 회피).
 * 메뉴 패널은 링크 목록일 수도, 아코디언·국가 선택 팝업·검색 레이어일 수도 있어서 링크 수 변화만으로는
 * 열림을 놓친다. 그래서 요소 종류를 넓히되, 본문 캐러셀 자동 전환 같은 무관한 변화가 섞이지 않도록
 * 헤더/내비게이션/다이얼로그 안이거나 fixed 계층에 속한 요소만 센다.
 * 가려진 요소는 elementFromPoint로 걸러낸다 (투명도만 0인 숨은 패널·오버레이 뒤 요소 제외).
 */
const LAYER_TEXTS_SOURCE = `(() => {
  const out = [];
  const seen = new Set();
  const nodes = document.querySelectorAll('a, button, [role="button"], [role="tab"], [role="menuitem"], li, h2, h3, h4, label, input, dt, dd, p, strong');
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) continue;
    const top = document.elementFromPoint(cx, cy);
    if (!top || !(el === top || el.contains(top))) continue;
    let layer = !!el.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"], [role="dialog"], [aria-modal="true"]');
    for (let p = el; !layer && p && p !== document.body; p = p.parentElement) {
      if (getComputedStyle(p).position === 'fixed') layer = true;
    }
    if (!layer) continue;
    const t = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || '')
      .replace(/\\s+/g, ' ').trim().slice(0, 60);
    if (!t || t.length < 2 || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 200) break;
  }
  return out;
})()`;

/** 화면 5개 지점(중앙 + 사분면 중심)을 덮고 있는 요소의 정체 — 텍스트로 안 잡히는 패널(iframe·shadow DOM·캔버스) 감지용 */
const COVER_PROBE_SOURCE = `[[0.5,0.5],[0.25,0.3],[0.75,0.3],[0.25,0.7],[0.75,0.7]].map((p) => {
  const el = document.elementFromPoint(innerWidth * p[0], innerHeight * p[1]);
  return el ? el.tagName + '.' + (typeof el.className === 'string' ? el.className.slice(0, 50) : '') : '';
})`;

/** 화면 중앙을 덮고 있는 요소가 fixed 계층이나 dialog에 속하는지 (모달·전체 화면 패널 판별) */
const CENTER_LAYER_SOURCE = `(() => {
  let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  for (; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    if (el.matches('[role="dialog"], [aria-modal="true"]') || getComputedStyle(el).position === 'fixed') return true;
  }
  // 모달이 열리면 배경 스크롤을 잠그는 것이 일반적이다 (absolute로 띄운 전체 화면 팝업도 이것으로 잡힌다)
  const locked = (e) => { const o = getComputedStyle(e); return o.overflowY === 'hidden' || o.overflow === 'hidden' || o.position === 'fixed'; };
  return locked(document.body) || locked(document.documentElement);
})()`;

async function coverProbe(page: Page): Promise<string[]> {
  return ((await page.evaluate(COVER_PROBE_SOURCE).catch(() => [])) as string[]) ?? [];
}

/** 5개 지점 중 3곳 이상을 다른 요소가 덮게 됐으면 "화면을 덮는 패널이 열렸다"로 본다 */
function coverChanged(before: string[], after: string[]): boolean {
  if (before.length === 0 || before.length !== after.length) return false;
  return before.filter((v, i) => v !== after[i]).length >= 3;
}

type Snapshot = Set<string>;

async function snapshot(page: Page): Promise<Snapshot> {
  return new Set(((await page.evaluate(LAYER_TEXTS_SOURCE).catch(() => [])) as string[]) ?? []);
}

/** before 대비 새로 보이게 된 항목 텍스트 */
function revealedItems(before: Snapshot, after: Snapshot): string[] {
  return [...after].filter((t) => !before.has(t));
}

/** 대표 페이지에서 해당 영역의 펼침 요소를 하나씩 열어 화면을 수집한다. 펼쳐지는 요소가 없어도 기본 상태 화면은 반환한다(푸터). */
export async function collectRegionEvidence(opts: {
  region: GuideRegion;
  browser: Browser;
  profile: SiteProfile;
  url: string;
  shouldStop?: () => boolean;
}): Promise<HeaderMenuEvidence | null> {
  const { browser, profile, url, region } = opts;
  const startedAt = Date.now();
  const context = await browser.newContext({
    userAgent: QA_USER_AGENT,
    viewport: { width: 1440, height: 900 },
    locale: profile.locale,
  });
  try {
    await installSafeguards(context);
    const page = await context.newPage();

    // 버튼 클릭으로 풀 내비게이션이 일어나면 차단 (메뉴 패널만 보려는 것이므로 페이지를 떠나지 않는다)
    let captureMode = false;
    let navBlocked = false;
    const interceptor = (route: Route) => {
      const req = route.request();
      if (captureMode && req.isNavigationRequest() && req.frame() === page.mainFrame() && req.url() !== page.url()) {
        navBlocked = true;
        return route.abort('aborted').catch(() => {});
      }
      return route.continue().catch(() => {});
    };
    await page.route('**/*', interceptor);

    // 클릭이 새 창을 열면 바로 닫는다 (원래 페이지의 상태만 본다)
    context.on('page', (p) => {
      if (p !== page) p.close().catch(() => {});
    });
    const open = async () => {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await dismissConsentBanners(page);
      await page.waitForTimeout(500);
      if (region === 'footer') {
        // 지연 로딩 콘텐츠를 다 띄운 뒤 맨 아래로 — 푸터와 그 바로 위 영역(Disclaimer·WLTP 등)이 한 화면에 들어온다
        await autoScroll(page);
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)).catch(() => {});
        await page.waitForTimeout(600);
      } else {
        await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
      }
    };
    const listCandidates = async (): Promise<{ text: string; tag: string }[]> =>
      region === 'footer'
        ? (((await page.evaluate(`${FOOTER_FN}(${JSON.stringify({ mode: 'candidates' })})`).catch(() => [])) as { text: string; tag: string }[]) ?? [])
        : (((await evalChromePage(page, { mode: 'candidates' }).catch(() => [])) as { text: string; tag: string }[]) ?? []);
    /** 후보 요소에 마커를 달고 화면 안으로 스크롤 (호버·클릭 공용) */
    const mark = async (text: string): Promise<boolean> =>
      region === 'footer'
        ? ((await page.evaluate(`${FOOTER_FN}(${JSON.stringify({ mode: 'mark', text })})`).catch(() => false)) as boolean)
        : ((await evalChromePage(page, { mode: 'mark', text }).catch(() => false)) as boolean);
    const settle = async () => {
      await page.keyboard.press('Escape').catch(() => {});
      await page.mouse.move(4, 500).catch(() => {});
      await page.waitForTimeout(250);
    };
    const shot = () => page.screenshot({ timeout: 10000, animations: 'disabled' });

    await open();
    const slices: Buffer[] = [await shot()];
    const labels: string[] = [region === 'footer' ? '기본 상태 (페이지 맨 아래 - 푸터와 그 위 영역)' : '기본 상태 (메뉴 닫힘)'];
    const topText: string[] = [];
    const itemsByScreen: string[][] = [[]];
    const seenPanels = new Set<string>();
    let reloads = 0;

    const candidates = (await listCandidates()).slice(0, MAX_CANDIDATES);
    const dbg = (...a: unknown[]): void => {
      if (process.env.QA_DEBUG_INTERACT) console.log(`[region:${region}]`, ...a);
    };
    dbg('후보', candidates.length, candidates.map((c) => c.text).join(' | ').slice(0, 400));

    for (const cand of candidates) {
      if (slices.length > MAX_MENU_SHOTS || Date.now() - startedAt > COLLECT_BUDGET_MS) break;
      if (opts.shouldStop?.()) break;
      await settle();
      // 마커를 먼저 달아 요소를 화면 안으로 스크롤한 뒤 "이전 상태"를 찍는다
      // (스크롤로 화면이 바뀐 것을 "새로 열린 내용"으로 오인하지 않기 위함)
      const marked = await mark(cand.text);
      if (!marked) {
        dbg(cand.text, '-> 요소를 다시 찾지 못함');
        continue;
      }
      await page.waitForTimeout(200);
      const before = await snapshot(page);
      const coverBefore = await coverProbe(page);
      const urlBefore = page.url();
      const scrollBefore = (await page.evaluate(() => window.scrollY).catch(() => 0)) as number;

      // ① 호버로 펼쳐지는 요소
      let how: '호버' | '클릭' = '호버';
      let items: string[] = [];
      const hovered = await page.hover('[data-qa-hover-target]', { timeout: 1500 }).then(() => true).catch(() => false);
      if (hovered) {
        await page.waitForTimeout(HOVER_WAIT_MS);
        items = revealedItems(before, await snapshot(page));
        // 호버 패널이 늦게 열리는 경우를 위해 더 본다. 늦게 열린 것을 놓치면 뒤이은 클릭이 그 패널을 도로 닫아(토글)
        // "아무것도 안 열림"으로 기록된다. 푸터는 후보가 적어 넉넉히, 헤더는 후보가 많아 한 번만 더 본다.
        for (let k = 0; k < (region === 'footer' ? 3 : 1) && items.length === 0; k++) {
          await page.waitForTimeout(400);
          items = revealedItems(before, await snapshot(page));
        }
      }

      // ② 호버로 안 열리는 버튼형 요소(햄버거·검색·언어 선택·푸터 툴팁 등)는 클릭으로 펼친다
      const clickable = region === 'footer' ? true : cand.tag === 'BUTTON';
      if (items.length === 0 && clickable && !DENY_CLICK_TEXT.test(cand.text)) {
        const canClick =
          region === 'footer'
            ? true // 푸터는 mark가 클릭 마커까지 달아 둔다
            : await (async () => {
                await evalChromePage(page, { mode: 'unmark' }).catch(() => {});
                return (await evalChromePage(page, { mode: 'markClick', text: cand.text }).catch(() => false)) as boolean;
              })();
        if (canClick) {
          how = '클릭';
          navBlocked = false;
          captureMode = true;
          await evalChromePage(page, { mode: 'clickMarked' }).catch(() => {});
          await page.waitForTimeout(CLICK_WAIT_MS);
          captureMode = false;
          if (page.url() !== urlBefore) {
            // SPA 이동 — 펼침 요소가 아니라 내비게이션 버튼이다. 원래 페이지로 복귀하고 건너뜀
            if (reloads++ >= 8) break;
            await open().catch(() => {});
            continue;
          }
          if (!navBlocked) {
            items = revealedItems(before, await snapshot(page));
            // 팝업·툴팁이 조금 늦게 뜨는 경우를 놓치지 않게, 아직 아무 변화가 없으면 최대 약 2초 더 확인한다
            // (기아 이탈리아 푸터: 같은 버튼이 실행에 따라 0.9초 안에 뜨기도, 안 뜨기도 했다)
            for (let k = 0; k < 4 && items.length === 0; k++) {
              if (((await page.evaluate(CENTER_LAYER_SOURCE).catch(() => false)) as boolean) || coverChanged(coverBefore, await coverProbe(page))) break;
              await page.waitForTimeout(500);
              items = revealedItems(before, await snapshot(page));
            }
            // 텍스트 변화가 없어도 화면을 덮는 패널이 열렸으면 수집한다 (내용은 스크린샷으로 판정)
            // 단, 클릭으로 페이지가 스크롤된 경우(맨 위로 가기·로고 등)는 화면이 바뀐 것일 뿐 패널이 아니다
            const scrollAfter = (await page.evaluate(() => window.scrollY).catch(() => 0)) as number;
            // (모달이 열리며 스크롤이 잠겨 scrollY가 바뀌는 경우와 구분: 화면 중앙을 fixed·dialog 계층이 덮고 있으면 패널이다)
            const scrolled = Math.abs(scrollAfter - scrollBefore) > 150;
            const layerOpen = (await page.evaluate(CENTER_LAYER_SOURCE).catch(() => false)) as boolean;
            if (scrolled && !layerOpen) items = [];
            else if (items.length === 0 && (layerOpen || coverChanged(coverBefore, await coverProbe(page)))) {
              items = ['(패널 내용은 화면 참조)'];
            }
          }
        }
      }
      await evalChromePage(page, { mode: 'unmark' }).catch(() => {});
      dbg(cand.text, '->', how, 'items', items.length, items.slice(0, 3).join(' · ').slice(0, 80), navBlocked ? '(이동 차단)' : '');

      if (items.length > 0) {
        const signature = items[0] === '(패널 내용은 화면 참조)' ? `cover:${cand.text}` : [...items].sort().join('|');
        if (!seenPanels.has(signature)) {
          seenPanels.add(signature);
          try {
            slices.push(await shot());
            labels.push(`'${cand.text}' ${region === 'footer' ? '펼침' : '메뉴 펼침'} (${how})`);
            topText.push(`[화면 ${slices.length} - ${cand.text}] ${items.slice(0, 40).join(' · ')}`);
            itemsByScreen.push(items.slice(0, 40));
          } catch {
            /* 스크린샷 실패는 이 메뉴만 건너뜀 */
          }
        }
      }

      // 클릭으로 연 패널이 Escape로 안 닫히면 다음 메뉴 화면이 오염된다 — 페이지를 다시 연다
      if (how === '클릭' && items.length > 0) {
        await settle();
        const still = revealedItems(before, await snapshot(page));
        if (still.length > 0 || coverChanged(coverBefore, await coverProbe(page))) {
          if (reloads++ >= 8) break;
          await open().catch(() => {});
        }
      }
    }
    // 헤더는 펼쳐지는 메뉴가 없으면 페이지 검사와 다를 게 없어 건너뛴다. 푸터는 기본 상태 화면만으로도 검사 가치가 있다.
    if (!(slices.length > 1 || region === 'footer')) return null;
    // 짝짓기용 축소 이미지 (페이지 안 캔버스로 줄인다)
    const thumbB64 = (await page
      .evaluate(async (list) => {
        const out: string[] = [];
        for (const b64 of list) {
          const im = new Image();
          im.src = 'data:image/png;base64,' + b64;
          await im.decode();
          const c = document.createElement('canvas');
          c.width = 480;
          c.height = Math.max(1, Math.round((im.naturalHeight * 480) / im.naturalWidth));
          c.getContext('2d')!.drawImage(im, 0, 0, c.width, c.height);
          out.push(c.toDataURL('image/jpeg', 0.7).split(',')[1]);
        }
        return out;
      }, slices.map((b) => b.toString('base64')))
      .catch(() => [] as string[])) as string[];
    return { slices, labels, topText, items: itemsByScreen, thumbs: slices.map((_, i) => (thumbB64[i] ? Buffer.from(thumbB64[i], 'base64') : null)) };
  } finally {
    await context.close().catch(() => {});
  }
}

/** 영역(헤더·푸터) 가이드 검사 실행 + findings 기록. 반환: H-Chat 사용량 (판정을 못 했으면 null) */
export async function runRegionGuideCheck(opts: {
  region: GuideRegion;
  deps: WorkerDeps;
  runId: string;
  browser: Browser;
  profile: SiteProfile;
  instance: PageInstance;
  docs: GuideDoc[];
}): Promise<{ inputTokens: number; outputTokens: number; calls: number } | null> {
  const { deps, runId, browser, profile, instance, docs, region } = opts;
  const ko = REGION_KO[region];
  const scopeTag = region === 'header' ? 'header-menu' : 'footer';
  const { repo, log } = deps;
  const startedAt = Date.now();
  const url = instance.normalizedUrl;
  const progress = (message: string) => deps.emit({ type: 'guide.progress', runId, message: `${ko} ${message}`, url });
  progress(`검사 시작 - ${region === 'header' ? 'GNB·Utility 메뉴' : '푸터의 버튼·펼침 요소'}를 하나씩 열어 화면 캡처 중 (가이드 문서 ${docs.length}건 기준)`);
  const job = repo.createJob(runId, instance.id);
  repo.updateJob(job.id, { status: 'RUNNING' });
  try {
    const evidence = await collectRegionEvidence({
      region,
      browser,
      profile,
      url,
      shouldStop: () => repo.getRun(runId)?.status === 'CANCELED',
    });
    if (!evidence) {
      log(`${ko} 가이드 검사: 호버·클릭으로 펼쳐지는 요소를 찾지 못해 건너뜀`);
      progress('검사 건너뜀 - 펼쳐지는 요소를 찾지 못했습니다');
      repo.updateJob(job.id, { status: 'DONE', levelsExecuted: ['AI_GUIDE'], durationMs: Date.now() - startedAt, error: null });
      return null;
    }
    const sliceKeys = evidence.slices.map((buf, i) => {
      const key = path.join('screenshots', runId, `${job.id}-guide-${region}${i + 1}.png`).replace(/\\/g, '/');
      const fp = path.join(deps.storageDir, key);
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, buf);
      return key;
    });
    // ---- 화면 배정: 문서마다 기본 화면 + 자기 컴포넌트를 펼친 화면만 보낸다 ----
    // (모든 화면을 모든 문서에 보내면 같은 이미지가 문서 수만큼 반복 전송된다 — 본문 검사의 섹션 배정과 같은 원리)
    let mapping: SectionMapping[] | null = null;
    let mapUsage = { inputTokens: 0, outputTokens: 0, calls: 0 };
    if (evidence.slices.length > 2 && docs.length > 1) {
      progress(`요소 ${evidence.slices.length - 1}개 펼침 완료 - 가이드 문서 ${docs.length}건과 화면 짝짓는 중`);
      const mapped = await mapDocsToSections({
        url,
        docs,
        // 기본 상태(1번 화면)는 모든 문서에 항상 보내므로 짝짓기 대상은 펼친 화면(2번부터)이다
        units: evidence.slices.slice(1).map((_, k) => ({
          no: k + 2,
          desc: `${evidence.labels[k + 1]}\n  새로 드러난 항목: ${(evidence.items[k + 1] ?? []).slice(0, 25).join(' · ') || '(화면 참조)'}`,
          thumb: evidence.thumbs[k + 1] ?? null,
        })),
        unitWord: '화면',
        unitIntro: `웹 페이지 ${ko}의 메뉴·버튼을 하나씩 펼쳐서 찍은 화면 목록(무엇을 펼쳤는지 + 새로 드러난 항목 + 축소 화면)`,
        extraRules: [
          `목록에는 펼친 화면만 있습니다. 메뉴를 펼치지 않은 기본 상태 화면은 목록에 없지만 모든 문서 판정에 항상 함께 제공됩니다.`,
          `컴포넌트가 기본 상태에서 이미 다 보여서 펼친 화면이 필요 없거나(예: ${ko}에 항상 노출되는 텍스트 링크·로고·아이콘 줄), 그 컴포넌트를 펼친 화면이 목록에 없으면 absent로 분류하세요 - 이 경우 기본 상태 화면만으로 판정합니다.`,
        ],
      });
      mapping = mapped.mapping;
      mapUsage = mapped.usage;
    }
    const evidenceFor = (_doc: GuideDoc, i: number): GuideEvidence => {
      const m = mapping?.[i];
      // component: 기본 화면 + 배정된 화면 / absent: 기본 화면만 (그 요소가 없다는 것 자체가 판정 근거가 될 수 있어 건너뛰지 않는다)
      // general·짝짓기 없음: 전체 화면
      const idx = !m || m.kind === 'general' ? evidence.slices.map((_, k) => k) : [0, ...m.sections.map((n) => n - 1).filter((k) => k > 0 && k < evidence.slices.length)];
      return {
        slices: idx.map((k) => evidence.slices[k]),
        labels: idx.map((k) => evidence.labels[k]),
        ids: idx,
        topText: idx.filter((k) => k > 0).map((k, j) => `[화면 ${j + 2} - ${evidence.labels[k]}] ${(evidence.items[k] ?? []).join(' · ') || '(화면 참조)'}`),
        ...(m && m.kind !== 'general'
          ? {
              intro:
                `검사 대상 사이트(${url})의 ${ko} 영역 화면입니다. 화면 1은 기본 상태이고, 이후 화면은 이 가이드 문서의 컴포넌트에 해당하는 요소를 호버/클릭해 펼친 상태입니다 (라벨 참조). ` +
                `${ko}의 다른 메뉴를 펼친 화면은 포함되어 있지 않습니다.` +
                (m.kind === 'absent' ? ` 이 문서의 컴포넌트에 해당하는 펼친 화면은 찾지 못해 기본 상태만 제공합니다.` : ''),
            }
          : {}),
      };
    };
    progress(`AI 판정 시작 - 문서별로 해당 화면만 전달`);
    const outcome = await judgeGuideByDocument({
      url,
      docs,
      evidenceFor,
      scope: region,
      log,
      onDoc: (done, total, title) => progress(`AI 판정 ${done}/${total} 완료 - ${title}`),
    });
    if (outcome) {
      outcome.usage.inputTokens += mapUsage.inputTokens;
      outcome.usage.outputTokens += mapUsage.outputTokens;
      outcome.usage.calls += mapUsage.calls;
    }
    progress(outcome ? `검사 완료 - 조항 ${outcome.results.length}건 판정, 화면 검증 불가 ${outcome.notVerifiable.length}건` : '검사 실패 - AI 판정을 받지 못했습니다');
    if (outcome) {
      for (const r of outcome.results) {
        repo.createFinding({
          qaJobId: job.id,
          runId,
          level: 'AI_GUIDE',
          checkId: r.checkId,
          verdict: r.verdict,
          detail: { ...r.detail, screens: guideScreensOf(r, sliceKeys, (k) => evidence.labels[k] ?? `화면 ${k + 1}`) },
          screenshotKey: r.verdict === 'PASS' && !r.detail.adminDeviation ? null : (r.sliceIndex ? sliceKeys[r.sliceIndex - 1] : null) ?? sliceKeys[0] ?? null,
        });
      }
      const cov = guideCoverageFinding(outcome, region, url);
      repo.createFinding({
        qaJobId: job.id,
        runId,
        level: 'AI_GUIDE',
        checkId: cov.checkId,
        verdict: cov.verdict,
        detail: {
          ...cov.detail,
          menusOpened: evidence.labels.slice(1),
          // 어느 문서를 어느 화면으로 판정했는지 (결과 검토·디버깅용)
          ...(mapping ? { screenMapping: mapping.map((m, i) => ({ guideTitle: docs[i].title, kind: m.kind, screens: m.sections.map((n) => evidence.labels[n - 1] ?? String(n)), reason: m.reason })) } : {}),
        },
      });
      if (outcome.failedDocs.length > 0) {
        repo.createFinding({
          qaJobId: job.id,
          runId,
          level: 'AI_GUIDE',
          checkId: `guide.${region}.judge`,
          verdict: 'NEEDS_REVIEW',
          detail: { scope: scopeTag, url, failedDocs: outcome.failedDocs, note: `가이드 문서 ${outcome.failedDocs.length}건의 ${ko} AI 판정 실패 (${outcome.failedDocs.join(', ').slice(0, 300)}) - 수동 확인 필요` },
          screenshotKey: sliceKeys[0] ?? null,
        });
      }
    } else {
      repo.createFinding({
        qaJobId: job.id,
        runId,
        level: 'AI_GUIDE',
        checkId: `guide.${region}.judge`,
        verdict: 'NEEDS_REVIEW',
        detail: { scope: scopeTag, url, note: `${ko} AI 판정 실패(모델 거절 또는 응답 파싱 불가) - 수동 확인 필요` },
        screenshotKey: sliceKeys[0] ?? null,
      });
    }
    repo.updateJob(job.id, { status: 'DONE', levelsExecuted: ['AI_GUIDE'], durationMs: Date.now() - startedAt, error: null });
    log(
      `${ko} 가이드 검사: 요소 ${evidence.slices.length - 1}개 펼침 (${evidence.labels.slice(1).join(', ').slice(0, 200)}) → ` +
        (outcome ? `조항 ${outcome.results.length}건 판정, 검증불가 ${outcome.notVerifiable.length}건` : '판정 실패'),
    );
    return outcome?.usage ?? null;
  } catch (err) {
    const message = (err as Error).message.slice(0, 300);
    repo.createFinding({
      qaJobId: job.id,
      runId,
      level: 'AI_GUIDE',
      checkId: `guide.${region}.judge`,
      verdict: 'NEEDS_REVIEW',
      detail: { scope: scopeTag, url, note: `${ko} 가이드 검사 오류: ${message} - H-Chat 연결(사무실망) 확인` },
    });
    repo.updateJob(job.id, { status: 'ERROR', durationMs: Date.now() - startedAt, error: `${ko} 가이드 검사 실패: ${message}` });
    return null;
  }
}
