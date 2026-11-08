/** 일회성 검사 (QA 서비스 로직과 완전 분리):
 *  150개 사이트 각각에서 "서비스 관련 페이지" 대표 2~3개를 찾아, 페이지 전체(헤더뿐 아니라
 *  배너·본문·이미지 포함)에 과거 Kia 로고가 사용되는지 비전 AI로 판별한다.
 *  과거 로고가 발견된 페이지만 URL·스크린샷·근거를 엑셀로 정리한다.
 *  사전: render-logo-refs.mts로 앵커 렌더 필요. 사용: npx tsx scripts/kia-service-oldlogo.mts */
import dotenv from 'dotenv';
dotenv.config({ path: '.env' });
import { chromium } from 'playwright';
import fs from 'node:fs';
import ExcelJS from 'exceljs';
import { QA_USER_AGENT } from '../apps/worker/src/ua.js';
import { SOFT_404_TITLE } from '../apps/worker/src/chrome-check.js';
import { loadRobots, loadSitemapUrls } from '../apps/worker/src/robots.js';
const { default: Anthropic } = await import('@anthropic-ai/sdk');

const MAX_SVC_PAGES = 8;  // 사이트당 검사할 서비스 페이지 상한

const TMP = 'C:/Users/innocean/.claude/jobs/0cde59fd/tmp';
const OUT = process.env.OUT_DIR ?? `${TMP}/kia-service`;   // OUT_DIR로 출력 격리 가능(중복 인스턴스 충돌 회피)
const SHOT = `${OUT}/screenshots`;
const REF = `${TMP}/kia-audit/logo-refs`;
fs.mkdirSync(SHOT, { recursive: true });
const LIST_FILE = fs.existsSync(`${TMP}/url-list-full.json`) ? `${TMP}/url-list-full.json` : `${TMP}/url-list.json`;  // 정본 150개 우선
let urls = JSON.parse(fs.readFileSync(LIST_FILE, 'utf-8')) as { no: number; country: string; lang: string; urlType: string; url: string }[];
console.log(`URL 목록: ${LIST_FILE.split('/').pop()} (${urls.length}개)`);
// 스모크 테스트: SMOKE="australia,italy" 처럼 국가명 일부로 필터 (전체 실행 시 미설정)
if (process.env.SMOKE) { const keys = process.env.SMOKE.toLowerCase().split(',').map((s) => s.trim()).filter(Boolean); urls = urls.filter((u) => keys.some((k) => u.country.toLowerCase().includes(k) || u.url.toLowerCase().includes(k))); console.log(`[SMOKE] ${urls.length}개 사이트: ${urls.map((u) => u.country).join(', ')}`); }

// ---- 서비스 페이지 발견 신호 (다국어) ----
const SVC_PATH = /(service|servizio|servicio|servico|serviço|wartung|entretien|assistenz|after[-_]?sales|maintenance|manutenzione|mantenimiento|servis|정비|서비스|обслуж|сервис|bak[ıi]m|صيانة|warrant|roadside|owner|ownership|genuine|\/parts|repair|workshop|garantie|garanzia|garantia|гаранти)/i;
const SVC_TEXT = /(service|assistenza|servizio|servicio|servicios|serviço|wartung|entretien|after\s?sales|kundendienst|manutenzione|servis|정비|서비스|обслуж|сервис)/i;

