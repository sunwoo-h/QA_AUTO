/** 스크린샷을 엑셀 안에 직접 내장한 자가완결형 결과 파일 생성 (일회성).
 *  외부 폴더·하이퍼링크에 의존하지 않으므로 보호된 보기·압축 미해제 등 어떤 환경에서도 이미지가 보인다.
 *  · 스크린샷은 Chromium 캔버스로 JPEG 재인코딩해 용량을 줄인다(원본 PNG 159MB → 수십 MB).
 *  · 데이터 시트의 스크린샷 열은 시트 내부 이동 링크(HYPERLINK "#...")로 바꿔 해당 이미지로 점프한다.
 *  사용: npx tsx scripts/kia-embed-final.mts */
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { chromium } from 'playwright';

// 원본 폴더는 SRC_DIR 환경변수로 바꿀 수 있다(사용자가 수정한 결과 폴더를 그대로 쓰기 위함).
const SRC = process.env.SRC_DIR ?? 'C:/Users/innocean/Desktop/기아_검사결과';
const SRC_XLSX = fs.readdirSync(SRC).find((f) => /\.xlsx$/i.test(f) && !f.startsWith('~$'));
if (!SRC_XLSX) { console.log('원본 엑셀을 찾을 수 없습니다:', SRC); process.exit(1); }
const SRC_PATH = `${SRC}/${SRC_XLSX}`;
const OUT_FILE = process.env.OUT_FILE ?? 'C:/Users/innocean/Desktop/기아_월드와이드_점검_최종결과_이미지내장.xlsx';

// 기준 로고 폴더명은 버전에 따라 다름(logo_refs / 기준로고) — 있는 쪽을 자동 선택
const REF_DIR = ['logo_refs', '기준로고'].find((d) => fs.existsSync(`${SRC}/${d}`)) ?? '';

const SH_URL = 'URL스크린샷';
const SH_SVC = '서비스스크린샷';
const SH_REF = '기준로고';

// PNG 헤더에서 해상도 읽기
const pngSize = (p: string) => { const b = fs.readFileSync(p); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };

// ---------- 1) 이미지 JPEG 재인코딩 (Chromium 캔버스) ----------
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.setContent('<html><body></body></html>');

async function toJpeg(file: string, maxW: number, quality = 0.72): Promise<{ buf: Buffer; w: number; h: number }> {
  const src = fs.readFileSync(file).toString('base64');
  const out = await page.evaluate(
    async ({ src, maxW, quality }) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + src;
      await img.decode();
      const scale = Math.min(1, maxW / img.naturalWidth);
      const w = Math.round(img.naturalWidth * scale), h = Math.round(img.naturalHeight * scale);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      return { data: c.toDataURL('image/jpeg', quality).split(',')[1], w, h };
    },
    { src, maxW, quality },
  );
  return { buf: Buffer.from(out.data, 'base64'), w: out.w, h: out.h };
}

// ---------- 2) 원본 엑셀 읽기 ----------
const srcWb = new ExcelJS.Workbook();
await srcWb.xlsx.readFile(SRC_PATH);
console.log('원본:', SRC_PATH);

const out = new ExcelJS.Workbook();
out.creator = 'QA 자동화';
out.created = new Date();

const C = { accent: 'FF1F4FD8', line: 'FFD9DDE3', white: 'FFFFFFFF', ink: 'FF171A21', gray: 'FF6B7280', zebra: 'FFF7F8FA' };
const thin: ExcelJS.Border = { style: 'thin', color: { argb: C.line } };
const F = (o: Partial<ExcelJS.Font> = {}): Partial<ExcelJS.Font> => ({ name: 'Arial', size: 10, color: { argb: C.ink }, ...o });

// ---------- 3) 이미지 시트 먼저 구성 (파일명 → 점프할 행 매핑 확보) ----------
const ROW_PX = 20;                 // 기본 행 높이(px 환산)
const anchorOf = new Map<string, { sheet: string; row: number }>();

