/**
 * 공통 영역(사이트 chrome: 헤더·GNB·푸터) 내비게이션 검사 — Run당 1회.
 *
 * 배경: 헤더/푸터는 모든 페이지에 반복되므로 페이지마다 링크를 검사하면 낭비다.
 * 대신 대표 페이지 한 곳에서:
 *   1) header/nav/footer(및 ARIA role) 영역의 모든 링크(a href)를 수집하고
 *   2) 호버해야 보이는 메뉴(드롭다운·메가메뉴)를 실제 마우스 호버로 펼쳐
 *      그때 드러나는 링크와 **버튼(비앵커 클릭 요소)**까지 수집한다.
 *      버튼은 안전 클릭으로 "실제 이동하는 주소"를 알아낸다 — href가 멀쩡해도
 *      클릭 핸들러가 엉뚱한 주소로 보내는 결함(라벨≠목적지)을 잡기 위함.
 *      (풀 내비게이션은 요청을 가로채 URL만 기록하고 차단하므로 페이지를 떠나지 않는다)
 *   3) 수집된 전체 목적지의 도달성(HTTP) + soft-404(200이지만 에러 페이지) 여부를
 *      확인해 정식 findings(FAIL / NEEDS_REVIEW)로 기록한다.
 *      같은 주소로 이어지는 진입점(어느 메뉴의 어떤 링크/버튼)을 모두 기록한다.
 *
 * 범용 설계: 표준 시맨틱(header/nav/footer, role=banner/navigation/contentinfo)과
 * "호버 후 새로 보이는 요소"라는 일반 원리만 사용한다. 공통 영역이 없는 사이트는
 * 수집 결과가 비어 자연스럽게 통과한다. 특정 사이트 전용 셀렉터는 쓰지 않는다.
 * 안전 원칙: 제출·결제·인증류 텍스트의 버튼은 클릭하지 않는다(DENY_CLICK_TEXT).
 */
import type { Browser, Page, Route } from 'playwright';
import type { PageInstance, SiteProfile } from '@oneweb-qa/shared';
import path from 'node:path';
import fs from 'node:fs';
import { QA_USER_AGENT } from './ua.js';
import type { WorkerDeps } from './deps.js';
import { installSafeguards } from './safeguard.js';
import { dismissConsentBanners, DENY_CLICK_TEXT } from './explore.js';
import { checkUrl } from './linkcheck.js';
import { isLikelyBotBlocked } from '@oneweb-qa/shared';

const MAX_HOVER_ITEMS = 30;
const MAX_LINKS = 200;
const MAX_BUTTONS_PER_MENU = 6;
const MAX_CLICK_RESOLVES = 40;
const HOVER_WAIT_MS = 450;
const LINK_DELAY_MS = 150;
const TOTAL_BUDGET_MS = 300_000;

/** 상단 내비게이션에서 호버 후보로 삼을 요소들 */
const NAV_ITEM_SELECTOR =
  'header a, header button, header [role="menuitem"], nav a, nav button, nav [role="menuitem"], ' +
  '[role="banner"] a, [role="banner"] button, [role="navigation"] a, [role="navigation"] button';

/** soft-404 의심 신호 (다국어 에러 페이지 제목 패턴) */
export const SOFT_404_TITLE =
  /(\b404\b|not\s?found|non\s+(è\s+)?(stata\s+)?trovat|introuvable|nicht\s+gefunden|no\s+encontrad|찾을 수 없|존재하지 않)/i;
export const ERROR_PATH = /(^|\/)(404|error|not-?found|page-?unavailable)(\/|\.|$)/i;

/** 페이지 본문(대표 제목·에러 컴포넌트)에 렌더링되는 에러 신호 — 제목보다 넓은 다국어 패턴.
 *  HTTP 200이지만 화면에 "페이지를 찾을 수 없습니다 / Oops / 문제가 발생했습니다"류가 뜨는 경우를 잡는다.
 *  본문 대표 제목(h1)에만 적용해 오탐을 막는다 (일반 페이지가 어딘가에서 error를 언급하는 것과 구분). */
