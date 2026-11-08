/** 두 검사 결과를 하나의 최종 엑셀로 병합하고, 스크린샷까지 바탕화면 폴더로 복사한다 (일회성).
 *  · kia-audit    : URL 접속 상태 + 홈 로고(CI) 검사        → screenshots_url/
 *  · kia-service  : 서비스 페이지 과거 로고 검사            → screenshots_service/
 *  엑셀의 스크린샷 하이퍼링크를 복사 후 폴더 구조에 맞게 고쳐 쓴다(링크 깨짐 방지).
 *  사용: npx tsx scripts/kia-merge-final.mts */
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';

const TMP = 'C:/Users/innocean/.claude/jobs/0cde59fd/tmp';
const AUDIT = `${TMP}/kia-audit`;
const SVC = `${TMP}/kia-service`;
// 폴더·파일명에 공백을 쓰지 않는다 — 공백이 들어가면 엑셀 하이퍼링크가 %20으로 인코딩돼
// 일부 환경(압축 해제 도구·보안 정책)에서 경로를 못 찾는 사례가 있다.
const DEST = 'C:/Users/innocean/Desktop/기아_검사결과';
const DEST_URL_SHOTS = `${DEST}/screenshots_url`;
const DEST_SVC_SHOTS = `${DEST}/screenshots_service`;
const DEST_REFS = `${DEST}/logo_refs`;

for (const d of [DEST, DEST_URL_SHOTS, DEST_SVC_SHOTS, DEST_REFS]) fs.mkdirSync(d, { recursive: true });

// ---------- 1) 스크린샷·기준로고 복사 ----------
const copyDir = (src: string, dst: string): number => {
  if (!fs.existsSync(src)) return 0;
  let n = 0;
  for (const f of fs.readdirSync(src)) {
    const s = path.join(src, f);
    if (fs.statSync(s).isFile()) { fs.copyFileSync(s, path.join(dst, f)); n++; }
  }
  return n;
};
const nUrl = copyDir(`${AUDIT}/screenshots`, DEST_URL_SHOTS);
const nSvc = copyDir(`${SVC}/screenshots`, DEST_SVC_SHOTS);
const nRef = copyDir(`${AUDIT}/logo-refs`, DEST_REFS);
console.log(`스크린샷 복사: URL검사 ${nUrl}개 · 서비스검사 ${nSvc}개 · 기준로고 ${nRef}개`);

// ---------- 2) 엑셀 병합 ----------
const out = new ExcelJS.Workbook();
out.creator = 'QA 자동화';
out.created = new Date();

// 셀 값/스타일을 그대로 복제하되, 스크린샷 하이퍼링크 경로만 새 폴더 구조로 치환
const copySheet = (srcWs: ExcelJS.Worksheet, name: string, linkPrefix: string | null) => {
  const ws = out.addWorksheet(name, { views: srcWs.views, properties: srcWs.properties });
  // 열 너비
  ws.columns = (srcWs.columns ?? []).map((c) => ({ width: c?.width }));
  srcWs.eachRow({ includeEmpty: true }, (row, rn) => {
    const nr = ws.getRow(rn);
    if (row.height) nr.height = row.height;
    row.eachCell({ includeEmpty: true }, (cell, cn) => {
      const nc = nr.getCell(cn);
      const v = cell.value as unknown;
      // 하이퍼링크 셀: 스크린샷 상대경로면 새 폴더명으로 치환
      if (v && typeof v === 'object' && 'hyperlink' in (v as Record<string, unknown>)) {
        const hv = v as { text?: string; hyperlink?: string };
        let link = String(hv.hyperlink ?? '');
        if (linkPrefix && /^screenshots\//i.test(link)) link = link.replace(/^screenshots\//i, `${linkPrefix}/`);
        nc.value = { text: String(hv.text ?? ''), hyperlink: link };
      } else {
        nc.value = cell.value;
      }
      if (cell.font) nc.font = cell.font;
      if (cell.fill) nc.fill = cell.fill;
      if (cell.border) nc.border = cell.border;
      if (cell.alignment) nc.alignment = cell.alignment;
      if (cell.numFmt) nc.numFmt = cell.numFmt;
    });
    nr.commit();
  });
  // 병합 셀 복원
  for (const mc of Object.values((srcWs as unknown as { _merges?: Record<string, { model: unknown }> })._merges ?? {})) {
    const m = (mc as { model?: { top: number; left: number; bottom: number; right: number } }).model;
    if (m) { try { ws.mergeCells(m.top, m.left, m.bottom, m.right); } catch { /* 중복 무시 */ } }
  }
  if (srcWs.autoFilter) ws.autoFilter = srcWs.autoFilter;
  return ws;
};

// 표지 시트
const cover = out.addWorksheet('표지', { views: [{ showGridLines: false }] });
cover.columns = [{ width: 3 }, { width: 30 }, { width: 86 }];
const ink = 'FF171A21', gray = 'FF6B7280', accent = 'FF1F4FD8';
const F = (o: Partial<ExcelJS.Font> = {}): Partial<ExcelJS.Font> => ({ name: 'Arial', size: 10, color: { argb: ink }, ...o });
cover.getCell('B2').value = '기아 월드와이드 사이트 점검 — 최종 결과';
cover.getCell('B2').font = F({ size: 17, bold: true });
cover.getCell('B3').value = `대상 150개 사이트 · 생성 ${new Date().toLocaleString('ko-KR')}`;
cover.getCell('B3').font = F({ size: 9, color: { argb: gray } });

const guide: [string, string][] = [
  ['① URL 접속 상태', '150개 URL의 응답 상태(정상·리다이렉트·차단·접속불가)와 전체 화면 스크린샷'],
  ['② 홈 로고(CI) 검사', '각 사이트 홈 화면의 로고가 현재 CI인지 과거 CI인지 비전 AI 판정'],
  ['③ 서비스 과거로고 발견', '서비스 관련 페이지(사이트당 최대 8개) 전체에서 발견된 과거 로고 — 유형 구분'],
  ['④ 서비스 검사 처리 로그', '사이트별 서비스 페이지 검사 현황(검사 수·차단·미발견 등)'],
  ['⑤ URL 검사 요약', '접속 상태 판정별 건수 요약'],
];
let r = 5;
const gh = cover.getRow(r++);
gh.getCell(2).value = '시트'; gh.getCell(3).value = '내용';
[2, 3].forEach((c) => { gh.getCell(c).font = F({ bold: true, color: { argb: 'FFFFFFFF' } }); gh.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: accent } } as ExcelJS.FillPattern; });
for (const [k, v] of guide) {
  const row = cover.getRow(r++);
  row.getCell(2).value = k; row.getCell(3).value = v;
  row.getCell(2).font = F({ bold: true }); row.getCell(3).font = F();
}
r++;
cover.getCell(`B${r}`).value = '첨부 폴더';
cover.getCell(`B${r}`).font = F({ bold: true, size: 11 });
r++;
for (const [k, v] of [
  ['screenshots_url/', 'URL 접속 상태·홈 로고 검사의 전체 화면 스크린샷 (엑셀 "열기"·"전체 화면" 링크 대상)'],
  ['screenshots_service/', '서비스 페이지 과거 로고 발견 건의 스크린샷'],
  ['logo_refs/', '판정 기준으로 사용한 현재 로고 1종 + 과거 로고 5종'],
] as [string, string][]) {
  const row = cover.getRow(r++);
  row.getCell(2).value = k; row.getCell(3).value = v;
  row.getCell(2).font = F({ bold: true, color: { argb: accent } }); row.getCell(3).font = F({ size: 9, color: { argb: gray } });
}
r++;
cover.getCell(`B${r}`).value = '⚠ 스크린샷이 "파일을 찾을 수 없습니다" 오류로 열리지 않는 경우';
cover.getCell(`B${r}`).font = F({ bold: true, size: 11, color: { argb: 'FFC92A2A' } });
r++;
for (const line of [
  'ZIP 파일을 열어 엑셀만 더블클릭하면 임시 폴더에서 실행되어 이미지 폴더를 찾지 못합니다.',
  '→ 반드시 ZIP에서 "압축 풀기(모두 추출)"를 먼저 한 뒤, 풀린 폴더 안의 엑셀을 여세요.',
  '→ 엑셀과 screenshots_url / screenshots_service / logo_refs 폴더는 항상 같은 위치에 두어야 합니다.',
]) {
  const row = cover.getRow(r++);
  row.getCell(3).value = line;
  row.getCell(3).font = F({ size: 9, color: { argb: ink } });
}