// ---- 쿠키 수락 (audit 스크립트와 동일) ----
const CMP = ['#onetrust-accept-btn-handler', '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', '#CybotCookiebotDialogBodyButtonAccept', 'button[data-testid="uc-accept-all-button"]', '#didomi-notice-agree-button', '.cc-nb-okagree', '.cc-allow', 'button[aria-label*="accept" i]', 'button[id*="accept-all" i]', 'button[class*="accept-all" i]'];
const ACC = ['accept', 'allow', 'agree', 'got it', 'zustimm', 'akzeptier', 'einverstanden', 'accepter', 'accepteren', 'accetta', 'aceptar', 'godta', 'aksepter', 'acceptera', 'godkänn', 'godkjenn', 'прин', 'соглас', '同意', '接受', '모두 허용', '허용', '동의', '수락', 'aceitar', 'concordo', 'kabul', 'أوافق', 'قبول'];
const REJ = ['reject', 'decline', 'deny', 'refuse', 'weiger', 'ablehnen', 'refuser', 'rechazar', 'rifiuta', 'avvis', 'настро', 'setting', 'einstell', 'manage', 'preference', 'gestion', 'customi', 'more', '거부', '설정', '관리'];
async function acceptCookies(page: import('playwright').Page) {
  for (let i = 0; i < 3; i++) {
    const ok = await page.evaluate(({ sels, acc, rej }) => {
      for (const s of sels) { const el = document.querySelector(s) as HTMLElement | null; if (el) { const r = el.getBoundingClientRect(); if (r.width && r.height) { el.click(); return true; } } }
      for (const el of Array.from(document.querySelectorAll('button, a[role="button"], [role="button"], input[type="button"], input[type="submit"]'))) {
        const t = ((el as HTMLElement).innerText || el.getAttribute('aria-label') || (el as HTMLInputElement).value || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (!t || t.length > 40 || rej.some((k) => t.includes(k)) || !acc.some((k) => t.includes(k))) continue;
        const r = (el as HTMLElement).getBoundingClientRect(); if (!r.width || !r.height) continue;
        (el as HTMLElement).click(); return true;
      }
      return false;
    }, { sels: CMP, acc: ACC, rej: REJ }).catch(() => false);
    if (!ok) break;
    await page.waitForTimeout(1000);
  }
}

// 타임아웃 헬퍼: Playwright의 page.evaluate는 기본 타임아웃이 없어 페이지 JS가 멈추면 영원히 대기한다.
// 모든 hang 위험 await를 이걸로 감싸 상한을 강제한다(초과 시 fb 반환).
function withTimeout<T>(p: Promise<T>, ms: number, fb: T): Promise<T> {
  return Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fb), ms))]);
}

// ---- 페이지 로드 안정화 (끝까지 스크롤로 지연 이미지 로드) ----
async function settle(page: import('playwright').Page) {
  await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});   // 광고·트래커로 idle 안 되는 페이지 많아 짧게
  await withTimeout(acceptCookies(page).catch(() => {}), 12000, undefined);
  await withTimeout(page.evaluate(async () => { const h = document.body.scrollHeight; for (let y = 0; y < h; y += 1000) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 180)); } window.scrollTo(0, 0); }).catch(() => {}), 12000, undefined);
  await page.waitForTimeout(1000);
}

// ---- 비전: 페이지 전체(조각)에 과거 로고 있는지 ----
const img = (data: Buffer) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: data.toString('base64') } });
const oldRefFiles = fs.readdirSync(REF).filter((n) => n.startsWith('old-'));
const anchors: Array<{ type: 'text'; text: string } | ReturnType<typeof img>> = [
  { type: 'text', text: '[현재 Kia 로고 — 연결된 리드미컬 워드마크]:' }, img(fs.readFileSync(`${REF}/current.png`)),
  { type: 'text', text: `[과거 Kia 로고 ${oldRefFiles.length}종 — 타원 안 KIA 등 아래 중 무엇이든]:` },
  ...oldRefFiles.map((n) => img(fs.readFileSync(`${REF}/${n}`))),
];
const client = new Anthropic({ timeout: 90000, maxRetries: 2 });   // 비전 호출 hang 방지(90s 타임아웃)
const model = process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-5';
async function hasOldLogo(sliceBufs: Buffer[]): Promise<{ old: boolean; detail: string } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await client.messages.create({
        model, max_tokens: 300,
        messages: [{ role: 'user', content: [
          ...anchors,
          { type: 'text', text: '다음은 검사할 Kia 서비스 페이지 전체 화면입니다(여러 조각). 헤더뿐 아니라 배너·본문·콘텐츠 이미지 등 페이지 어디에든 과거 Kia 로고(타원 안 KIA 등)가 하나라도 사용되고 있는지 확인하세요:' },
          ...sliceBufs.map((b) => img(b)),
          { type: 'text', text: '순수 JSON만: {"hasOldLogo": true|false, "detail":"과거 로고가 페이지 어디에 있는지, 또는 없다는 근거 한 문장"}' },
        ] }],
      });
      if (res.stop_reason === 'refusal') return { old: false, detail: '모델 거절' };
      const t = res.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
      const m = t.match(/\{[\s\S]*\}/);
      if (m) { const j = JSON.parse(m[0]); return { old: Boolean(j.hasOldLogo), detail: String(j.detail ?? '').slice(0, 200) }; }
    } catch (err) { if (attempt === 1) { console.log('  비전 실패:', (err as Error).message.slice(0, 80)); return null; } }
  }
  return null;
}

