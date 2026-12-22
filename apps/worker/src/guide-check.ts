/**
 * AI 가이드 검사 (AI_GUIDE 레벨) — Confluence 프로덕트 가이드 기준의 적합성 판정.
 *
 * 기존 규칙 기반 검사(L0~L4)와 독립된 트랙이다: 프로필의 guideBindings에 연결된
 * 페이지 유형에서만 실행되고, 가이드 문서 + 화면 증거(스크린샷 슬라이스·보이는 텍스트)를
 * H-Chat에 투입해 조항별 {준수|위반|판단불가}를 받는다. Admin 설정처럼 화면으로
 * 알 수 없는 조항은 모델이 "화면검증불가"로 분리하므로 findings에 적재하지 않는다.
 *
 * 가이드 소스 우선순위:
 *  1) Confluence REST (CONFLUENCE_BASE_URL + CONFLUENCE_EMAIL + CONFLUENCE_API_TOKEN 필요)
 *  2) 로컬 파일 폴백: {storageDir}/guides/{file} — 토큰 발급 전이나 망 차단 시 사용
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import type { GuideBinding } from '@oneweb-qa/shared';
import Anthropic from '@anthropic-ai/sdk';
import { createAiClient } from './ai-client.js';

const modelId = () => process.env.ANTHROPIC_MODEL ?? 'claude-opus-5';

/* ---------- 1) 가이드 로드 ---------- */

export interface GuideDoc {
  title: string;
  text: string;
  /** 추적용 출처 — Confluence 페이지 ID+버전 또는 로컬 파일명 */
  source: string;
  /** 사람이 바로 열어볼 수 있는 가이드 페이지 링크 (Confluence 소스만, 로컬 파일은 없음) */
  url?: string;
  /** 이 문서가 속한 가이드 이름 — 설정의 가이드 연결에 붙인 이름 (예: "Home 영역 가이드") */
  guideLabel?: string;
}