// 원본 두 파일에서 시트 가져오기
const wbAudit = new ExcelJS.Workbook();
await wbAudit.xlsx.readFile(`${AUDIT}/기아_월드와이드_검사결과.xlsx`);
const wbSvc = new ExcelJS.Workbook();
await wbSvc.xlsx.readFile(`${SVC}/기아_서비스페이지_과거로고_검사결과.xlsx`);

const pick = (wb: ExcelJS.Workbook, n: string) => wb.worksheets.find((w) => w.name === n);
const s1 = pick(wbAudit, 'URL 접속 상태');
const s2 = pick(wbAudit, '로고(CI) 검사');
const s5 = pick(wbAudit, '요약');
const s3 = pick(wbSvc, '과거 로고 발견');
const s4 = pick(wbSvc, '사이트별 처리 로그');

if (s1) copySheet(s1, '① URL 접속 상태', 'screenshots_url');
if (s2) copySheet(s2, '② 홈 로고(CI) 검사', 'screenshots_url');
if (s3) copySheet(s3, '③ 서비스 과거로고 발견', 'screenshots_service');
if (s4) copySheet(s4, '④ 서비스 검사 처리 로그', null);
if (s5) copySheet(s5, '⑤ URL 검사 요약', null);

// 받는 사람이 ZIP에서 엑셀만 바로 열어 링크가 깨지는 일을 막기 위한 안내문
fs.writeFileSync(`${DEST}/★먼저 읽어주세요.txt`, [
  '기아 월드와이드 사이트 점검 결과',
  '================================',
  '',
  '[중요] 엑셀의 스크린샷 링크를 쓰려면 반드시 압축을 먼저 푸세요.',
  '',
  '  ZIP 안에서 엑셀만 더블클릭하면 임시 폴더에서 열려',
  '  "파일을 찾을 수 없습니다" 오류가 납니다.',
  '',
  '  올바른 방법:',
  '   1) ZIP 파일 우클릭 > "압축 풀기(모두 추출)"',
  '   2) 풀린 폴더를 열고 그 안의 엑셀 파일 실행',
  '',
  '[구성]',
  '  기아_월드와이드_점검_최종결과.xlsx  : 검사 결과 (6개 시트)',
  '  screenshots_url/                    : URL·홈 로고 검사 스크린샷',
  '  screenshots_service/                : 서비스 페이지 과거 로고 스크린샷',
  '  logo_refs/                          : 판정 기준 로고 (현재 1종 + 과거 5종)',
  '',
  '  엑셀과 위 폴더들은 항상 같은 위치에 함께 두어야 링크가 동작합니다.',
  '',
].join('\r\n'), 'utf-8');

const outFile = `${DEST}/기아_월드와이드_점검_최종결과.xlsx`;
await out.xlsx.writeFile(outFile);
console.log('시트:', out.worksheets.map((w) => w.name).join(' / '));
console.log('최종 엑셀:', outFile);
