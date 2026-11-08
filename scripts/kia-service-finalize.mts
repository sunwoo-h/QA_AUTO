/** 서비스페이지 과거로고 검사 결과 후처리 + 엑셀 재생성 (일회성, QA 서비스 로직과 무관).
 *  발견 건을 두 유형으로 분류한다:
 *   · CI 사용      — 사이트가 디자인 요소로 쓴 과거 로고(헤더/푸터/배너 그래픽/워드마크) → 실제 교체 대상
 *   · 차량 사진    — 구형 차량 실물 사진에 붙은 타원 엠블럼(그릴/휠/보닛) → 사이트 CI 문제는 아님
 *  분류는 비전 AI가 남긴 판정 근거(detail) 텍스트로 수행한다.
 *  사용: npx tsx scripts/kia-service-finalize.mts   (findings.hwm.json 기준, 더 많은 쪽 자동 채택) */
import fs from 'node:fs';
import ExcelJS from 'exceljs';

const OUT = process.env.OUT_DIR ?? 'C:/Users/innocean/.claude/jobs/0cde59fd/tmp/kia-service';
type Snap = { findings: Record<string, unknown>[]; siteLog: Record<string, unknown>[] };
const read = (p: string): Snap | null => { try { const s = JSON.parse(fs.readFileSync(p, 'utf-8')) as Snap; return Array.isArray(s.siteLog) ? s : null; } catch { return null; } };
const a = read(`${OUT}/findings.json`), b = read(`${OUT}/findings.hwm.json`);
const snap = (a && b) ? (a.siteLog.length >= b.siteLog.length ? a : b) : (a ?? b);
if (!snap) { console.log('결과 파일이 없습니다.'); process.exit(1); }
const { findings, siteLog } = snap;

// 차량 실물 사진 신호: 로고가 "차에 부착"된 맥락(그릴/휠/보닛/범퍼/차량 전면·측면 등).
// 이게 잡히면 사이트 CI가 아니라 구형 모델 사진이므로 유형을 '차량 사진'으로 본다.
const CAR_SIG = /(그릴|라디에이터|스티어링|핸들|휠|보닛|본넷|범퍼|차량 전면|차량 측면|차량에|차 전면|차의 앞|전면부|측면에|차량\s*\S*\s*(전면|측면)|emblem|grille|steering|bonnet|bumper|wheel)/i;
// 간판·매장·인쇄물 등 "차가 아닌 실물"에 남은 과거 로고 → 브랜드 노출이므로 CI 사용으로 본다(간판 교체 대상).
const SIGNAGE_SIG = /(간판|외관|매장|대리점|전시장 간판|쇼룸 간판|현판|signage|storefront)/i;

const classify = (detail: string): 'CI 사용' | '차량 사진' => {
  if (SIGNAGE_SIG.test(detail)) return 'CI 사용';     // 간판/매장 외관의 과거 로고 = 브랜드 표기 문제
  if (CAR_SIG.test(detail)) return '차량 사진';        // 차량에 부착된 엠블럼 = 구형 모델 사진
  return 'CI 사용';
};

for (const f of findings) f.type = classify(String(f.detail ?? ''));
const ciCnt = findings.filter((f) => f.type === 'CI 사용').length;
const carCnt = findings.filter((f) => f.type === '차량 사진').length;

const C = { accent: 'FF1F4FD8', line: 'FFD9DDE3', white: 'FFFFFFFF', ink: 'FF171A21', warn: 'FFFDECEC', recheck: 'FFFFF6E0', zebra: 'FFF7F8FA', gray: 'FF6B7280' };
const thin: ExcelJS.Border = { style: 'thin', color: { argb: C.line } };
const bx = { top: thin, left: thin, bottom: thin, right: thin };
const f0 = (o: Partial<ExcelJS.Font> = {}): Partial<ExcelJS.Font> => ({ name: 'Arial', size: 10, color: { argb: C.ink }, ...o });
const fill = (x: string): ExcelJS.FillPattern => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: x } });
const hd = (row: ExcelJS.Row) => { row.eachCell((c) => { c.fill = fill(C.accent); c.font = f0({ bold: true, color: { argb: C.white } }); c.border = bx; c.alignment = { vertical: 'middle', wrapText: true }; }); row.height = 24; };
const wb = new ExcelJS.Workbook();

