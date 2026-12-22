/**
 * 프로덕트 가이드 검사 — 본문 섹션 안 조작 탐색.
 *
 * 페이지를 연 그대로의 화면만 보면 탭의 다른 내용, 캐러셀의 다음 장, 툴팁·모달 속 내용에 관한 가이드
 * 조항은 검증할 수 없다. 가이드 문서와 짝지어진 섹션마다, 그 섹션 안의 버튼형 요소(탭·캐러셀 넘김·
 * 툴팁/모달 버튼 등)를 하나씩 눌러 보고 내용이 바뀌면 그 화면을 찍는다. 어느 섹션에서 눌렀는지가
 * 명확하므로, 펼친 화면이 어느 컴포넌트의 것인지는 AI 판단 없이 위치로 정해진다.
 *
 * 격리: 검사 중인 페이지의 상태를 건드리지 않도록 같은 브라우저 컨텍스트에 페이지를 새로 열어 수행한다
 * (뒤이은 동선 시나리오·모달 검사가 탭이 바뀌거나 모달이 열린 페이지를 물려받지 않게).
 * 안전 원칙: 다른 주소로 가는 링크와 제출·결제·인증류 버튼은 누르지 않고(DENY_CLICK_TEXT),
 * 클릭이 페이지 이동을 일으키면 요청을 차단한다. 폼 제출은 컨텍스트 세이프가드가 막는다.
 */
import type { BrowserContext, Page, Route } from 'playwright';
import { autoScroll, dismissConsentBanners, expandListContent, DENY_CLICK_TEXT, LOAD_MORE_TEXT } from './explore.js';
import { evalChromePage } from './chrome-check.js';
import { markSections, type SectionMeta } from './guide-check.js';

/** 원칙: 섹션 안의 조작 요소는 전부 눌러 본다 (탭 전체, 캐러셀 슬라이드 전체, 툴팁·모달 버튼 전체).
 *  펼친 화면은 그 섹션의 가이드 문서 판정에만 실리므로, 전부 봐도 예전처럼 모든 화면을 모든 문서에 보내는 것보다 싸다.
 *  아래 값은 "검사 범위를 줄이는 상한"이 아니라 비정상 페이지(버튼 수백 개, 끝없이 바뀌는 화면)에서
 *  검사가 끝나지 않는 것을 막는 안전장치다. 걸리면 결과 화면에 그 사실을 표시한다. */
const MAX_TRIES_PER_SECTION = 250;
export const MAX_STATES_PER_SECTION = 30;
export const MAX_STATES_PER_PAGE = 80;
const BUDGET_MS = 8 * 60_000;
const CLICK_WAIT_MS = 900;
/** 눌렀더니 다른 화면으로 넘어가 페이지를 다시 준비한 횟수의 한도 (CTA가 많은 페이지에서 탐색이 일찍 끊기지 않게) */
const MAX_RELOADS = 15;
/** 같은 모양의 버튼이 팝업을 열 때 대표로 눌러 보는 개수 */
const SAME_SHAPE_MODALS = 2;

export interface SectionInteraction {
  sectionNo: number;
  /** 누른 요소의 라벨 */
  control: string;
  /** 누른 뒤 새로 보이게 된 텍스트 */
  revealed: string[];
  image: Buffer;
}