export const ERROR_HEADING =
  /(\b404\b|\b410\b|\b500\b|not\s?found|page\s+(not\s+available|unavailable|doesn'?t\s+exist)|non\s+(è\s+)?(stata\s+)?trovat|introuvable|nicht\s+gefunden|seite\s+existiert\s+nicht|no\s+encontrad|no\s+existe|ikke\s+funnet|finnes\s+ikke|sidan\s+kunde\s+inte|oops|something\s+went\s+wrong|went\s+wrong|error\s+occurred|찾을\s?수\s?없|존재하지\s?않|페이지를?\s?찾|문제가\s?발생|오류가\s?발생)/i;

/**
 * 페이지 컨텍스트 헬퍼 — 문자열 소스로 전달 (tsx/esbuild __name 직렬화 문제 회피).
 */
const PAGE_FN = `((arg) => {
  const vis = (el) => {
    // 크기만으로는 opacity:0 메가패널 내부 항목이 "보임"으로 오판됨 — CSS 가시성까지 확인
    if (el.checkVisibility) {
      try { if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch {}
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const labelOf = (el) => norm((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '')).slice(0, 40);
  const regionOf = (el) => {
    if (el.closest('footer, [role="contentinfo"]')) return 'footer';
    if (el.closest('nav, [role="navigation"]')) return 'nav';
    if (el.closest('header, [role="banner"]')) return 'header';
    return null;
  };
  if (arg.mode === 'regionAnchors') {
    const out = [];
    document.querySelectorAll('a[href]').forEach((a) => {
      const region = regionOf(a);
      if (!region) return;
      out.push({ href: a.href, text: norm(a.textContent).slice(0, 60), region });
    });
    return out;
  }
  if (arg.mode === 'candidates') {
    const seen = new Set();
    const out = [];
    document.querySelectorAll(${JSON.stringify(NAV_ITEM_SELECTOR)}).forEach((el) => {
      if (el.closest('footer, [role="contentinfo"], [role="dialog"]')) return;
      if (!vis(el)) return;
      const text = labelOf(el);
      if (!text || seen.has(text)) return;
      seen.add(text);
      out.push({ text: text, tag: el.tagName });
    });
    return out;
  }
  if (arg.mode === 'visibleAnchors') {
    const out = [];
    document.querySelectorAll('a[href]').forEach((a) => {
      if (vis(a)) out.push({ href: a.href, text: norm(a.textContent).slice(0, 60) });
    });
    return out;
  }
  if (arg.mode === 'visibleClickables') {
    const out = [];
    const seen = new Set();
    document.querySelectorAll('button, [role="button"], [onclick]').forEach((el) => {
      if (el.closest('a[href], form, [role="dialog"]')) return;
      if (!vis(el)) return;
      const text = labelOf(el);
      if (!text || seen.has(text)) return;
      seen.add(text);
      out.push(text);
    });
    return out;
  }
  if (arg.mode === 'mark') {
    for (const el of document.querySelectorAll(${JSON.stringify(NAV_ITEM_SELECTOR)})) {
      if (el.closest('footer, [role="contentinfo"], [role="dialog"]')) continue;
      if (!vis(el)) continue;
      if (labelOf(el) !== arg.text) continue;
      el.setAttribute('data-qa-hover-target', '1');
      el.scrollIntoView({ block: 'center' });
      return true;
    }
    return false;
  }
  if (arg.mode === 'markClick') {
    for (const el of document.querySelectorAll('button, [role="button"], [onclick]')) {
      if (el.closest('a[href], form, [role="dialog"]')) continue;
      if (!vis(el)) continue;
      if (labelOf(el) !== arg.text) continue;
      el.setAttribute('data-qa-click-target', '1');
      return true;
    }
    return false;
  }
  if (arg.mode === 'clickMarked') {
    const el = document.querySelector('[data-qa-click-target]');
    if (!el) return false;
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.click();
    return true;
  }
  if (arg.mode === 'unmark') {
    document
      .querySelectorAll('[data-qa-hover-target], [data-qa-click-target]')
      .forEach((el) => { el.removeAttribute('data-qa-hover-target'); el.removeAttribute('data-qa-click-target'); });
    return true;
  }
  return null;
})`;

function evalPage(page: Page, arg: Record<string, unknown>): Promise<unknown> {
  return page.evaluate(`${PAGE_FN}(${JSON.stringify(arg)})`);
}

/** 헤더 메뉴 탐색 헬퍼 재사용용 (프로덕트 가이드의 헤더 메뉴 검사가 같은 후보 판정·호버 마킹을 쓴다) */
export const evalChromePage = evalPage;

/** 링크/버튼 진입점: 이 주소로 이동하는 UI 요소의 위치 정보 */
interface LinkSource {
  text: string;
  region: string;
  menuPath: string | null;
  /** link = a[href] 속성, click = 버튼을 실제 클릭해 알아낸 이동 주소 */
  via: 'link' | 'click';
}

interface ChromeIssue {
  targetUrl: string;
  sources: LinkSource[];
  httpStatus: number | null;
  kind: 'BROKEN' | 'SOFT404';
  signal?: string;
  redirectChain?: string[];
}

async function sniffSoft404(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': QA_USER_AGENT, accept: 'text/html' },
      signal: AbortSignal.timeout(15000),
    });
    if (ERROR_PATH.test(new URL(res.url).pathname)) {
      return `최종 URL이 에러 페이지 경로로 이동함 (${new URL(res.url).pathname})`;
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('html')) return null;
    const body = (await res.text()).slice(0, 40000);
    const title = (body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? [])[1] ?? '';
    if (SOFT_404_TITLE.test(title)) {
      return `페이지 제목이 에러 페이지로 보임: "${title.trim().slice(0, 60)}"`;
    }
  } catch {
    return null;
  }
  return null;
}

