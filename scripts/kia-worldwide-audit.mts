/**
 * 일회성 검사 (기존 QA 서비스 로직과 완전 분리 — discovery/qa-runner 등 불변):
 *  ① 150개 URL 접속 상태 — 200/리다이렉트/에러/soft-404 + 전체 화면 스크린샷
 *  ② 로고(CI) 판별용 온전한 전체 스크린샷 확보 — 쿠키 팝업 수락 + 리소스 로딩 버퍼 후 캡처
 *     (로고 판정 자체는 별도 스크립트 kia-logo-vision.mts에서 비전 AI가 수행)
 * 산출물: 엑셀 + 스크린샷 폴더(하이퍼링크).
 * 사용: npx tsx scripts/kia-worldwide-audit.mts
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import ExcelJS from 'exceljs';
import { QA_USER_AGENT } from '../apps/worker/src/ua.js';
import { ERROR_PATH, SOFT_404_TITLE, ERROR_HEADING } from '../apps/worker/src/chrome-check.js';

const TMP = 'C:/Users/innocean/.claude/jobs/0cde59fd/tmp';
const OUT_DIR = `${TMP}/kia-audit`;
const SHOT_DIR = `${OUT_DIR}/screenshots`;
fs.mkdirSync(SHOT_DIR, { recursive: true });

const urls = JSON.parse(fs.readFileSync(`${TMP}/url-list.json`, 'utf-8')) as {
  no: number; country: string; lang: string; urlType: string; url: string;
}[];

// 표준 쿠키 관리도구(CMP)의 "모두 수락" 버튼 고정 셀렉터 — 언어와 무관해 가장 견고하다
const CMP_ACCEPT_SELECTORS = [
  '#onetrust-accept-btn-handler',                                   // OneTrust
  '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',         // Cookiebot
  '#CybotCookiebotDialogBodyButtonAccept',
  'button[data-testid="uc-accept-all-button"]',                     // Usercentrics
  '#didomi-notice-agree-button',                                    // Didomi
  '.cc-nb-okagree', '.cc-allow',                                    // Cookieconsent
  'button[aria-label*="accept" i]', 'button[id*="accept-all" i]', 'button[class*="accept-all" i]',
];
// 다국어 "수락" 키워드(포함 매칭) / 제외 키워드(거부·설정)
const ACCEPT_KW = ['accept', 'allow', 'agree', 'got it', 'zustimm', 'akzeptier', 'einverstanden', 'accepter', 'accepteren', 'accetta', 'aceptar', 'godta', 'aksepter', 'acceptera', 'godkänn', 'godkjenn', 'прин', 'соглас', '同意', '接受', '모두 허용', '허용', '동의', '수락', 'aceitar', 'concordo', 'kabul', 'принять', 'أوافق', 'قبول'];
const REJECT_KW = ['reject', 'decline', 'deny', 'refuse', 'weiger', 'ablehnen', 'refuser', 'rechazar', 'rifiuta', 'avvis', 'настро', 'setting', 'einstell', 'manage', 'preference', 'gestion', 'customi', 'more', '거부', '설정', '관리'];

/** 쿠키 동의 배너 "수락" 버튼 클릭 — CMP 고정 셀렉터 우선, 없으면 다국어 텍스트 매칭 (지연 배너 대응 3회) */
async function acceptCookies(page: import('playwright').Page): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const clicked = await page
      .evaluate(({ sels, acc, rej }) => {
        for (const s of sels) {
          const el = document.querySelector(s) as HTMLElement | null;
          if (el) { const r = el.getBoundingClientRect(); if (r.width && r.height) { el.click(); return true; } }
        }
        const btns = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"], input[type="button"], input[type="submit"]'));
        for (const el of btns) {
          const t = ((el as HTMLElement).innerText || el.getAttribute('aria-label') || (el as HTMLInputElement).value || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (!t || t.length > 40) continue;
          if (rej.some((k) => t.includes(k))) continue;   // 거부·설정 버튼 제외
          if (!acc.some((k) => t.includes(k))) continue;
          const r = (el as HTMLElement).getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          (el as HTMLElement).click();
          return true;
        }
        return false;
      }, { sels: CMP_ACCEPT_SELECTORS, acc: ACCEPT_KW, rej: REJECT_KW })
      .catch(() => false);
    if (!clicked) break;
    await page.waitForTimeout(1200);
  }
}