/** 섹션 안 조작 후보 / 마킹 / 상태 스냅샷 (문자열 소스 — tsx/esbuild __name 문제 회피) */
const SECTION_FN = `((arg) => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  // 글자도 aria-label도 없는 아이콘 버튼(가격 옆 (i) 안내 버튼 등)은 바로 옆 문구로 이름을 붙인다.
  // 숫자·통화 기호는 빼서, 카드마다 반복되는 같은 버튼이 한 이름으로 묶이게 한다 (한 번만 눌러 본다).
  const iconLabel = (el) => {
    if (!el.matches('button, [role="button"]')) return '';
    const img = el.querySelector('img[alt]'); const alt = img ? norm(img.getAttribute('alt')) : '';
    if (alt) return alt;
    let ctx = '';
    for (let p = el.parentElement, d = 0; p && d < 3 && !ctx; p = p.parentElement, d++) ctx = norm(p.textContent).replace(/[\\d.,:€$£¥₩%]+/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 24);
    const cls = (typeof el.className === 'string' ? el.className : '').split(' ').filter(Boolean)[0] || '';
    if (!ctx && !cls) return '';
    return (ctx || cls) + ' (아이콘 버튼)';
  };
  const labelOf = (el) => { const a = norm(el.getAttribute('aria-label')); const t = norm(el.textContent); return (a || t || norm(el.getAttribute('title')) || iconLabel(el)).slice(0, 40); };
  const vis = (el) => {
    const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) return false;
    if (el.checkVisibility) { try { if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch (e) {} }
    return true;
  };
  const isReal = (el) => { const a = el.closest('a[href]'); if (!a) return false; const h = a.getAttribute('href') || '';
    if (h === '#' || h.indexOf('javascript:') === 0) return false;
    try { return a.href.split('#')[0] !== location.href.split('#')[0]; } catch (e) { return true; } };
  const pagerRe = /slide|diapositiva|\\bnext\\b|\\bprev|successiv|precedent|suivant|pr[ée]c[ée]dent|weiter|zur[üu]ck|n[äa]chst|vorherig|siguiente|anterior|다음|이전|^\\d{1,2}$/i;
  // "값을 고르는 요소"인지: 여러 값 중 하나를 고르거나 켜고 끄는 입력 요소 (색상·엔진·옵션 선택, 수량, 동의 체크 등).
  // 누르면 숨은 화면이 열리는 것이 아니라 페이지의 설정값이 바뀐다. 가이드 검사는 화면에 무엇이 어떻게 보이는지를 확인하는 것이라
  // 값은 바꾸지 않는다 (구성 화면에서는 값마다 서버를 다녀와 수 초씩 걸리고, 조합이 끝없이 늘어난다).
  // 사이트의 클래스 이름이 아니라 웹 표준의 역할(role)과 입력 종류로 판단하므로 사이트·권역에 무관하다.
  const CHOICE_ROLES = '[role="radio"], [role="checkbox"], [role="switch"], [role="option"], [role="menuitemradio"], [role="menuitemcheckbox"]';
  // 선택 목록(radiogroup·listbox) 안에 있더라도 그 자체가 버튼·링크인 요소는 값이 아니라 동작이다 (목록의 카드에 달린 상세 보기 버튼 등).
  const isValueChoice = (el) => !!(el.matches(CHOICE_ROLES) || (!el.matches('button, a, summary, [role="button"], [role="tab"]') && el.closest('[role="radiogroup"], [role="listbox"]')));
  // 예외: 라디오로 만들었지만 실제로는 "보기 전환"인 것 (외장/내장, 2D/3D, 목록/격자 보기 등). 탭 역할이 붙어 있거나,
  // 이름에 탭·전환을 뜻하는 일반 용어가 들어 있으면 화면 전환 요소로 보고 눌러 본다.
  const VIEW_NAME = /(^|[^a-z])(tab|tabs|segment|segmented|toggle|switch|switcher|view|viewer|mode)([^a-z]|$)/i;
  const isViewSwitch = (label, control) => {
    if (label.closest('[role="tablist"]') || label.matches('[role="tab"]') || control.matches('[role="tab"]')) return true;
    const names = [control.name, control.id, typeof control.className === 'string' ? control.className : '', typeof label.className === 'string' ? label.className : '', label.parentElement && typeof label.parentElement.className === 'string' ? label.parentElement.className : ''].join(' ');
    return VIEW_NAME.test(names);
  };
  // 요소의 "모양": 태그 + 역할 + 클래스(선택·열림 같은 상태 표시는 제외). 같은 모양의 버튼은 같은 종류의 동작을 한다고 본다
  // (카드마다 반복되는 상세 보기 버튼 등). 어떤 사이트의 클래스 이름이든 그대로 키로 쓸 뿐, 특정 이름을 가정하지 않는다.
  const shapeOf = (el) => {
    const cls = (typeof el.className === 'string' ? el.className : '').split(/\\s+/).filter((c) => c && !/^(is-|has-)|^(active|selected|on|open|opened|current|checked|disabled|focus|hover)$/i.test(c)).sort().join('.');
    return el.tagName + '|' + (el.getAttribute('role') || '') + '|' + cls;
  };
  const roots = Array.from(document.querySelectorAll('[data-qa-sec="' + arg.no + '"]'));
  const list = () => {
    const out = []; const seen = new Set();
    for (const root of roots) {
      for (const el of root.querySelectorAll('button, [role="button"], [role="tab"], summary, [aria-expanded], [aria-haspopup], a')) {
        if (isReal(el) || el.closest('form') || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        if (!vis(el)) continue;
        if (!arg.choices && isValueChoice(el)) continue;
        const text = labelOf(el); if (!text || seen.has(text)) continue;
        // pager: 같은 내용 묶음 안에서 넘기는 요소(캐러셀 화살표·번호) / switch: 내용 묶음 자체를 바꾸는 요소(탭·토글·툴팁/모달 버튼)
        const pager = pagerRe.test(text) || !!el.closest('[class*="pagination" i], [class*="indicator" i], [class*="bullet" i], [class*="dots" i], [class*="swiper-button" i], [class*="slick-arrow" i], [class*="carousel-control" i], [class*="nav-arrow" i]');
        seen.add(text); out.push({ text: text, el: el, kind: pager ? 'pager' : 'switch', shape: shapeOf(el) });
      }
      // 라디오·체크박스(라벨을 누른다). 기본은 "보기 전환"만 후보로 삼고, 값 고르기는 건너뛴다.
      // includeChoices 옵션을 켠 경우에만 값 고르기도 누르되, 선택 묶음(name)마다 "지금 선택되지 않은 값 하나"만 본다.
      const triedGroups = window.__qaTriedGroups || (window.__qaTriedGroups = {});
      const groupsNow = new Set();
      for (const el of root.querySelectorAll('label')) {
        const c = el.control; if (!c || (c.type !== 'radio' && c.type !== 'checkbox')) continue;
        if (c.disabled || c.checked || !vis(el)) continue;
        if (c.type === 'radio' && isViewSwitch(el, c)) {
          // 보기 전환: 값이 아니라 화면을 바꾸는 것이므로 선택되지 않은 것을 모두 눌러 본다
          const vt = labelOf(el); if (!vt || seen.has(vt)) continue;
          seen.add(vt); out.push({ text: vt, el: el, kind: 'switch' });
          continue;
        }
        if (!arg.choices) continue; // 값 고르기(트림·엔진·색상·옵션 등)는 기본적으로 누르지 않는다
        const group = c.type === 'radio' ? 'radio:' + (c.name || '') : '';
        if (group && (triedGroups[group] || groupsNow.has(group))) continue;
        const text = labelOf(el); if (!text || seen.has(text)) continue;
        if (group) groupsNow.add(group);
        seen.add(text); out.push({ text: text, el: el, kind: 'switch', group: group });
      }
    }
    return out;
  };
  if (arg.mode === 'candidates') return list().map((c) => ({ text: c.text, kind: c.kind, choice: c.group !== undefined, shape: c.shape || '' }));
  if (arg.mode === 'mark') {
    const hit = list().find((c) => c.text === arg.text); if (!hit) return false;
    if (hit.group) (window.__qaTriedGroups || (window.__qaTriedGroups = {}))[hit.group] = true;
    hit.el.setAttribute('data-qa-click-target', '1'); hit.el.scrollIntoView({ block: 'center' }); return true;
  }
  if (arg.mode === 'frame') {
    // 캡처 범위: 섹션 전체(붙어 있는 작은 블록 포함)의 페이지 좌표. 고정 헤더가 섹션 윗부분을 가리지 않게 살짝 위로 스크롤해 둔다.
    if (roots.length === 0) return null;
    let top = Infinity, bottom = -Infinity;
    for (const root of roots) { const r = root.getBoundingClientRect(); if (r.height === 0) continue; top = Math.min(top, r.top + scrollY); bottom = Math.max(bottom, r.bottom + scrollY); }
    if (!isFinite(top)) return null;
    // 방금 누른 요소의 위치: 세로로 긴 섹션은 전체를 한 장에 담을 수 없으므로 누른 요소 주변을 찍는다
    const tgt = document.querySelector('[data-qa-click-target]');
    const tr = tgt ? tgt.getBoundingClientRect() : null;
    const targetTop = tr && tr.height > 0 ? Math.round(tr.top + scrollY) : null;
    window.scrollTo(0, Math.max(0, top - 90));
    return { top: Math.max(0, Math.round(top)), height: Math.round(bottom - top), width: document.documentElement.clientWidth, targetTop: targetTop, pageHeight: document.documentElement.scrollHeight, viewport: innerHeight };
  }
  if (arg.mode === 'snapshot') {
    // 지금 화면 맨 위에 실제로 보이는 텍스트 — 이 섹션 안이거나, 모달·팝업(fixed/dialog) 계층에 속한 것만
    const out = []; const seen = new Set();
    for (const el of document.querySelectorAll('h1, h2, h3, h4, a, button, [role="tab"], li, p, span, label, dt, dd, strong, img[alt]')) {
      const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) continue;
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(el === top || el.contains(top) || top.contains(el))) continue;
      let inScope = roots.some((root) => root.contains(el)) || !!el.closest('[role="dialog"], [aria-modal="true"]');
      if (!inScope) for (let p = el; p && p !== document.body; p = p.parentElement) {
        if (p.matches('header, nav, footer, [role="banner"], [role="contentinfo"]')) break;
        if (getComputedStyle(p).position === 'fixed') { inScope = true; break; }
      }
      if (!inScope) continue;
      if (el.tagName !== 'IMG' && el.children.length > 3) continue;
      const t = norm(el.tagName === 'IMG' ? el.getAttribute('alt') : el.textContent).slice(0, 80);
      if (t.length < 2 || seen.has(t)) continue;
      seen.add(t); out.push(t); if (out.length >= 250) break;
    }
    // 탭·토글의 선택 상태 변화도 "바뀜"으로 본다
    const state = roots.map((root) => Array.from(root.querySelectorAll('input:checked, [aria-selected="true"], [aria-expanded="true"], [aria-current], [aria-pressed="true"], [aria-checked="true"], .active, .is-active, .on, .is-on, .selected, .is-selected, .current, .is-current, .is-opened, .is-open')).map((e) => (e.tagName === 'INPUT' ? 'checked:' + (e.name || '') + '=' + (e.id || (e.labels && e.labels[0] ? labelOf(e.labels[0]) : '') || e.value || '') : labelOf(e))).join('|')).join('||');
    // 한 줄짜리 바(카테고리·정렬·필터 바)는 자기 안이 아니라 아래의 목록을 바꾼다. 이런 섹션에 한해 섹션 밖 본문에서
    // 지금 화면에 보이는 문구도 함께 기록해, 눌렀을 때 목록이 바뀌었는지 알 수 있게 한다.
    let barH = 0; for (const root of roots) barH += root.getBoundingClientRect().height;
    const outside = [];
    if (roots.length > 0 && barH < 400) {
      const seenO = new Set();
      for (const el of document.querySelectorAll('main h1, main h2, main h3, main h4, main p, main li, main span, [role="main"] h2, [role="main"] h3, [role="main"] p')) {
        if (roots.some((root) => root.contains(el))) continue;
        if (el.children.length > 2) continue;
        const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0 || r.bottom < 0 || r.top > innerHeight) continue;
        const t = norm(el.textContent).slice(0, 80); if (t.length < 2 || seenO.has(t)) continue;
        seenO.add(t); outside.push(t); if (outside.length >= 60) break;
      }
    }
    return { texts: out, state: state.slice(0, 600), outside: outside };
  }
  return null;
})`;