export async function runChromeCheck(opts: {
  deps: WorkerDeps;
  runId: string;
  browser: Browser;
  profile: SiteProfile;
  representative: PageInstance;
}): Promise<void> {
  const { deps, runId, browser, profile, representative } = opts;
  const { repo, emit, log } = deps;
  const startedAt = Date.now();
  const job = repo.createJob(runId, representative.id);
  repo.updateJob(job.id, { status: 'RUNNING' });

  const context = await browser.newContext({
    userAgent: QA_USER_AGENT,
    viewport: { width: 1440, height: 900 },
    locale: profile.locale,
  });
  try {
    await installSafeguards(context);
    const page = await context.newPage();

    // 버튼 클릭 시 발생하는 풀 내비게이션은 가로채 URL만 기록하고 차단 (페이지 유지)
    let captureMode = false;
    const captured: string[] = [];
    const interceptor = (route: Route) => {
      const req = route.request();
      if (captureMode && req.isNavigationRequest() && req.frame() === page.mainFrame() && req.url() !== page.url()) {
        captured.push(req.url());
        return route.abort('aborted');
      }
      return route.continue();
    };
    await page.route('**/*', interceptor);

    const openRepresentative = async () => {
      await page.goto(representative.normalizedUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await dismissConsentBanners(page);
      await page.waitForTimeout(500);
    };
    await openRepresentative();

    // ---- 1. 공통 영역의 앵커 수집 (CSS로 숨겨진 드롭다운 링크 포함) ----
    const linkMap = new Map<string, LinkSource[]>();
    const addSource = (href: string, src: LinkSource) => {
      const clean = href.split('#')[0];
      if (!/^https?:/i.test(clean)) return;
      let sources = linkMap.get(clean);
      if (!sources) linkMap.set(clean, (sources = []));
      const dup = sources.find((s) => s.text === src.text && s.via === src.via);
      if (dup) {
        // 숨김 상태로 먼저 수집된 링크가 호버로 드러나면 소속 메뉴를 기록
        if (src.menuPath && !dup.menuPath) dup.menuPath = src.menuPath;
        return;
      }
      if (sources.length < 3) sources.push(src);
    };
    const regionAnchors = (await evalPage(page, { mode: 'regionAnchors' }).catch(() => [])) as {
      href: string;
      text: string;
      region: string;
    }[];
    for (const a of regionAnchors) addSource(a.href, { text: a.text, region: a.region, menuPath: null, via: 'link' });

    // ---- 2. 호버 메뉴 펼치기: 새로 드러난 앵커 + 버튼의 실제 이동 주소 수집 ----
    const candidates = (
      (await evalPage(page, { mode: 'candidates' }).catch(() => [])) as { text: string; tag: string }[]
    ).slice(0, MAX_HOVER_ITEMS);
    let hovered = 0;
    let clickResolves = 0;

    const hoverCandidate = async (text: string): Promise<boolean> => {
      if (!(await evalPage(page, { mode: 'mark', text }).catch(() => false))) return false;
      try {
        await page.hover('[data-qa-hover-target]', { timeout: 1500 });
      } catch {
        await evalPage(page, { mode: 'unmark' }).catch(() => {});
        return false;
      }
      await page.waitForTimeout(HOVER_WAIT_MS);
      return true;
    };

    // 버튼 클릭 등으로 오버레이가 남아 호버가 막히는 경우를 대비한 복구형 호버:
    // 실패 → 오버레이 닫고 재시도 → 그래도 실패면 제한적으로 페이지 재로딩 후 재시도
    let reloadsUsed = 0;
    const hoverWithRecovery = async (text: string): Promise<boolean> => {
      if (await hoverCandidate(text)) return true;
      await page.keyboard.press('Escape').catch(() => {});
      await page.mouse.move(4, 500).catch(() => {});
      await page.waitForTimeout(200);
      if (await hoverCandidate(text)) return true;
      if (reloadsUsed < 2) {
        reloadsUsed++;
        await openRepresentative().catch(() => {});
        return hoverCandidate(text);
      }
      return false;
    };

    /** 버튼을 클릭해 실제 이동 주소를 알아낸다 (풀 내비게이션은 차단, SPA는 복귀) */
    const resolveClickTarget = async (buttonText: string): Promise<string | null> => {
      if (!(await evalPage(page, { mode: 'markClick', text: buttonText }).catch(() => false))) return null;
      const before = page.url();
      captured.length = 0;
      captureMode = true;
      await evalPage(page, { mode: 'clickMarked' }).catch(() => {});
      for (let waited = 0; waited < 1200; waited += 100) {
        if (captured.length > 0 || page.url() !== before) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      captureMode = false;
      await evalPage(page, { mode: 'unmark' }).catch(() => {});
      if (captured.length > 0) return captured[0];
      if (page.url() !== before) {
        // SPA 내비게이션 → 빠른 뒤로가기로 복귀, 실패 시에만 대표 페이지 재로딩
        const spaTarget = page.url();
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
        if (!page.url().startsWith(representative.normalizedUrl.split('?')[0])) {
          await openRepresentative().catch(() => {});
        }
        return spaTarget;
      }
      await page.keyboard.press('Escape').catch(() => {});
      return null;
    };

    for (const cand of candidates) {
      if (Date.now() - startedAt > TOTAL_BUDGET_MS / 2) break;
      const beforeAnchors = new Set(
        ((await evalPage(page, { mode: 'visibleAnchors' }).catch(() => [])) as { href: string }[]).map((a) => a.href),
      );
      const beforeButtons = new Set((await evalPage(page, { mode: 'visibleClickables' }).catch(() => [])) as string[]);
      if (!(await hoverWithRecovery(cand.text))) continue;
      hovered++;

      const afterAnchors = (await evalPage(page, { mode: 'visibleAnchors' }).catch(() => [])) as {
        href: string;
        text: string;
      }[];
      let revealedAnything = false;
      for (const a of afterAnchors) {
        if (beforeAnchors.has(a.href)) continue;
        revealedAnything = true;
        addSource(a.href, { text: a.text, region: 'menu', menuPath: cand.text, via: 'link' });
      }

      // 패널에서 새로 드러난 버튼: 실제 클릭해 이동 주소 확인 (라벨≠목적지 결함 검출)
      const afterButtons = (await evalPage(page, { mode: 'visibleClickables' }).catch(() => [])) as string[];
      const newButtons = afterButtons
        .filter((t) => !beforeButtons.has(t) && !DENY_CLICK_TEXT.test(t))
        .slice(0, MAX_BUTTONS_PER_MENU);
      for (const btnText of newButtons) {
        if (clickResolves >= MAX_CLICK_RESOLVES || Date.now() - startedAt > TOTAL_BUDGET_MS / 2) break;
        revealedAnything = true;
        // 패널이 닫힌 경우에만 재호버 (버튼이 이미 보이면 바로 클릭)
        const stillVisible = await evalPage(page, { mode: 'markClick', text: btnText }).catch(() => false);
        if (stillVisible) {
          await evalPage(page, { mode: 'unmark' }).catch(() => {});
        } else if (!(await hoverCandidate(cand.text))) {
          break;
        }
        clickResolves++;
        const target = await resolveClickTarget(btnText);
        if (target) addSource(target, { text: btnText, region: 'menu', menuPath: cand.text, via: 'click' });
      }

      // 아무것도 드러나지 않은 최상위 "버튼"은 그 자체가 내비게이션일 수 있으니 클릭 확인
      if (!revealedAnything && cand.tag === 'BUTTON' && !DENY_CLICK_TEXT.test(cand.text) && clickResolves < MAX_CLICK_RESOLVES) {
        clickResolves++;
        const target = await resolveClickTarget(cand.text);
        if (target) addSource(target, { text: cand.text, region: 'nav', menuPath: null, via: 'click' });
      }
      // 이 후보에서 클릭한 버튼이 열어둔 오버레이/패널 정리
      if (clickResolves > 0) {
        await page.keyboard.press('Escape').catch(() => {});
        await page.mouse.move(4, 500).catch(() => {});
      }
      await evalPage(page, { mode: 'unmark' }).catch(() => {});
    }
    await page.mouse.move(4, 500).catch(() => {}); // 메뉴 닫기

    // ---- 3. 목적지 도달성 + soft-404 확인 (중복 제거된 목록, 1회) ----
    const targets = [...linkMap.entries()];
    const truncated = targets.length > MAX_LINKS;
    const issues: ChromeIssue[] = [];
    let checked = 0;
    for (const [url, sources] of targets.slice(0, MAX_LINKS)) {
      if (Date.now() - startedAt > TOTAL_BUDGET_MS) break;
      const r = await checkUrl(url);
      checked++;
      if (!r.reachable || (r.status !== null && r.status >= 400)) {
        issues.push({ targetUrl: url, sources, httpStatus: r.status, kind: 'BROKEN', redirectChain: r.redirectChain });
      } else {
        const signal = await sniffSoft404(url);
        if (signal) issues.push({ targetUrl: url, sources, httpStatus: r.status, kind: 'SOFT404', signal });
      }
      await new Promise((res) => setTimeout(res, LINK_DELAY_MS));
    }
    if (truncated) log(`공통 영역 링크가 ${targets.length}개라 상한(${MAX_LINKS})까지만 확인함`);

    // ---- 4. 증적: 문제가 나온 메뉴를 다시 펼쳐 스크린샷 (메뉴당 1장) ----
    const shotByMenu = new Map<string | null, string>();
    for (const menuPath of new Set(issues.map((i) => i.sources[0]?.menuPath ?? null))) {
      try {
        if (menuPath) await hoverCandidate(menuPath);
        const key = path.join('screenshots', runId, `${job.id}-chrome-${shotByMenu.size}.png`).replace(/\\/g, '/');
        const filePath = path.join(deps.storageDir, key);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        await page.screenshot({ path: filePath, timeout: 10000, animations: 'disabled' });
        shotByMenu.set(menuPath, key);
        await evalPage(page, { mode: 'unmark' }).catch(() => {});
      } catch {
        /* 스크린샷 실패는 치명적이지 않음 */
      }
    }

    // ---- 5. findings 기록 ----
    for (const it of issues) {
      const first = it.sources[0];
      // 외부 도메인 + 봇 차단성 상태 코드(400/403/405/429/999)는 결함이 아니라 '확인 필요':
      // 페이스북 등 SNS는 실제 브라우저가 아닌 요청을 무조건 거부한다 (사용자 접속은 정상)
      const botBlocked = it.kind === 'BROKEN' && isLikelyBotBlocked(it.targetUrl, profile.baseUrl, it.httpStatus);
      repo.createFinding({
        qaJobId: job.id,
        runId,
        level: 'L2',
        checkId: `chrome.link:${it.targetUrl}`,
        verdict: it.kind === 'BROKEN' && !botBlocked ? 'FAIL' : 'NEEDS_REVIEW',
        detail: {
          targetUrl: it.targetUrl,
          linkText: first?.text ?? '',
          menuPath: first?.menuPath ?? null,
          region: first?.region ?? 'nav',
          via: first?.via ?? 'link',
          sources: it.sources,
          httpStatus: it.httpStatus,
          ...(it.signal ? { signal: it.signal } : {}),
          ...(botBlocked
            ? { signal: '외부 사이트의 자동화 차단(봇 방어)일 가능성이 높습니다 - 브라우저에서 직접 확인해 주세요' }
            : {}),
          ...(it.redirectChain?.length ? { redirectChain: it.redirectChain } : {}),
          note: '모든 페이지에 공통 노출되는 영역(헤더/메뉴/푸터)의 내비게이션 - Run당 1회 검사',
        },
        screenshotKey: shotByMenu.get(first?.menuPath ?? null) ?? null,
      });
    }
    if (issues.length === 0) {
      repo.createFinding({
        qaJobId: job.id,
        runId,
        level: 'L2',
        checkId: 'chrome.links',
        verdict: 'PASS',
        detail: { checkedLinks: checked, hoveredMenus: hovered, resolvedButtons: clickResolves },
      });
    }
    repo.updateJob(job.id, {
      status: 'DONE',
      levelsExecuted: ['L2'],
      durationMs: Date.now() - startedAt,
      error: null,
    });
    emit({ type: 'chrome.check', runId, checked, menus: hovered, buttons: clickResolves, issues: issues.length });
    log(
      `공통 영역 검사: 호버 메뉴 ${hovered}개 펼침, 버튼 ${clickResolves}개 클릭 확인, 목적지 ${checked}개 검사, 문제 ${issues.length}건`,
    );
  } catch (err) {
    repo.updateJob(job.id, {
      status: 'ERROR',
      durationMs: Date.now() - startedAt,
      error: `공통 영역 검사 실패: ${(err as Error).message.slice(0, 400)}`,
    });
    throw err;
  } finally {
    await context.close().catch(() => {});
  }
}