let browser = await chromium.launch({ headless: true });
const findings: Record<string, unknown>[] = [];   // 과거 로고 발견 페이지
const siteLog: Record<string, unknown>[] = [];     // 사이트별 처리 로그(차단 등 표기)

// ---- 재개(resume): 기존 결과가 있으면 이어서, 완료한 사이트는 건너뜀 ----
// findings.json(현재) + findings.hwm.json(최대진행분 백업) 중 더 많이 처리한 쪽을 채택 →
// 어떤 이유로 findings.json이 손상/축소돼도 진행분이 날아가지 않음.
const FIND_FILE = `${OUT}/findings.json`;
const HWM_FILE = `${OUT}/findings.hwm.json`;
type Snap = { findings: Record<string, unknown>[]; siteLog: Record<string, unknown>[] };
const readSnap = (p: string): Snap | null => { try { const s = JSON.parse(fs.readFileSync(p, 'utf-8')) as Snap; return Array.isArray(s.siteLog) ? s : null; } catch { return null; } };
const doneNos = new Set<number>();
if (!process.env.SMOKE && !process.env.FRESH) {
  const a = readSnap(FIND_FILE), b = readSnap(HWM_FILE);
  const best = (a && b) ? (a.siteLog.length >= b.siteLog.length ? a : b) : (a ?? b);   // 더 많이 처리한 스냅 채택
  if (best) {
    for (const r of best.siteLog) { siteLog.push(r); doneNos.add(Number(r.no)); }
    if (Array.isArray(best.findings)) findings.push(...best.findings);
    if (doneNos.size) console.log(`[RESUME] 기존 완료 ${doneNos.size}개 건너뜀(findings=${a?.siteLog.length ?? 0}, hwm=${b?.siteLog.length ?? 0})`);
  }
}
// 원자적 쓰기: temp에 쓴 뒤 rename. 쓰는 중 프로세스가 죽어도 기존 파일이 손상되지 않는다.
// (이게 없으면 크래시 시 JSON이 깨져 resume이 실패하고, 작은 값으로 백업까지 덮어써 진행분이 날아감)
const writeAtomic = (p: string, data: string) => { const t = `${p}.tmp`; fs.writeFileSync(t, data); fs.renameSync(t, p); };
const diskLen = (p: string): number => { try { return (JSON.parse(fs.readFileSync(p, 'utf-8')) as Snap).siteLog.length; } catch { return -1; } };
const saveProgress = () => {
  try {
    const data = JSON.stringify({ findings, siteLog }, null, 1);
    writeAtomic(FIND_FILE, data);
    // 백업은 "디스크의 현재 백업보다 많이 처리했을 때만" 갱신 → 어떤 경우에도 진행분이 줄지 않음
    if (siteLog.length > diskLen(HWM_FILE)) writeAtomic(HWM_FILE, data);
  } catch { /* ignore */ }
};

// 단일 컨텍스트/페이지를 재사용한다 — Windows에서 컨텍스트 반복 생성/종료 시 발생하는
// libuv assertion(src\win\async.c) 크래시를 피하고 속도도 높인다. 사이트 사이엔 쿠키만 초기화.
let ctx = await browser.newContext({ userAgent: QA_USER_AGENT, viewport: { width: 1440, height: 900 } });
let page = await ctx.newPage();
let svcPage = await ctx.newPage();