async function buildImageSheet(sheetName: string, dir: string, dispW: number, label: (f: string) => string) {
  const ws = out.addWorksheet(sheetName, { views: [{ showGridLines: false }] });
  ws.columns = [{ width: 2 }, { width: 120 }];
  const files = fs.readdirSync(dir).filter((f) => /\.png$/i.test(f)).sort();
  let r = 2;
  for (const f of files) {
    const { w, h } = pngSize(path.join(dir, f));
    const dispH = Math.round((dispW * h) / w);
    const { buf } = await toJpeg(path.join(dir, f), Math.min(w, 1100));
    // 제목 행
    const t = ws.getRow(r);
    t.getCell(2).value = label(f);
    t.getCell(2).font = F({ bold: true, size: 11, color: { argb: C.accent } });
    anchorOf.set(f, { sheet: sheetName, row: r });
    // 이미지 배치
    const id = out.addImage({ buffer: buf as unknown as ExcelJS.Buffer, extension: 'jpeg' });
    ws.addImage(id, { tl: { col: 1, row: r }, ext: { width: dispW, height: dispH } });
    r += Math.ceil(dispH / ROW_PX) + 2;
  }
  console.log(`  ${sheetName}: ${files.length}개 내장`);
  return ws;
}

// ---------- 4) 데이터 시트 복제 (스크린샷 링크 → 내부 이동 링크) ----------
function copySheet(srcWs: ExcelJS.Worksheet, name: string) {
  const ws = out.addWorksheet(name, { views: srcWs.views });
  ws.columns = (srcWs.columns ?? []).map((c) => ({ width: c?.width }));
  srcWs.eachRow({ includeEmpty: true }, (row, rn) => {
    const nr = ws.getRow(rn);
    if (row.height) nr.height = row.height;
    row.eachCell({ includeEmpty: true }, (cell, cn) => {
      const nc = nr.getCell(cn);
      const v = cell.value as unknown;
      if (v && typeof v === 'object' && 'hyperlink' in (v as Record<string, unknown>)) {
        const hv = v as { text?: string; hyperlink?: string };
        const link = decodeURIComponent(String(hv.hyperlink ?? ''));
        const m = link.match(/^(?:screenshots_url|screenshots_service|logo_refs|기준로고)\/(.+)$/);
        if (m) {
          const a = anchorOf.get(m[1]);
          // 외부 파일 링크 → 같은 파일 안의 이미지로 점프하는 내부 링크
          if (a) nc.value = { formula: `HYPERLINK("#'${a.sheet}'!B${a.row}","${hv.text ?? '보기'}")` } as ExcelJS.CellFormulaValue;
          else nc.value = hv.text ?? '';
        } else {
          nc.value = { text: String(hv.text ?? ''), hyperlink: String(hv.hyperlink ?? '') };
        }
      } else {
        nc.value = cell.value;
      }
      if (cell.font) nc.font = cell.font;
      if (cell.fill) nc.fill = cell.fill;
      if (cell.border) nc.border = cell.border;
      if (cell.alignment) nc.alignment = cell.alignment;
    });
    nr.commit();
  });
  for (const mc of Object.values((srcWs as unknown as { _merges?: Record<string, { model: unknown }> })._merges ?? {})) {
    const m = (mc as { model?: { top: number; left: number; bottom: number; right: number } }).model;
    if (m) { try { ws.mergeCells(m.top, m.left, m.bottom, m.right); } catch { /* 중복 무시 */ } }
  }
  if (srcWs.autoFilter) ws.autoFilter = srcWs.autoFilter;
  return ws;
}

console.log('이미지 압축·내장 중…');
await buildImageSheet(SH_URL, `${SRC}/screenshots_url`, 620, (f) => `[${f.replace(/\.png$/i, '')}] URL 접속 화면`);
await buildImageSheet(SH_SVC, `${SRC}/screenshots_service`, 620, (f) => `[${f.replace(/\.png$/i, '')}] 서비스 페이지 (과거 로고 발견)`);
if (REF_DIR) await buildImageSheet(SH_REF, `${SRC}/${REF_DIR}`, 320, (f) => f.replace(/\.png$/i, '').replace(/^old-/, '과거 로고 — ').replace(/^current$/, '현재 로고'));
await browser.close();