// 시트 0: 요약
const s0 = wb.addWorksheet('요약', { views: [{ showGridLines: false }] });
s0.columns = [{ width: 3 }, { width: 18 }, { width: 10 }, { width: 76 }];
s0.getCell('B2').value = '기아 서비스 페이지 — 과거 로고(CI) 검사 결과';
s0.getCell('B2').font = f0({ size: 15, bold: true });
s0.getCell('B3').value = `검사 사이트 ${siteLog.length}개 · 발견 ${findings.length}건 · 생성 ${new Date().toLocaleString('ko-KR')}`;
s0.getCell('B3').font = f0({ size: 9, color: { argb: C.gray } });
const h0 = s0.getRow(5); h0.getCell(2).value = '유형'; h0.getCell(3).value = '건수'; h0.getCell(4).value = '설명';
[2, 3, 4].forEach((c) => { h0.getCell(c).fill = fill(C.accent); h0.getCell(c).font = f0({ bold: true, color: { argb: C.white } }); h0.getCell(c).border = bx; });
const rows: [string, number, string][] = [
  ['CI 사용', ciCnt, '사이트가 디자인 요소로 사용한 과거 로고(헤더/푸터/배너 그래픽 등) — 실제 교체 검토 대상'],
  ['차량 사진', carCnt, '구형 차량 실물 사진에 부착된 타원 엠블럼(그릴/휠 등) — 사이트 CI 문제는 아님(참고용)'],
];
let rr = 6;
for (const [k, v, d] of rows) {
  const row = s0.getRow(rr++); row.getCell(2).value = k; row.getCell(3).value = v; row.getCell(4).value = d;
  [2, 3, 4].forEach((c) => { row.getCell(c).font = f0(); row.getCell(c).border = bx; });
  row.getCell(2).fill = fill(k === 'CI 사용' ? C.warn : C.recheck);
  row.getCell(2).font = f0({ bold: true, color: { argb: k === 'CI 사용' ? 'FFC92A2A' : C.ink } });
}
s0.getCell(`B${rr + 1}`).value = '※ 유형은 비전 AI 판정 근거 문장을 기준으로 자동 분류했습니다. "차량 사진"은 구형 모델 사진이 실린 것으로, 사이트 로고 교체 대상이 아닙니다.';
s0.getCell(`B${rr + 1}`).font = f0({ size: 9, color: { argb: C.gray } });

// 시트 1: 과거 로고 발견 페이지 (유형 구분)
const s1 = wb.addWorksheet('과거 로고 발견', { views: [{ state: 'frozen', ySplit: 1, showGridLines: false }] });
s1.columns = [
  { header: 'No', width: 5 }, { header: '국가/사이트', width: 20 }, { header: '유형', width: 11 },
  { header: '서비스 페이지 URL', width: 58 }, { header: '판정 근거(AI)', width: 62 }, { header: '스크린샷', width: 9 },
];
hd(s1.getRow(1));
// CI 사용을 위로 정렬(우선 검토 대상)
const sorted = [...findings].sort((x, y) => (x.type === y.type ? Number(x.no) - Number(y.no) : x.type === 'CI 사용' ? -1 : 1));
sorted.forEach((r, i) => {
  const row = s1.addRow([r.no, r.country, r.type, r.svcUrl, r.detail, '']);
  const isCI = r.type === 'CI 사용';
  row.eachCell((c) => { c.font = f0(); c.border = bx; c.alignment = { vertical: 'middle', wrapText: true }; c.fill = fill(isCI ? C.warn : i % 2 ? C.zebra : C.white); });
  const uc = row.getCell(4); uc.value = { text: String(r.svcUrl), hyperlink: String(r.svcUrl) }; uc.font = f0({ color: { argb: C.accent }, underline: true });
  row.getCell(3).font = f0({ bold: isCI, color: { argb: isCI ? 'FFC92A2A' : C.gray } });
  if (r.shot) { const sc = row.getCell(6); sc.value = { text: '열기', hyperlink: `screenshots/${r.shot}` }; sc.font = f0({ color: { argb: C.accent }, underline: true }); }
});
if (findings.length === 0) s1.addRow(['', '과거 로고 사용 페이지가 발견되지 않았습니다.', '', '', '', '']);
s1.autoFilter = { from: 'A1', to: 'F1' };

// 시트 2: 사이트별 처리 로그(차단/미발견 등 포함)
const s2 = wb.addWorksheet('사이트별 처리 로그', { views: [{ state: 'frozen', ySplit: 1, showGridLines: false }] });
s2.columns = [{ header: 'No', width: 5 }, { header: '국가/사이트', width: 20 }, { header: '홈 URL', width: 46 }, { header: '검사한 서비스 페이지 수', width: 20 }, { header: '결과', width: 42 }];
hd(s2.getRow(1));
siteLog.forEach((r, i) => {
  const row = s2.addRow([r.no, r.country, r.url, r.svcCount ?? '', r.result]);
  const res = String(r.result ?? '');
  const bg = res.includes('과거 로고') && !res.includes('없음') ? C.warn
    : (res.includes('차단') || res.includes('접속') || res.includes('미발견')) ? C.recheck
    : i % 2 ? C.zebra : undefined;
  row.eachCell((c) => { c.font = f0(); c.border = bx; c.alignment = { vertical: 'middle' }; if (bg) c.fill = fill(bg); });
  const uc = row.getCell(3); uc.value = { text: String(r.url), hyperlink: String(r.url) }; uc.font = f0({ color: { argb: C.accent }, underline: true });
});
s2.autoFilter = { from: 'A1', to: 'E1' };

const outFile = `${OUT}/기아_서비스페이지_과거로고_검사결과.xlsx`;
await wb.xlsx.writeFile(outFile);
console.log(`검사 사이트 ${siteLog.length}개 | 발견 ${findings.length}건 (CI 사용 ${ciCnt} · 차량 사진 ${carCnt})`);
console.log('엑셀:', outFile);