const browser = await chromium.launch({ headless: true });
const results: Record<string, unknown>[] = [];

for (const item of urls) {
  const ctx = await browser.newContext({ userAgent: QA_USER_AGENT, viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const row: Record<string, unknown> = { ...item };
  const shotName = `${String(item.no).padStart(3, '0')}.png`;
  try {
    const res = await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    // 여유 있는 로딩 대기: load 이벤트 → 네트워크 안정 → 초기 렌더 버퍼
    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2500);
    const status = res?.status() ?? 0;
    const finalUrl = page.url();
    const title = await page.title().catch(() => '');

    // --- ① 상태 판정 ---
    const norm = (u: string) => u.replace(/\/+$/, '').replace(/^http:/, 'https:').toLowerCase();
    const redirected = norm(finalUrl) !== norm(item.url);
    let verdict = '정상', reason = '';
    const bodyErr = await page.evaluate(() => {
      const m = document.querySelector('main, [role="main"]') || document.body;
      const h1 = m.querySelector('h1'), h2 = m.querySelector('h2');
      return { heading: ((h1?.textContent || '') + ' | ' + (h2?.textContent || '')).replace(/\s+/g, ' ').trim().slice(0, 160), textLen: (m.textContent || '').trim().length };
    }).catch(() => ({ heading: '', textLen: 0 }));

    if (status >= 400) { verdict = '접속 오류'; reason = `HTTP ${status}`; }
    else if (status === 0) { verdict = '접속 불가'; reason = '응답 없음'; }
    else if (ERROR_PATH.test((() => { try { return new URL(finalUrl).pathname; } catch { return ''; } })())) { verdict = 'soft-404'; reason = `에러 경로로 이동: ${finalUrl}`; }
    else if (SOFT_404_TITLE.test(title) || ERROR_HEADING.test(bodyErr.heading)) { verdict = 'soft-404'; reason = `에러 화면: "${(SOFT_404_TITLE.test(title) ? title : bodyErr.heading).slice(0, 60)}"`; }
    else if (bodyErr.textLen < 200) { verdict = '비정상 콘텐츠'; reason = `본문이 거의 비어 있음(${bodyErr.textLen}자)`; }
    else if (redirected) { verdict = '리다이렉트'; reason = `다른 URL로 이동: ${finalUrl}`; }

    row.status = status;
    row.finalUrl = finalUrl;
    row.redirected = redirected ? 'Y' : '';
    row.verdict = verdict;
    row.reason = reason;

    // --- ② 로고 판별용 온전한 전체 스크린샷 ---
    // 쿠키 팝업 수락(로고 가림 방지) → 이미지 리소스 로딩 대기 → 안정화 버퍼 후 캡처.
    // 로고 판정 자체는 kia-logo-vision.mts에서 비전 AI가 이 스크린샷으로 수행한다.
    await acceptCookies(page).catch(() => {});
    await page.waitForTimeout(1200);
    // 뷰포트 내 이미지들이 실제로 로드 완료될 때까지 대기 (최대 8초)
    await page
      .waitForFunction(
        () => Array.from(document.images).filter((im) => im.getBoundingClientRect().top < window.innerHeight).every((im) => im.complete),
        { timeout: 8000 },
      )
      .catch(() => {});
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${SHOT_DIR}/${shotName}`, timeout: 20000 }).catch(() => {});
    row.shot = shotName;
  } catch (err) {
    row.verdict = '접속 불가';
    row.reason = (err as Error).message.split('\n')[0].slice(0, 120);
    row.status = 0;
  } finally {
    await ctx.close();
  }
  results.push(row);
  if (item.no % 10 === 0) console.log(`[${item.no}/150] ${row.verdict} | ${item.country}`);
}
await browser.close();

fs.writeFileSync(`${OUT_DIR}/results.json`, JSON.stringify(results, null, 1));

// ---- 엑셀 생성 (2시트: URL 상태 · 로고 검사) ----
const C = { accent: 'FF1F4FD8', line: 'FFD9DDE3', white: 'FFFFFFFF', ink: 'FF171A21', ok: 'FFE2F3E9', warn: 'FFFDECEC', flag: 'FFFFF1B8', zebra: 'FFF7F8FA' };
const thin: ExcelJS.Border = { style: 'thin', color: { argb: C.line } };
const box = { top: thin, left: thin, bottom: thin, right: thin };
const f = (o: Partial<ExcelJS.Font> = {}): Partial<ExcelJS.Font> => ({ name: 'Arial', size: 10, color: { argb: C.ink }, ...o });
const fill = (argb: string): ExcelJS.FillPattern => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const hdr = (row: ExcelJS.Row) => { row.eachCell((c) => { c.fill = fill(C.accent); c.font = f({ bold: true, color: { argb: C.white } }); c.border = box; c.alignment = { vertical: 'middle', wrapText: true }; }); row.height = 22; };

const wb = new ExcelJS.Workbook();

// 시트 ① URL 접속 상태
const s1 = wb.addWorksheet('URL 접속 상태', { views: [{ state: 'frozen', ySplit: 1, showGridLines: false }] });
s1.columns = [
  { header: 'No', width: 5 }, { header: '국가/사이트', width: 20 }, { header: '언어', width: 10 }, { header: 'URL 유형', width: 12 },
  { header: '원본 URL(엑셀 H열)', width: 46 }, { header: '판정', width: 14 }, { header: 'HTTP', width: 7 },
  { header: '리다이렉트', width: 10 }, { header: '최종 URL', width: 46 }, { header: '사유', width: 50 }, { header: '스크린샷', width: 9 },
];
hdr(s1.getRow(1));
results.forEach((r, i) => {
  const row = s1.addRow([r.no, r.country, r.lang, r.urlType, r.url, r.verdict, r.status, r.redirected, r.finalUrl ?? '', r.reason ?? '', '']);
  const bg = r.verdict === '정상' ? undefined : r.redirected === 'Y' && r.verdict === '리다이렉트' ? undefined : C.warn;
  row.eachCell((c) => { c.font = f(); c.border = box; c.alignment = { vertical: 'middle', wrapText: false }; if (bg) c.fill = fill(bg); else if (i % 2) c.fill = fill(C.zebra); });
  const urlCell = row.getCell(5); urlCell.value = { text: String(r.url), hyperlink: String(r.url) }; urlCell.font = f({ color: { argb: C.accent }, underline: true });
  if (r.finalUrl && r.redirected === 'Y') { const fc = row.getCell(9); fc.value = { text: String(r.finalUrl), hyperlink: String(r.finalUrl) }; fc.font = f({ color: { argb: C.accent }, underline: true }); }
  if (r.verdict !== '정상') row.getCell(6).font = f({ bold: true, color: { argb: 'FFC92A2A' } });
  const sc = row.getCell(11); if (r.shot) { sc.value = { text: '열기', hyperlink: `screenshots/${r.shot}` }; sc.font = f({ color: { argb: C.accent }, underline: true }); }
});
s1.autoFilter = { from: 'A1', to: 'K1' };

// URL 상태 엑셀은 중간 산출물로 저장 (최종 엑셀 = 비전 로고 판별 후 kia-audit-finalize.mts가 생성)
await wb.xlsx.writeFile(`${OUT_DIR}/url-status.xlsx`);
console.log('URL 검사 완료:', results.length, '건 | 스크린샷:', SHOT_DIR);
console.log('다음: npx tsx scripts/kia-logo-vision.mts (비전 로고 판별) → kia-audit-finalize.mts (최종 엑셀)');
