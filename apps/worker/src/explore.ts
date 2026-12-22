/**
 * SPA 클릭 탐색 (FR-2.2 보강)
 *
 * 문제: SPA 사이트는 카드·버튼 클릭(JS 라우팅)으로만 이동 가능한 페이지가 많아
 * a[href] 수집만으로는 링크를 놓친다 (예: 차종 목록의 "Configuratore" 버튼).
 *
 * 해결: 앵커가 아닌 클릭 요소를 텍스트 그룹으로 묶어 대표 클릭 → 내비게이션이
 * 발생하면 그룹 전체를 클릭해 URL을 수집한다. 풀 페이지 내비게이션은 요청을
 * 가로채(route.abort) URL만 기록하고 페이지를 떠나지 않으므로 빠르고 안전하다.
 * SPA(pushState) 내비게이션은 URL 변화를 감지한 뒤 goBack으로 복귀한다.
 *
 * 안전 원칙(NG1): 제출·구매·로그인·삭제류 텍스트는 클릭하지 않으며(DENY),
 * form submit은 브라우저 레벨에서 차단되어 있다(installSafeguards).
 */
import type { Page, Route } from 'playwright';
import { stableHash } from '@oneweb-qa/shared';

/** 클릭하면 안 되는 요소의 텍스트/라벨 (제출·결제·인증·파괴적 액션) */
export const DENY_CLICK_TEXT =
  /(submit|invia|acquista|compra|paga|pagamento|checkout|login|accedi|registrat|iscrivit|logout|elimina|rimuovi|cancella|delete|buy|pay|sign\s?in|sign\s?up|subscribe|carrello|\bcart\b|cookie|consent|consenso|preferenz|salva|save|download|scarica|condividi|share|wishlist|preferiti|prenota|book|order|ordina)/i;

/** 페이지당 클릭 탐색 시간 예산 */
const TIME_BUDGET_MS = 90_000;

/** '더보기'류 버튼 텍스트 (다국어) — checks/overlay-check 공용 */
export const LOAD_MORE_TEXT =
  /^(더\s?보기|load more|show more|view more|see more|more|altro|altri|mostra (di )?più|carica altri|voir plus|afficher plus|mehr laden|mehr anzeigen|ver más|mostrar más|さらに表示|もっと見る)$/i;

/** placeholder 이미지로 보이는 src 패턴 (관례적 파일명) — checks/overlay-check 공용 */
export const PLACEHOLDER_SRC =
  /placeholder|no[-_]?image|no[-_]?img|missing[-_]?image|image[-_]?(not[-_]?available|unavailable)|dummy[-_]?im|blank[-_]?im|coming[-_]?soon|being[-_]?prepared|in[-_]?preparation|preparazione|準備中|준비중/i;

/** 클릭 후 내비게이션 발생 여부를 기다리는 시간 */
const NAV_WAIT_MS = 1_000;

/**
 * 페이지 컨텍스트에서 실행되는 탐색 헬퍼.
 * mode='collect' → 후보 텍스트 목록 반환, mode='click' → text의 nth번째 요소 클릭.
 * (두 모드가 동일한 후보 판정을 쓰도록 한 함수에 묶는다)
 *
 * 주의: 함수가 아닌 "문자열 소스"로 전달한다. TS 함수를 page.evaluate에 넘기면
 * tsx(esbuild)가 주입한 __name 헬퍼 참조가 직렬화에 딸려 들어가 브라우저에서
 * ReferenceError로 실패한다. 문자열은 컴파일 변환을 타지 않아 안전하다.
 */
