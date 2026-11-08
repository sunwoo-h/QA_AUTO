/** 가이드 감사 PoC 검증 스크립트 (일회성 — QA 서비스 로직과 분리).
 *  목적: "Confluence 프로덕트 가이드 + 홈 화면 증거(스크린샷·텍스트) → H-Chat 판정"이
 *  실제로 유의미한 품질로 동작하는지 검증한다.
 *  · 가이드: tmp/guide-poc/*.md (Confluence에서 미리 추출, General Policy + Key Visual)
 *  · 대상: 홈 1~2개 (기본 kia.com/it) — 상단 슬라이스 3장 + 보이는 텍스트
 *  · 판정: 항목별 {준수|위반|판단불가|화면검증불가} + 근거. 같은 페이지 2회 반복해 일치율 측정.
 *  사용: npx tsx scripts/guide-audit-poc.mts [홈URL ...]
 */
import dotenv from 'dotenv';
dotenv.config({ path: '.env' });
import fs from 'node:fs';
import { chromium } from 'playwright';
import { QA_USER_AGENT } from '../apps/worker/src/ua.js';
const { default: Anthropic } = await import('@anthropic-ai/sdk');

const POC = 'C:/Users/innocean/.claude/jobs/0cde59fd/tmp/guide-poc';
const TARGETS = process.argv.slice(2).length ? process.argv.slice(2) : ['https://www.kia.com/it'];
const REPEAT = 2; // 재현성 측정용 반복 판정 횟수

// ---- 가이드 로드 ----
const guideDocs = fs.readdirSync(POC).filter((f) => f.startsWith('guide-') && f.endsWith('.md'))
  .map((f) => fs.readFileSync(`${POC}/${f}`, 'utf-8')).join('\n\n---\n\n');
console.log(`가이드 로드: ${guideDocs.length.toLocaleString()}자`);

// ---- 증거 수집 (쿠키 수락 + 상단 슬라이스 + 보이는 텍스트) ----
const CMP = ['#onetrust-accept-btn-handler', '#accept-recommended-btn-handler', '.onetrust-close-btn-handler', '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', 'button[data-testid="uc-accept-all-button"]', '#didomi-notice-agree-button'];
const ACC = ['accept', 'accetta', 'consenti', 'aceptar', 'akzeptier', 'accepter', 'allow all', '모두 허용', '동의'];
async function collectEvidence(url: string) {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ userAgent: QA_USER_AGENT, viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 40000 });
  await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
  // 쿠키 수락
  await page.evaluate(({ sels, acc }) => {
    for (const s of sels) { const el = document.querySelector(s) as HTMLElement | null; if (el) { el.click(); return; } }
    for (const el of Array.from(document.querySelectorAll('button'))) {
      const t = (el.innerText || '').trim().toLowerCase();
      if (t && t.length < 40 && acc.some((k) => t.includes(k))) { (el as HTMLElement).click(); return; }
    }
  }, { sels: CMP, acc: ACC }).catch(() => {});
  await page.waitForTimeout(2500);
  // 지연 이미지 로드(스크롤) 후 상단 복귀
  await page.evaluate(async () => { const h = Math.min(document.body.scrollHeight, 6000); for (let y = 0; y < h; y += 1000) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 150)); } window.scrollTo(0, 0); }).catch(() => {});
  await page.waitForTimeout(1500);
  // 상단 3슬라이스: fullPage로 찍은 뒤 캔버스로 분할 (kia.com은 내부 스크롤 구조라 clip이 실패함)
  const full = await page.screenshot({ fullPage: true, timeout: 25000 });
  const slices: Buffer[] = [];
  {
    const cut = await page.evaluate(async ({ b64, sliceH, maxSlices }) => {
      const im = new Image();
      im.src = 'data:image/png;base64,' + b64;
      await im.decode();
      const out: string[] = [];
      for (let i = 0; i < maxSlices; i++) {
        const y = i * sliceH;
        const h = Math.min(sliceH, im.naturalHeight - y);
        if (h < 120) break;
        const c = document.createElement('canvas');
        c.width = im.naturalWidth; c.height = h;
        c.getContext('2d')!.drawImage(im, 0, y, im.naturalWidth, h, 0, 0, im.naturalWidth, h);
        out.push(c.toDataURL('image/png').split(',')[1]);
      }
      return out;
    }, { b64: full.toString('base64'), sliceH: 900, maxSlices: 3 });
    cut.forEach((d, i) => { const b = Buffer.from(d, 'base64'); slices.push(b); fs.writeFileSync(`${POC}/evidence-${new URL(url).pathname.replace(/\W/g, '')}-${i}.png`, b); });
  }
  // 상단 영역의 보이는 텍스트 (타이틀·CTA·가격 표기 검증용)
  const topText = await page.evaluate(() => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll('h1,h2,h3,a,button,p,span'))) {
      const r = el.getBoundingClientRect();
      if (r.top > 2700 || r.width === 0 || r.height === 0) continue;
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t && t.length > 1 && t.length < 160 && !out.includes(t)) out.push(t);
      if (out.length >= 120) break;
    }
    return out;
  }).catch(() => [] as string[]);
  await browser.close();
  return { slices, topText };
}

