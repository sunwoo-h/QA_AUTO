/**
 * GT/Local 분류 결과 엑셀 생성 (3개 시트: 요약 · GT 분류 · 판단 기준)
 * 서비스 디자인 토큰(코발트/잉크/헤어라인)을 그대로 사용해 산출물 톤을 통일한다.
 */
import ExcelJS from 'exceljs';
import { GT_CATALOG, type GtClassification, type SiteProfile } from '@oneweb-qa/shared';

export interface GtRow extends GtClassification {
  url: string;
  pathPattern: string;
  semanticName: string;
  /** 판정 출처: '사람 확정'(최우선) | '규칙'(콘텐츠 매칭). AI 제안은 분류가 아니라 주석(aiSuggestion)이다. */
  source: '규칙' | '사람 확정';
  /** 규칙 미분류 유형에 붙는 AI 제안 — 분류에 합산되지 않으며 사람이 확정해야 반영된다 */
  aiSuggestion: {
    typeId: string;
    typeName: string;
    confidence: 'high' | 'low';
    reason: string;
  } | null;
}

const C = {
  ink: 'FF171A21',
  accent: 'FF1F4FD8',
  line: 'FFD9DDE3',
  muted: 'FF6B7280',
  white: 'FFFFFFFF',
  gt: 'FFFFF1B8', // GT — 원본 수작업 문서의 노란 음영 관례를 부드럽게
  aiTint: 'FFEDF2FC', // AI 제안 있음(미확정 Local) — 연한 파랑
  zebra: 'FFF7F8FA',
};

const thin: ExcelJS.Border = { style: 'thin', color: { argb: C.line } };
const box: Partial<ExcelJS.Borders> = { top: thin, left: thin, bottom: thin, right: thin };

const fill = (argb: string): ExcelJS.FillPattern => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const font = (o: Partial<ExcelJS.Font> = {}): Partial<ExcelJS.Font> => ({ name: 'Arial', size: 10, color: { argb: C.ink }, ...o });

function styleHeader(row: ExcelJS.Row): void {
  row.eachCell((c) => {
    c.fill = fill(C.accent);
    c.font = font({ bold: true, color: { argb: C.white } });
    c.border = box;
    c.alignment = { vertical: 'middle' };
  });
  row.height = 20;
}

function styleDataRow(row: ExcelJS.Row, bg?: string): void {
  row.eachCell((c) => {
    c.font = font();
    c.border = box;
    c.alignment = { vertical: 'middle', wrapText: false };
    if (bg) c.fill = fill(bg);
  });
}

const KIND_LABEL: Record<GtRow['kind'], string> = {
  GT: 'GT',
  LOCAL: 'Local',
};

const vocabExamples = (terms: string[], max = 8): string =>
  terms.slice(0, max).join(', ') + (terms.length > max ? ' 외' : '');