const PAGE_EXPLORER_SOURCE = `((arg) => {
  // href가 #/자기 자신/javascript: 인 "위장 앵커"는 실제로는 JS 버튼이다
  // (예: <a href="현재페이지#">Visualizza il riepilogo</a>) → 클릭 탐색 대상에 포함
  const isDummyAnchor = (a) => {
    const raw = a.getAttribute('href') || '';
    if (raw === '#' || raw.indexOf('javascript:') === 0) return true;
    try { return a.href.split('#')[0] === location.href.split('#')[0]; } catch (e) { return false; }
  };
  const isCandidate = (el) => {
    if (el.closest('form, [role="dialog"], nav, header, footer')) return false;
    // 진짜 링크(다른 주소로 가는 앵커) 내부는 href 수집이 담당하므로 제외
    const anchor = el.closest('a[href]');
    if (anchor && !isDummyAnchor(anchor)) return false;
    if (el.matches('button:not([disabled]), [role="button"], [onclick]')) return true;
    if (anchor && el.tagName === 'A') return true; // 위장 앵커 자체
    // 클릭 핸들러가 붙은 카드형 요소: cursor:pointer인 최상위 요소만
    if (getComputedStyle(el).cursor !== 'pointer') return false;
    const parent = el.parentElement;
    if (parent && getComputedStyle(parent).cursor === 'pointer') return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 60 && rect.height >= 30;
  };
  const collect = () => {
    const out = [];
    document.querySelectorAll('button, [role="button"], [onclick], a[href], div, li, article').forEach((el) => {
      if (!isCandidate(el)) return;
      const text = ((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || ''))
        .replace(/\\s+/g, ' ')
        .trim()
        .slice(0, 60);
      if (text) out.push({ text: text, el: el });
    });
    return out;
  };

  if (arg.mode === 'collect') return collect().map((c) => c.text);

  const list = collect().filter((c) => c.text === arg.text);
  const el = list[arg.nth ?? 0] ? list[arg.nth ?? 0].el : undefined;
  if (!el) return false;
  const opts = { bubbles: true, cancelable: true, view: window };
  el.dispatchEvent(new PointerEvent('pointerdown', opts));
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  el.dispatchEvent(new PointerEvent('pointerup', opts));
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  el.click();
  return true;
})`;

function runPageExplorer(
  page: Page,
  arg: { mode: 'collect' | 'click'; text?: string; nth?: number },
): Promise<string[] | boolean> {
  return page.evaluate(`${PAGE_EXPLORER_SOURCE}(${JSON.stringify(arg)})`) as Promise<string[] | boolean>;
}

/** 쿠키/동의 배너가 상호작용을 가리는 것을 방지 (OneTrust 등 일반 패턴) */
export async function dismissConsentBanners(page: Page): Promise<boolean> {
  // 화면에 실제로 보이는 동의 버튼만 누른다. 동의가 끝난 뒤에도 배너·설정 창은 숨겨진 채 DOM에 남는데,
  // 숨은 버튼을 다시 누르면 동의 도구가 재초기화되며 페이지의 다른 버튼 클릭을 가로채는 사이트가 있다
  // (기아 이탈리아: OneTrust가 .category-item 클릭 처리기를 사이트의 카테고리 버튼에도 걸어 탭이 눌리지 않았다).
  // 반환값: 이번 호출에서 동의 버튼을 눌렀는지.
  return page
    .evaluate(() => {
      const roots = document.querySelectorAll(
        '[id*="onetrust"], [class*="onetrust"], [id*="cookie"], [class*="cookiebot"], [id*="consent"], [id*="didomi"], [role="dialog"]',
      );
      for (const root of roots) {
        for (const btn of root.querySelectorAll('button')) {
          if (/accett|accept|agree|consenti|allow all|autoris|akzept|zustimm|aceptar|aceitar|모두 동의|동의|허용/i.test(btn.textContent || '')) {
            const r = btn.getBoundingClientRect();
            const cs = getComputedStyle(btn);
            if (r.width === 0 || r.height === 0 || cs.visibility === 'hidden' || cs.display === 'none') continue;
            (btn as HTMLElement).click();
            return true;
          }
        }
      }
      return false;
    })
    .catch(() => false);
}