// 표지
const cover = out.addWorksheet('표지', { views: [{ showGridLines: false }] });
cover.columns = [{ width: 3 }, { width: 26 }, { width: 88 }];
cover.getCell('B2').value = '기아 월드와이드 사이트 점검 — 최종 결과';
cover.getCell('B2').font = F({ size: 17, bold: true });
cover.getCell('B3').value = `대상 150개 사이트 · 생성 ${new Date().toLocaleString('ko-KR')}`;
cover.getCell('B3').font = F({ size: 9, color: { argb: C.gray } });
cover.getCell('B5').value = '✔ 스크린샷이 이 파일 안에 모두 포함되어 있습니다. 별도 폴더나 압축 해제 없이 바로 확인하실 수 있습니다.';
cover.getCell('B5').font = F({ bold: true, color: { argb: 'FF1B7F3B' } });
let r = 7;
const hdr = cover.getRow(r++);
hdr.getCell(2).value = '시트'; hdr.getCell(3).value = '내용';
[2, 3].forEach((c) => { hdr.getCell(c).font = F({ bold: true, color: { argb: C.white } }); hdr.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.accent } } as ExcelJS.FillPattern; });
for (const [k, v] of [
  ['① URL 접속 상태', '150개 URL의 응답 상태·리다이렉트·사유 (스크린샷 열 클릭 시 해당 화면으로 이동)'],
  ['② 홈 로고(CI) 검사', '홈 화면 로고의 현재/과거 판정 및 근거'],
  ['③ 서비스 과거로고 발견', '발견 11건 — 유형(CI 사용 / 차량 사진) 구분, 교체 검토 대상 우선 배치'],
  ['④ 서비스 검사 처리 로그', '사이트별 점검 현황 (검사 페이지 수, 차단·미발견 사유)'],
  ['⑤ URL 검사 요약', '접속 상태 판정별 건수'],
  [SH_URL, 'URL 접속 화면 스크린샷 147장 (내장)'],
  [SH_SVC, '과거 로고가 발견된 서비스 페이지 스크린샷 (내장)'],
  [SH_REF, '판정 기준 로고 — 현재 1종 + 과거 5종 (내장)'],
] as [string, string][]) {
  const row = cover.getRow(r++);
  row.getCell(2).value = k; row.getCell(3).value = v;
  row.getCell(2).font = F({ bold: true }); row.getCell(3).font = F();
}
r++;
cover.getCell(`B${r}`).value = '※ 스크린샷 열을 클릭하면 같은 파일 안의 이미지 시트로 이동합니다. 원래 화면으로 돌아가려면 Alt+← 를 누르세요.';
cover.getCell(`B${r}`).font = F({ size: 9, italic: true, color: { argb: C.gray } });

// 데이터 시트 복제
const pick = (n: string) => srcWb.worksheets.find((w) => w.name === n);
for (const n of ['① URL 접속 상태', '② 홈 로고(CI) 검사', '③ 서비스 과거로고 발견', '④ 서비스 검사 처리 로그', '⑤ URL 검사 요약']) {
  const s = pick(n);
  if (s) copySheet(s, n);
}

// 시트 순서: 표지 → 데이터 → 이미지
out.worksheets.sort((a, b) => {
  const ord = (n: string) => n === '표지' ? 0 : /^[①②③④⑤]/.test(n) ? 1 : 2;
  return ord(a.name) - ord(b.name);
});
// ExcelJS는 orderNo로 정렬하므로 명시적으로 재지정
const order = ['표지', '① URL 접속 상태', '② 홈 로고(CI) 검사', '③ 서비스 과거로고 발견', '④ 서비스 검사 처리 로그', '⑤ URL 검사 요약', SH_URL, SH_SVC, SH_REF];
out.worksheets.forEach((ws) => { const i = order.indexOf(ws.name); if (i >= 0) ws.orderNo = i; });

await out.xlsx.writeFile(OUT_FILE);
const mb = (fs.statSync(OUT_FILE).size / 1024 / 1024).toFixed(1);
console.log('\n시트:', order.filter((n) => out.worksheets.some((w) => w.name === n)).join(' / '));
console.log('완료:', OUT_FILE, `(${mb}MB)`);