/** QA_DEBUG_INTERACT=1 이면 요소별로 왜 캡처했는지/건너뛰었는지 서버 로그에 남긴다 (조작 탐색 진단용) */
const dbg = (...a: unknown[]): void => {
  if (process.env.QA_DEBUG_INTERACT) console.log('[interact]', ...a);
};

const sectionEval = (page: Page, arg: Record<string, unknown>): Promise<unknown> => page.evaluate(`${SECTION_FN}(${JSON.stringify(arg)})`);

interface Snap {
  texts: Set<string>;
  state: string;
  /** 바 형태 섹션일 때만: 섹션 밖 본문에서 지금 화면에 보이는 문구 */
  outside: string[];
}
async function snap(page: Page, no: number): Promise<Snap> {
  const r = ((await sectionEval(page, { mode: 'snapshot', no }).catch(() => null)) as { texts: string[]; state: string; outside?: string[] } | null) ?? { texts: [], state: '' };
  return { texts: new Set(r.texts), state: r.state, outside: r.outside ?? [] };
}

/**
 * 지정한 섹션들 안의 버튼형 요소를 하나씩 눌러 펼친 화면을 수집한다.
 * expected: 검사 페이지에서 찾은 섹션 구성 — 새로 연 페이지의 구성이 다르면(섹션 수·제목 불일치) 섹션 번호가
 * 어긋날 수 있으므로 아무것도 수집하지 않는다.
 */