/** 지연 로딩(lazy-load) 콘텐츠가 렌더링되도록 페이지 끝까지 스크롤 */
export async function autoScroll(page: Page, maxSteps = 20): Promise<void> {
  await page
    .evaluate(async (steps) => {
      const stepPx = 800;
      for (let i = 0; i < steps; i++) {
        const y = (i + 1) * stepPx;
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 120));
        if (y >= document.body.scrollHeight) break;
      }
      window.scrollTo(0, 0);
    }, maxSteps)
    .catch(() => {});
}

/**
 * 탐색용 대기: DOM이 안정될 때까지 기다린다 (노드·링크 수가 연속 2회 무변화면 완료).
 * networkidle은 트래킹 스크립트가 계속 도는 사이트에서 매번 타임아웃 끝까지 기다리게 되므로,
 * 탐색이 실제로 필요로 하는 신호(링크가 다 렌더링됐는가)를 직접 관찰한다.
 * 검사(QA) 단계는 리소스 로딩 자체가 검사 대상이라 기존 networkidle 대기를 유지한다.
 */
export async function waitForDomStable(page: Page, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let prev = -1;
  let stable = 0;
  while (Date.now() < deadline && stable < 2) {
    const count = (await page
      .evaluate(() => document.getElementsByTagName('*').length + document.querySelectorAll('a[href]').length)
      .catch(() => -2)) as number;
    if (count === prev) stable++;
    else {
      stable = 0;
      prev = count;
    }
    await page.waitForTimeout(250).catch(() => {});
  }
}

/**
 * '더보기'류 버튼을 사라질 때까지 클릭해 목록을 펼친다 (범용).
 * 텍스트 매칭(다국어) + "클릭 후 콘텐츠가 실제로 늘었는지" 확인으로 오클릭·무한루프를 방지한다.
 * 탐색 단계에서는 클릭 탐색의 후보 풀을 "초기 렌더 카드"가 아닌 목록 전체로 넓히는 데 쓰인다
 * (풀을 넓힌 뒤 해시 순서로 뽑아야 상단 편향 없는 무작위 표본이 된다).
 */
