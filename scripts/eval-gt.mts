/**
 * GT 콘텐츠 판정 3마켓 평가 (수동 실행) — 정답 문서와 대조.
 * 정답지 URL을 실제 브라우저로 열어 시그널(제목·H1·H2·빵부스러기·본문 CTA)을 뽑고,
 * classifyGtContent로 판정한 뒤 문서의 페이지 타입과 비교한다.
 * 사용: npx tsx scripts/eval-gt.mts [--dict <slug>=<사전json경로> ...]   (사전 없으면 영어 시드)
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import { classifyGtContent, gtSeedDictionary, isHomeUrl } from '../packages/shared/src/gt-catalog.js';
import { QA_USER_AGENT } from '../apps/worker/src/ua.js';

const MARKETS = ['kia-de', 'hyundai-de', 'hyundai-no'];

/** 문서 페이지 타입 → 카탈로그 typeId. 나머지 문서 타입은 Local 기대 */
const DOC2TYPE: Record<string, string> = {
  Home: 'home', PLP: 'plp', PIP: 'pip', 'Test Drive': 'test-drive', 'Find a Dealer': 'find-a-dealer',
  Electric: 'electric', 'Contact Us': 'contact-us', Warranty: 'warranty', 'Price List / Brochure': 'brochure',
  "Owner's Manual": 'owners-manual', Brand: 'branding', 'Connected Service': 'app-intro',
};

const SIG_FN = `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const inChrome = (el) => !!el.closest('header, footer, nav, [role="banner"], [role="contentinfo"], [role="navigation"]');
  const main = document.querySelector('main, [role="main"]') || document.body;
  const h2 = Array.from(main.querySelectorAll('h2')).filter((e) => !inChrome(e)).slice(0, 6).map((e) => norm(e.textContent).slice(0, 80)).filter(Boolean);
  const ctas = Array.from(main.querySelectorAll('a, button')).filter((e) => !inChrome(e)).map((e) => norm(e.textContent)).filter((t) => t.length >= 2 && t.length <= 40).slice(0, 12);
  const bc = Array.from(document.querySelectorAll('nav[aria-label*="readcrumb"] a, .breadcrumb a, .breadcrumbs a')).map((e) => norm(e.textContent)).filter(Boolean).slice(0, 6).join(' > ');
  const h1el = Array.from(main.querySelectorAll('h1')).find((e) => !inChrome(e));
  const has = (sel) => main.querySelector(sel) != null;
  const cnt = (sel) => main.querySelectorAll(sel).length;
  const layout = {
    specTable: cnt('table') >= 1 || has('[class*="spec" i], [class*="techni" i], [id*="spec" i]'),
    gallery: has('[class*="galler" i], [class*="carousel" i], [class*="slider" i]'),
    colorSwatch: cnt('[class*="color" i] button, [class*="colour" i] button, [class*="swatch" i]') >= 2,
    trim: has('[class*="trim" i], [class*="grade" i], [class*="variant" i]'),
    priceOrConfig: /€|£|\\$|₹|kr\\b|from\\b|ab\\b|fra\\b|configur|konfigur/i.test(main.textContent || ''),
  };
  return { title: norm(document.title).slice(0,120), h1: norm(h1el ? h1el.textContent : '').slice(0,120), h2, breadcrumb: bc, ctas, layout };
})()`;

const dicts: Record<string, Record<string, string[]>> = {};
for (const arg of process.argv.slice(2)) {
  const m = arg.match(/^--dict$/);
  if (m) continue;
}
// --dict slug=path 파싱
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '--dict' && process.argv[i + 1]) {
    const [slug, p] = process.argv[i + 1].split('=');
    if (slug && p) dicts[slug] = JSON.parse(fs.readFileSync(p, 'utf-8'));
  }
}

const browser = await chromium.launch({ headless: true });
for (const slug of MARKETS) {
  const fx = JSON.parse(
    fs.readFileSync(new URL(`../packages/shared/test/fixtures/gt-groundtruth-${slug}.json`, import.meta.url), 'utf-8'),
  ) as { baseUrl: string; rows: { url: string; docType: string; isCore: boolean }[] };
  const dict = { ...gtSeedDictionary() };
  if (dicts[slug]) for (const [id, terms] of Object.entries(dicts[slug])) dict[id] = [...(dict[id] ?? []), ...terms];

  const ctx = await browser.newContext({ userAgent: QA_USER_AGENT, viewport: { width: 1440, height: 900 } });
  await ctx.route('**/*', (r) => (['image', 'font', 'media'].includes(r.request().resourceType()) ? r.abort() : r.continue()).catch(() => {}));
  const page = await ctx.newPage();

  let exact = 0, gtCorrect = 0, gtWrong = 0, gtMissed = 0, localCorrect = 0, err = 0;
  const wrongLines: string[] = [];
  for (const row of fx.rows) {
    const expected = DOC2TYPE[row.docType] ?? null; // null = Local 기대
    let got: string | null = null;
    let matched = '';
    try {
      if (isHomeUrl(row.url, fx.baseUrl)) { got = 'home'; matched = '기준 주소'; }
      else {
        await page.goto(row.url, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await page.waitForTimeout(1200);
        const sig = await page.evaluate(SIG_FN);
        const c = classifyGtContent(sig as never, dict);
        got = c.typeId;
        matched = c.matched ?? '';
      }
    } catch {
      err++;
    }
    if (expected === got) { exact++; if (got === null) localCorrect++; else gtCorrect++; }
    else if (got === null) { gtMissed++; }
    else {
      gtWrong++;
      // 오판의 질: 근거(matched)가 페이지 콘텐츠에서 나온 "설명 가능한 오판"인지 기록
      wrongLines.push(`  오답 [문서:${row.docType} → 판정:${got}] 근거: ${matched} | ${row.url.slice(23, 90)}`);
    }
  }
  await ctx.close();
  console.log(`\n===== ${slug} (${fx.rows.length}건, 사전:${dicts[slug] ? '현지어' : '영어시드'})`);
  console.log(`  정확도 ${((exact / fx.rows.length) * 100).toFixed(1)}% (일치 ${exact}) | GT정답 ${gtCorrect} · Local정답 ${localCorrect} · GT오답 ${gtWrong} · GT놓침 ${gtMissed} · 로드실패 ${err}`);
  console.log(`  [오판 상세 — 근거의 질 확인용]`);
  for (const m of wrongLines) console.log(m);
}
await browser.close();