// 브라우저가 죽었을 때 전체 재생성(프로세스 종료보다 복구가 낫다 — 베트남/솔로몬에서 연쇄 크래시 발생)
async function restartBrowser() {
  try { await ctx.close(); } catch { /* */ }
  try { await browser.close(); } catch { /* */ }
  browser = await chromium.launch({ headless: true });
  ctx = await browser.newContext({ userAgent: QA_USER_AGENT, viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  svcPage = await ctx.newPage();
  console.log('  ↻ 브라우저 재시작 완료');
}

// 사이트별 렌더 크래시 횟수(3회 넘으면 포기하고 건너뜀 — 특정 사이트 무한 재시도 방지)
const CRASH_FILE = `${OUT}/crash-counts.json`;
const crashCounts: Record<string, number> = fs.existsSync(CRASH_FILE) ? JSON.parse(fs.readFileSync(CRASH_FILE, 'utf-8')) : {};
const isCrash = (m: string) => /Target crashed|Target closed|Session closed|has been closed|Page crashed|browser has been closed|crashed/i.test(m);
async function freshPages() { try { await page.close(); } catch { /* */ } try { await svcPage.close(); } catch { /* */ } page = await ctx.newPage(); svcPage = await ctx.newPage(); }
let sinceRecycle = 0;

// 사이트별 시도 횟수(hang·크래시 등 어떤 이유로든 4회 이상 미완료면 건너뜀 — 무한 재시도/정지 방지)
const ATT_FILE = `${OUT}/attempts.json`;
const attempts: Record<string, number> = fs.existsSync(ATT_FILE) ? JSON.parse(fs.readFileSync(ATT_FILE, 'utf-8')) : {};

for (const item of urls) {
  if (doneNos.has(item.no)) continue;   // 이미 처리한 사이트 스킵
  const row: Record<string, unknown> = { no: item.no, country: item.country, url: item.url };
  // 시도 횟수 증가 후 즉시 저장(실행이 hang/크래시로 죽어도 카운트 보존)
  attempts[item.no] = (attempts[item.no] ?? 0) + 1;
  try { fs.writeFileSync(ATT_FILE, JSON.stringify(attempts)); } catch { /* */ }
  if (attempts[item.no] > 4) { row.result = '접속 불가(반복 실패/시간초과 — 건너뜀)'; siteLog.push(row); saveProgress(); continue; }
  await ctx.clearCookies().catch(() => {});   // 이전 사이트 쿠키 제거
  try {
    const res = await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 40000 });
    const status = res?.status() ?? 0;
    await settle(page);
    // 차단·에러 홈이면 서비스 탐색 불가
    const title = await page.title().catch(() => '');
    if (status >= 400 || SOFT_404_TITLE.test(title) || /just a moment|attention required|cloudflare/i.test(title)) {
      row.result = '차단/접속불가 — 서비스 탐색 불가'; row.svcCount = 0; siteLog.push(row); saveProgress(); continue;
    }
    // 서비스 링크 수집: ① 사이트맵(메뉴 구조 무관, 가장 견고) ② 홈 링크(폴백)
    const home = new URL(item.url);
    const svcHrefs = new Map<string, string>();   // url → 라벨
    // ① 사이트맵 — URL 경로 접두사(/au/, /it/ 등)에 맞는 사이트맵 우선 선택
    try {
      const seg = home.pathname.split('/').filter(Boolean)[0] ?? '';   // 예: au, it, kr
      const robots = await withTimeout(loadRobots(item.url), 12000, { sitemaps: [] as string[] } as Awaited<ReturnType<typeof loadRobots>>);
      // 후보: 경로 접두사 명시 사이트맵 → robots 중 접두사 일치 → origin 기본
      const prefixMaps = seg ? [`${home.origin}/${seg}/sitemap.xml`] : [];
      const robotsPref = seg ? robots.sitemaps.filter((s) => s.includes(`/${seg}/`)) : [];
      const robotsRest = robots.sitemaps.filter((s) => !robotsPref.includes(s));
      // 접두사(/jp/ 등)가 있으면 그 시장 사이트맵만 사용(거대 글로벌 사이트맵은 느리고 우리 정규식으론 소득 없음).
      // 단일 도메인(접두사 없음)일 때만 origin 사이트맵을 쓴다.
      const primary = [...new Set([...prefixMaps, ...robotsPref])];
      const fallback = seg ? [] : [...new Set([`${home.origin}/sitemap.xml`, ...robotsRest])];
      for (const group of [primary, fallback]) {
        for (const m of group.slice(0, 3)) {
          const smUrls = await withTimeout(loadSitemapUrls(m, 3000, 250), 12000, [] as string[]);
          for (const u of smUrls) {
            try { const uu = new URL(u); const okSeg = !seg || uu.pathname.split('/').filter(Boolean)[0] === seg; if (uu.host === home.host && okSeg && SVC_PATH.test(uu.pathname) && !/\.(pdf|jpg|png|zip)$/i.test(uu.pathname)) svcHrefs.set(u.split('#')[0].split('?')[0], ''); } catch { /* skip */ }
          }
          if (svcHrefs.size >= 20) break;
        }
        if (svcHrefs.size > 0) break;   // 접두사 그룹에서 찾았으면 글로벌 사이트맵 생략(속도)
      }
    } catch { /* 사이트맵 실패 시 홈 링크로 */ }
    // ② 홈 링크(사이트맵이 비었거나 보완)
    const links = await withTimeout(page.evaluate(() => Array.from(document.querySelectorAll('a[href]')).map((a) => ({ href: (a as HTMLAnchorElement).href, text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) }))).catch(() => [] as { href: string; text: string }[]), 15000, [] as { href: string; text: string }[]);
    for (const l of links) { try { const u = new URL(l.href); if (u.host === home.host && !/\.(pdf|jpg|png|zip)$/i.test(u.pathname) && (SVC_PATH.test(u.pathname) || SVC_TEXT.test(l.text))) svcHrefs.set(l.href.split('#')[0].split('?')[0], l.text); } catch { /* skip */ } }
    // 대표 N개 (경로 짧은 순 = 상위 서비스 페이지 우선)
    const uniq = [...svcHrefs.entries()].map(([href, text]) => ({ href, text }))
      .sort((a, b) => new URL(a.href).pathname.length - new URL(b.href).pathname.length).slice(0, MAX_SVC_PAGES);
    row.svcCount = uniq.length;
    if (uniq.length === 0) { row.result = '서비스 페이지 미발견'; siteLog.push(row); saveProgress(); continue; }

    let oldFound = 0;
    for (const s of uniq) {
      try {
        const r2 = await svcPage.goto(s.href, { waitUntil: 'domcontentloaded', timeout: 40000 });
        if ((r2?.status() ?? 0) >= 400) continue;
        await settle(svcPage);
        const dims = await withTimeout(svcPage.evaluate(() => ({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })).catch(() => ({ w: 1440, h: 900 })), 15000, { w: 1440, h: 900 });
        // 세로 조각(1400px 단위, 최대 8조각) 캡처
        const SLICE = 1400, n = Math.min(Math.ceil(dims.h / SLICE), 8);
        const slices: Buffer[] = [];
        for (let i = 0; i < n; i++) {
          const clipH = Math.min(SLICE, dims.h - i * SLICE);
          if (clipH < 40) break;
          const b = await svcPage.screenshot({ clip: { x: 0, y: i * SLICE, width: Math.min(1440, dims.w), height: clipH } }).catch(() => null);
          if (b) slices.push(b);
        }
        if (slices.length === 0) continue;
        const v = await hasOldLogo(slices);
        if (v?.old) {
          oldFound++;
          const fname = `${String(item.no).padStart(3, '0')}-svc${oldFound}.png`;
          await svcPage.screenshot({ path: `${SHOT}/${fname}`, fullPage: true, timeout: 25000 }).catch(() => {});
          findings.push({ no: item.no, country: item.country, svcUrl: s.href, detail: v.detail, shot: fname });
          console.log(`  ⚠ 과거 로고: ${item.country} — ${s.href.slice(0, 70)}`);
        }
        await new Promise((r) => setTimeout(r, 300));
      } catch { /* 서비스 페이지 개별 실패 무시 */ }
    }
    row.result = oldFound > 0 ? `과거 로고 ${oldFound}건 발견` : '과거 로고 없음';
    row.oldFound = oldFound;
  } catch (err) {
    const msg = (err as Error).message.split('\n')[0];
    if (isCrash(msg)) {
      crashCounts[item.no] = (crashCounts[item.no] ?? 0) + 1;
      try { fs.writeFileSync(CRASH_FILE, JSON.stringify(crashCounts)); } catch { /* */ }
      console.log(`  ✗ 렌더 크래시(${crashCounts[item.no]}회): ${item.country} — ${msg.slice(0, 50)}`);
      // 페이지 재생성 → 실패하면 브라우저째 재시작(그래도 실패하면 프로세스 종료→슈퍼바이저 재시작)
      try { await freshPages(); } catch {
        try { await restartBrowser(); } catch { console.log('  브라우저 재시작 실패 → 프로세스 종료(슈퍼바이저 재시작)'); saveProgress(); process.exit(1); }
      }
      if (crashCounts[item.no] >= 3) { row.result = '접속 불가(렌더 크래시 반복 — 건너뜀)'; siteLog.push(row); saveProgress(); }
      sinceRecycle = 0;
      continue;
    }
    row.result = '접속 불가: ' + msg.slice(0, 60);
  }
  siteLog.push(row);
  saveProgress();   // 증분 저장 — 중간에 죽어도 진행분 보존/재개 가능
  if (item.no % 10 === 0) console.log(`[${item.no}/150] ${item.country} | ${row.result}`);
  // 렌더러 메모리 누적으로 인한 크래시 예방: 15개마다 페이지 재생성
  if (++sinceRecycle >= 15) { sinceRecycle = 0; try { await freshPages(); } catch { /* 다음 사이트에서 처리 */ } }
}

