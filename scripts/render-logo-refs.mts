/** 기아로고 폴더의 SVG 로고들을 비전 판별용 앵커 PNG로 렌더한다.
 *  '현재로고' → current.png, 나머지(과거 로고 전체) → old-<이름>.png.
 *  폴더 로고가 바뀌면 이 스크립트만 다시 실행하면 kia-logo-vision.mts가 자동 반영한다. */
import { chromium } from 'playwright';
import fs from 'node:fs';

const LOGO_DIR = 'C:/Users/innocean/Desktop/기아로고';
const OUT = 'C:/Users/innocean/.claude/jobs/0cde59fd/tmp/kia-audit/logo-refs';
fs.mkdirSync(OUT, { recursive: true });

const svgs = fs.readdirSync(LOGO_DIR).filter((n) => n.toLowerCase().endsWith('.svg'));
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 400, height: 160 } });

for (const svg of svgs) {
  const isCurrent = svg.includes('현재');
  const label = svg.replace(/\.svg$/i, '');
  const outName = isCurrent ? 'current.png' : `old-${label}.png`;
  const data = fs.readFileSync(`${LOGO_DIR}/${svg}`, 'utf-8');
  await page.setContent(
    `<body style="margin:0;display:flex;align-items:center;justify-content:center;height:160px;background:#fff">` +
      `<img src="data:image/svg+xml;base64,${Buffer.from(data).toString('base64')}" style="max-width:360px;max-height:120px"></body>`,
  );
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/${outName}` });
  console.log(`${svg} → ${outName}`);
}
await browser.close();
console.log(`\n앵커 렌더 완료: ${svgs.length}개 → ${OUT}`);