export async function expandListContent(page: Page, maxClicks: number): Promise<number> {
  let clicks = 0;
  const urlBefore = page.url();
  while (clicks < maxClicks) {
    const beforeCount = (await page.evaluate(() => document.getElementsByTagName('*').length).catch(() => 0)) as number;
    const clicked = (await page
      .evaluate((pattern) => {
        const re = new RegExp(pattern, 'i');
        for (const el of Array.from(document.querySelectorAll('button, a, [role="button"]'))) {
          const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (!re.test(text) && !re.test(aria)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          const anyEl = el as HTMLElement & { checkVisibility?: (o?: object) => boolean };
          if (anyEl.checkVisibility && !anyEl.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
            continue;
          anyEl.scrollIntoView({ block: 'center' });
          anyEl.click();
          return true;
        }
        return false;
      }, LOAD_MORE_TEXT.source)
      .catch(() => false)) as boolean;
    if (!clicked) break;
    clicks++;
    await waitForDomStable(page, 2000);
    if (page.url() !== urlBefore) {
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      clicks--;
      break;
    }
    const afterCount = (await page.evaluate(() => document.getElementsByTagName('*').length).catch(() => 0)) as number;
    if (afterCount <= beforeCount) break;
  }
  return clicks;
}

export interface ClickExploreResult {
  urls: string[];
  clicks: number;
  /** 예산(클릭 수/시간) 때문에 다 못 눌러본 경우 true — 로그로 알린다 */
  truncated: boolean;
  /** 클릭 시 실제로 페이지 이동을 만들어낸 텍스트 그룹 — 경량 탐색의 대상 목록으로 재사용 */
  productiveGroups: string[];
}

export async function exploreClickNavigation(opts: {
  page: Page;
  maxClicks: number;
  /** 같은 템플릿에서 이미 "무반응"으로 판명된 텍스트 그룹 — 재클릭하지 않음 */
  deadGroups: Set<string>;
  /** 경량 모드: 이 텍스트 그룹만 클릭한다 (완전 탐색에서 검증된 생산 그룹) */
  onlyGroups?: Set<string>;
  shouldStop?: () => boolean;
}): Promise<ClickExploreResult> {
  const { page, maxClicks, deadGroups, onlyGroups, shouldStop } = opts;
  const baseUrl = page.url();
  const discovered = new Set<string>();
  const productive = new Set<string>();
  const captured: string[] = [];
  let clicks = 0;
  let truncated = false;
  const startedAt = Date.now();

  // 풀 페이지 내비게이션은 문서 요청을 가로채 URL만 기록하고 차단 → 페이지 유지
  // catch 필수: 페이지 이동·종료와 겹치면 abort/continue가 거부되는데,
  // 잡지 않으면 unhandledRejection으로 서버 프로세스 전체가 죽는다.
  const interceptor = (route: Route) => {
    const req = route.request();
    if (req.isNavigationRequest() && req.frame() === page.mainFrame() && req.url() !== page.url()) {
      captured.push(req.url());
      return route.abort('aborted').catch(() => {});
    }
    return route.continue().catch(() => {});
  };
  await page.route('**/*', interceptor);

  try {
    const texts = (await runPageExplorer(page, { mode: 'collect' }).catch(() => [])) as string[];
    const groups = new Map<string, number>();
    for (const t of texts) groups.set(t, (groups.get(t) ?? 0) + 1);
    // 클릭 예산이 후보 수보다 부족할 때 "페이지 상단부터"가 아니라 고르게 표본이 되도록
    // 텍스트 해시 순서로 처리한다 (실행 간 동일 순서 → 결과 재현성 유지)
    const orderedGroups = [...groups.entries()].sort((a, b) => stableHash(a[0]) - stableHash(b[0]));

    outer: for (const [text, count] of orderedGroups) {
      if (onlyGroups && !onlyGroups.has(text)) continue;
      if (DENY_CLICK_TEXT.test(text) || deadGroups.has(text)) continue;
      if (shouldStop?.()) break;
      for (let nth = 0; nth < count; nth++) {
        if (clicks >= maxClicks || Date.now() - startedAt > TIME_BUDGET_MS) {
          truncated = true;
          break outer;
        }
        const before = page.url();
        const capBefore = captured.length;
        const clicked = (await runPageExplorer(page, { mode: 'click', text, nth }).catch(() => false)) as boolean;
        if (!clicked) continue;
        clicks++;

        // 캡처(차단된 풀 내비게이션) 또는 SPA URL 변화를 짧게 대기
        for (let waited = 0; waited < NAV_WAIT_MS; waited += 100) {
          if (captured.length > capBefore || page.url() !== before) break;
          await new Promise((r) => setTimeout(r, 100));
        }

        if (captured.length > capBefore) {
          // 페이지를 떠나지 않았으므로 바로 다음 클릭
          for (const u of captured.slice(capBefore)) discovered.add(u);
          productive.add(text);
          continue;
        }
        const after = page.url();
        if (after !== before) {
          // SPA(pushState) 내비게이션 → 기록 후 복귀
          discovered.add(after);
          productive.add(text);
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
          await waitForDomStable(page, 2000);
          if (!page.url().startsWith(baseUrl.split('#')[0])) {
            // 복귀 실패 시 원래 페이지로 재이동, 그래도 실패하면 탐색 중단
            const ok = await page
              .goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
              .then(() => true)
              .catch(() => false);
            if (!ok) {
              truncated = true;
              break outer;
            }
            await waitForDomStable(page, 2000);
          }
        } else {
          // 무반응(모달·토글 등) → 그룹 전체 스킵하고 다음 실행에서도 건너뜀
          await page.keyboard.press('Escape').catch(() => {});
          deadGroups.add(text);
          break;
        }
      }
    }
  } finally {
    await page.unroute('**/*', interceptor).catch(() => {});
  }

  return { urls: [...discovered], clicks, truncated, productiveGroups: [...productive] };
}