fs.writeFileSync(`${OUT}/findings.json`, JSON.stringify({ findings, siteLog }, null, 1));

// ---- 엑셀 (과거 로고 발견 페이지만 + 사이트 처리 로그) ----
const C = { accent: 'FF1F4FD8', line: 'FFD9DDE3', white: 'FFFFFFFF', ink: 'FF171A21', warn: 'FFFDECEC', recheck: 'FFFFF6E0', zebra: 'FFF7F8FA' };
const thin: ExcelJS.Border = { style: 'thin', color: { argb: C.line } };
const bx = { top: thin, left: thin, bottom: thin, right: thin };
const f = (o: Partial<ExcelJS.Font> = {}): Partial<ExcelJS.Font> => ({ name: 'Arial', size: 10, color: { argb: C.ink }, ...o });
const fill = (a: string): ExcelJS.FillPattern => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: a } });
const hd = (row: ExcelJS.Row) => { row.eachCell((c) => { c.fill = fill(C.accent); c.font = f({ bold: true, color: { argb: C.white } }); c.border = bx; c.alignment = { vertical: 'middle', wrapText: true }; }); row.height = 22; };
const wb = new ExcelJS.Workbook();

const s1 = wb.addWorksheet('과거 로고 서비스 페이지', { views: [{ state: 'frozen', ySplit: 1, showGridLines: false }] });
s1.columns = [{ header: 'No', width: 5 }, { header: '국가/사이트', width: 22 }, { header: '서비스 페이지 URL', width: 60 }, { header: '과거 로고 위치(AI 근거)', width: 60 }, { header: '스크린샷', width: 9 }];
hd(s1.getRow(1));
findings.forEach((r, i) => {
  const row = s1.addRow([r.no, r.country, r.svcUrl, r.detail, '']);
  row.eachCell((c) => { c.font = f(); c.border = bx; c.alignment = { vertical: 'middle' }; c.fill = fill(i % 2 ? C.zebra : C.warn); });
  const uc = row.getCell(3); uc.value = { text: String(r.svcUrl), hyperlink: String(r.svcUrl) }; uc.font = f({ color: { argb: C.accent }, underline: true });
  if (r.shot) { const sc = row.getCell(5); sc.value = { text: '열기', hyperlink: `screenshots/${r.shot}` }; sc.font = f({ color: { argb: C.accent }, underline: true }); }
});
if (findings.length === 0) { const row = s1.addRow(['', '과거 로고를 사용하는 서비스 페이지가 발견되지 않았습니다.', '', '', '']); row.getCell(2).font = f({ italic: true, color: { argb: 'FF6B7280' } }); }

