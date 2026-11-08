/** 검사 결과 후처리 + 엑셀 재생성:
 *  403·타임아웃 등 자동화 차단으로 보이는 건을 "재확인 필요(자동 접속 차단)"로 재분류해
 *  진짜 오류(DNS 실패·5xx·빈 페이지)와 구분한다. */
import fs from 'node:fs';
import ExcelJS from 'exceljs';
const OUT = 'C:/Users/innocean/.claude/jobs/0cde59fd/tmp/kia-audit';
const results = JSON.parse(fs.readFileSync(`${OUT}/results.json`, 'utf-8')) as Record<string, unknown>[];

for (const r of results) {
  const reason = String(r.reason ?? '');
  const status = Number(r.status ?? 0);
  if (r.verdict === '정상' || r.verdict === '리다이렉트') continue;
  // WAF/봇 차단 신호: 403, 429, 타임아웃 → 사람 브라우저는 될 수 있으므로 재확인 대상
  if (status === 403 || status === 429 || /Timeout/i.test(reason)) {
    r.verdict = '재확인 필요';
    r.note = status === 403 || status === 429 ? '자동 접속 차단(WAF) 추정 — 브라우저로 재확인' : '응답 지연/타임아웃 — 브라우저로 재확인';
  } else if (/ERR_NAME_NOT_RESOLVED/i.test(reason)) {
    r.verdict = '접속 불가(DNS)';
    r.note = '도메인 조회 실패 — 사이트 폐쇄/도메인 만료 가능';
  } else if (status >= 500) {
    r.note = '서버 오류(5xx)';
  } else if (r.verdict === '비정상 콘텐츠') {
    r.note = '본문이 비어 있음 — 렌더 실패/빈 페이지 확인 필요';
  } else if (/ERR_NETWORK|ERR_CONNECTION|ERR_/i.test(reason)) {
    r.verdict = '접속 불가';
    r.note = '네트워크 오류 — 재확인';
  }
}

const C = { accent: 'FF1F4FD8', line: 'FFD9DDE3', white: 'FFFFFFFF', ink: 'FF171A21', warn: 'FFFDECEC', recheck: 'FFFFF6E0', zebra: 'FFF7F8FA' };
const thin: ExcelJS.Border = { style: 'thin', color: { argb: C.line } };
const box = { top: thin, left: thin, bottom: thin, right: thin };
const f = (o: Partial<ExcelJS.Font> = {}): Partial<ExcelJS.Font> => ({ name: 'Arial', size: 10, color: { argb: C.ink }, ...o });
const fill = (argb: string): ExcelJS.FillPattern => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const hdr = (row: ExcelJS.Row) => { row.eachCell((c) => { c.fill = fill(C.accent); c.font = f({ bold: true, color: { argb: C.white } }); c.border = box; c.alignment = { vertical: 'middle', wrapText: true }; }); row.height = 22; };

const wb = new ExcelJS.Workbook();

// 시트 0: 요약
const sum = wb.addWorksheet('요약', { views: [{ showGridLines: false }] });
sum.columns = [{ width: 3 }, { width: 22 }, { width: 10 }, { width: 70 }];
sum.getCell('B2').value = '기아 월드와이드 URL·로고(CI) 검사 결과'; sum.getCell('B2').font = f({ size: 15, bold: true });
sum.getCell('B3').value = `대상 ${results.length}개 사이트 · 생성 ${new Date().toLocaleString('ko-KR')}`; sum.getCell('B3').font = f({ size: 9, color: { argb: 'FF6B7280' } });
const cnt: Record<string, number> = {};
for (const r of results) cnt[String(r.verdict)] = (cnt[String(r.verdict)] ?? 0) + 1;
const hr = sum.getRow(5); hr.getCell(2).value = '판정'; hr.getCell(3).value = '건수'; hr.getCell(4).value = '설명';
[2, 3, 4].forEach((c) => { hr.getCell(c).fill = fill(C.accent); hr.getCell(c).font = f({ bold: true, color: { argb: C.white } }); hr.getCell(c).border = box; });
const desc: Record<string, string> = {
  '정상': '200 응답 + 정상 콘텐츠',
  '리다이렉트': '엑셀 표기와 다른 URL로 이동 (최종 URL 열 참조)',
  '재확인 필요': '자동 접속 차단(WAF)·타임아웃 — 실제 다운이 아닐 수 있어 브라우저 재확인 권장',
  '접속 불가': '네트워크 오류',
  '접속 불가(DNS)': '도메인 조회 실패 — 사이트 폐쇄 가능',
  '접속 오류': 'HTTP 5xx 등 서버 오류',
  '비정상 콘텐츠': '본문이 거의 비어 있음',
};
let rr = 6;
for (const [k, v] of Object.entries(cnt).sort((a, b) => b[1] - a[1])) {
  const row = sum.getRow(rr++); row.getCell(2).value = k; row.getCell(3).value = v; row.getCell(4).value = desc[k] ?? '';
  [2, 3, 4].forEach((c) => { row.getCell(c).font = f(); row.getCell(c).border = box; });
  if (k !== '정상' && k !== '리다이렉트') row.getCell(2).fill = fill(k === '재확인 필요' ? C.recheck : C.warn);
}
sum.getCell(`B${rr + 1}`).value = '※ 로고(CI) 검사는 "로고(CI) 검사" 시트에서 크롭 이미지를 육안 확인하세요 (자동 판정 신뢰도 낮아 크롭 제공).';
sum.getCell(`B${rr + 1}`).font = f({ size: 9, color: { argb: 'FF6B7280' } });