export function buildGtWorkbook(profile: SiteProfile, rows: GtRow[]): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  const gt = rows.filter((r) => r.kind === 'GT').length;
  const local = rows.filter((r) => r.kind === 'LOCAL').length;
  const pct = (n: number) => (rows.length ? `${((n / rows.length) * 100).toFixed(1)}%` : '-');

  /* ---------- ① 요약 ---------- */
  const sum = wb.addWorksheet('요약', { views: [{ showGridLines: false }] });
  sum.columns = [{ width: 3 }, { width: 20 }, { width: 12 }, { width: 10 }, { width: 78 }];

  sum.getCell('B2').value = 'Global Template 분류 결과';
  sum.getCell('B2').font = font({ size: 16, bold: true });
  sum.getCell('B3').value = `${profile.name} · ${profile.baseUrl}`;
  sum.getCell('B3').font = font({ size: 10, color: { argb: C.muted } });
  sum.getCell('B4').value = `생성 시각: ${new Date().toLocaleString('ko-KR')}`;
  sum.getCell('B4').font = font({ size: 9, color: { argb: C.muted } });

  const header = sum.getRow(6);
  header.getCell(2).value = '구분';
  header.getCell(3).value = '페이지 수';
  header.getCell(4).value = '비율';
  header.getCell(5).value = '설명';
  for (let c = 2; c <= 5; c++) {
    const cell = header.getCell(c);
    cell.fill = fill(C.accent);
    cell.font = font({ bold: true, color: { argb: C.white } });
    cell.border = box;
  }
  header.height = 20;

  const summaryRows: [string, number, string, string | undefined][] = [
    ['GT', gt, '내부 기준 17종 Global Template — 페이지 콘텐츠(제목·H1 등) 기반 판정', C.gt],
    ['Local', local, 'GT에 해당하지 않는 마켓 자체 운영 페이지 전체', undefined],
  ];
  let r = 7;
  for (const [label, n, desc, bg] of summaryRows) {
    const row = sum.getRow(r++);
    row.getCell(2).value = label;
    row.getCell(3).value = n;
    row.getCell(4).value = pct(n);
    row.getCell(5).value = desc;
    for (let c = 2; c <= 5; c++) {
      const cell = row.getCell(c);
      cell.font = font();
      cell.border = box;
      if (bg) cell.fill = fill(bg);
    }
    row.getCell(3).alignment = { horizontal: 'right' };
    row.getCell(4).alignment = { horizontal: 'right' };
  }
  const totalRow = sum.getRow(r);
  totalRow.getCell(2).value = '합계';
  totalRow.getCell(3).value = rows.length;
  totalRow.getCell(4).value = '100%';
  for (let c = 2; c <= 5; c++) {
    const cell = totalRow.getCell(c);
    cell.font = font({ bold: true });
    cell.border = box;
  }
  totalRow.getCell(3).alignment = { horizontal: 'right' };
  totalRow.getCell(4).alignment = { horizontal: 'right' };
  sum.getCell(`B${r + 2}`).value = '※ 분류 기준과 유형별 판단 어휘는 "판단 기준" 시트를 참고하세요.';
  sum.getCell(`B${r + 2}`).font = font({ size: 9, color: { argb: C.muted } });

  /* ---------- ② GT 분류 (전체 URL) ---------- */
  const ws = wb.addWorksheet('GT 분류', { views: [{ state: 'frozen', ySplit: 1, showGridLines: false }] });
  ws.columns = [
    { header: 'No', key: 'no', width: 6 },
    { header: 'URL', key: 'url', width: 72 },
    { header: '페이지 유형 (URL 패턴)', key: 'pattern', width: 42 },
    { header: '유형 이름', key: 'name', width: 24 },
    { header: '분류', key: 'kind', width: 15 },
    { header: 'GT 유형', key: 'gtType', width: 27 },
    { header: '판정 출처', key: 'source', width: 10 },
    { header: 'AI 제안 (미확정)', key: 'aiSuggest', width: 30 },
    { header: '판단 근거', key: 'matched', width: 36 },
  ];
  styleHeader(ws.getRow(1));
  let no = 0;
  for (const row of rows) {
    no++;
    const added = ws.addRow({
      no,
      url: row.url,
      pattern: row.pathPattern,
      name: row.semanticName,
      kind: KIND_LABEL[row.kind],
      gtType: row.kind === 'LOCAL' ? '' : row.typeName,
      source: row.kind === 'LOCAL' && !row.matched ? '' : row.source,
      aiSuggest: row.aiSuggestion
        ? `${row.aiSuggestion.typeName} (${row.aiSuggestion.confidence === 'high' ? '확신' : '추정'})`
        : '',
      matched: row.matched ?? row.aiSuggestion?.reason ?? '',
    });
    styleDataRow(
      added,
      row.kind === 'GT' ? C.gt : row.aiSuggestion ? C.aiTint : no % 2 === 0 ? C.zebra : undefined,
    );
    if (row.kind !== 'LOCAL') added.getCell(5).font = font({ bold: true });
    if (row.aiSuggestion) added.getCell(8).font = font({ italic: true });
    if (row.source === '사람 확정') added.getCell(7).font = font({ bold: true });
    // URL은 클릭해서 바로 열 수 있게 하이퍼링크 + 링크 스타일
    const urlCell = added.getCell(2);
    urlCell.value = { text: row.url, hyperlink: row.url };
    urlCell.font = font({ color: { argb: C.accent }, underline: true });
  }
  ws.autoFilter = { from: 'A1', to: 'I1' };

  /* ---------- ③ 판단 기준 ---------- */
  const cr = wb.addWorksheet('판단 기준', { views: [{ showGridLines: false }] });
  cr.columns = [{ width: 3 }, { width: 6 }, { width: 30 }, { width: 12 }, { width: 46 }, { width: 64 }];

  cr.getCell('B2').value = '판단 기준';
  cr.getCell('B2').font = font({ size: 16, bold: true });
  cr.getCell('B3').value =
    '분류는 URL이 아니라 페이지 내부 콘텐츠(제목·H1·소제목·빵부스러기·본문 CTA)를 판단 어휘와 대조해 수행됩니다. ' +
    '같은 입력이면 항상 같은 결과가 나오는 결정적 규칙이며, AI는 판단 어휘의 현지어 번역(1회, 캐시)에만 사용됩니다.';
  cr.getCell('B3').font = font({ size: 10, color: { argb: C.muted } });

  // 범례
  const legend: [string, string, string | undefined][] = [
    ['GT', '내부 기준 17종 Global Template — 콘텐츠 매칭 또는 사람 확정으로 판정', C.gt],
    ['AI 제안 (미확정)', '규칙 미분류 페이지에 대한 AI 추정 — 분류는 Local로 유지되며, 사람이 확정해야 GT로 반영', C.aiTint],
    ['Local', 'GT 유형에 해당하지 않는 마켓 자체 운영 페이지', undefined],
  ];
  let lr = 5;
  for (const [label, desc, bg] of legend) {
    const row = cr.getRow(lr++);
    row.getCell(2).value = label;
    row.getCell(2).font = font({ bold: true });
    if (bg) row.getCell(2).fill = fill(bg);
    row.getCell(2).border = box;
    cr.mergeCells(lr - 1, 2, lr - 1, 3);
    row.getCell(4).value = desc;
    row.getCell(4).font = font({ size: 9, color: { argb: C.muted } });
    cr.mergeCells(lr - 1, 4, lr - 1, 6);
  }

  // 17종 기준표
  const th = cr.getRow(lr + 1);
  const titles = ['No', 'Global Template Page', '판단 어휘 (유형명·비고 기반, 영어 시드)', '비고 (하위 상세 페이지 참고용)'];
  titles.forEach((t, i) => {
    const cell = th.getCell(i + 2);
    cell.value = t;
    cell.fill = fill(C.accent);
    cell.font = font({ bold: true, color: { argb: C.white } });
    cell.border = box;
  });
  th.height = 20;
  let tr = lr + 2;
  const defs = [...GT_CATALOG].sort((a, b) => a.tableNo - b.tableNo);
  for (const def of defs) {
    const row = cr.getRow(tr++);
    row.getCell(2).value = def.tableNo;
    row.getCell(3).value = def.name;
    row.getCell(4).value = def.id === 'home' ? '기준 주소(사이트 홈) 그 자체 — 구조 판정' : vocabExamples(def.vocabulary);
    row.getCell(5).value = def.remarks ?? '';
    for (let c = 2; c <= 5; c++) {
      const cell = row.getCell(c);
      cell.font = font({ size: 9 });
      cell.border = box;
      cell.alignment = { vertical: 'top', wrapText: c >= 4 };
    }
    cr.mergeCells(tr - 1, 5, tr - 1, 6);
  }

  // 매칭 규칙 각주
  tr += 1;
  const notes = [
    '· 판단 어휘는 내부 기준표의 유형명과 비고에서만 나오며, 프로필 언어별로 AI가 번역·확장한 현지어 사전이 추가로 적용됩니다 (사전은 1회 생성 후 캐시 — 판정 자체는 항상 결정적 규칙).',
    '· 위치별 가중치: 제목/H1(5) > 빵부스러기(3) > 소제목(2) > 본문 CTA(1). 합산 5점 이상이면 GT로 판정합니다 — 페이지가 스스로를 그 유형이라 부르는 것이 가장 강한 증거입니다.',
    '· 공통 영역(헤더·GNB·푸터)의 텍스트는 수집 단계에서 배제되어 오판을 막습니다. 콘텐츠를 읽을 수 없는 페이지(빈 문서)는 미분류 Local로 남습니다.',
    '· 규칙이 분류하지 못한 페이지의 AI 제안은 "AI 제안 (미확정)" 열에만 표시됩니다 — 분류 수치에 합산되지 않으며, 검토 화면에서 사람이 확정해야 GT로 반영됩니다.',
  ];
  for (const note of notes) {
    cr.getCell(`B${tr}`).value = note;
    cr.getCell(`B${tr}`).font = font({ size: 9, color: { argb: C.muted } });
    cr.mergeCells(tr, 2, tr, 6);
    tr++;
  }

  return wb;
}
