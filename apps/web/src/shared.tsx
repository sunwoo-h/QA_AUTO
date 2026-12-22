/** 공용 컴포넌트·훅 */
import { useEffect, useState } from 'react';
import type { RunStats, Verdict } from '@oneweb-qa/shared';

/* ---------- 해시 라우터 ---------- */

export function useHashRoute(): string {
  const [route, setRoute] = useState(window.location.hash.slice(1) || '/');
  useEffect(() => {
    const onChange = () => setRoute(window.location.hash.slice(1) || '/');
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

/** 긴 줄표(U+2014)를 화면에 내보내지 않는다. 이 서비스의 문구 규칙이며, 이미 저장된 검사 결과나
 *  AI가 쓴 문장에 섞여 있는 것도 표시할 때 바꾼다. */
export function noDash(text: string): string {
  return text.replace(/\s*\u2014\s*/g, ' - ');
}

export function navigate(path: string): void {
  window.location.hash = path;
}

/* ---------- 판정 표시 ---------- */

/* ---------- 인포 툴팁 ---------- */

/** 옵션 라벨 옆 ⓘ 아이콘 — 호버/키보드 포커스 시 설명 말풍선 표시 */
export function InfoTip({ text }: { text: string }) {
  return (
    <span className="info-tip" tabIndex={0} aria-label={text} role="note">
      <span className="info-icon" aria-hidden="true">i</span>
      <span className="info-bubble">{text}</span>
    </span>
  );
}

/**
 * 판정 표시 라벨.
 * FAIL은 "검사 자체의 실패"가 아니라 "검사는 정상 수행됐고 페이지가 기준을 충족하지 못함"이므로
 * 오독을 막기 위해 '결함 발견'으로 표기한다. (검사 자체를 수행하지 못한 경우는 판정이 아니라
 * 잡 상태 ERROR = '검사 불능'으로 별도 표시)
 */
export const VERDICT_LABEL: Record<Verdict, string> = {
  PASS: '정상',
  FAIL: '결함 발견',
  DATA_ISSUE: '데이터 부족',
  NEEDS_REVIEW: '확인 필요',
};

export const VERDICT_DESC: Record<Verdict, string> = {
  FAIL: '검사는 정상 수행됐고, 페이지가 기준을 충족하지 못했습니다 (사이트 결함) - 조치 필요',
  DATA_ISSUE: '사이트 결함이 아니라 테스트 데이터 부족으로 판정된 항목입니다',
  NEEDS_REVIEW: '자동 판정이 어려워 사람의 확인이 필요한 항목입니다',
  PASS: '검사를 통과했습니다',
};

export const VERDICT_BADGE: Record<Verdict, string> = {
  PASS: 'badge-pass',
  FAIL: 'badge-fail',
  DATA_ISSUE: 'badge-data',
  NEEDS_REVIEW: 'badge-review',
};

export function VerdictBadge({ verdict }: { verdict: Verdict }) {
  return <span className={`badge ${VERDICT_BADGE[verdict]}`}>{VERDICT_LABEL[verdict]}</span>;
}

/** 시그니처 요소: 판정 비율 스트립 */
export function VerdictStrip({ stats }: { stats: Partial<RunStats> }) {
  const pass = stats.pass ?? 0;
  const fail = stats.fail ?? 0;
  const data = stats.dataIssue ?? 0;
  const review = stats.needsReview ?? 0;
  const total = pass + fail + data + review;
  if (total === 0) return <div className="verdict-strip" title="결과 없음" />;
  const pct = (n: number) => `${(n / total) * 100}%`;
  return (
    <div className="verdict-strip" title={`정상 ${pass} · 결함 발견 ${fail} · 데이터 부족 ${data} · 확인 필요 ${review}`}>
      {fail > 0 && <div className="seg-fail" style={{ width: pct(fail) }} />}
      {data > 0 && <div className="seg-data" style={{ width: pct(data) }} />}
      {review > 0 && <div className="seg-review" style={{ width: pct(review) }} />}
      {pass > 0 && <div className="seg-pass" style={{ width: pct(pass) }} />}
    </div>
  );
}

export function VerdictLegend({ stats }: { stats: Partial<RunStats> }) {
  const items: [string, number, string, string][] = [
    ['결함 발견', stats.fail ?? 0, 'var(--fail)', VERDICT_DESC.FAIL],
    ['데이터 부족', stats.dataIssue ?? 0, 'var(--data)', VERDICT_DESC.DATA_ISSUE],
    ['확인 필요', stats.needsReview ?? 0, 'var(--review)', VERDICT_DESC.NEEDS_REVIEW],
    ['정상', stats.pass ?? 0, 'var(--pass)', VERDICT_DESC.PASS],
  ];
  return (
    <div className="verdict-legend">
      {items.map(([label, count, color, desc]) => (
        <span className="item" key={label} title={desc}>
          <span className="dot" style={{ background: color }} />
          {label} <strong className="mono">{count}</strong>
        </span>
      ))}
    </div>
  );
}

export const STATUS_LABEL: Record<string, string> = {
  PENDING: '대기',
  DISCOVERING: '페이지 탐색 중',
  AWAITING_APPROVAL: '범위 승인 대기',
  RUNNING: '검사 진행 중',
  COMPLETED: '완료',
  FAILED: '실패',
  CANCELED: '취소됨',
};

export function StatusChip({ status }: { status: string }) {
  return <span className={`status-chip status-${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

export function formatDate(iso: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