// ---- H-Chat 판정 ----
const client = new Anthropic({ timeout: 120000, maxRetries: 2 });
const model = process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-5';
const img = (b: Buffer) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: b.toString('base64') } });

async function judge(url: string, ev: { slices: Buffer[]; topText: string[] }) {
  const res = await client.messages.create({
    model, max_tokens: 16000,   // 모델 내부 추론이 예산을 소모하므로 넉넉히 (과금은 실제 출력분만)
    messages: [{ role: 'user', content: [
      { type: 'text', text: `당신은 Kia OneWeb 표준 프로덕트 가이드 감사관입니다. 아래는 Home 영역 가이드 전문입니다.\n\n<가이드>\n${guideDocs}\n</가이드>` },
      { type: 'text', text: `다음은 검사 대상 홈(${url})의 상단 화면(위→아래 3장)과 상단 영역에서 추출한 텍스트 목록입니다.` },
      ...ev.slices.map((b) => img(b)),
      { type: 'text', text: `<상단 텍스트>\n${ev.topText.join('\n')}\n</상단 텍스트>` },
      { type: 'text', text: [
        '가이드 항목 중 "화면 스크린샷과 텍스트만으로 검증 가능한 것"을 골라 하나씩 판정하세요.',
        'Admin 설정값·CMS 내부·동영상 재생 동작처럼 정적 화면으로 알 수 없는 항목은 판정하지 말고 notVerifiable에 사유와 함께 넣으세요.',
        '판정 기준 예: 이미지 내 텍스트 삽입 금지(1-1), 할인·프로모션 강조 금지(일반정책3·1-1·1-2·1-3), 타이틀 끝 마침표 금지(1-2), 타이틀에 가격 표기 금지(1-2), CTA 최대 2개(1-7), Base Price "From …" 형식(1-4), KV 2장 이상 시 Dot Navigation 존재(1-8) 등.',
        '확신이 없으면 "판단불가"로 분류하고 추측하지 마세요.',
        '간결하게: checks는 화면으로 판정한 핵심 항목 최대 15개, evidence·reason은 각 한 문장 이내. notVerifiable은 조항 묶음당 1줄로 요약.',
        '코드펜스 없이 순수 JSON만 출력:',
        '{"checks":[{"id":"가이드 조항(예: 1-2)","check":"검사 내용 한 줄","verdict":"준수|위반|판단불가","evidence":"화면 근거 한 문장"}],"notVerifiable":[{"id":"조항","reason":"짧은 사유"}]}',
      ].join('\n') },
    ] }],
  });
  if (res.stop_reason === 'refusal') { console.log('  (모델 거절)'); return null; }
  const t = res.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
  fs.writeFileSync(`${POC}/last-raw-response.txt`, `stop=${res.stop_reason}\n\n${t}`);
  const m = t.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) as { checks: { id: string; check: string; verdict: string; evidence: string }[]; notVerifiable: { id: string; reason: string }[] } : null;
}

// ---- 실행: 대상별 수집 1회 + 판정 REPEAT회 → 일치율 ----
for (const url of TARGETS) {
  console.log(`\n${'='.repeat(70)}\n대상: ${url}`);
  const ev = await collectEvidence(url);
  console.log(`증거: 슬라이스 ${ev.slices.length}장, 텍스트 ${ev.topText.length}줄`);
  const rounds: NonNullable<Awaited<ReturnType<typeof judge>>>[] = [];
  for (let r = 1; r <= REPEAT; r++) {
    const v = await judge(url, ev).catch((e) => { console.log(`  ${r}회차 오류:`, (e as Error).message.slice(0, 150)); return null; });
    if (!v) { console.log(`  ${r}회차: 판정 실패(응답 파싱 불가 또는 거절)`); continue; }
    rounds.push(v);
    console.log(`\n── ${r}회차 판정 (검증가능 ${v.checks.length} · 화면검증불가 ${v.notVerifiable.length}) ──`);
    for (const c of v.checks) {
      const mark = c.verdict === '위반' ? '⚠' : c.verdict === '준수' ? '○' : '?';
      console.log(`  ${mark} [${c.id}] ${c.verdict} — ${c.check}`);
      if (c.verdict !== '준수') console.log(`      근거: ${c.evidence}`);
    }
  }
  // 재현성: 같은 (id) 조항에 대한 verdict 일치율
  if (rounds.length === 2) {
    const m1 = new Map(rounds[0].checks.map((c) => [c.id + '|' + c.check.slice(0, 20), c.verdict]));
    let same = 0, comp = 0;
    for (const c of rounds[1].checks) { const k = c.id + '|' + c.check.slice(0, 20); if (m1.has(k)) { comp++; if (m1.get(k) === c.verdict) same++; } }
    console.log(`\n재현성: 두 회차 공통 항목 ${comp}개 중 판정 일치 ${same}개 (${comp ? Math.round((same / comp) * 100) : 0}%)`);
  }
  fs.writeFileSync(`${POC}/result-${new URL(url).pathname.replace(/\W/g, '') || 'home'}.json`, JSON.stringify(rounds, null, 1));
}
console.log(`\n결과 JSON·증거 스크린샷: ${POC}`);
process.exit(0);