/** Confluence storage HTML → 평문 (판정 프롬프트용 — 표 구조는 셀 구분만 유지하면 충분) */
function htmlToText(html: string): string {
  return html
    .replace(/<(td|th)[^>]*>/gi, ' | ')
    .replace(/<(tr|p|li|h[1-6]|div|br)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&(lsquo|rsquo);/g, "'")
    .replace(/&(ldquo|rdquo);/g, '"')
    .replace(/&mdash;/g, ' - ')
    .replace(/&ndash;/g, '–')
    .replace(/&euro;/g, '€')
    .replace(/&hellip;/g, '…')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function confluenceAuth(): { base: string; headers: Record<string, string> } | null {
  const base = process.env.CONFLUENCE_BASE_URL;
  const email = process.env.CONFLUENCE_EMAIL;
  const token = process.env.CONFLUENCE_API_TOKEN;
  if (!base || !email || !token) return null;
  return {
    base: base.replace(/\/$/, ''),
    headers: { Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` },
  };
}

async function fetchConfluencePage(pageId: string): Promise<GuideDoc | null> {
  const auth = confluenceAuth();
  if (!auth) return null;
  const res = await fetch(`${auth.base}/wiki/api/v2/pages/${pageId}?body-format=storage`, { headers: auth.headers });
  if (!res.ok) throw new Error(`Confluence ${pageId} 응답 ${res.status}`);
  const j = (await res.json()) as { title?: string; version?: { number?: number }; body?: { storage?: { value?: string } } };
  const html = j.body?.storage?.value ?? '';
  return {
    title: j.title ?? pageId,
    text: htmlToText(html),
    source: `confluence:${pageId}@v${j.version?.number ?? '?'}`,
    url: `${auth.base}/wiki/pages/viewpage.action?pageId=${pageId}`,
  };
}

/** 하위 가이드 페이지 ID 수집 — 직계 자식 페이지 1단계 + 폴더는 투과.
 *  가이드 공간은 "페이지 > 폴더(GNB Menu 등) > 컴포넌트 페이지" 구조가 흔한데, 폴더는
 *  본문이 없는 묶음일 뿐이므로 깊이로 세지 않고 통과해 그 안의 페이지까지 담는다.
 *  (페이지의 하위 페이지로는 내려가지 않음 — "1단계" 약속 유지. 폴더 중첩은 3겹까지, 총 40페이지 상한) */
async function fetchConfluenceChildIds(pageId: string, startKind: 'pages' | 'folders' = 'pages'): Promise<string[]> {
  const auth = confluenceAuth();
  if (!auth) return [];
  const out: string[] = [];
  const queue: { id: string; kind: 'pages' | 'folders'; folderDepth: number }[] = [{ id: pageId, kind: startKind, folderDepth: startKind === 'folders' ? 1 : 0 }];
  while (queue.length && out.length < 40) {
    const cur = queue.shift()!;
    const res = await fetch(`${auth.base}/wiki/api/v2/${cur.kind}/${cur.id}/direct-children?limit=50`, { headers: auth.headers });
    if (!res.ok) throw new Error(`Confluence ${cur.id} 하위 목록 응답 ${res.status}`);
    const j = (await res.json()) as { results?: { id?: string; type?: string }[] };
    for (const r of j.results ?? []) {
      if (!r.id) continue;
      if (r.type === 'page') out.push(String(r.id));
      else if (r.type === 'folder' && cur.folderDepth < 3) queue.push({ id: String(r.id), kind: 'folders', folderDepth: cur.folderDepth + 1 });
    }
  }
  return out.slice(0, 40);
}

/** 바인딩들의 가이드 원문을 모두 로드한다. 실패한 소스는 건너뛰고 로그로 알린다. */
export async function loadGuideDocs(
  bindings: GuideBinding[],
  storageDir: string,
  log: (m: string) => void,
): Promise<Map<GuideBinding, GuideDoc[]>> {
  const out = new Map<GuideBinding, GuideDoc[]>();
  for (const b of bindings) {
    const docs: GuideDoc[] = [];
    for (const s of b.sources) {
      try {
        if (s.confluenceFolderId) {
          // 폴더 단위 연결: 폴더 안의 페이지를 모두 로드한다 (폴더에 문서가 추가되면 다음 실행부터 자동 반영)
          const ids = await fetchConfluenceChildIds(s.confluenceFolderId, 'folders');
          if (ids.length === 0) log(`가이드 '${b.label}' 폴더 ${s.confluenceFolderId} 안에 페이지가 없습니다`);
          for (const cid of ids) {
            try {
              const cd = await fetchConfluencePage(cid);
              if (cd) docs.push(cd);
            } catch (err) {
              log(`가이드 '${b.label}' 폴더 안 페이지 ${cid} 로드 실패: ${(err as Error).message.slice(0, 80)}`);
            }
          }
        } else if (s.confluencePageId) {
          const d = await fetchConfluencePage(s.confluencePageId);
          if (d) {
            docs.push(d);
            // 하위 페이지 포함: 직계 자식(깊이 1단계)을 함께 로드 — 가이드에 문서가
            // 추가되면 설정 변경 없이 다음 실행부터 자동 반영된다.
            if (s.includeChildren) {
              const childIds = await fetchConfluenceChildIds(s.confluencePageId);
              for (const cid of childIds) {
                try {
                  const cd = await fetchConfluencePage(cid);
                  if (cd) docs.push(cd);
                } catch (err) {
                  log(`가이드 '${b.label}' 하위 페이지 ${cid} 로드 실패: ${(err as Error).message.slice(0, 80)}`);
                }
              }
              if (childIds.length) log(`가이드 '${b.label}': ${s.confluencePageId}의 하위 페이지 ${childIds.length}건 포함`);
            }
            continue;
          }
          log(`가이드 '${b.label}': Confluence 토큰 미설정 - 로컬 파일 폴백 시도`);
        }
        if (s.file) {
          const p = path.join(storageDir, 'guides', s.file);
          if (fs.existsSync(p)) {
            docs.push({ title: s.title ?? s.file, text: fs.readFileSync(p, 'utf-8'), source: `file:${s.file}` });
          } else {
            log(`가이드 '${b.label}': 로컬 파일 없음 - ${p}`);
          }
        }
      } catch (err) {
        log(`가이드 '${b.label}' 소스 로드 실패: ${(err as Error).message.slice(0, 120)}`);
      }
    }
    for (const d of docs) d.guideLabel = b.label;
    if (docs.length) out.set(b, docs);
    else log(`가이드 '${b.label}': 사용 가능한 소스가 없어 이 바인딩은 건너뜀`);
  }
  return out;
}

/* ---------- 2) 유형 매칭 ---------- */

/** pathPattern 글롭 매칭 — '*'는 한 세그먼트, '**'는 임의 깊이 */
export function matchesBinding(pathPattern: string, binding: GuideBinding): boolean {
  for (const g of binding.appliesTo) {
    const esc = g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*\\\*/g, '.*').replace(/\\\*/g, '[^/]+');
    if (new RegExp(`^${esc}/?$`).test(pathPattern)) return true;
  }
  return false;
}

/* ---------- 3) 증거 수집 + 판정 ---------- */

export interface GuideCheckResult {
  checkId: string; // guide.{조항}
  verdict: 'PASS' | 'FAIL' | 'NEEDS_REVIEW';
  detail: Record<string, unknown>;
  /** 판정 근거가 된 화면 슬라이스 번호(1부터) — 위반 영역이 보이는 스크린샷 연결용 */
  sliceIndex?: number;
  /** AI가 근거로 지목한 화면 전부 (대표 화면이 맨 앞) */
  citedSlices?: number[];
  /** 이 판정에 함께 전달된 화면 전부 — 지목되지 않은 화면도 사람이 넘겨 볼 수 있게 보존 */
  evidenceSlices?: number[];
}

/** 판정 결과의 화면 번호들을 저장된 스크린샷 목록으로 바꾼다 — 지목된 화면 먼저, 나머지는 참고용으로 뒤에.
 *  결과 모달이 이 목록을 좌우로 넘겨 보여준다. */
export function guideScreensOf(
  r: GuideCheckResult,
  keys: string[],
  labelOf: (index0: number) => string,
): { key: string; label: string; cited: boolean }[] {
  const cited = [...new Set([...(r.sliceIndex ? [r.sliceIndex] : []), ...(r.citedSlices ?? [])])];
  const rest = (r.evidenceSlices ?? []).filter((n) => !cited.includes(n));
  return [...cited.map((n) => ({ n, cited: true })), ...rest.map((n) => ({ n, cited: false }))]
    .filter((x) => keys[x.n - 1])
    .slice(0, 60)
    .map((x) => ({ key: keys[x.n - 1], label: labelOf(x.n - 1), cited: x.cited }));
}

const img = (b: Buffer) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: b.toString('base64') } });

/** 페이지 전체를 뷰포트 높이(900px) 단위 슬라이스로 수집 + 보이는 텍스트.
 *  페이지 길이에 맞춰 동적으로 자르되 최대 8장(= 상단 7,200px) — 푸터·하단 컴포넌트까지 커버.
 *  kia.com류 내부 스크롤 구조 대응을 위해 fullPage 스크린샷을 페이지 내 캔버스로 분할한다. */
export async function collectGuideEvidence(page: Page): Promise<{ slices: Buffer[]; topText: string[] }> {
  const full = await fullPageShot(page);
  const cut = await page.evaluate(
    async ({ b64, sliceH, maxSlices }) => {
      const im = new Image();
      im.src = 'data:image/png;base64,' + b64;
      await im.decode();
      const out: string[] = [];
      for (let i = 0; i < maxSlices; i++) {
        const y = i * sliceH;
        const h = Math.min(sliceH, im.naturalHeight - y);
        if (h < 120) break;
        const c = document.createElement('canvas');
        c.width = im.naturalWidth;
        c.height = h;
        c.getContext('2d')!.drawImage(im, 0, y, im.naturalWidth, h, 0, 0, im.naturalWidth, h);
        out.push(c.toDataURL('image/png').split(',')[1]);
      }
      return out;
    },
    { b64: full.toString('base64'), sliceH: 900, maxSlices: 8 },
  );
  const topText = await page
    .evaluate(() => {
      const out: string[] = [];
      for (const el of Array.from(document.querySelectorAll('h1,h2,h3,a,button,p,span'))) {
        const r = el.getBoundingClientRect();
        if (r.top > 7200 || r.width === 0 || r.height === 0) continue;
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && t.length > 1 && t.length < 160 && !out.includes(t)) out.push(t);
        if (out.length >= 250) break;
      }
      return out;
    })
    .catch(() => [] as string[]);
  return { slices: cut.map((d) => Buffer.from(d, 'base64')), topText };
}

/* ---------- 3-1) 섹션 단위 캡처 + 가이드 문서 짝짓기 ----------
   900px마다 기계적으로 자른 화면을 모든 문서 판정에 통째로 보내면 (1) 컴포넌트가 화면 경계에서 잘리고
   (2) 같은 화면이 문서 수만큼 반복 전송되며 (3) 어느 화면이 그 컴포넌트인지 AI 판단에 맡겨진다.
   대신 페이지 본문을 구획(섹션) 단위로 캡처하고, 텍스트만 보내는 가벼운 호출 1회로 "어느 섹션이
   어느 가이드 문서의 컴포넌트인지" 짝지은 뒤, 문서별 판정에는 자기 섹션 화면만 보낸다. */

export interface PageSection {
  /** 1부터 시작하는 섹션 번호 (위→아래) */
  no: number;
  heading: string;
  texts: string[];
  /** 요소의 id·class — 컴포넌트 이름이 드러나는 경우가 많아 짝짓기 단서로 쓴다 */
  hint: string;
  height: number;
  /** 섹션 화면 (세로로 긴 섹션은 여러 장으로 나뉜다) */
  images: Buffer[];
  /** 짝짓기용 축소 이미지 (JPEG, 가로 480px) — 텍스트만으로는 구분이 어려운 컴포넌트를 모양으로 알아보게 한다 */
  thumb: Buffer | null;
}

/** 전체 화면 캡처. 3D 뷰어·영상처럼 화면이 계속 움직이는 페이지는 캡처가 제한 시간 안에 끝나지 않을 수 있어
 *  (기아 Configurator Build Yours 일부 차량에서 25초 초과), 실패하면 움직임을 멈춘 채로 더 길게 한 번 더 시도한다. */
async function fullPageShot(page: Page): Promise<Buffer> {
  try {
    return await page.screenshot({ fullPage: true, timeout: 25000 });
  } catch {
    await page.waitForTimeout(1500);
    return page.screenshot({ fullPage: true, timeout: 60000, animations: 'disabled', caret: 'hide' });
  }
}

/** 본문 구획 탐지 (문자열 소스 — tsx/esbuild __name 문제 회피).
 *  main(없으면 body)에서 시작해 "큰 자식이 하나뿐인 래퍼"를 타고 내려간 뒤, 그 아래의 큰 블록들을 섹션으로 삼는다.
 *  헤더·푸터·내비게이션과 fixed 요소는 제외하고, 지나치게 큰 블록은 한 단계 더 쪼갠다. 특정 사이트 셀렉터는 쓰지 않는다. */
const SECTION_SOURCE = `(() => {
  const vw = innerWidth;
  const skip = ['SCRIPT', 'STYLE', 'NOSCRIPT', 'LINK', 'META', 'TEMPLATE'];
  // 사이트 공통 헤더·푸터: 태그·role뿐 아니라 id·class 이름으로도 알아본다 (div#cms-footer, div.commerce-header 같은 래퍼)
  const chrome = (el) => {
    if (el.matches('header, footer, nav, [role="banner"], [role="contentinfo"], [role="navigation"]')) return true;
    const name = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '');
    return /(^|[\\s_-])(header|footer|gnb)([\\s_-]|$)/i.test(name);
  };
  const big = (el) => {
    if (skip.indexOf(el.tagName) >= 0) return false;
    if (chrome(el)) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position === 'fixed') return false;
    const r = el.getBoundingClientRect();
    return r.height >= 100 && r.width >= vw * 0.5;
  };
  let root = document.querySelector('main, [role="main"]') || document.body;
  // main 바깥에 형제로 놓인 본문 블록이 있으면(페이지 상단 바·카테고리 바·하단 고지문 등) main의 부모를 기준으로 삼는다.
  // (기아 Configurator Model List: 상단 바·카테고리 바·Disclaimer가 main의 형제라, main 안의 목록 하나만 보여 구획을 못 찾았다)
  // 이 경우 높이 40px 이상의 가로로 넓은 블록이면 구획으로 친다 - 한 줄짜리 바도 독립된 컴포넌트이기 때문.
  const bar = (el) => {
    if (skip.indexOf(el.tagName) >= 0) return false;
    if (chrome(el)) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position === 'fixed') return false;
    const r = el.getBoundingClientRect();
    return r.height >= 40 && r.width >= vw * 0.5 && (el.textContent || '').replace(/\\s+/g, '').length >= 2;
  };
  let isBlock = big;
  let promoted = false;
  const mainParent = root !== document.body ? root.parentElement : null;
  if (mainParent && mainParent !== document.body && Array.from(mainParent.children).some((c) => c !== root && bar(c))) {
    root = mainParent;
    promoted = true;
    isBlock = (el) => big(el) || bar(el);
  } else {
    for (let d = 0; d < 8; d++) {
      const kids = Array.from(root.children).filter(big);
      if (kids.length === 1) root = kids[0]; else break;
    }
  }
  // 세로로 아주 긴 블록 하나에 여러 컴포넌트가 들어 있는 앱 형태 화면(좌우 2열: 왼쪽 고정 영역 + 오른쪽 선택 패널 등)은
  // 래퍼를 타고 내려가며 나눈다. 열(column)도 구획으로 치기 위해 폭 기준을 화면의 1/4로 낮춘다.
  // 같은 모양이 9개 이상 반복되는 묶음(카드 목록 등)은 하나의 컴포넌트로 보고 나누지 않는다.
  const part = (el) => {
    if (skip.indexOf(el.tagName) >= 0 || chrome(el)) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position === 'fixed') return false;
    const r = el.getBoundingClientRect();
    return r.height >= 56 && r.width >= vw * 0.25;
  };
  const deep = (el, depth) => {
    if (el.getBoundingClientRect().height <= 1800 || depth >= 6) return [el];
    const parts = Array.from(el.children).filter(part);
    if (parts.length === 0 || parts.length > 8) return [el];
    if (parts.length === 1) { const inner = deep(parts[0], depth + 1); return inner.length > 1 ? inner : [el]; }
    let out = [];
    for (const p of parts) out = out.concat(deep(p, depth + 1));
    return out;
  };
  const blocks = [];
  for (const b of Array.from(root.children).filter(isBlock)) {
    const kids = Array.from(b.children).filter(big);
    const bh = b.getBoundingClientRect().height;
    // 여러 줄의 바를 한데 묶은 얇은 래퍼(페이지 상단 바 + 카테고리 바를 감싼 고정 영역 등)는 줄마다 다른 컴포넌트이므로 나눈다.
    // 묶인 채 두면 한 줄에서 눌러 본 화면이 다른 줄의 문서 판정에도 불필요하게 실린다.
    const bars = promoted && bh < 400 ? Array.from(b.children).filter(bar) : [];
    if (bh > 1800 && kids.length >= 2) blocks.push.apply(blocks, kids);
    else if (bars.length >= 2) blocks.push.apply(blocks, bars);
    else if (bh > 1800) blocks.push.apply(blocks, deep(b, 0));
    else blocks.push(b);
  }
  const norm = (t) => (t || '').replace(/\\s+/g, ' ').trim();
  const list = blocks.slice(0, 16);
  if (list.length === 0) return [];
  const topOf = (el) => el.getBoundingClientRect().top + scrollY;
  // 섹션으로 치기엔 작은 블록(컴포넌트 아래의 디스클레이머·WLTP 문구 박스 등)은 버리지 않고 바로 위 섹션에 붙인다.
  // (기아 이탈리아: Key Visual 아래 60px짜리 disclaimer-box가 어느 섹션에도 속하지 못해 관련 조항이 판정에서 빠졌다)
  const extras = list.map(() => []);
  const walk = (parent) => {
    for (const c of Array.from(parent.children)) {
      if (list.indexOf(c) >= 0) continue;
      if (list.some((b) => c.contains(b))) { walk(c); continue; }
      if (skip.indexOf(c.tagName) >= 0) continue;
      if (c.matches('header, footer, nav, [role="banner"], [role="contentinfo"], [role="navigation"]')) continue;
      const cs = getComputedStyle(c);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position === 'fixed') continue;
      const r = c.getBoundingClientRect();
      if (r.height < 8 || r.width < vw * 0.3 || r.height > 500) continue;
      if (!norm(c.textContent) && !c.querySelector('img, picture, svg, video')) continue;
      const t = r.top + scrollY;
      let idx = 0;
      for (let i = 0; i < list.length; i++) if (topOf(list[i]) <= t + 1) idx = i;
      extras[idx].push(c);
    }
  };
  walk(root);
  const collect = (el, texts) => {
    for (const n of el.querySelectorAll('h1, h2, h3, h4, a, button, p, span, li, label')) {
      if (texts.length >= 34) break;
      if (n.children.length > 2) continue;
      const nr = n.getBoundingClientRect();
      if (nr.width === 0 || nr.height === 0) continue;
      const t = norm(n.textContent).slice(0, 120);
      if (t.length < 2 || texts.indexOf(t) >= 0) continue;
      texts.push(t);
    }
  };
  return list.map((el, i) => {
    const r = el.getBoundingClientRect();
    let top = r.top + scrollY;
    let bottom = top + r.height;
    let left = r.left;
    let right = r.right;
    const texts = [];
    collect(el, texts);
    el.setAttribute('data-qa-sec', String(i + 1));
    for (const x of extras[i]) {
      const xr = x.getBoundingClientRect();
      top = Math.min(top, xr.top + scrollY);
      bottom = Math.max(bottom, xr.top + scrollY + xr.height);
      left = Math.min(left, xr.left);
      right = Math.max(right, xr.right);
      const own = norm(x.textContent).slice(0, 200);
      if (own && x.children.length <= 2 && texts.indexOf(own) < 0) texts.push(own);
      collect(x, texts);
      x.setAttribute('data-qa-sec', String(i + 1));
    }
    const h = el.querySelector('h1, h2, h3, h4');
    return {
      top: Math.max(0, Math.round(top)),
      height: Math.round(bottom - top),
      left: Math.max(0, Math.round(left)),
      width: Math.max(1, Math.round(Math.min(right, vw) - Math.max(0, left))),
      heading: norm((h && h.textContent) || el.getAttribute('aria-label') || '').slice(0, 80),
      texts: texts,
      hint: norm((el.id ? '#' + el.id + ' ' : '') + (typeof el.className === 'string' ? el.className : '')).slice(0, 90),
    };
  });
})()`;

/** 창이 아니라 페이지 안의 상자가 스크롤되는 앱 형태 화면(예: 기아 Configurator Build Yours - body는 overflow hidden,
 *  화면 전체를 덮는 래퍼가 안에서 스크롤)은 전체 화면 캡처에 첫 화면만 찍힌다. 그 상자와 조상들의 높이 고정·넘침 숨김을
 *  풀어 문서 전체가 평범하게 스크롤되게 만든다. 이미 문서가 스크롤되는 일반 페이지는 건드리지 않는다. 풀었으면 true. */
const UNLOCK_SOURCE = `(() => {
  if (window.__qaUnlocked) return false;
  if (document.documentElement.scrollHeight > innerHeight + 200) return false;
  let best = null;
  for (const el of document.querySelectorAll('body *')) {
    if (el.scrollHeight <= el.clientHeight + 200) continue;
    if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < innerWidth * 0.9 || r.height < innerHeight * 0.8) continue;
    if (!best || el.scrollHeight > best.scrollHeight) best = el;
  }
  if (!best) return false;
  for (let e = best; e; e = e.parentElement) {
    e.style.setProperty('overflow', 'visible', 'important');
    e.style.setProperty('height', 'auto', 'important');
    e.style.setProperty('max-height', 'none', 'important');
  }
  window.__qaUnlocked = true;
  return true;
})()`;

export async function unlockInnerScroll(page: Page): Promise<boolean> {
  return ((await page.evaluate(UNLOCK_SOURCE).catch(() => false)) as boolean) === true;
}

/** 이 페이지가 안쪽 스크롤을 푼 앱 형태 화면인지 (선택에 따라 화면 전체가 바뀌는 구성 화면일 가능성이 높다) */
export async function isAppLayout(page: Page): Promise<boolean> {
  return ((await page.evaluate('window.__qaUnlocked === true').catch(() => false)) as boolean) === true;
}

const SECTION_CHUNK_PX = 1300;
// 세로로 긴 섹션(차량 카드 목록 등)은 5장(6,500px)까지 본다. 섹션 화면은 그 섹션의 문서 판정에만 실린다.
export const SECTION_MAX_CHUNKS = 5;

export interface SectionMeta { top: number; height: number; left: number; width: number; heading: string; texts: string[]; hint: string }

/** 본문 구획을 찾아 각 구획 요소에 data-qa-sec="번호" 마커를 단다 (섹션 안 조작 탐색이 같은 구획을 다시 찾을 때도 쓴다) */
export async function markSections(page: Page): Promise<SectionMeta[]> {
  if (await unlockInnerScroll(page)) {
    // 풀고 나면 문서 전체가 스크롤되므로, 아래쪽의 지연 로딩 콘텐츠가 그려지도록 끝까지 한 번 내려갔다 온다
    await page.evaluate(`(async () => { for (let y = 0; y < document.documentElement.scrollHeight; y += 700) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); } window.scrollTo(0, 0); })()`).catch(() => {});
    await page.waitForTimeout(400);
  }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  return ((await page.evaluate(SECTION_SOURCE).catch(() => [])) as SectionMeta[]) ?? [];
}

/** 페이지 본문을 섹션 단위로 캡처한다. 구획을 2개 이상 찾지 못하면 빈 배열 (호출부가 기존 방식으로 폴백). */
export async function collectSectionEvidence(page: Page): Promise<PageSection[]> {
  const metas = await markSections(page);
  if (metas.length < 2) return [];
  const full = await fullPageShot(page);
  // 전체 캡처를 페이지 안 캔버스로 잘라 섹션별 이미지를 만든다 (긴 섹션은 SECTION_CHUNK_PX 단위로 최대 SECTION_MAX_CHUNKS장)
  const cuts = (await page.evaluate(
    async ({ b64, rects, chunk, maxChunks }) => {
      const im = new Image();
      im.src = 'data:image/png;base64,' + b64;
      await im.decode();
      const out: { parts: string[]; thumb: string }[] = [];
      for (const r of rects) {
        const parts: string[] = [];
        const bottom = Math.min(im.naturalHeight, r.top + r.height);
        for (let y = r.top, k = 0; y < bottom - 40 && k < maxChunks; y += chunk, k++) {
          const h = Math.min(chunk, bottom - y);
          const c = document.createElement('canvas');
          const sx = Math.min(Math.max(0, r.left), im.naturalWidth - 1);
          const sw = Math.max(1, Math.min(r.width, im.naturalWidth - sx));
          c.width = sw;
          c.height = h;
          c.getContext('2d')!.drawImage(im, sx, y, sw, h, 0, 0, sw, h);
          parts.push(c.toDataURL('image/png').split(',')[1]);
        }
        // 짝짓기용 축소본: 섹션 윗부분(최대 chunk 높이)을 가로 480px로 줄인 JPEG
        const th = Math.min(chunk, Math.max(40, bottom - r.top));
        const tc = document.createElement('canvas');
        const tsx = Math.min(Math.max(0, r.left), im.naturalWidth - 1);
        const tsw = Math.max(1, Math.min(r.width, im.naturalWidth - tsx));
        tc.width = Math.min(480, tsw);
        tc.height = Math.max(1, Math.round((th * tc.width) / tsw));
        tc.getContext('2d')!.drawImage(im, tsx, r.top, tsw, th, 0, 0, tc.width, tc.height);
        out.push({ parts, thumb: tc.toDataURL('image/jpeg', 0.7).split(',')[1] });
      }
      return out;
    },
    { b64: full.toString('base64'), rects: metas.map((m) => ({ top: m.top, height: m.height, left: m.left, width: m.width })), chunk: SECTION_CHUNK_PX, maxChunks: SECTION_MAX_CHUNKS },
  )) as { parts: string[]; thumb: string }[];
  return metas
    .map((m, i) => ({
      no: i + 1,
      heading: m.heading,
      texts: m.texts,
      hint: m.hint,
      height: m.height,
      images: (cuts[i]?.parts ?? []).map((d) => Buffer.from(d, 'base64')),
      thumb: cuts[i]?.thumb ? Buffer.from(cuts[i].thumb, 'base64') : null,
    }))
    .filter((sec) => sec.images.length > 0);
}

export interface SectionMapping {
  /** component: 특정 섹션에 그려진 컴포넌트의 가이드 / general: 페이지 전체에 적용되는 문서 / absent: 이 페이지에 없는 컴포넌트 */
  kind: 'component' | 'general' | 'absent';
  sections: number[];
  reason: string;
}

/** 짝짓기 대상 단위 — 본문은 섹션, 헤더·푸터는 펼친 화면 */
export interface MappingUnit {
  no: number;
  desc: string;
  thumb: Buffer | null;
}

/** 짝짓기를 독립적으로 몇 번 수행해 다수결을 낼지 */
const MAPPING_VOTES = 3;

/**
 * 가이드 문서 ↔ 페이지 섹션 짝짓기 (판정은 하지 않는다).
 *
 * 짝짓기가 틀리면 그 컴포넌트는 엉뚱한 화면으로 판정되거나 "이 페이지에 없음"으로 통째로 빠진다
 * (실측: 텍스트만 보낸 1회 호출은 5번 중 1번 Model List Custom을 Card Rolling 2 섹션과 혼동했다).
 * 그래서 (1) 섹션 축소 이미지를 함께 보내 모양으로 구분하게 하고, (2) 독립 호출 MAPPING_VOTES회의 다수결을
 * 쓰며, (3) 의견이 갈린 문서는 general(전체 화면으로 판정)로 둔다 — 비용이 조금 늘 뿐 누락은 없다.
 * (4) 마지막으로, "없음"으로 분류된 문서가 있는데 어느 문서에도 배정되지 않은 섹션이 남아 있으면
 * 그 문서는 없다고 단정하지 않고 general로 되돌린다.
 */
export async function mapDocsToSections(args: {
  url: string;
  docs: GuideDoc[];
  /** 본문 섹션과 짝지을 때 */
  sections?: PageSection[];
  /** 섹션이 아닌 단위와 짝지을 때 (헤더·푸터의 "펼친 화면") — 번호·설명·축소 이미지 */
  units?: MappingUnit[];
  /** 단위를 부르는 말 (기본 '섹션') 과, 단위 목록이 무엇인지 설명하는 문장 */
  unitWord?: string;
  unitIntro?: string;
  /** 단위 특성에 따른 추가 규칙 문장 */
  extraRules?: string[];
}): Promise<{ mapping: SectionMapping[]; usage: { inputTokens: number; outputTokens: number; calls: number } }> {
  const usage = { inputTokens: 0, outputTokens: 0, calls: 0 };
  const general = (reason: string): SectionMapping => ({ kind: 'general', sections: [], reason });
  const docList = args.docs.map((d, i) => `[문서 ${i + 1}] ${d.title}\n내용 앞부분: ${d.text.replace(/\s+/g, ' ').slice(0, 1000)}`).join('\n\n');
  const W = args.unitWord ?? '섹션';
  const units: MappingUnit[] =
    args.units ??
    (args.sections ?? []).map((sec) => ({
      no: sec.no,
      desc: `높이 ${sec.height}px · 요소 힌트: ${sec.hint || '-'} · 제목: ${sec.heading || '-'}\n  텍스트: ${sec.texts.slice(0, 25).join(' · ')}`,
      thumb: sec.thumb,
    }));
  const unitIntro = args.unitIntro ?? '웹 페이지 본문을 위에서 아래로 나눈 섹션 목록(설명 + 축소 화면)';
  const valid = new Set(units.map((u) => u.no));

  // voteTag: 요청마다 다른 꼬리표 — 게이트웨이가 동일 요청을 캐시해 같은 답을 돌려주면 다수결이 무의미해지므로
  // 호출마다 본문이 달라지게 한다 (판단에는 영향 없는 식별 문구)
  const mapOnce = async (voteTag: string): Promise<(SectionMapping | null)[] | null> => {
    try {
      const client = createAiClient({ timeout: 120000, maxRetries: 2 });
      const sectionBlocks = units.map((u) => ({ no: u.no, thumb: u.thumb, desc: u.desc })).flatMap((sec) => [
        {
          type: 'text' as const,
          text: `[${W} ${sec.no}] ${sec.desc}`,
        },
        ...(sec.thumb ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/jpeg' as const, data: sec.thumb.toString('base64') } }] : []),
      ]);
      const res = await client.messages.create({
        model: modelId(),
        max_tokens: 6000,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text:
                  `OneWeb 프로덕트 가이드 문서들과, ${unitIntro}이 있습니다. 각 가이드 문서가 어느 ${W}에 해당하는지 짝지으세요. 준수 여부 판정은 하지 않습니다.\n` +
                  `페이지: ${args.url}\n\n<가이드 문서>\n${docList}\n</가이드 문서>\n\n아래는 ${W} 목록입니다.`,
              },
              ...sectionBlocks,
              {
                type: 'text',
                text: [
                  `(독립 검토 ${voteTag})`,
                  `진행 순서: 먼저 ${W}마다 "이 ${W}은(는) 어떤 컴포넌트인가"를 화면 모양·구성과 텍스트로 판단하고(sectionRoles), 그 결과로 문서별 배정(map)을 만드세요. 두 결과는 서로 일치해야 합니다.`,
                  '각 문서를 다음 셋 중 하나로 분류하세요:',
                  `- component: 특정 컴포넌트의 가이드이고, 그 컴포넌트가 보이는 ${W}을(를) 찾았다 → sections에 ${W} 번호 (보통 1개, 한 컴포넌트가 여러 ${W}에 걸쳐 있으면 여러 개)`,
                  `- general: 특정 컴포넌트가 아니라 전체에 적용되는 개요·일반 정책·공통 규칙 문서다 → sections는 빈 배열`,
                  `- absent: 특정 컴포넌트의 가이드인데 그 컴포넌트가 어느 ${W}에도 없다 → sections는 빈 배열`,
                  '규칙:',
                  `- 컴포넌트 문서들은 서로 다른 컴포넌트를 다룹니다. 한 ${W}을(를) 두 컴포넌트 문서에 배정하지 마세요 (거기에 실제로 두 컴포넌트가 함께 있을 때만 예외).`,
                  `- 어느 문서에도 배정되지 않은 ${W}이(가) 남았다면, absent로 두려던 문서 중 거기에 해당하는 것이 없는지 다시 확인하세요.`,
                  ...(args.extraRules ?? []).map((r) => `- ${r}`),
                  '- 이름이 비슷한 문서(예: 목록형 컴포넌트의 기본형/커스텀형, 카드 롤링 1/2)는 문서의 구성 요소 설명(탭·배지·카드 구성 등)을 화면과 대조해 구분하세요.',
                  `- 버튼을 눌러야 열리는 컴포넌트(필터 패널·팝업·드롭다운·툴팁 등)의 문서는, 그것을 여는 버튼이 있는 ${W}에 component로 배정하세요. 눌러서 열린 화면은 그 ${W}의 문서 판정에만 전달되기 때문입니다. 여는 버튼이 어디에도 없을 때만 absent입니다.`,
                  `- 해당 ${W}이(가) 있는지 확신이 없으면 absent가 아니라 general로 두세요 (general은 전체 화면으로 판정하므로 안전합니다).`,
                  `코드펜스 없이 순수 JSON만 출력: {"sectionRoles":[{"section":1,"doc":2,"why":"짧게"}],"map":[{"doc":1,"kind":"component|general|absent","sections":[2],"reason":"근거 한 문장"}]}  (section·sections 값은 ${W} 번호, sectionRoles의 doc은 해당 문서가 없으면 null)`,
                ].join('\n'),
              },
            ],
          },
        ],
      });
      const u = res.usage as { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null } | undefined;
      usage.inputTokens += (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
      usage.outputTokens += u?.output_tokens ?? 0;
      usage.calls++;
      const t = res.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
      const m = t.match(/\{[\s\S]*\}/);
      if (!m) return null;
      const parsed = JSON.parse(m[0]) as { map?: { doc?: number; kind?: string; sections?: unknown; reason?: string }[] };
      const out: (SectionMapping | null)[] = args.docs.map(() => null);
      for (const e of parsed.map ?? []) {
        const i = Number(e.doc) - 1;
        if (!Number.isInteger(i) || i < 0 || i >= args.docs.length) continue;
        const secs = (Array.isArray(e.sections) ? e.sections : []).map(Number).filter((n) => valid.has(n));
        const reason = String(e.reason ?? '').slice(0, 200);
        if (e.kind === 'component' && secs.length > 0) out[i] = { kind: 'component', sections: [...new Set(secs)].sort((a, b) => a - b), reason };
        else if (e.kind === 'absent') out[i] = { kind: 'absent', sections: [], reason };
        else if (e.kind === 'general') out[i] = { kind: 'general', sections: [], reason: reason || '페이지 전체에 적용' };
      }
      return out;
    } catch {
      return null;
    }
  };

  const votes = (await Promise.all(Array.from({ length: MAPPING_VOTES }, (_, k) => mapOnce(`${k + 1}/${MAPPING_VOTES} · ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`)))).filter((v): v is (SectionMapping | null)[] => v !== null);
  if (votes.length === 0) return { mapping: args.docs.map(() => general('짝짓기 실패 - 전체 화면으로 판정')), usage };
  const need = Math.floor(votes.length / 2) + 1;
  const mapping: SectionMapping[] = args.docs.map((_, i) => {
    const tally = new Map<string, { n: number; m: SectionMapping }>();
    for (const v of votes) {
      const m = v[i];
      if (!m) continue;
      const key = `${m.kind}:${m.sections.join(',')}`;
      const cur = tally.get(key);
      if (cur) cur.n++;
      else tally.set(key, { n: 1, m });
    }
    const best = [...tally.values()].sort((a, b) => b.n - a.n)[0];
    if (best && best.n >= need) return votes.length > 1 ? { ...best.m, reason: `${best.m.reason} (짝짓기 ${votes.length}회 중 ${best.n}회 일치)` } : best.m;
    return general(`짝짓기 의견이 갈려 전체 화면으로 판정 (${[...tally.keys()].join(' / ') || '응답 없음'})`);
  });
  // 배정되지 않은 섹션이 남아 있는데 "없음"으로 분류된 문서가 있으면, 없다고 단정하지 않는다
  const assigned = new Set(mapping.flatMap((m) => (m.kind === 'component' ? m.sections : [])));
  const unassigned = units.filter((u) => !assigned.has(u.no)).map((u) => u.no);
  if (unassigned.length > 0) {
    mapping.forEach((m, i) => {
      if (m.kind === 'absent') mapping[i] = general(`배정되지 않은 ${W}(${unassigned.join(', ')})이 남아 있어 "없음"으로 단정하지 않고 전체 화면으로 판정 - 원래 사유: ${m.reason}`.slice(0, 300));
    });
  }
  return { mapping, usage };
}

/** 문서 판정에 보낼 화면 증거. ids는 각 화면이 전체 저장 목록에서 몇 번째인지 (판정의 화면 번호를 저장된 스크린샷에 연결) */
export interface GuideEvidence {
  slices: Buffer[];
  topText: string[];
  labels?: string[];
  ids?: number[];
  /** 화면 구성 설명 (없으면 범위별 기본 문구) */
  intro?: string;
}

interface JudgeOut {
  checks: { id: string; check: string; verdict: string; evidence: string; quote?: string; source?: string; screen?: number; screens?: unknown }[];
  notVerifiable: { id: string; reason: string }[];
}

/* ---------- Level(수정 권한 등급) ----------
   OneWeb 프로덕트 가이드는 요소(Element)마다 Level을 표기한다. Level에 따라 "가이드와 다름"의 의미가 달라진다:
   ◇ Common Area - 글로벌 템플릿 고정, RHQ·마켓이 수정 불가 → 다르면 위반
   ○ Mandatory Development - HQ 개발 필요(RGD 요청) → 다르면 위반
   ◐ Approval Needed - Admin 설정 가능하나 HQ 승인 필요 → 다르면 확인 필요 (HQ 승인 여부는 화면으로 알 수 없다)
   ● Adjustable via Admin - 마켓·RHQ가 Admin에서 자유 설정 → 달라도 위반이 아니다 (권장과 다름으로만 표시) */
export type GuideLevel = 'common' | 'mandatory' | 'approval' | 'admin';
const LEVEL_BY_SYMBOL: Record<string, GuideLevel> = { '◇': 'common', '○': 'mandatory', '◐': 'approval', '●': 'admin' };
export const GUIDE_LEVEL_LABEL: Record<GuideLevel, string> = {
  common: '◇ Common Area',
  mandatory: '○ Mandatory Development',
  approval: '◐ Approval Needed',
  admin: '● Adjustable via Admin',
};

/** 인용 대조용 정규화 — 공백·문장부호·대소문자 차이를 무시한다 ("auto - play" vs "auto-play" 등) */
const normQuote = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * 인용문이 가이드 원문에 실제로 있는지 확인하고, 있으면 그 요소의 Level을 문서에서 직접 읽는다.
 * 가이드 표는 [No | Element | Policy 본문 | Level] 순이라, 인용 위치 뒤에 처음 나오는 Level 기호가 그 요소의 Level이다.
 * (Level을 모델의 답이 아니라 문서에서 결정적으로 읽어 판정 기준이 흔들리지 않게 한다)
 * @returns found=false면 문서에 없는 인용 — 모델이 지어낸 조항이므로 버린다
 */
function locateQuote(docText: string, quote: string): { found: boolean; level: GuideLevel | null } {
  const q = normQuote(quote);
  if (q.length < 12) return { found: false, level: null };
  // 원문 위치를 알아야 하므로, 정규화 문자열의 각 문자가 원문 몇 번째였는지 함께 만든다
  const map: number[] = [];
  let norm = '';
  for (let i = 0; i < docText.length; i++) {
    const c = docText[i].toLowerCase();
    if (/[\p{L}\p{N}]/u.test(c)) {
      norm += c;
      map.push(i);
    }
  }
  const at = norm.indexOf(q);
  if (at < 0) return { found: false, level: null };
  const end = map[at + q.length - 1] ?? docText.length;
  const m = docText.slice(end, end + 4000).match(/[◇○◐●]/);
  return { found: true, level: m ? LEVEL_BY_SYMBOL[m[0]] : null };
}

/** 판정 범위 — page: 페이지 본문 전체(정적 화면) / header·footer: 해당 공통 영역의 요소를 하나씩 펼친 화면 (영역별 Run당 1회) */
export type GuideScope = 'page' | 'header' | 'footer';

export interface GuideJudgeOutcome {
  results: GuideCheckResult[];
  /** 모델이 "화면만으로 검증 불가"로 분류한 조항 — 판정은 아니지만 검사 범위를 투명하게 보여주기 위해 보존 */
  notVerifiable: { id: string; reason: string; guideTitle?: string; guideLabel?: string }[];
  /** H-Chat 실측 사용량 (문서별 호출 합계) */
  usage: { inputTokens: number; outputTokens: number; calls: number };
  /** 판정에 실패한 가이드 문서 제목 (모델 거절·응답 파싱 불가·호출 오류) — 나머지 문서 결과는 유지된다 */
  failedDocs: string[];
  /** 원문 인용이 문서에 없어 폐기한 판정 수 (모델이 지어낸 조항) */
  droppedUnquoted: number;
}

/** 검사 범위 요약 finding — 판정된 조항 수와 "화면검증불가" 조항 목록을 결과 화면에 노출하기 위한 기록.
 *  (chrome.links / overlay.explored 와 같은 요약형 PASS — 판정 집계를 흔들지 않는다) */
export function guideCoverageFinding(outcome: GuideJudgeOutcome, scope: GuideScope, url: string) {
  return {
    checkId: scope === 'page' ? 'guide.coverage' : `guide.${scope}.coverage`,
    verdict: 'PASS' as const,
    detail: {
      scope,
      url,
      judged: outcome.results.length,
      guideCalls: outcome.usage.calls,
      droppedUnquoted: outcome.droppedUnquoted,
      notVerifiable: outcome.notVerifiable,
      note: '검사 범위 요약 - notVerifiable은 화면만으로 검증할 수 없어 판정하지 않은 조항입니다',
    },
  };
}

/** 한 번에 병렬로 보내는 문서별 판정 호출 수 */
const JUDGE_CONCURRENCY = 3;

/**
 * 가이드 문서 1건당 AI 호출 1회로 판정한다 (문서별 판정).
 * 여러 문서를 한 번에 넣고 "최대 15개"로 자르면 모델이 실행마다 다른 조항을 골라 검사 범위가
 * 흔들린다 (같은 페이지 8회 판정에서 조항 ID가 73종). 문서 단위로 나눠 "이 문서의 조항 전부"를
 * 문서 순서대로 판정시키면 매 실행 같은 조항 집합이 검사된다. 화면 증거는 모든 호출이 공유한다.
 * 모든 문서가 실패하면 null.
 */
export async function judgeGuideByDocument(args: {
  url: string;
  docs: GuideDoc[];
  /** 모든 문서에 같은 화면을 보낼 때 */
  evidence?: GuideEvidence;
  /** 문서마다 다른 화면을 보낼 때 (섹션 짝짓기). null을 반환한 문서는 판정하지 않는다 (이 페이지에 없는 컴포넌트) */
  evidenceFor?: (doc: GuideDoc, index: number) => GuideEvidence | null;
  scope?: GuideScope;
  log?: (m: string) => void;
  /** 문서 1건의 판정이 끝날 때마다 호출 — 진행 로그 표시용 */
  onDoc?: (done: number, total: number, title: string) => void;
}): Promise<GuideJudgeOutcome | null> {
  const merged: GuideJudgeOutcome = { results: [], notVerifiable: [], usage: { inputTokens: 0, outputTokens: 0, calls: 0 }, failedDocs: [], droppedUnquoted: 0 };
  const perDoc: (GuideJudgeOutcome | null)[] = new Array(args.docs.length).fill(null);
  let next = 0;
  let finished = 0;
  const skipped = new Set<number>();
  await Promise.all(
    Array.from({ length: Math.min(JUDGE_CONCURRENCY, args.docs.length) }, async () => {
      while (next < args.docs.length) {
        const i = next++;
        const ev = args.evidenceFor ? args.evidenceFor(args.docs[i], i) : args.evidence ?? null;
        if (!ev) {
          skipped.add(i);
          args.onDoc?.(++finished, args.docs.length, args.docs[i].title);
          continue;
        }
        try {
          const o = await judgeOneDocument({ url: args.url, doc: args.docs[i], evidence: ev, scope: args.scope });
          // 문서별 화면 번호 → 전체 저장 목록의 번호로 환산
          if (o && ev.ids) {
            const g = (n: number) => (ev.ids![n - 1] ?? n - 1) + 1;
            for (const r of o.results) {
              if (r.sliceIndex) r.sliceIndex = g(r.sliceIndex);
              r.citedSlices = r.citedSlices?.map(g);
              r.evidenceSlices = r.evidenceSlices?.map(g);
            }
          }
          perDoc[i] = o;
        } catch (err) {
          args.log?.(`가이드 '${args.docs[i].title}' 판정 호출 실패: ${(err as Error).message.slice(0, 120)}`);
          perDoc[i] = null;
        }
        args.onDoc?.(++finished, args.docs.length, args.docs[i].title);
      }
    }),
  );
  // 문서 순서대로 합쳐 결과 순서를 실행 간 동일하게 유지
  perDoc.forEach((o, i) => {
    if (skipped.has(i)) return;
    if (!o) {
      merged.failedDocs.push(args.docs[i].title);
      return;
    }
    merged.results.push(...o.results);
    merged.notVerifiable.push(...o.notVerifiable);
    merged.usage.inputTokens += o.usage.inputTokens;
    merged.usage.outputTokens += o.usage.outputTokens;
    merged.usage.calls += o.usage.calls;
    merged.droppedUnquoted += o.droppedUnquoted;
  });
  return merged.usage.calls > 0 || skipped.size > 0 ? merged : null;
}

/** checkId에 넣을 문서 구분자 — 문서마다 조항 번호가 1부터 다시 시작해도 ID가 겹치지 않게 한다 */
function docSlug(title: string): string {
  return title.replace(/[^\w가-힣]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'doc';
}

/** 가이드 문서 1건 + 증거 → 그 문서의 조항별 판정. 모델 거절·파싱 불가 시 null. */
async function judgeOneDocument(args0: {
  url: string;
  doc: GuideDoc;
  evidence: GuideEvidence;
  scope?: GuideScope;
}): Promise<GuideJudgeOutcome | null> {
  const args = { ...args0, docs: [args0.doc] };
  return judgeDocs(args);
}

async function judgeDocs(args: {
  url: string;
  docs: GuideDoc[];
  evidence: GuideEvidence;
  scope?: GuideScope;
}): Promise<GuideJudgeOutcome | null> {
  const { url, docs, evidence } = args;
  const scope: GuideScope = args.scope ?? 'page';
  const guideText = docs.map((d, i) => `### [문서${i + 1}] ${d.title}\n${d.text}`).join('\n\n---\n\n');
  // 문서 1건의 최악 대기 = timeout × (1 + maxRetries). 재시도를 2회로 두면 H-Chat이 응답하지 않을 때 문서당 9분,
  // 3개씩 병렬이라 문서 9건에 27분이 걸려 페이지 검사 전체가 워치독에 걸린다 (2026-11-16 실측) — 1회로 줄여 문서당 최대 6분.
  // 실패한 문서는 failedDocs로 남고 나머지 판정은 유지된다.
  const client = createAiClient({ timeout: 180000, maxRetries: 1 });
  // 이미지 블록 사이에 화면 번호 라벨을 끼워, 판정이 어느 화면에서 나왔는지 특정할 수 있게 한다
  const screenBlocks = evidence.slices.flatMap((b, i) => [
    {
      type: 'text' as const,
      text: `[화면 ${i + 1}/${evidence.slices.length}${evidence.labels?.[i] ? ` - ${evidence.labels[i]}` : ''}]`,
    },
    img(b),
  ]);
  const intro =
    scope === 'header'
      ? `검사 대상 사이트(${url})의 헤더 영역 화면입니다. 화면 1은 메뉴가 닫힌 기본 상태이고, 이후 화면은 GNB·Utility 메뉴를 하나씩 호버/클릭해 펼친 상태입니다 (라벨의 메뉴명 참조).`
      : scope === 'footer'
        ? `검사 대상 사이트(${url})의 푸터 영역 화면입니다. 화면 1은 페이지 맨 아래(푸터와 그 바로 위 영역)의 기본 상태이고, 이후 화면은 푸터의 버튼·펼침 요소를 하나씩 호버/클릭해 연 상태입니다 (라벨 참조).`
        : evidence.intro ?? `검사 대상 페이지(${url})의 상단 화면(위→아래 순서, 번호 라벨 참조)과 상단 영역 텍스트 목록입니다.`;
  const textBlock =
    scope === 'page'
      ? `<화면 텍스트>\n${evidence.topText.join('\n')}\n</화면 텍스트>`
      : `<펼친 요소별 항목 텍스트>\n${evidence.topText.join('\n')}\n</펼친 요소별 항목 텍스트>`;
  const scopeRule =
    scope === 'header'
      ? [
          '가이드 조항 중 "헤더·GNB 메뉴·Utility 메뉴(펼친 상태 포함)"에 관한 조항만 하나씩 판정하세요.',
          '헤더와 무관한 조항(본문 컴포넌트·푸터 등)은 다른 검사가 담당하므로 checks와 notVerifiable 어디에도 넣지 마세요.',
          '헤더 관련 조항인데 이 화면들로도 알 수 없는 것(Admin 설정값·모바일 전용 동작 등)만 notVerifiable에 넣으세요.',
        ]
      : scope === 'footer'
        ? [
            '가이드 조항 중 "푸터 및 푸터 바로 위 영역(Breadcrumb·Disclaimer·WLTP·Social Media 등, 펼친 상태 포함)"에 관한 조항만 하나씩 판정하세요.',
            '푸터와 무관한 조항(헤더·GNB·본문 컴포넌트 등)은 다른 검사가 담당하므로 checks와 notVerifiable 어디에도 넣지 마세요.',
            '푸터 관련 조항인데 이 화면들로도 알 수 없는 것(Admin 설정값·이 페이지에 노출되지 않는 요소·모바일 전용 동작 등)만 notVerifiable에 넣으세요.',
          ]
        : [
            '가이드 조항 중 "화면 스크린샷과 텍스트만으로 검증 가능한 것"만 하나씩 판정하세요.',
            'Admin 설정값·CMS 내부·동영상 재생 동작처럼 정적 화면으로 알 수 없는 조항은 판정하지 말고 notVerifiable에 넣으세요.',
          ];
  const res = await client.messages.create({
    model: modelId(),
    // 이 모델은 내부 추론이 출력 예산을 함께 소모한다 — 작게 주면 응답이 통째로 잘린다(PoC에서 확인)
    max_tokens: 16000,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: `당신은 OneWeb 표준 프로덕트 가이드 감사관입니다. 아래는 적용 가이드 전문입니다 (문서 ${docs.length}건).\n\n<가이드>\n${guideText}\n</가이드>` },
          { type: 'text', text: intro },
          ...screenBlocks,
          { type: 'text', text: textBlock },
          {
            type: 'text',
            text: [
              ...scopeRule,
              '확신이 없으면 "판단불가"로 분류하고 추측하지 마세요.',
              '각 판정에는 근거가 된 가이드 문서 제목(source - 위 문서 제목 그대로)과 판정 근거가 보이는 화면 번호를 반드시 넣으세요: screen에는 가장 대표적인 화면 1개, screens에는 그 판정의 근거가 보이는 화면 번호 전부(예: 모든 슬라이드를 보고 내린 판정이면 그 슬라이드 화면들 전부).',
              '해당하는 조항은 개수 제한 없이 문서에 나온 순서대로 빠짐없이 판정하세요 (일부만 골라내지 마세요).',
              '판정 대상은 "지켜야 할 정책(Policy)·기준"을 서술한 문장뿐입니다. 다음은 판정하지 마세요 (checks·notVerifiable 어디에도 넣지 않음):',
              '  · 제품·컴포넌트의 역할이나 특징을 소개하는 글',
              '  · Product/Page/Component/Element 구조표, 요소 이름 목록, 용어 정의',
              '  · Level 범례 설명, Admin 메뉴 경로 안내(Can be set in …)',
              '가이드의 요소별 Level(◇ Common Area / ○ Mandatory Development / ◐ Approval Needed / ● Adjustable via Admin)은 수정 권한 등급입니다. Level과 무관하게, 화면이 정책 문장과 같은지 다른지만 있는 그대로 판정하세요 (Level에 따른 해석은 시스템이 합니다).',
              '각 판정에는 quote를 반드시 넣으세요: 근거가 된 가이드 원문 문장을 번역·요약·수정 없이 문서에 적힌 그대로 한 문장 복사합니다. 원문에 없는 문장을 지어내면 그 판정은 폐기됩니다.',
              'id는 그 문장이 속한 요소의 No 값(예: 1-2)을 문서에 적힌 그대로 쓰세요. No가 없는 표·문단이면 섹션 제목과 항목 번호를 쓰세요(예: General Policy 1). 번호를 임의로 만들지 마세요.',
              '간결하게: check는 한 줄, evidence·reason은 각 한 문장 이내.',
              'check·evidence·reason 문장에는 긴 줄표(U+2014) 기호를 쓰지 마세요. 쉼표나 마침표로 끊어 쓰세요.',
              '코드펜스 없이 순수 JSON만 출력:',
              '{"checks":[{"id":"요소 No(예: 1-2)","quote":"가이드 원문 문장 그대로","check":"검사 내용 한 줄(한국어)","verdict":"준수|위반|판단불가","evidence":"화면 근거 한 문장","source":"근거 가이드 문서 제목","screen":1,"screens":[1,3]}],"notVerifiable":[{"id":"요소 No","reason":"짧은 사유"}]}',
            ].join('\n'),
          },
        ],
      },
    ],
  });
  if (res.stop_reason === 'refusal') return null;
  const t = res.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let parsed: JudgeOut;
  try {
    parsed = JSON.parse(m[0]) as JudgeOut;
  } catch {
    return null;
  }
  const toVerdict = (v: string): GuideCheckResult['verdict'] =>
    v === '위반' ? 'FAIL' : v === '준수' ? 'PASS' : 'NEEDS_REVIEW';
  // 모델이 답한 근거 문서 제목 → 실제 문서 매칭 (제목 부분일치 허용, 못 찾으면 첫 문서)
  const docOf = (title?: string): GuideDoc => {
    if (title) {
      const tnorm = title.trim().toLowerCase();
      const hit = docs.find((d) => d.title.toLowerCase() === tnorm) ?? docs.find((d) => d.title.toLowerCase().includes(tnorm) || tnorm.includes(d.title.toLowerCase()));
      if (hit) return hit;
    }
    return docs[0];
  };
  const prefix = `${scope === 'page' ? 'guide.' : `guide.${scope}.`}${docSlug(docs[0]?.title ?? '')}.`;
  // ① 원문 인용 검증: 인용이 문서에 실제로 없는 판정은 모델이 지어낸 조항이므로 버린다.
  // ② Level은 문서에서 직접 읽는다. ● Adjustable via Admin 요소는 정책과 달라도 위반이 아니다.
  const docText = docs.map((d) => d.text).join('\n');
  let droppedUnquoted = 0;
  // 한 요소(No) 아래 정책 문장이 여러 개면 같은 id로 여러 건이 나온다. checkId는 직전 실행 대비 비교의
  // 키라 겹치면 안 되므로 같은 id의 2번째부터 순번을 붙인다. 표시용 번호(clause)는 그대로 둔다.
  const idSeen = new Map<string, number>();
  const results: GuideCheckResult[] = [];
  for (const c of Array.isArray(parsed.checks) ? parsed.checks : []) {
    const quote = String(c.quote ?? '').trim();
    const located = locateQuote(docText, quote);
    if (!located.found) {
      droppedUnquoted++;
      continue;
    }
    const doc = docOf(c.source);
    const slice = Number(c.screen);
    const sliceIndex = Number.isInteger(slice) && slice >= 1 && slice <= evidence.slices.length ? slice : undefined;
    const citedSlices = [...new Set((Array.isArray(c.screens) ? c.screens : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= evidence.slices.length))];
    const raw = String(c.verdict ?? '판단불가');
    // ● 요소는 마켓이 자유롭게 설정할 수 있으므로 "다름"을 위반으로 올리지 않는다 (정상으로 집계 + 표시만)
    const adminDeviation = raw === '위반' && located.level === 'admin';
    // ◐ 요소는 HQ 승인을 받으면 다르게 설정할 수 있다 — 승인 여부를 알 수 없으므로 위반이 아닌 '확인 필요'로 둔다
    const approvalDeviation = raw === '위반' && located.level === 'approval';
    const base = String(c.id ?? '').replace(/[^\w가-힣.-]/g, '-').slice(0, 40) || 'item';
    const n = (idSeen.get(base) ?? 0) + 1;
    idSeen.set(base, n);
    results.push({
      checkId: `${prefix}${base}${n > 1 ? `_${n}` : ''}`,
      verdict: adminDeviation ? 'PASS' : approvalDeviation ? 'NEEDS_REVIEW' : toVerdict(raw),
      sliceIndex,
      citedSlices,
      evidenceSlices: evidence.slices.map((_, k) => k + 1),
      detail: {
        clause: String(c.id ?? '').slice(0, 40),
        check: c.check,
        evidence: c.evidence,
        quote: quote.slice(0, 400),
        ...(located.level ? { level: located.level, levelLabel: GUIDE_LEVEL_LABEL[located.level] } : {}),
        ...(approvalDeviation ? { approvalDeviation: true, note: '가이드와 다릅니다. ◐ Approval Needed 요소라 HQ 승인을 받았다면 문제없습니다 - 승인 여부를 확인하세요' } : {}),
        ...(adminDeviation ? { adminDeviation: true, note: '가이드 권장과 다르지만 ● Adjustable via Admin 요소라 위반이 아닙니다 (마켓 자유 설정)' } : {}),
        guideLabel: doc?.guideLabel,
        guideTitle: doc?.title,
        guideUrl: doc?.url,
        guideSource: doc?.source,
        url,
        ...(scope !== 'page' ? { scope: scope === 'header' ? 'header-menu' : 'footer' } : {}),
        ...(sliceIndex && evidence.labels?.[sliceIndex - 1] ? { screenLabel: evidence.labels[sliceIndex - 1] } : {}),
      },
    });
  }
  const notVerifiable = (Array.isArray(parsed.notVerifiable) ? parsed.notVerifiable : [])
    .filter((n) => n && (n.id || n.reason))
    .slice(0, 60)
    .map((n) => ({ id: String(n.id ?? '').slice(0, 40), reason: String(n.reason ?? '').slice(0, 200), guideTitle: docs[0]?.title, guideLabel: docs[0]?.guideLabel }));
  // 입력 토큰은 캐시 생성·캐시 조회분까지 합산한다 (게이트웨이가 캐시를 쓰면 input_tokens만으로는 한 자릿수로 찍힌다)
  const u = res.usage as { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null } | undefined;
  return {
    results,
    notVerifiable,
    usage: {
      inputTokens: (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0),
      outputTokens: u?.output_tokens ?? 0,
      calls: 1,
    },
    failedDocs: [],
    droppedUnquoted,
  };
}