export async function collectSectionInteractions(opts: {
  context: BrowserContext;
  url: string;
  expected: Pick<SectionMeta, 'heading' | 'hint'>[];
  sectionNos: number[];
  expandClicks: number;
  /** 섹션당 수집할 펼친 화면 수 (기본 MAX_STATES_PER_SECTION) — 섹션이 많으면 호출부가 고르게 나눠 준다 */
  maxPerSection?: number;
  /** 섹션을 옮길 때마다 페이지를 처음 상태로 다시 연다. 한 영역의 선택이 다른 영역의 내용을 바꾸는 구성 화면(Configurator 등)에서,
   *  앞 섹션에서 고른 값이 뒤 섹션 화면에 섞이지 않게 한다. */
  resetBetweenSections?: boolean;
  /** 값을 고르는 요소(라디오·체크박스·선택 목록: 트림·색상·옵션 등)도 눌러 볼지. 기본 false - 숨은 화면을 여는 요소만 누른다. */
  includeChoices?: boolean;
  shouldStop?: () => boolean;
}): Promise<{ interactions: SectionInteraction[]; truncated: boolean; skippedReason?: string }> {
  const { context, url } = opts;
  const startedAt = Date.now();
  const interactions: SectionInteraction[] = [];
  let truncated = false;
  // 탐색용 탭. 다시 열기가 멈추면(reopen) 새 탭으로 바꿔 끼우므로 let이다 - 아래의 모든 처리는 항상 현재 탭을 본다.
  let page = await context.newPage();
  try {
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
    /** 탐색용 탭에 필요한 처리기를 단다 (탭을 새로 만들 때마다 호출) */
    const attach = async (p: Page): Promise<void> => {
      await p.route('**/*', interceptor);
      // 구성 화면은 진행 중인 내용이 있으면 떠날 때 브라우저 확인창("사이트에서 나가시겠습니까?")을 띄우고, 응답이 없으면
      // 이동이 끝나지 않아 탐색이 멈춘다. 사이트의 스크립트보다 먼저 beforeunload 처리기를 등록해 뒤의 처리기를 막고
      // (탐색 전용 탭이라 물어볼 필요가 없다), 그래도 뜨는 창은 수락한다.
      await p.addInitScript(`window.addEventListener('beforeunload', (e) => { e.stopImmediatePropagation(); }, true);`);
      p.on('dialog', (d) => {
        dbg('브라우저 확인창', d.type(), d.message().slice(0, 80));
        d.accept().catch(() => {});
      });
    };
    await attach(page);
    // 클릭이 새 창을 열면 바로 닫는다 (이 탐색 페이지가 연 창만)
    context.on('page', (p) => {
      if (p === page) return;
      p.opener()
        .then((opener) => (opener === page ? p.close() : undefined))
        .catch(() => {});
    });

    /** 페이지를 검사 때와 같은 상태로 준비하고 섹션 마커를 단다. 구성이 검사 페이지와 같으면 true */
    const open = async (): Promise<boolean> => {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      if (await dismissConsentBanners(page)) {
        // 방금 동의했다면 한 번 새로 연다 - 동의 도구가 배너를 띄운 채 걸어 둔 클릭 처리기가 페이지 버튼을 가로채는 경우가 있다
        await page.waitForTimeout(600);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      }
      await page.waitForTimeout(300);
      if (opts.expandClicks > 0) await expandListContent(page, opts.expandClicks);
      await autoScroll(page);
      await page.waitForTimeout(500);
      const same = (metas: SectionMeta[]): boolean => metas.length === opts.expected.length && metas.every((m, i) => m.heading === opts.expected[i].heading && m.hint === opts.expected[i].hint);
      let metas = await markSections(page);
      // 늦게 그려지는 페이지(구성 화면 등)는 아직 일부 영역이 없어 구성이 달라 보일 수 있다. 조금 기다렸다 다시 확인한다.
      for (let k = 0; k < 3 && !same(metas); k++) {
        await page.waitForTimeout(1500);
        metas = await markSections(page);
      }
      if (!same(metas)) dbg('페이지를 다시 열었으나 섹션 구성이 다름', { expected: opts.expected.length, got: metas.length, hints: metas.map((m) => m.hint.slice(0, 24)) });
      return same(metas);
    };
    /** 탐색 도중 페이지를 다시 준비한다. 한 번 실패하면(느린 응답·이동 중단 등) 잠시 뒤 한 번 더 시도한다. */
    const reopen = async (): Promise<boolean> => {
      try {
        if (await open()) return true;
      } catch (err) {
        dbg('페이지 다시 열기 실패 - 새 탭으로 교체', String((err as Error).message ?? err).slice(0, 120));
      }
      // 같은 탭에서 다시 여는 것이 멈추거나 실패하면(이전 화면의 스크립트·열린 팝업이 이동을 붙잡는 경우) 그 탭을 버리고
      // 새 탭에서 처음부터 연다. 쿠키 등 세션은 같은 브라우저 컨텍스트라 그대로다.
      const old = page;
      try {
        page = await context.newPage();
        await attach(page);
        old.close().catch(() => {});
        return await open();
      } catch (err) {
        dbg('새 탭에서도 열기 실패', String((err as Error).message ?? err).slice(0, 120));
        return false;
      }
    };
    if (!(await open())) return { interactions, truncated, skippedReason: '새로 연 페이지의 섹션 구성이 검사 페이지와 달라 조작 탐색을 생략' };

    let reloads = 0;
    let aborted = false;
    // 팝업·모달이 화면을 덮고 있는지: 화면 한가운데의 요소가 dialog이거나, 화면의 30% 이상을 차지하는 fixed 층 안에 있으면 열린 것으로 본다.
    // (body의 스크롤 잠금만으로 판단하면, 캡처를 위해 스크롤 잠금을 풀어 둔 앱 형태 화면에서는 열린 팝업을 알아채지 못한다)
    const modalOpenSrc = `(() => {
      for (let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2); el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
        if (el.matches('[role="dialog"], [aria-modal="true"]')) return true;
        if (el.matches('header, nav, [role="banner"]')) return false;
        if (getComputedStyle(el).position === 'fixed') { const r = el.getBoundingClientRect(); if (r.width * r.height >= innerWidth * innerHeight * 0.3) return true; }
      }
      if (window.__qaUnlocked) return false;
      const o = getComputedStyle(document.body); return o.overflowY === 'hidden' || o.position === 'fixed';
    })()`;
    // 열린 팝업의 닫기 버튼을 찾아 누른다 (Escape로 닫히지 않는 팝업용). 눌렀으면 true
    const closeModalSrc = `(() => {
      const re = /close|chiudi|schlie(ß|ss)en|fermer|cerrar|fechar|sluiten|닫기|^[x×✕]$/i;
      const top = document.elementFromPoint(innerWidth / 2, innerHeight / 2); if (!top) return false;
      let layer = null;
      for (let el = top; el && el !== document.body; el = el.parentElement) { if (el.matches('[role="dialog"], [aria-modal="true"]') || getComputedStyle(el).position === 'fixed') layer = el; }
      if (!layer) return false;
      for (const b of layer.querySelectorAll('button, [role="button"], a')) {
        const r = b.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
        const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.textContent || '') + ' ' + (typeof b.className === 'string' ? b.className : '')).replace(/\\s+/g, ' ').trim();
        if (re.test(label)) { b.click(); return true; }
      }
      return false;
    })()`;

    let firstSection = true;
    for (const no of opts.sectionNos) {
      if (aborted) break;
      if (!firstSection && opts.resetBetweenSections && !(await reopen())) break;
      firstSection = false;
      // 앞 섹션의 조작으로 이 섹션의 요소가 새로 만들어지면 섹션 표시(data-qa-sec)가 사라진다
      // (기아 Configurator Model List: 카테고리 탭을 누르면 차량 목록 영역이 다시 만들어진다). 표시가 없으면 페이지를 새로 연다.
      const hasRoot = async (): Promise<boolean> => ((await page.evaluate(`document.querySelectorAll('[data-qa-sec="${no}"]').length > 0`).catch(() => false)) as boolean) === true;
      if (!(await hasRoot())) {
        dbg(no, '섹션 표시가 사라져 페이지를 다시 준비');
        if (reloads++ >= MAX_RELOADS || !(await reopen())) break;
        if (!(await hasRoot())) continue;
      }
      const perSection = opts.maxPerSection ?? MAX_STATES_PER_SECTION;
      const seenStates = new Set<string>();
      let captured = 0;
      let tries = 0;
      let full = false;
      // 방금 누른 요소가 팝업·모달을 열었는지 (같은 모양의 버튼을 대표만 누르는 판단에 쓴다)
      let lastOpenedModal = false;
      const signatureOf = (sn: Snap) => [...sn.texts].sort().join('|') + '##' + sn.state + '##' + sn.outside.join('|');
      seenStates.add(signatureOf(await snap(page, no))); // 기본 상태는 이미 섹션 기본 화면으로 찍혀 있다

      type Candidate = { text: string; kind: 'pager' | 'switch'; choice?: boolean; shape?: string };
      const list = async (): Promise<Candidate[]> =>
        (((await sectionEval(page, { mode: 'candidates', no, choices: opts.includeChoices === true }).catch(() => [])) as Candidate[]) ?? []).filter(
          (c) => !DENY_CLICK_TEXT.test(c.text) && !LOAD_MORE_TEXT.test(c.text),
        );

      /** 요소를 한 번 누르고, 새 화면이면 캡처한다. new = 새 화면 캡처 / same = 변화 없음·이미 본 화면 / stop = 이 섹션 탐색 중단 */
      const clickOnce = async (control: string, label: string, slow = false): Promise<'new' | 'same' | 'stop'> => {
        if (opts.shouldStop?.()) {
          aborted = true;
          return 'stop';
        }
        if (interactions.length >= MAX_STATES_PER_PAGE || Date.now() - startedAt > BUDGET_MS) {
          truncated = true;
          aborted = true;
          return 'stop';
        }
        if (captured >= perSection || tries >= MAX_TRIES_PER_SECTION) {
          truncated = true;
          full = true;
          return 'stop';
        }
        tries++;
        lastOpenedModal = false;
        await evalChromePage(page, { mode: 'unmark' }).catch(() => {});
        if (!((await sectionEval(page, { mode: 'mark', no, text: control, choices: opts.includeChoices === true }).catch(() => false)) as boolean)) {
          dbg(no, control, '-> 요소를 다시 찾지 못함');
          return 'same';
        }
        await page.waitForTimeout(250);
        const before = await snap(page, no);
        const urlBefore = page.url();
        const scrollBefore = (await page.evaluate(() => window.scrollY).catch(() => 0)) as number;
        navBlocked = false;
        captureMode = true;
        await evalChromePage(page, { mode: 'clickMarked' }).catch(() => {});
        await page.waitForTimeout(CLICK_WAIT_MS);
        captureMode = false;
        // 주소 끝의 '#'만 달라진 것은 이동이 아니다 (href="#" 버튼이 팝업을 여는 경우)
        if (page.url().split('#')[0] !== urlBefore.split('#')[0]) {
          // SPA 이동 — 조작 요소가 아니라 내비게이션 버튼이다. 페이지를 다시 준비한다 (탭 선택 등 상태는 초기화됨)
          dbg(no, control, '-> 다른 화면으로 이동해 페이지를 다시 준비', page.url());
          if (reloads++ >= MAX_RELOADS || !(await reopen())) {
            aborted = true;
            return 'stop';
          }
          return 'same';
        }
        if (navBlocked) {
          dbg(no, control, '-> 페이지 이동 요청을 차단');
          return 'same';
        }
        const scrollAfter = (await page.evaluate(() => window.scrollY).catch(() => 0)) as number;
        // 화면이 다 바뀔 때까지 기다린다: 목록을 다시 그리는 중간 상태를 찍으면 이전 화면과 같아 보여 변화를 놓친다.
        // 연속 두 번 같은 상태가 나올 때까지(최대 약 2초 더) 다시 본다.
        let after = await snap(page, no);
        // 선택 항목(트림·색상 등)은 서버에 다녀온 뒤에야 화면이 바뀌는 경우가 있다 (기아 Configurator: 3~4초).
        // 아직 그대로면 바뀔 때까지 최대 약 7초 더 기다린다.
        if (slow) {
          // "바뀌었다"의 기준은 아래 판정과 같다: 새 문구가 나타나거나 선택 상태가 달라짐.
          // (문구가 잠깐 사라졌다 돌아오는 중간 상태를 변화로 치면 기다림이 일찍 끝나 실제 변화를 놓친다)
          const settled = (sn: Snap): boolean => sn.state !== before.state || [...sn.texts].some((t) => !before.texts.has(t)) || sn.outside.join('|') !== before.outside.join('|');
          for (let k = 0; k < 14 && !settled(after); k++) {
            await page.waitForTimeout(500);
            after = await snap(page, no);
          }
          // 선택이 반영된 뒤 이미지·가격을 다시 불러오는 동안의 로딩 표시가 찍히지 않게 잠깐 더 기다린다
          if (settled(after)) await page.waitForTimeout(1500);
        }
        for (let k = 0; k < 5; k++) {
          await page.waitForTimeout(400);
          const again = await snap(page, no);
          const stable = signatureOf(again) === signatureOf(after);
          after = again;
          if (stable) break;
        }
        const outsideBefore = new Set(before.outside);
        const outsideNew = after.outside.filter((t) => !outsideBefore.has(t));
        const outsideChanged = after.outside.join('|') !== before.outside.join('|');
        const revealed = [...[...after.texts].filter((t) => !before.texts.has(t)), ...outsideNew];
        const changed = revealed.length > 0 || after.state !== before.state || outsideChanged;
        // 클릭으로 페이지가 스크롤만 된 경우(앵커 이동)는 화면이 바뀐 것일 뿐 섹션 내용이 바뀐 게 아니다
        if (!changed || (Math.abs(scrollAfter - scrollBefore) > 150 && after.state === before.state && !outsideChanged)) {
          dbg(no, control, '-> 변화 없음', { revealed: revealed.length, stateChanged: after.state !== before.state, outsideChanged, outsideBefore: before.outside.length, outsideAfter: after.outside.length, scroll: [scrollBefore, scrollAfter] });
          return 'same';
        }
        const signature = signatureOf(after);
        if (seenStates.has(signature)) {
          dbg(no, control, '-> 이미 본 화면');
          return 'same';
        }
        dbg(no, control, '-> 새 화면', { revealed: revealed.length, stateChanged: after.state !== before.state, outsideChanged, state: after.state.slice(0, 80) });
        seenStates.add(signature);
        try {
          // 모달이 화면을 덮고 있지 않으면 섹션 윗부분부터 보이게 구도를 잡고 찍는다
          const locked = (await page.evaluate(modalOpenSrc).catch(() => false)) as boolean;
          lastOpenedModal = locked;
          // 모달이 화면을 덮고 있으면 보이는 화면 그대로, 아니면 "섹션 전체"를 찍는다.
          // (누른 요소 주변의 화면 한 장만 찍으면, 섹션 맨 아래의 슬라이드 번호 버튼을 누른 경우 정작 바뀐 카드가 화면 밖에 있다)
          let image: Buffer;
          const box = locked
            ? null
            : ((await sectionEval(page, { mode: 'frame', no }).catch(() => null)) as { top: number; height: number; width: number; targetTop: number | null; pageHeight: number; viewport: number } | null);
          if (box && box.height > 0) {
            await page.waitForTimeout(250);
            const MAX_CLIP = 2600;
            let clipTop = box.top;
            let clipHeight = Math.min(box.height, MAX_CLIP);
            if (box.height > MAX_CLIP && box.targetTop !== null) {
              // 긴 섹션: 누른 요소가 보이도록 그 위 500px부터 (섹션 범위 안에서)
              clipTop = Math.min(Math.max(box.top, box.targetTop - 500), box.top + box.height - MAX_CLIP);
            } else if (box.height < 400) {
              // 한 줄짜리 바(카테고리·필터 바 등): 눌러서 열리는 드롭다운·패널이나 바뀌는 목록은 바 아래에 나타나므로 화면 한 장 높이까지 넓혀 찍는다
              clipHeight = Math.max(box.height, Math.min(box.viewport, box.pageHeight - box.top));
            }
            image = await page.screenshot({
              fullPage: true,
              clip: { x: 0, y: clipTop, width: box.width, height: clipHeight },
              timeout: 15000,
              animations: 'disabled',
            });
          } else {
            image = await page.screenshot({ timeout: 10000, animations: 'disabled' });
          }
          interactions.push({ sectionNo: no, control: label, revealed: revealed.slice(0, 30), image });
          captured++;
        } catch {
          /* 스크린샷 실패는 이 요소만 건너뜀 */
        }
        // 모달·팝업이 열렸으면 닫는다. 안 닫히면 다음 화면이 오염되므로 페이지를 다시 준비
        if ((await page.evaluate(modalOpenSrc).catch(() => false)) as boolean) {
          await page.keyboard.press('Escape').catch(() => {});
          await page.waitForTimeout(300);
          let still = (await page.evaluate(modalOpenSrc).catch(() => false)) as boolean;
          if (still && ((await page.evaluate(closeModalSrc).catch(() => false)) as boolean)) {
            await page.waitForTimeout(500);
            still = (await page.evaluate(modalOpenSrc).catch(() => false)) as boolean;
          }
          if (still) {
            dbg(no, control, '-> 팝업이 닫히지 않아 페이지를 다시 준비');
            if (reloads++ >= MAX_RELOADS || !(await reopen())) {
              aborted = true;
              return 'stop';
            }
          }
        }
        return 'new';
      };

      /** 지금 상태에서 넘김 요소(캐러셀 화살표·번호)를 전부 끝까지 눌러 본다.
       *  같은 요소를 새 화면이 나오는 동안 반복해서 누르므로, 번호 버튼 없이 화살표만 있는 캐러셀도 끝까지 넘긴다. */
      const runPagers = async (prefix: string): Promise<void> => {
        for (const c of (await list()).filter((k) => k.kind === 'pager')) {
          for (let rep = 0; rep < perSection; rep++) {
            const r = await clickOnce(c.text, prefix ? `${prefix} › ${c.text}` : c.text);
            if (r === 'stop') return;
            if (r !== 'new') break;
          }
        }
      };

      // ① 기본 상태(처음 선택된 탭)의 슬라이드를 끝까지
      await runPagers('');
      // ② 전환 요소(탭·토글·툴팁/모달 버튼)를 하나씩 누르고, 누를 때마다 그 상태에서 넘김 요소를 다시 찾아 끝까지 넘긴다.
      //    목록은 매번 새로 읽는다 — 탭을 눌러야 나타나는 버튼도 후보에 들어오게.
      const tried = new Set<string>();
      // 같은 모양의 버튼이 연달아 팝업을 여는 경우(카드·항목마다 달린 상세 보기 버튼 등)는 대표 SAME_SHAPE_MODALS개만 눌러 보고
      // 나머지는 건너뛴다. 팝업의 구성은 같고 내용만 다르므로 가이드 확인에는 대표로 충분하고, 그러지 않으면 한 종류의 버튼이
      // 섹션당 한도를 다 써서 다른 종류의 버튼(비교, 기본 사양 등)을 못 눌러 본다.
      // 탭·카테고리처럼 팝업을 열지 않고 내용을 바꾸는 버튼에는 적용하지 않는다 (전부 눌러 본다).
      const modalsByShape = new Map<string, number>();
      let skippedSameShape = 0;
      for (let guard = 0; guard < 60 && !aborted && !full; guard++) {
        // 선택 항목(트림·엔진·색상 등 다른 값 고르기)을 먼저 눌러 본다. 카드 안의 세부 항목 펼침 버튼이 많은 섹션에서
        // 그것들이 섹션당 한도를 먼저 채워 정작 선택 변경을 못 보는 일을 막는다.
        const all = (await list()).filter((k) => k.kind === 'switch' && !tried.has(k.text));
        const pending = all.filter((k) => !k.shape || (modalsByShape.get(k.shape) ?? 0) < SAME_SHAPE_MODALS);
        for (const k of all) {
          if (!pending.includes(k)) {
            tried.add(k.text);
            skippedSameShape++;
          }
        }
        const next = pending.find((k) => k.choice === true) ?? pending[0];
        if (!next) break;
        tried.add(next.text);
        const r = await clickOnce(next.text, next.text, next.choice === true);
        if (r === 'new' && lastOpenedModal && next.shape) modalsByShape.set(next.shape, (modalsByShape.get(next.shape) ?? 0) + 1);
        if (r === 'stop') break;
        if (r === 'new') await runPagers(next.text);
      }
      if (skippedSameShape > 0) dbg(no, `같은 모양의 팝업 버튼 ${skippedSameShape}개는 대표만 보고 건너뜀`);
    }
    return { interactions, truncated };
  } finally {
    await page.close().catch(() => {});
  }
}