// 시트 1: URL 접속 상태
const s1 = wb.addWorksheet('URL 접속 상태', { views: [{ state: 'frozen', ySplit: 1, showGridLines: false }] });
s1.columns = [
  { header: 'No', width: 5 }, { header: '국가/사이트', width: 20 }, { header: '언어', width: 10 }, { header: 'URL 유형', width: 12 },
  { header: '원본 URL(엑셀 H열)', width: 44 }, { header: '판정', width: 15 }, { header: 'HTTP', width: 7 },
  { header: '리다이렉트', width: 9 }, { header: '최종 URL', width: 44 }, { header: '사유', width: 40 }, { header: '비고', width: 34 }, { header: '스크린샷', width: 9 },
];
hdr(s1.getRow(1));
results.forEach((r, i) => {
  const row = s1.addRow([r.no, r.country, r.lang, r.urlType, r.url, r.verdict, r.status, r.redirected, r.finalUrl ?? '', r.reason ?? '', r.note ?? '', '']);
  const v = String(r.verdict);
  const bg = v === '정상' || v === '리다이렉트' ? (i % 2 ? C.zebra : undefined) : v === '재확인 필요' ? C.recheck : C.warn;
  row.eachCell((c) => { c.font = f(); c.border = box; c.alignment = { vertical: 'middle' }; if (bg) c.fill = fill(bg); });
  const uc = row.getCell(5); uc.value = { text: String(r.url), hyperlink: String(r.url) }; uc.font = f({ color: { argb: C.accent }, underline: true });
  if (r.finalUrl && r.redirected === 'Y') { const fc = row.getCell(9); fc.value = { text: String(r.finalUrl), hyperlink: String(r.finalUrl) }; fc.font = f({ color: { argb: C.accent }, underline: true }); }
  if (v !== '정상' && v !== '리다이렉트') row.getCell(6).font = f({ bold: true, color: { argb: 'FFC92A2A' } });
  const sc = row.getCell(12); if (r.shot) { sc.value = { text: '열기', hyperlink: `screenshots/${r.shot}` }; sc.font = f({ color: { argb: C.accent }, underline: true }); }
});
s1.autoFilter = { from: 'A1', to: 'L1' };

// 시트 2: 로고(CI) 검사 — 비전 AI 판정 + 근거 + 원본 스크린샷 링크
const oldLogoCnt = results.filter((r) => r.logoVision === '과거').length;
const s2 = wb.addWorksheet('로고(CI) 검사', { views: [{ state: 'frozen', ySplit: 2, showGridLines: false }] });
const note = s2.addRow([`※ 로고(CI) 판정은 비전 AI가 전체 화면 스크린샷을 분석해 현재/과거/불명으로 판별한 결과입니다 (과거 로고 의심 ${oldLogoCnt}건). "과거"·"불명"은 "전체 화면" 링크로 직접 확인하세요. 기준 로고: C:\\Users\\innocean\\Desktop\\기아로고 폴더.`]);
s2.mergeCells(1, 1, 1, 6); note.getCell(1).font = f({ italic: true, color: { argb: 'FF6B7280' } }); note.height = 30;
const h2 = s2.addRow(['No', '국가/사이트', 'URL', 'AI 로고 판정', '판정 근거', '전체 화면']);
hdr(h2);
s2.columns.forEach((col, i) => { col.width = [5, 20, 42, 13, 52, 11][i]; });
results.forEach((r, i) => {
  const v = String(r.logoVision ?? '-');
  const row = s2.addRow([r.no, r.country, r.url, v, r.logoVisionDetail ?? '', '']);
  row.eachCell((c) => { c.font = f(); c.border = box; c.alignment = { vertical: 'middle', wrapText: false }; if (i % 2) c.fill = fill(C.zebra); });
  const uc = row.getCell(3); uc.value = { text: String(r.url), hyperlink: String(r.url) }; uc.font = f({ color: { argb: C.accent }, underline: true });
  if (v === '과거') { row.getCell(4).fill = fill(C.warn); row.getCell(4).font = f({ bold: true, color: { argb: 'FFC92A2A' } }); }
  else if (v === '불명' || v.includes('없음') || v.includes('실패')) row.getCell(4).fill = fill(C.recheck);
  if (r.shot) { const fc = row.getCell(6); fc.value = { text: '전체 화면', hyperlink: `screenshots/${r.shot}` }; fc.font = f({ color: { argb: C.accent }, underline: true }); }
});
s2.autoFilter = { from: 'A2', to: 'F2' };

// 요약 시트에 로고 판정 분포도 추가
const lv: Record<string, number> = {};
for (const r of results) lv[String(r.logoVision ?? '-')] = (lv[String(r.logoVision ?? '-')] ?? 0) + 1;
sum.getCell(`B${rr + 3}`).value = '로고(CI) 판정 (비전 AI): ' + Object.entries(lv).map(([k, v]) => `${k} ${v}`).join(' · ');
sum.getCell(`B${rr + 3}`).font = f({ size: 9, bold: true, color: { argb: oldLogoCnt > 0 ? 'FFC92A2A' : 'FF6B7280' } });

const outFile = `${OUT}/기아_월드와이드_검사결과.xlsx`;
await wb.xlsx.writeFile(outFile);
console.log('재분류 후 판정:', JSON.stringify(cnt));
console.log('엑셀 재생성:', outFile);