const s2 = wb.addWorksheet('사이트별 처리 로그', { views: [{ state: 'frozen', ySplit: 1, showGridLines: false }] });
s2.columns = [{ header: 'No', width: 5 }, { header: '국가/사이트', width: 22 }, { header: '홈 URL', width: 46 }, { header: '서비스 페이지 수', width: 14 }, { header: '결과', width: 40 }];
hd(s2.getRow(1));
siteLog.forEach((r, i) => {
  const row = s2.addRow([r.no, r.country, r.url, r.svcCount ?? '', r.result]);
  const res = String(r.result ?? '');
  const bg = res.includes('과거 로고') && !res.includes('없음') ? C.warn : res.includes('차단') || res.includes('접속') || res.includes('미발견') ? C.recheck : i % 2 ? C.zebra : undefined;
  row.eachCell((c) => { c.font = f(); c.border = bx; c.alignment = { vertical: 'middle' }; if (bg) c.fill = fill(bg); });
});

const outFile = `${OUT}/기아_서비스페이지_과거로고_검사결과.xlsx`;
await wb.xlsx.writeFile(outFile);
console.log(`\n완료 — 과거 로고 서비스 페이지: ${findings.length}건`);
console.log('엑셀:', outFile, '| 스크린샷:', SHOT);
// 엑셀까지 쓴 뒤 브라우저 종료(종료 시 크래시가 결과 저장을 막지 않도록 마지막에)
await ctx.close().catch(() => {});
await browser.close().catch(() => {});
