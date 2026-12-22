/** Run 상세 — 승인 프리뷰(FR-8.2) / 모니터링(FR-8.3) / 결과(FR-8.4) */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { AISummary, Finding, LinkCheck, PageTemplate, QAJob, Run, WebVitalMetric, WebVitalRating } from '@oneweb-qa/shared';
import { WEB_VITAL_THRESHOLDS } from '@oneweb-qa/shared';
import { api, subscribeRunEvents } from '../api';
import { formatDate, InfoTip, navigate, noDash, StatusChip, VerdictBadge, VerdictLegend, VerdictStrip } from '../shared';

type TemplateRow = PageTemplate & {
  instanceCount: number;
  lostCount: number;
  isNew: boolean;
  sampleInstances: string[];
  /** 프로덕트 가이드(본문 검사)가 연결된 유형인지 */
  guideBound?: boolean;
  /** 대표 페이지로 뽑히는 수 (가이드가 연결된 유형만) */
  representativeCount?: number | null;
  representativeFeatures?: number | null;
  representativeUrls?: string[];
};

type ScopeMode = 'recommended' | 'full' | 'some';

/** 검사 범위 선택에 따른 페이지 수: 기본 점검 수와 가이드 검사 수(가이드가 없는 유형은 null) */
function scopeCounts(t: TemplateRow, sc: { mode: ScopeMode; size: number } | undefined): { pages: number; guide: number | null; guideUpTo: boolean } {
  const mode = sc?.mode ?? 'recommended';
  const pages = mode === 'some' ? Math.max(1, Math.min(sc?.size ?? 5, t.instanceCount)) : t.instanceCount;
  if (!t.guideBound) return { pages, guide: null, guideUpTo: false };
  const rep = t.instanceCount < 2 ? t.instanceCount : t.representativeCount ?? 1;
  if (mode === 'full') return { pages, guide: pages, guideUpTo: false };
  // 일부만: 뽑힌 N개 안에서 대표를 다시 고르므로 정확한 수는 실행 때 정해진다 (최대값만 표시)
  if (mode === 'some') return { pages, guide: Math.min(pages, rep), guideUpTo: pages < t.instanceCount && rep > 1 };
  return { pages, guide: rep, guideUpTo: false };
}

type FindingRow = Finding & { page: { url: string; semanticName: string; templateId: string } | null };

/** 진행 이벤트 → 피드 한 줄 (표시 대상이 아니면 null) */
function formatFeedLine(event: Record<string, unknown>): string | null {
  if (event.type === 'discovery.progress') return `[탐색] ${event.crawled}페이지 · ${event.url}`;
  if (event.type === 'job.update') return `[검사 ${event.done}/${event.total}] ${event.url}`;
  if (event.type === 'linkcheck.progress') return `[링크 검사] ${event.done}/${event.total}`;
  if (event.type === 'chrome.check')
    return `[공통 영역] 헤더·메뉴·푸터 목적지 ${event.checked}개 확인 (메뉴 ${event.menus}개 펼침, 버튼 ${event.buttons ?? 0}개 클릭 확인) · 문제 ${event.issues}건`;
  if (event.type === 'guide.progress') return `[프로덕트 가이드] ${event.message}${event.url ? ` · ${event.url}` : ''}`;
  return null;
}

type FeedEntry = { seq: number; text: string; type: string };

/** 정밀 재검사 시작 — 대상 URL 1페이지를 FULL + 딥 설정으로 즉시 재검사 (실행 전 확인) */
async function startDeepRecheck(originRunId: string, url: string) {
  const ok = window.confirm(
    `이 페이지를 정밀 재검사할까요?\n\n${url}\n\nFULL 레벨 + 딥 설정으로 즉시 새 검사가 시작됩니다 (수 분 소요).`,
  );
  if (!ok) return;
  try {
    const newRun = await api.post<Run>(`/api/runs/${originRunId}/deep-recheck`, { url });
    navigate(`/runs/${newRun.id}`);
  } catch (err) {
    window.alert(`정밀 재검사 시작 실패: ${(err as Error).message}`);
  }
}

/** 정밀 재검사 Run 배너 — 대상·원본 링크 + (완료 시) 원본 대비 재현 여부 요약 */
function DeepRecheckBanner({ run }: { run: Run }) {
  const target = run.deepTarget;
  const [compare, setCompare] = useState<{ repro: string[]; gone: string[]; fresh: string[] } | null>(null);

  useEffect(() => {
    if (!target?.originRunId || run.status !== 'COMPLETED') return;
    Promise.all([
      api.get<FindingRow[]>(`/api/runs/${run.id}/findings`),
      api.get<FindingRow[]>(`/api/runs/${target.originRunId}/findings`),
    ])
      .then(([cur, orig]) => {
        const isBad = (f: FindingRow) => f.verdict !== 'PASS';
        const curBad = new Set(cur.filter(isBad).map((f) => f.checkId));
        const origBad = new Set(orig.filter((f) => isBad(f) && f.page?.url === target.url).map((f) => f.checkId));
        const repro: string[] = [];
        const gone: string[] = [];
        const fresh: string[] = [];
        origBad.forEach((k) => (curBad.has(k) ? repro : gone).push(k));
        curBad.forEach((k) => {
          if (!origBad.has(k)) fresh.push(k);
        });
        setCompare({ repro, gone, fresh });
      })
      .catch(() => {});
  }, [run.id, run.status, target?.originRunId, target?.url]);

  if (!target) return null;
  return (
    <div className="card" style={{ border: '1px solid var(--accent)' }}>
      <h3 style={{ marginBottom: 4 }}>정밀 재검사</h3>
      <div className="muted" style={{ fontSize: 13 }}>
        대상 1페이지: <ExtLink url={target.url} className="mono" style={{ fontSize: 12 }} />
        {target.originRunId && (
          <>
            {' · '}
            <a href={`#/runs/${target.originRunId}`}>원본 실행 보기</a>
          </>
        )}
      </div>
      <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
        FULL 레벨 + 딥 설정(더보기·모달 탐색 강화, 응답 시간 3회 측정, 전 항목 스크린샷·Trace)으로 검사합니다.
      </div>
      {compare && (
        <div style={{ marginTop: 10 }}>
          <strong style={{ fontSize: 13 }}>원본 실행 대비 재현 여부:</strong>{' '}
          <span className="badge badge-fail">재현됨 {compare.repro.length}</span>{' '}
          <span className="badge badge-pass">미재현 {compare.gone.length}</span>{' '}
          <span className="badge badge-review">신규 {compare.fresh.length}</span>
          {(compare.gone.length > 0 || compare.fresh.length > 0) && (
            <div className="mono muted" style={{ fontSize: 11, marginTop: 4 }}>
              {compare.gone.length > 0 && <>미재현: {compare.gone.slice(0, 5).join(', ')}&nbsp;&nbsp;</>}
              {compare.fresh.length > 0 && <>신규: {compare.fresh.slice(0, 5).join(', ')}</>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 새 탭으로 열리는 외부 링크 (행 클릭 등 부모 이벤트와 겹치지 않게 전파 차단) */
function ExtLink({ url, className, style }: { url: string; className?: string; style?: CSSProperties }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className={className} style={style} onClick={(e) => e.stopPropagation()}>
      {url}
    </a>
  );
}

export default function RunPage({ runId }: { runId: string }) {
  const [run, setRun] = useState<Run | null>(null);
  const [profileName, setProfileName] = useState('');
  const [feed, setFeed] = useState<FeedEntry[]>([]);
  const [error, setError] = useState('');
  const [showStartUrls, setShowStartUrls] = useState(false);

  useEffect(() => {
    if (!run?.siteProfileId) return;
    api
      .get<{ name: string }>(`/api/site-profiles/${run.siteProfileId}`)
      .then((p) => setProfileName(p.name))
      .catch(() => setProfileName(''));
  }, [run?.siteProfileId]);

  const refresh = useCallback(() => {
    api.get<Run>(`/api/runs/${runId}`).then(setRun).catch((e) => setError((e as Error).message));
  }, [runId]);

  /** 이벤트를 seq 기준으로 중복 없이 병합 (과거 로그 + 실시간이 섞여 들어와도 안전) */
  const pushEvents = useCallback((events: Record<string, unknown>[]) => {
    setFeed((prev) => {
      const bySeq = new Map(prev.map((e) => [e.seq, e]));
      for (const event of events) {
        const seq = event.seq;
        if (typeof seq !== 'number' || bySeq.has(seq)) continue;
        const text = formatFeedLine(event);
        if (text) bySeq.set(seq, { seq, text, type: String(event.type) });
      }
      return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-100);
    });
  }, []);

  useEffect(() => {
    refresh();
    // 페이지 이탈/새로고침 후에도 진행 로그가 보이도록 서버 보관분 복원
    api.get<Record<string, unknown>[]>(`/api/runs/${runId}/eventlog`).then(pushEvents).catch(() => {});
    const unsubscribe = subscribeRunEvents(runId, (event) => {
      if (event.type === 'run.status' || event.type === 'summary.done' || event.type === 'job.update') refresh();
      pushEvents([event]);
    });
    const timer = setInterval(refresh, 3000); // SSE 보조 폴링
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [runId, refresh, pushEvents]);

  if (!run) return error ? <div className="error-box">{error}</div> : <p className="muted">불러오는 중…</p>;

  return (
    <>
      {error && <div className="error-box">{error}</div>}
      <div className="spread" style={{ marginBottom: 4 }}>
        <h1 className="page-title">
          실행 상세 <span className="mono muted" style={{ fontSize: 13 }}>{run.scopeLevel}</span>
        </h1>
        <div className="row">
          <StatusChip status={run.status} />
          {['DISCOVERING', 'RUNNING', 'AWAITING_APPROVAL', 'PENDING'].includes(run.status) && (
            <button
              className="btn btn-danger btn-sm"
              onClick={async () => {
                try {
                  setError('');
                  await api.post(`/api/runs/${runId}/cancel`);
                  refresh();
                } catch (err) {
                  setError(`취소 실패: ${(err as Error).message}`);
                }
              }}
            >
              취소
            </button>
          )}
          <button
            className="btn btn-danger btn-sm"
            onClick={async () => {
              if (!window.confirm('이 실행 기록과 결과·증적(스크린샷/Trace)을 모두 삭제할까요? 되돌릴 수 없습니다.')) return;
              try {
                setError('');
                await api.delete(`/api/runs/${runId}`);
                navigate('/results');
              } catch (err) {
                setError(`삭제 실패: ${(err as Error).message}`);
              }
            }}
          >
            삭제
          </button>
        </div>
      </div>
      <div className="page-desc">
        <div>
          {profileName && <strong>{profileName}</strong>}{profileName && ' · '}
          {formatDate(run.createdAt)} 시작
        </div>
        <button
          className="btn btn-ghost btn-sm"
          style={{ marginTop: 6, padding: '2px 6px', fontWeight: 600, fontSize: 12 }}
          onClick={() => setShowStartUrls((v) => !v)}
          aria-expanded={showStartUrls}
        >
          탐색 URL 목록 ({run.startUrls.length}) {showStartUrls ? '▾' : '▸'}
        </button>
        {showStartUrls && (
          <div className="url-list" style={{ marginTop: 8, background: '#fff' }}>
            {run.startUrls.map((u) => (
              <div key={u}>
                <ExtLink url={u} />
              </div>
            ))}
          </div>
        )}
      </div>

      {run.deepTarget && <DeepRecheckBanner run={run} />}
      {run.status === 'FAILED' && <div className="error-box">실행 실패: {run.error}</div>}
      {run.status === 'DISCOVERING' || run.status === 'PENDING' ? (
        <DiscoveryProgress feed={feed} run={run} />
      ) : run.status === 'AWAITING_APPROVAL' ? (
        <ApprovalView run={run} onApproved={refresh} />
      ) : run.status === 'RUNNING' ? (
        /* 검사 단계에서는 탐색 로그를 제외하고 검사 진행 로그부터 표시 */
        <RunningView run={run} feed={feed.filter((e) => e.type !== 'discovery.progress')} />
      ) : run.status === 'COMPLETED' ? (
        <ResultsView run={run} />
      ) : run.status === 'CANCELED' ? (
        <CanceledView run={run} />
      ) : null}
    </>
  );
}

/* ================= 탐색 중 ================= */

/** 탐색 모션 — 시작 페이지에서 링크를 따라가며 새 페이지가 발견되어 늘어나는 장면 */
function DiscoveryMotion() {
  return (
    <div className="dm" aria-hidden="true">
      <div className="dm-root">
        <span className="dm-ping" />
      </div>
      <div className="dm-link">
        <span className="dm-dot" />
      </div>
      <div className="dm-grid">
        {Array.from({ length: 8 }).map((_, i) => (
          <span key={i} className="dm-cell" style={{ animationDelay: `${i * 0.35}s` }} />
        ))}
      </div>
    </div>
  );
}

function DiscoveryProgress({ feed, run }: { feed: FeedEntry[]; run: Run }) {
  // 최신 탐색 이벤트에서 발견 페이지 수 추출 (표시용)
  const lastDiscovery = [...feed].reverse().find((e) => e.type === 'discovery.progress');
  const crawled = lastDiscovery?.text.match(/\[탐색\] (\d+)페이지/)?.[1];
  // 레이트 리밋 대기: 이 동안에는 진행이 멈추므로 "멈춘 것"과 구분해 남은 시간을 보여준다
  const backoff = run.stats.rateLimitBackoff;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!backoff?.untilEpochMs) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [backoff?.untilEpochMs]);
  const remainSec = backoff?.untilEpochMs ? Math.max(0, Math.ceil((backoff.untilEpochMs - now) / 1000)) : 0;
  const waiting = remainSec > 0;
  return (
    <div className="card">
      {waiting && (
        <div className="error-box" style={{ background: 'var(--warn-bg, #FFF6E0)', color: 'var(--ink, #171A21)', marginBottom: 12 }}>
          <strong>레이트 리밋 대기 중 - {Math.floor(remainSec / 60)}분 {remainSec % 60}초 후 재개</strong>
          <div style={{ fontSize: 13, marginTop: 4 }}>
            대상 사이트가 요청 과다(HTTP 429)로 접속을 거부해, 차단이 길어지지 않도록 탐색을 잠시 멈춘 상태입니다 (백오프 {backoff?.count}/{backoff?.max}회).
            대기 중에는 진행 수치가 늘지 않으며, 시간이 지나면 자동으로 이어서 탐색합니다.
          </div>
          <div style={{ fontSize: 12, marginTop: 4 }} className="muted">
            반복된다면 프로필 설정에서 요청 지연(requestDelayMs)을 늘리거나 동시성을 낮춰 주세요.
          </div>
        </div>
      )}
      <div className="progress-hero">
        <DiscoveryMotion />
        <h3>{waiting ? '탐색 일시 대기 중…' : '페이지 탐색 중…'}</h3>
        <p className="muted">시작 URL에서 링크를 따라가며 검사 대상 페이지를 수집하고 있습니다.</p>
        <div className="progress-caption">
          {crawled ? `지금까지 ${crawled}페이지 발견` : '탐색을 시작하고 있어요'} · 사이트 규모에 따라 몇 분 걸릴 수 있어요
        </div>
      </div>
      <LogToggle feed={feed} />
    </div>
  );
}

function LiveFeed({ feed }: { feed: FeedEntry[] }) {
  return (
    <div className="live-feed">
      {feed.length === 0 ? <div>시작 대기 중…</div> : feed.slice(-40).map((e) => <div key={e.seq}>{noDash(e.text)}</div>)}
    </div>
  );
}

/** 진행 로그 토글 — 기본은 접힘, 원할 때만 펼쳐 본다 (다른 아코디언과 같은 패턴) */
function LogToggle({ feed }: { feed: FeedEntry[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginTop: 14, textAlign: 'center' }}>
      <button className="btn btn-ghost btn-sm" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? '진행 로그 접기 ▾' : '진행 로그 보기 ▸'}
      </button>
      {open && (
        <div style={{ marginTop: 10, textAlign: 'left' }}>
          <LiveFeed feed={feed} />
        </div>
      )}
    </div>
  );
}

/* ================= 범위 승인 (FR-8.2) ================= */

/** GT/Local 분류 패널 — 탐색된 인벤토리를 Global Template(17종 단일 GT) 기준으로 분류.
 *  판정은 페이지 콘텐츠(제목·H1 등)를 판단 어휘와 대조하는 결정적 규칙으로 서버에서 수행. */
type GtPanelRow = {
  url: string;
  pathPattern: string;
  semanticName: string;
  kind: 'GT' | 'LOCAL';
  typeId: string | null;
  typeName: string | null;
  matched: string | null;
  source: '규칙' | '사람 확정';
  aiSuggestion: { typeId: string; typeName: string; confidence: 'high' | 'low'; reason: string } | null;
};

type GtDictInfo = {
  locale: string;
  generatedAt: string | null;
  types: { id: string; name: string; seed: string[]; localized: string[]; learned: string[] }[];
};

function GtClassificationPanel({ siteProfileId }: { siteProfileId: string }) {
  const [data, setData] = useState<{
    total: number;
    gt: number;
    local: number;
    aiSuggested: number;
    confirmed: number;
    unresolved: number;
    byType: { key: string; count: number }[];
    rows: GtPanelRow[];
  } | null>(null);
  const [catalog, setCatalog] = useState<{ id: string; name: string; tableNo: number }[]>([]);
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState(false);
  const [reviewAll, setReviewAll] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [aiRunning, setAiRunning] = useState(false);
  const [aiMessage, setAiMessage] = useState('');
  const [dictOpen, setDictOpen] = useState(false);
  const [dictInfo, setDictInfo] = useState<GtDictInfo | null>(null);
  const [dictGenerating, setDictGenerating] = useState(false);

  const load = useCallback(() => {
    api
      .get<typeof data>(`/api/site-profiles/${siteProfileId}/gt-classification`)
      .then(setData)
      .catch(() => setData(null));
  }, [siteProfileId]);
  useEffect(load, [load]);
  useEffect(() => {
    api.get<typeof catalog>('/api/gt-catalog').then(setCatalog).catch(() => {});
  }, []);

  // 유형(pathPattern) 단위로 축약 — 분류·확정은 유형 단위로 이뤄진다
  const templates = useMemo(() => {
    const seen = new Map<string, GtPanelRow & { pages: number }>();
    for (const r of data?.rows ?? []) {
      const cur = seen.get(r.pathPattern);
      if (cur) cur.pages++;
      else seen.set(r.pathPattern, { ...r, pages: 1 });
    }
    return [...seen.values()];
  }, [data]);

  async function saveConfirmations() {
    const decisions = Object.entries(drafts).map(([pathPattern, v]) => ({
      pathPattern,
      typeId: v === 'LOCAL' ? null : v,
    }));
    if (decisions.length === 0) return;
    setSaving(true);
    try {
      const res = await api.post<{ applied: number; learned: { keyword: string; typeName: string }[] }>(
        `/api/site-profiles/${siteProfileId}/gt-confirm`,
        { decisions },
      );
      setAiMessage(
        `확정 ${res.applied}건 저장` +
          (res.learned.length > 0
            ? ` · 키워드 ${res.learned.length}개 학습됨 (${res.learned
                .map((l) => `"${l.keyword}" → ${l.typeName}`)
                .join(', ')}) - 다음부터는 모든 프로필에서 규칙으로 분류됩니다.`
            : ''),
      );
      setDrafts({});
      load();
    } catch (err) {
      setAiMessage((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function clearConfirmation(pathPattern: string) {
    try {
      await api.post(`/api/site-profiles/${siteProfileId}/gt-confirm`, {
        decisions: [{ pathPattern, clear: true }],
      });
      load();
    } catch (err) {
      setAiMessage((err as Error).message);
    }
  }

  async function runAiClassify() {
    setAiRunning(true);
    setAiMessage('');
    try {
      const res = await api.post<{ suggested: number; candidates: number; message?: string }>(
        `/api/site-profiles/${siteProfileId}/gt-ai-classify`,
      );
      setAiMessage(
        res.message ?? `규칙 미분류 ${res.candidates}개 유형 중 ${res.suggested}개에 AI 제안이 추가되었습니다.`,
      );
      load();
    } catch (err) {
      setAiMessage((err as Error).message);
    } finally {
      setAiRunning(false);
    }
  }

  if (!data || data.total === 0) return null;
  return (
    <div className="merge-proposals">
      <div className="spread">
        <strong>Global Template(GT) 분류</strong>
        <span className="row">
          <button className="btn btn-sm" onClick={runAiClassify} disabled={aiRunning || data.unresolved === 0}
            title="규칙이 분류하지 못한 유형만 AI가 페이지 시그널(제목·CTA·폼)로 판단합니다 - 사내망 필요">
            {aiRunning ? <span className="spinner" aria-hidden="true" /> : null}
            {aiRunning ? ' AI 판정 중…' : `AI 보조 판정${data.unresolved ? ` (미분류 ${data.unresolved})` : ''}`}
          </button>
          <a className="btn" href={`/api/site-profiles/${siteProfileId}/gt-classification.xlsx`}>
            엑셀 다운로드
          </a>
        </span>
      </div>
      <p className="muted" style={{ margin: '4px 0 8px' }}>
        탐색된 {data.total}개 URL을 페이지 콘텐츠 기준으로 분류했습니다 - GT <strong>{data.gt}</strong>개 ·
        Local <strong>{data.local}</strong>개
        {(data.aiSuggested > 0 || data.confirmed > 0) && (
          <>
            {' '}(
            {data.aiSuggested > 0 && <>AI 제안 {data.aiSuggested}개 - 확정 전까지 Local로 집계</>}
            {data.aiSuggested > 0 && data.confirmed > 0 && ' · '}
            {data.confirmed > 0 && <>사람 확정 {data.confirmed}개</>}
            )
          </>
        )}.
        판정은 페이지 제목·H1 등 콘텐츠를 판단 어휘와 대조하는 규칙으로 수행됩니다 (URL 무관).
      </p>
      {aiMessage && <p className="muted" style={{ margin: '0 0 8px' }}>{aiMessage}</p>}
      <span className="row">
        <button className="btn btn-ghost btn-sm" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          유형별 집계 {open ? '▾' : '▸'}
        </button>
        <button className="btn btn-ghost btn-sm" onClick={() => setReview((v) => !v)} aria-expanded={review}>
          분류 검토·확정 {review ? '▾' : '▸'}
        </button>
        <button
          className="btn btn-ghost btn-sm"
          onClick={() => {
            setDictOpen((v) => !v);
            if (!dictOpen) {
              api.get<GtDictInfo>(`/api/site-profiles/${siteProfileId}/gt-dictionary`).then(setDictInfo).catch(() => setDictInfo(null));
            }
          }}
          aria-expanded={dictOpen}
        >
          판정 사전 {dictOpen ? '▾' : '▸'}
        </button>
      </span>
      {dictOpen && (
        <div style={{ marginTop: 8 }}>
          <div className="spread" style={{ marginBottom: 6 }}>
            <span className="muted" style={{ fontSize: 12 }}>
              {dictInfo?.generatedAt
                ? `현지어 사전 생성됨: ${new Date(dictInfo.generatedAt).toLocaleString('ko-KR')} (locale ${dictInfo.locale})`
                : '현지어 사전이 아직 없습니다 - 영어 시드만으로 판정 중입니다. 비영어 마켓은 사전 생성을 권장합니다.'}
            </span>
            <button
              className="btn btn-sm"
              disabled={dictGenerating}
              title="기준표의 영어 어휘를 이 프로필 언어로 AI 번역·확장합니다 (1회 생성 후 캐시 - 사내망 필요)"
              onClick={async () => {
                setDictGenerating(true);
                try {
                  const res = await api.post<{ types: number; terms: number }>(
                    `/api/site-profiles/${siteProfileId}/gt-dictionary/generate`,
                  );
                  setAiMessage(`현지어 사전 생성 완료 - ${res.types}개 유형, ${res.terms}개 어휘`);
                  api.get<GtDictInfo>(`/api/site-profiles/${siteProfileId}/gt-dictionary`).then(setDictInfo).catch(() => {});
                  load();
                } catch (err) {
                  setAiMessage((err as Error).message);
                } finally {
                  setDictGenerating(false);
                }
              }}
            >
              {dictGenerating ? '생성 중…' : 'AI로 현지어 사전 생성'}
            </button>
          </div>
          {dictInfo && (
            <table className="table">
              <thead>
                <tr>
                  <th>GT 유형</th>
                  <th>영어 시드 (기준표)</th>
                  <th>현지어 (AI 번역)</th>
                  <th>학습 어휘 (사람 확정)</th>
                </tr>
              </thead>
              <tbody>
                {dictInfo.types.map((t) => (
                  <tr key={t.id}>
                    <td>{t.name}</td>
                    <td className="muted" style={{ fontSize: 12 }}>{t.seed.join(', ')}</td>
                    <td style={{ fontSize: 12 }}>{t.localized.join(', ') || ' - '}</td>
                    <td style={{ fontSize: 12 }}>{t.learned.join(', ') || ' - '}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      {review && (
        <div style={{ marginTop: 8 }}>
          <div className="spread" style={{ marginBottom: 6 }}>
            <label className="row" style={{ gap: 0 }}>
              <input type="checkbox" checked={reviewAll} onChange={(e) => setReviewAll(e.target.checked)} />
              전체 유형 보기 (기본: AI 제안·미분류만)
            </label>
            <button className="btn btn-sm" onClick={saveConfirmations} disabled={saving || Object.keys(drafts).length === 0}>
              {saving ? '저장 중…' : `변경 ${Object.keys(drafts).length}건 확정 저장`}
            </button>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>페이지 유형</th>
                <th>페이지 수</th>
                <th>현재 분류</th>
                <th>출처</th>
                <th>GT 유형 지정</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {templates
                .filter((t) => reviewAll || t.aiSuggestion || (t.kind === 'LOCAL' && t.source !== '사람 확정'))
                .map((t) => (
                  <tr key={t.pathPattern}>
                    <td>
                      {t.semanticName}
                      <div className="mono muted" style={{ fontSize: 11 }}>{t.pathPattern}</div>
                    </td>
                    <td className="mono">{t.pages}</td>
                    <td>{t.kind === 'GT' ? 'GT' : 'Local'}</td>
                    <td>
                      <span
                        className="badge badge-muted"
                        title={t.aiSuggestion ? `AI 제안: ${t.aiSuggestion.typeName} - ${t.aiSuggestion.reason}` : t.matched ?? undefined}
                      >
                        {t.aiSuggestion
                          ? `AI 제안: ${t.aiSuggestion.typeName} (${t.aiSuggestion.confidence === 'high' ? '확신' : '추정'})`
                          : t.kind === 'GT'
                            ? t.source
                            : t.matched
                              ? '미분류(약한 신호)'
                              : '미분류'}
                      </span>
                    </td>
                    <td>
                      <select
                        className="input base-select"
                        style={{ minWidth: 190, padding: '4px 28px 4px 8px' }}
                        value={drafts[t.pathPattern] ?? t.aiSuggestion?.typeId ?? t.typeId ?? 'LOCAL'}
                        onChange={(e) => setDrafts((d) => ({ ...d, [t.pathPattern]: e.target.value }))}
                      >
                        <option value="LOCAL">Local (GT 아님)</option>
                        {catalog.map((c) => (
                          <option key={c.id} value={c.id}>{c.tableNo}. {c.name}</option>
                        ))}
                      </select>
                    </td>
                    <td>
                      {t.source === '사람 확정' ? (
                        <button className="btn btn-ghost btn-sm" onClick={() => clearConfirmation(t.pathPattern)} title="확정을 해제하고 규칙/AI 판정으로 되돌립니다">
                          해제
                        </button>
                      ) : drafts[t.pathPattern] === undefined ? (
                        <button
                          className="btn btn-ghost btn-sm"
                          onClick={() =>
                            setDrafts((d) => ({ ...d, [t.pathPattern]: t.aiSuggestion?.typeId ?? t.typeId ?? 'LOCAL' }))
                          }
                          title={t.aiSuggestion ? 'AI 제안대로 확정 목록에 담습니다' : '현재 분류 그대로 확정 목록에 담습니다'}
                        >
                          확정
                        </button>
                      ) : (
                        <span className="muted" style={{ fontSize: 12 }}>저장 대기</span>
                      )}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
          <p className="muted" style={{ margin: '6px 0 0', fontSize: 12 }}>
            드롭다운으로 유형을 바꾸거나 "확정" 버튼으로 현재 분류를 담은 뒤 저장하면 "사람 확정"이 되어
            규칙·AI 판정보다 우선 적용됩니다.
          </p>
        </div>
      )}
      {open && (
        <table className="table" style={{ marginTop: 8 }}>
          <thead>
            <tr>
              <th>구분</th>
              <th>GT 유형</th>
              <th>URL 수</th>
            </tr>
          </thead>
          <tbody>
            {data.byType
              .sort((a, b) => b.count - a.count)
              .map(({ key, count }) => (
                <tr key={key}>
                  <td>GT</td>
                  <td>{key.slice(key.indexOf(':') + 1)}</td>
                  <td className="mono">{count}</td>
                </tr>
              ))}
            <tr>
              <td>Local</td>
              <td className="muted">GT 외 전체</td>
              <td className="mono">{data.local}</td>
            </tr>
          </tbody>
        </table>
      )}
    </div>
  );
}

/** 구조 지문 병합 제안 — 화면 구조가 동일한 경로들을 하나의 유형으로 묶자는 제안.
 *  저장하면 프로필 규칙(paramRules.pathMergeGroups)이 되어 다음 탐색부터 결정적으로 적용된다. */
function MergeProposals({ run }: { run: Run }) {
  const proposals = run.stats.structureMergeProposals ?? [];
  const [selected, setSelected] = useState<Record<number, boolean>>({});
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (proposals.length === 0) return null;
  const count = proposals.filter((_, i) => selected[i]).length;

  async function save() {
    setSaving(true);
    setError('');
    try {
      await api.post(`/api/site-profiles/${run.siteProfileId}/merge-groups`, {
        groups: proposals.filter((_, i) => selected[i]),
      });
      setSaved(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="merge-proposals">
      <div className="spread">
        <strong>같은 유형으로 보이는 페이지 그룹</strong>
        {!saved && (
          <button className="btn" onClick={save} disabled={saving || count === 0}>
            {saving ? '저장 중…' : `선택 ${count}건을 병합 규칙으로 저장`}
          </button>
        )}
      </div>
      <p className="muted" style={{ margin: '4px 0 10px' }}>
        화면 구조가 동일해 하나의 페이지 유형으로 보이는 경로들입니다. 저장하면 이 프로필의 규칙이 되어
        다음 탐색부터 자동으로 묶입니다.
      </p>
      {saved ? (
        <p className="muted" style={{ margin: 0 }}>저장되었습니다 - 다음 탐색부터 적용됩니다.</p>
      ) : (
        proposals.map((paths, i) => (
          <label key={i} className="row merge-proposal-row">
            <input
              type="checkbox"
              checked={!!selected[i]}
              onChange={(e) => setSelected((s) => ({ ...s, [i]: e.target.checked }))}
            />
            <span className="mono">{paths.join('  ·  ')}</span>
          </label>
        ))
      )}
      {error && <div className="error-box">{error}</div>}
    </div>
  );
}

function ApprovalView({ run, onApproved }: { run: Run; onApproved: () => void }) {
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  // 유형별 검사 범위 (선택 하나로 통합):
  //  recommended 권장      - 기본 점검은 전체 페이지, 프로덕트 가이드 검사는 대표 페이지만
  //  full        전부 정밀 - 기본 점검도 가이드 검사도 전체 페이지
  //  some        일부만    - 기본 점검을 N개만, 가이드 검사는 그 안의 대표
  const [scope, setScope] = useState<Record<string, { mode: ScopeMode; size: number }>>({});
  const [editingName, setEditingName] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [saveSettings, setSaveSettings] = useState(true);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // 아코디언: 템플릿별 펼침 상태 + URL 목록 (첫 펼침 때 로드)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [instanceUrls, setInstanceUrls] = useState<Record<string, string[] | 'loading'>>({});

  function toggleUrls(templateId: string) {
    const open = !expanded[templateId];
    setExpanded((e) => ({ ...e, [templateId]: open }));
    if (open && instanceUrls[templateId] === undefined) {
      setInstanceUrls((m) => ({ ...m, [templateId]: 'loading' }));
      api
        .get<string[]>(`/api/templates/${templateId}/instances`)
        .then((urls) => setInstanceUrls((m) => ({ ...m, [templateId]: urls })))
        .catch(() => setInstanceUrls((m) => ({ ...m, [templateId]: [] })));
    }
  }

  useEffect(() => {
    api.get<TemplateRow[]>(`/api/runs/${run.id}/templates`).then((rows) => {
      const active = rows.filter((t) => t.instanceCount > 0);
      setTemplates(active);
      setChecked(Object.fromEntries(active.map((t) => [t.id, true])));
      // 저장된 설정을 통합 선택으로 옮긴다: N개 샘플링 → 일부만, 가이드 전체 → 전부 정밀, 그 밖은 권장
      setScope(
        Object.fromEntries(
          active.map((t) => {
            const mode: ScopeMode = t.samplingStrategy === 'SAMPLE_N' ? 'some' : t.guideBound && t.guideSampling === 'ALL' ? 'full' : 'recommended';
            return [t.id, { mode, size: t.sampleSize }];
          }),
        ),
      );
    });
  }, [run.id]);

  async function saveName(templateId: string) {
    await api.patch(`/api/templates/${templateId}`, { semanticName: nameDraft });
    setTemplates((list) => list.map((t) => (t.id === templateId ? { ...t, semanticName: nameDraft } : t)));
    setEditingName(null);
  }

  async function approve() {
    setError('');
    setSubmitting(true);
    try {
      const templateIds = templates.filter((t) => checked[t.id]).map((t) => t.id);
      const samplingOverrides = templateIds.map((id) => {
        const sc = scope[id] ?? { mode: 'recommended' as ScopeMode, size: 5 };
        return {
          templateId: id,
          samplingStrategy: sc.mode === 'some' ? ('SAMPLE_N' as const) : ('ALL' as const),
          sampleSize: Math.max(1, sc.size),
          guideSampling: sc.mode === 'full' ? ('ALL' as const) : ('REPRESENTATIVE' as const),
        };
      });
      await api.post(`/api/runs/${run.id}/approve`, { templateIds, samplingOverrides, saveSettings });
      // 성공 시 버튼을 다시 풀지 않는다 — 화면이 검사 진행 화면으로 바뀔 때까지 잠가 중복 승인을 막는다
      onApproved();
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  }

  const selectedCount = templates.filter((t) => checked[t.id]).length;
  const selected = templates.filter((t) => checked[t.id]);
  const pageEstimate = selected.reduce((sum, t) => sum + scopeCounts(t, scope[t.id]).pages, 0);
  const guideEstimate = selected.reduce((sum, t) => sum + (scopeCounts(t, scope[t.id]).guide ?? 0), 0);
  const hasGuide = templates.some((t) => t.guideBound);
  const setAllScope = (mode: ScopeMode) => setScope((cur) => Object.fromEntries(templates.map((t) => [t.id, { mode, size: cur[t.id]?.size ?? 5 }])));

  return (
    <div className="card">
      <div className="spread">
        <h3>검사 범위 승인</h3>
        <span className="muted">
          페이지 유형 {selectedCount}/{templates.length}개 선택 · 기본 점검 <strong className="mono">{pageEstimate}</strong>페이지
          {hasGuide && (
            <>
              {' '}· 프로덕트 가이드 검사 <strong className="mono">{guideEstimate}</strong>페이지
            </>
          )}
        </span>
      </div>
      <p className="muted" style={{ margin: '6px 0 14px' }}>
        발견된 페이지 유형 목록입니다. 검사에서 뺄 유형은 체크를 해제하세요. 이름을 클릭하면 알기 쉬운 명칭으로 바꿀 수 있어요.
      </p>

      {run.stats.excludeErrorPages && (
        <div className="merge-proposals" style={{ padding: '10px 16px' }}>
          <strong>링크 오류 제외 모드로 탐색된 실행입니다</strong>
          <span className="muted">
            {' '} - HTTP 오류(4xx/5xx) 페이지 {run.stats.excludedErrorPages ?? 0}건이 목록에서 제외되었습니다.
            QA 검사 목적이라면 이 옵션을 끄고 재탐색해 주세요 (404 검사가 필요하므로).
          </span>
        </div>
      )}
      {(run.stats.crawlFailures ?? 0) > 0 &&
        (run.stats.crawlFailures ?? 0) >= Math.max(5, (run.stats.crawlAttempts ?? 0) * 0.1) && (
          <div className="error-box">
            탐색 중 페이지 로드 실패가 많았습니다 - 시도 {run.stats.crawlAttempts}회 중{' '}
            {run.stats.crawlFailures}회 실패
            {run.stats.sitemapSeeded !== undefined && <> (사이트맵 시드 {run.stats.sitemapSeeded}건)</>}.
            대상 사이트의 자동화 차단(WAF)일 수 있으니, 안전장치의 요청 간 지연을 늘려 재탐색을 권장합니다.
          </div>
        )}
      <GtClassificationPanel siteProfileId={run.siteProfileId} />
      <MergeProposals run={run} />

      <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginBottom: 8, fontSize: 12 }}>
        <span className="muted">검사 범위 한 번에 바꾸기</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAllScope('recommended')}>전체 권장</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAllScope('full')}>전체 전부 정밀</button>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th></th>
            <th>페이지 명칭</th>
            <th>URL 패턴</th>
            <th>페이지 수</th>
            <th>
              검사 범위{' '}
              <InfoTip text="권장: 기본 점검(접속·오류·이미지 등)은 모든 페이지에서 하고, 프로덕트 가이드 검사는 화면 구성이 서로 다른 대표 페이지에서만 합니다. 전부 정밀: 가이드 검사도 모든 페이지에서 합니다(시간과 AI 비용이 페이지 수만큼 늘어납니다). 일부만: 정한 개수의 페이지만 검사합니다." />
            </th>
            <th>페이지 구분 파라미터</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {templates.map((t) => (
            <Fragment key={t.id}>
            <tr>
              <td>
                <input
                  type="checkbox"
                  checked={!!checked[t.id]}
                  onChange={(e) => setChecked((c) => ({ ...c, [t.id]: e.target.checked }))}
                  aria-label={`${t.semanticName} 포함`}
                />
              </td>
              <td>
                {editingName === t.id ? (
                  <span className="row">
                    <input
                      className="input"
                      style={{ width: 180 }}
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && saveName(t.id)}
                      autoFocus
                    />
                    <button className="btn btn-ghost btn-sm" onClick={() => saveName(t.id)}>저장</button>
                  </span>
                ) : (
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ border: 'none', padding: '2px 4px', fontWeight: 600 }}
                    title="클릭해서 명칭 수정"
                    onClick={() => {
                      setEditingName(t.id);
                      setNameDraft(t.semanticName);
                    }}
                  >
                    {t.semanticName} ✎
                  </button>
                )}
              </td>
              <td className="mono">{t.pathPattern}</td>
              <td>
                <button
                  className="btn btn-ghost btn-sm mono"
                  style={{ padding: '2px 6px' }}
                  onClick={() => toggleUrls(t.id)}
                  aria-expanded={!!expanded[t.id]}
                  title="탐색된 페이지 URL 보기"
                >
                  {t.instanceCount} {expanded[t.id] ? '▾' : '▸'}
                </button>
              </td>
              <td>
                {(() => {
                  const sc = scope[t.id] ?? { mode: 'recommended' as ScopeMode, size: 5 };
                  const n = scopeCounts(t, sc);
                  return (
                    <span className="row" style={{ flexWrap: 'nowrap', gap: 8 }}>
                      <select
                        className="input"
                        style={{ width: 112 }}
                        value={sc.mode}
                        onChange={(e) => setScope((cur) => ({ ...cur, [t.id]: { mode: e.target.value as ScopeMode, size: cur[t.id]?.size ?? 5 } }))}
                        aria-label={`${t.semanticName} 검사 범위`}
                      >
                        <option value="recommended">권장</option>
                        {t.guideBound && t.instanceCount >= 2 && <option value="full">전부 정밀</option>}
                        {t.instanceCount >= 2 && <option value="some">일부만</option>}
                      </select>
                      {sc.mode === 'some' && (
                        <input
                          type="number"
                          min={1}
                          max={t.instanceCount}
                          className="input mono"
                          style={{ width: 64 }}
                          // 0은 "입력 중 빈칸": 지우는 동안 1을 강제로 채우지 않고, 칸을 벗어날 때 1로 되돌린다
                          value={sc.size > 0 ? sc.size : ''}
                          onChange={(e) => {
                            const v = Math.floor(Number(e.target.value));
                            const size = e.target.value === '' || !Number.isFinite(v) || v < 1 ? 0 : Math.min(v, t.instanceCount);
                            setScope((cur) => ({ ...cur, [t.id]: { mode: 'some', size } }));
                          }}
                          onBlur={() => setScope((cur) => ((cur[t.id]?.size ?? 0) > 0 ? cur : { ...cur, [t.id]: { mode: 'some', size: 1 } }))}
                          aria-label={`${t.semanticName} 검사할 페이지 수`}
                        />
                      )}
                      <span className="muted" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                        {n.pages}개 점검
                        {n.guide !== null && (
                          <>
                            {' '}· 가이드 {n.guideUpTo ? '최대 ' : ''}
                            {n.guide}개
                          </>
                        )}
                      </span>
                    </span>
                  );
                })()}
              </td>
              <td>
                {t.identityParams.length > 0 ? (
                  t.identityParams.map((p) => (
                    <span key={p} className="badge badge-muted mono" style={{ marginRight: 4 }}>
                      {p}
                    </span>
                  ))
                ) : (
                  <span className="muted">-</span>
                )}
              </td>
              <td>
                {t.isNew && <span className="badge badge-new">신규</span>}{' '}
                {t.lostCount > 0 && <span className="badge badge-muted">소실 {t.lostCount}</span>}
              </td>
            </tr>
            {expanded[t.id] && (
              <tr>
                <td colSpan={7} style={{ padding: '10px 8px' }}>
                  {instanceUrls[t.id] === 'loading' || instanceUrls[t.id] === undefined ? (
                    <div className="muted" style={{ padding: 8 }}>URL 불러오는 중…</div>
                  ) : (
                    <div className="url-list">
                      {(instanceUrls[t.id] as string[]).map((url) => (
                        <div key={url}>
                          <a href={url} target="_blank" rel="noreferrer">{url}</a>
                          {(t.representativeUrls ?? []).includes(url) && (
                            <span className="badge badge-muted" style={{ marginLeft: 8 }} title="프로덕트 가이드 검사를 받는 대표 페이지입니다 (권장 범위일 때)">
                              가이드 검사 대표
                            </span>
                          )}
                        </div>
                      ))}
                      {(instanceUrls[t.id] as string[]).length === 0 && <div className="muted">URL 없음</div>}
                    </div>
                  )}
                </td>
              </tr>
            )}
            </Fragment>
          ))}
        </tbody>
      </table>

      {error && <div className="error-box">{error}</div>}

      <div className="row" style={{ marginTop: 16 }}>
        <button className="btn btn-primary" onClick={approve} disabled={submitting || selectedCount === 0}>
          {submitting ? '시작하는 중…' : `이 범위로 QA 실행 (${pageEstimate}페이지)`}
        </button>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" checked={saveSettings} onChange={(e) => setSaveSettings(e.target.checked)} />
          이 설정을 저장해 다음 실행에도 사용
        </label>
      </div>
    </div>
  );
}

/* ================= 실행 중 (FR-8.3) ================= */

function RunningView({ run, feed }: { run: Run; feed: FeedEntry[] }) {
  const pct = run.stats.jobsTotal ? Math.round((run.stats.jobsDone / run.stats.jobsTotal) * 100) : 0;

  // 실시간 남은 시간 추정: 실제 처리 속도(완료 페이지 수 / 경과 시간) 기반 — 진행될수록 정확해짐
  const samplesRef = useRef<{ t: number; done: number }[]>([]);
  useEffect(() => {
    const done = run.stats.jobsDone;
    const samples = samplesRef.current;
    if (samples.length === 0 || samples[samples.length - 1].done !== done) {
      samples.push({ t: Date.now(), done });
      if (samples.length > 30) samples.shift();
    }
  }, [run.stats.jobsDone]);

  // 지금 프로덕트 가이드 검사 중이면 진행 문구를 진행률 아래에 바로 보여준다 (로그를 펼치지 않아도 보이게)
  const lastEntry = feed[feed.length - 1];
  const lastGuide = lastEntry?.type === 'guide.progress' && !/검사 (완료|실패|건너뜀)/.test(lastEntry.text) ? lastEntry : null;

  let etaText: string | null = null;
  const samples = samplesRef.current;
  if (samples.length >= 2) {
    const first = samples[0];
    const last = samples[samples.length - 1];
    const doneDelta = last.done - first.done;
    const elapsedSec = (last.t - first.t) / 1000;
    if (doneDelta > 0 && elapsedSec > 3) {
      const remainSec = (run.stats.jobsTotal - last.done) * (elapsedSec / doneDelta);
      etaText = remainSec < 90 ? `약 ${Math.max(10, Math.round(remainSec / 10) * 10)}초` : `약 ${Math.ceil(remainSec / 60)}분`;
    }
  }

  return (
    <div className="card">
      <div className="progress-hero">
        <QaMotion />
        <h3>검사 진행 중…</h3>
        <p className="muted">페이지마다 L0 접속부터 차례로 검사하고 결과를 기록하고 있습니다.</p>
        <div className="progress-track" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className="progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="progress-caption">
          {run.stats.jobsTotal
            ? `${run.stats.jobsDone}/${run.stats.jobsTotal} 페이지 완료 (${pct}%) · 예상 남은 시간: ${etaText ?? '계산 중…'}`
            : '검사 준비 중… (프로덕트 가이드 문서 로드 등)'}
        </div>
        {lastGuide && (
          <div className="progress-caption" style={{ marginTop: 4 }}>
            <span className="spinner" aria-hidden="true" style={{ marginRight: 6 }} />
            {noDash(lastGuide.text)}
          </div>
        )}
      </div>
      <LogToggle feed={feed} />
    </div>
  );
}

/** 검사 모션 — 페이지 카드가 차례로 스캔 빔을 통과하며 체크되는 컨베이어 장면 */
function QaMotion() {
  return (
    <div className="qm" aria-hidden="true">
      {[0, 1, 2, 3].map((i) => (
        <span key={i} className="qm-card" style={{ animationDelay: `${i * 1.15}s` }}>
          <span className="qm-beam" style={{ animationDelay: `${i * 1.15}s` }} />
          <span className="qm-check" style={{ animationDelay: `${i * 1.15}s` }} />
        </span>
      ))}
    </div>
  );
}

/* ================= 결과 (FR-8.4) ================= */

/**
 * 검사 불능 페이지 안내 — 판정(4분류)과 구분되는 별도 상태.
 * '결함 발견'은 "검사는 수행됐고 페이지가 기준 미달"인 반면,
 * 여기 나오는 페이지들은 "검사 자체를 수행하지 못한" 경우다 (재시도 후에도 실패한 잡).
 */
function ErrorJobsNotice({ runId }: { runId: string }) {
  const [errorJobs, setErrorJobs] = useState<(QAJob & { url: string | null })[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    api
      .get<(QAJob & { url: string | null })[]>(`/api/runs/${runId}/jobs`)
      .then((jobs) => setErrorJobs(jobs.filter((j) => j.status === 'ERROR')))
      .catch(() => {});
  }, [runId]);

  if (errorJobs.length === 0) return null;
  return (
    <div className="card" style={{ border: '1px solid var(--review)' }}>
      <div className="spread">
        <h3 style={{ marginBottom: 0 }}>검사 불능 {errorJobs.length}페이지</h3>
        <button className="btn btn-ghost btn-sm" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? '접기 ▾' : '목록 보기 ▸'}
        </button>
      </div>
      <p className="muted" style={{ margin: '6px 0 0' }}>
        아래 페이지들은 결함 판정이 아니라, 페이지 로드 실패 등으로 <strong>검사 자체를 수행하지 못했습니다</strong>
        (재시도 포함). 판정 집계에는 포함되지 않으니 별도로 확인이 필요합니다.
      </p>
      {open && (
        <div className="url-list" style={{ marginTop: 10 }}>
          {errorJobs.map((j) => (
            <div key={j.id}>
              {j.url ? <a href={j.url} target="_blank" rel="noreferrer">{j.url}</a> : '(URL 없음)'}
              <span className="muted"> - {j.error ?? '원인 미상'}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 판정 기준 안내 모달 — 5개 분류의 개요만 절제해서 보여주고, 상세 기준은 각 결과의 설명으로 위임 */
function VerdictGuideModal({ onClose }: { onClose: () => void }) {
  const items: { color: string; name: string; desc: string }[] = [
    {
      color: 'var(--fail)',
      name: '결함 발견',
      desc: '검사는 정상 수행됐고, 페이지가 기준을 충족하지 못했습니다 (404 응답, 깨진 이미지, 필수 요소 없음 등). 조치가 필요한 사이트 결함입니다.',
    },
    {
      color: 'var(--data)',
      name: '데이터 부족',
      desc: '사이트 결함이 아니라 테스트 데이터가 없어 실패한 경우입니다. 설정에 등록한 시그니처 문구(예: "판매 중인 모델 없음")가 발견되면 결함 대신 이 판정으로 분류됩니다.',
    },
    {
      color: 'var(--review)',
      name: '확인 필요',
      desc: '자동으로 결함이라 단정하기 애매한 신호입니다 (콘솔 에러, 느린 응답, 시각적 일관성 의심, Web Vitals 성능 지표가 Google 공식 기준의 Poor 구간인 경우 등). 사람이 확인해 주세요.',
    },
    { color: 'var(--pass)', name: '정상', desc: '검사를 통과했습니다.' },
    {
      color: 'var(--ink)',
      name: '검사 불능 (판정 아님)',
      desc: '페이지 로드 실패 등으로 검사 자체를 수행하지 못한 페이지입니다. 판정 집계에 포함되지 않고, 결과 상단에 별도 배너로 표시됩니다.',
    },
  ];
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 620 }} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="spread">
          <h3 style={{ marginBottom: 0 }}>판정 기준 안내</h3>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>닫기</button>
        </div>
        <p className="muted" style={{ margin: '10px 0 14px' }}>
          검사는 L0 도달성 → L1 렌더링 → L2 구조 → L3 콘텐츠 → L4 동선 순서로 수행됩니다.
        </p>
        {items.map((it) => (
          <div key={it.name} style={{ display: 'flex', gap: 10, marginBottom: 12, alignItems: 'flex-start' }}>
            <span style={{ width: 10, height: 10, borderRadius: '50%', background: it.color, marginTop: 5, flexShrink: 0 }} />
            <div>
              <strong>{it.name}</strong>
              <div className="muted" style={{ fontSize: 13, lineHeight: 1.6 }}>{it.desc}</div>
            </div>
          </div>
        ))}
        <div className="hint" style={{ marginTop: 14 }}>
          각 검사 결과 행을 클릭하면, 그 항목이 <strong>왜 이 판정을 받았는지</strong> 구체적인 기준과 함께 설명됩니다.
        </div>
      </div>
    </div>
  );
}

/** 취소된 실행 — 취소 전까지 검사를 마친 페이지가 있으면 그 결과를 그대로 보여준다.
 *  (판정 데이터는 작업 단위로 저장되므로 취소해도 사라지지 않는다) */
function CanceledView({ run }: { run: Run }) {
  const done = run.stats.jobsDone ?? 0;
  if (done === 0) {
    return (
      <div className="card">
        <h3>실행이 취소되었습니다</h3>
        <p className="muted">
          진행 중이던 검사가 중단되었습니다. <a href="#/">실행 탭</a>에서 새 QA를 시작할 수 있습니다.
        </p>
      </div>
    );
  }
  return (
    <>
      <div className="card" style={{ padding: '12px 20px' }}>
        <strong>중간에 취소된 실행입니다</strong>
        <span className="muted"> - 취소 전까지 검사를 마친 {done}개 페이지의 결과를 보여드립니다.</span>
      </div>
      <ResultsView run={run} />
    </>
  );
}

function ResultsView({ run }: { run: Run }) {
  const [tab, setTab] = useState<'results' | 'ai' | 'jira' | 'links'>('results');
  const [showGuide, setShowGuide] = useState(false);
  // 취소된 실행은 완료 시점의 통계 집계가 없어 판정 분포가 비어 보인다 — 저장된 판정으로 재계산
  const [fallbackStats, setFallbackStats] = useState<Partial<Run['stats']> | null>(null);
  useEffect(() => {
    if ((run.stats.total ?? 0) > 0 || run.status !== 'CANCELED') return;
    api
      .get<Finding[]>(`/api/runs/${run.id}/findings`)
      .then((fs) =>
        setFallbackStats({
          total: fs.length,
          pass: fs.filter((f) => f.verdict === 'PASS').length,
          fail: fs.filter((f) => f.verdict === 'FAIL').length,
          dataIssue: fs.filter((f) => f.verdict === 'DATA_ISSUE').length,
          needsReview: fs.filter((f) => f.verdict === 'NEEDS_REVIEW').length,
        }),
      )
      .catch(() => {});
  }, [run.id, run.status, run.stats.total]);
  const stats = fallbackStats ?? run.stats;
  return (
    <>
      <ErrorJobsNotice runId={run.id} />
      <DiffSummary run={run} />
      <div className="card">
        <VerdictStrip stats={stats} />
        <div className="spread" style={{ alignItems: 'center', marginTop: 10 }}>
          <VerdictLegend stats={stats} />
          <button className="btn btn-ghost btn-sm" onClick={() => setShowGuide(true)} title="판정 분류가 어떤 기준인지 안내">
            판정 기준 <span className="info-icon" aria-hidden="true" style={{ marginLeft: 2 }}>i</span>
          </button>
        </div>
        {showGuide && <VerdictGuideModal onClose={() => setShowGuide(false)} />}
      </div>
      <div className="tabs" role="tablist">
        {(
          [
            ['results', '검사 결과'],
            ['ai', 'AI 비즈니스 요약'],
            ['jira', 'Jira 초안'],
            ['links', '링크 검사'],
          ] as const
        ).map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} className={`tab ${tab === key ? 'active' : ''}`} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'results' && <FindingsTable run={run} />}
      {tab === 'ai' && <AISummaryTab runId={run.id} />}
      {tab === 'jira' &&
        (SHOW_JIRA_DRAFT ? <JiraTab runId={run.id} /> : <div className="card empty">추후 업데이트 예정입니다.</div>)}
      {tab === 'links' && <LinkTab runId={run.id} />}
    </>
  );
}

function DiffSummary({ run }: { run: Run }) {
  const [counts, setCounts] = useState<{ newFail: number; resolved: number; persistent: number } | null>(null);
  useEffect(() => {
    api.get<FindingRow[]>(`/api/runs/${run.id}/findings`).then((findings) => {
      setCounts({
        newFail: findings.filter((f) => f.diffTag === 'NEW_FAIL').length,
        resolved: findings.filter((f) => f.diffTag === 'RESOLVED').length,
        persistent: findings.filter((f) => f.diffTag === 'PERSISTENT').length,
      });
    });
  }, [run.id]);
  if (!counts) return null;
  const hasDiff = counts.newFail + counts.resolved + counts.persistent > 0;
  return (
    <div className="card">
      <div className="section-label">직전 실행 대비 변화</div>
      {hasDiff ? (
        <div className="diff-cards">
          <div className="diff-card newfail">
            <div className="num">{counts.newFail}</div>
            <div className="label">신규 결함</div>
          </div>
          <div className="diff-card resolved">
            <div className="num">{counts.resolved}</div>
            <div className="label">해결됨</div>
          </div>
          <div className="diff-card persistent">
            <div className="num">{counts.persistent}</div>
            <div className="label">지속됨</div>
          </div>
        </div>
      ) : (
        <span className="muted">비교할 이전 실행이 없거나 변화가 없습니다.</span>
      )}
    </div>
  );
}

function FindingsTable({ run }: { run: Run }) {
  const [findings, setFindings] = useState<FindingRow[]>([]);
  const [verdictFilter, setVerdictFilter] = useState('');
  const [levelFilter, setLevelFilter] = useState('');
  const [diffFilter, setDiffFilter] = useState('');
  const [checkFilter, setCheckFilter] = useState('');
  const [selected, setSelected] = useState<FindingRow | null>(null);
  const [showPass, setShowPass] = useState(false);
  // 투트랙: 규칙 기반 검사 / 프로덕트 가이드 검사 — 집계 기준도 각각 분리
  const [track, setTrack] = useState<'rule' | 'guide'>('rule');
  const guideFindings = useMemo(() => findings.filter((f) => f.level === 'AI_GUIDE'), [findings]);
  const ruleFindings = useMemo(() => findings.filter((f) => f.level !== 'AI_GUIDE'), [findings]);

  useEffect(() => {
    api.get<FindingRow[]>(`/api/runs/${run.id}/findings`).then(setFindings);
  }, [run.id]);

  // 검사 항목 계열: 'chrome.link:<주소>'처럼 뒤에 개별 값이 붙는 항목은 접두어로 묶는다.
  // AI 가이드 검사는 'guide.<조항>' 형태라 조항과 무관하게 'guide' 하나로 묶는다.
  const checkFamilyOf = (checkId: string) => (checkId.startsWith('guide.') ? 'guide' : checkId.split(':')[0]);

  // 검사 항목 필터 표시용 한국어 라벨 (미등록 항목 — 사용자 정의 검사 등 — 은 원래 이름 그대로)
  const CHECK_FAMILY_LABEL: Record<string, string> = {
    'http.reachable': '페이지 접속',
    'http.status': 'HTTP 응답 상태',
    'http.redirects': '리다이렉트 횟수',
    'http.responseTime': '응답 시간',
    'levels.skipped': '상위 검사 건너뜀',
    'page.webVitals': '성능 지표 (Web Vitals)',
    'page.loadEvent': '로딩 완료 시간',
    'js.exception': '스크립트 오류',
    'console.error': '콘솔 오류',
    'resource.failed': '리소스 로드 실패',
    'change.unchanged': '변경 없음 (검사 생략)',
    'structure.header': '헤더 구조',
    'structure.gnb': '주 메뉴(GNB) 구조',
    'structure.footer': '푸터 구조',
    'image.loaded': '깨진 이미지',
    'image.placeholder': '대체 이미지 노출',
    'image.suspect': '의심 이미지',
    'image.duplicate': '동일 컴포넌트 반복',
    'overlay.explored': '모달 탐색 요약',
    'overlay.image.loaded': '모달 내 깨진 이미지',
    'overlay.image.placeholder': '모달 내 대체 이미지',
    'overlay.image.duplicate': '모달 내 컴포넌트 반복',
    'overlay.image.inconsistent': '모달 내 이미지 일관성',
    'text.placeholder': '개발용 문구 노출',
    'chrome.links': '공통 영역 링크 요약',
    'chrome.link': '공통 영역 링크',
    'data.signature': '데이터 부족 시그니처',
    guide: '프로덕트 가이드',
  };

  /** checkId → 한국어 표시명. 'overlay.image.loaded:버튼명'처럼 뒤에 붙는 값은 함께 표시 (URL은 생략) */
  const checkLabelOf = (checkId: string) => {
    if (/^guide\.((header|footer)\.)?judge$/.test(checkId)) return '프로덕트 가이드 판정 실패';
    if (checkId.startsWith('guide.')) return `프로덕트 가이드 조항 ${checkId.slice('guide.'.length)}`;
    const idx = checkId.indexOf(':');
    const fam = idx === -1 ? checkId : checkId.slice(0, idx);
    const suffix = idx === -1 ? '' : checkId.slice(idx + 1);
    const base =
      CHECK_FAMILY_LABEL[fam] ?? (fam.startsWith('scenario.') ? `동선 시나리오 (${fam.slice('scenario.'.length)})` : fam);
    return suffix && !suffix.startsWith('http') ? `${base} - ${suffix}` : base;
  };

  const filtered = useMemo(() => {
    return ruleFindings
      .filter((f) => (showPass ? true : f.verdict !== 'PASS'))
      .filter((f) => !verdictFilter || f.verdict === verdictFilter)
      .filter((f) => !levelFilter || f.level === levelFilter)
      .filter((f) => !diffFilter || f.diffTag === diffFilter)
      .filter((f) => !checkFilter || checkFamilyOf(f.checkId) === checkFilter)
      .sort((a, b) => {
        const order = { FAIL: 0, DATA_ISSUE: 1, NEEDS_REVIEW: 2, PASS: 3 };
        return (order[a.verdict] ?? 9) - (order[b.verdict] ?? 9);
      });
  }, [ruleFindings, verdictFilter, levelFilter, diffFilter, checkFilter, showPass]); // eslint-disable-line react-hooks/exhaustive-deps

  // 검사 항목 필터 선택지 — 다른 필터(정상 포함 여부 등)와 무관하게 이 실행에 존재하는 계열 전부
  const checkOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const f of ruleFindings) {
      const fam = checkFamilyOf(f.checkId);
      counts.set(fam, (counts.get(fam) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [ruleFindings]); // eslint-disable-line react-hooks/exhaustive-deps

  // 템플릿(시맨틱 명칭)별 그룹 요약 + 실제 검사한 페이지 URL 목록
  const byTemplate = useMemo(() => {
    const map = new Map<
      string,
      { name: string; fail: number; data: number; review: number; pass: number; urls: Set<string> }
    >();
    for (const f of ruleFindings) {
      const key = f.page?.semanticName ?? '(알 수 없음)';
      if (!map.has(key)) map.set(key, { name: key, fail: 0, data: 0, review: 0, pass: 0, urls: new Set() });
      const g = map.get(key)!;
      if (f.page?.url) g.urls.add(f.page.url);
      if (f.verdict === 'FAIL') g.fail++;
      else if (f.verdict === 'DATA_ISSUE') g.data++;
      else if (f.verdict === 'NEEDS_REVIEW') g.review++;
      else g.pass++;
    }
    return [...map.values()]
      .map((g) => ({ ...g, urls: [...g.urls].sort() }))
      .sort((a, b) => b.fail - a.fail);
  }, [ruleFindings]);

  // 페이지 유형별 아코디언 (검사한 URL 목록 펼침)
  const [expandedGroup, setExpandedGroup] = useState<Record<string, boolean>>({});

  // 시간 분포 (모달의 "얼마나 느린가" 비교용) — 전 페이지의 측정치 집계
  const buildStats = (checkId: string, field: string) => {
    const times = findings
      .filter((f) => f.checkId === checkId && typeof f.detail[field] === 'number')
      .map((f) => f.detail[field] as number)
      .sort((a, b) => a - b);
    if (times.length === 0) return null;
    return { times, median: times[Math.floor(times.length / 2)], max: times[times.length - 1], count: times.length };
  };
  const timingStats = useMemo(() => buildStats('http.responseTime', 'responseTimeMs'), [findings]); // eslint-disable-line react-hooks/exhaustive-deps
  const loadStats = useMemo(() => buildStats('page.loadEvent', 'loadTimeMs'), [findings]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <div className="card">
        <h3>페이지 유형별 요약</h3>
        <table className="table">
          <thead>
            <tr>
              <th>페이지 명칭</th>
              <th>검사한 페이지</th>
              <th>결함 발견</th>
              <th>데이터 부족</th>
              <th>확인 필요</th>
              <th>정상</th>
            </tr>
          </thead>
          <tbody>
            {byTemplate.map((g) => (
              <Fragment key={g.name}>
              <tr>
                <td>{g.name}</td>
                <td>
                  <button
                    className="btn btn-ghost btn-sm mono"
                    style={{ padding: '2px 6px' }}
                    onClick={() => setExpandedGroup((e) => ({ ...e, [g.name]: !e[g.name] }))}
                    aria-expanded={!!expandedGroup[g.name]}
                    title="이 유형에서 실제 검사한 페이지 URL 보기"
                  >
                    {g.urls.length} {expandedGroup[g.name] ? '▾' : '▸'}
                  </button>
                </td>
                <td className="mono" style={{ color: g.fail ? 'var(--fail)' : undefined }}>{g.fail}</td>
                <td className="mono" style={{ color: g.data ? 'var(--data)' : undefined }}>{g.data}</td>
                <td className="mono" style={{ color: g.review ? 'var(--review)' : undefined }}>{g.review}</td>
                <td className="mono">{g.pass}</td>
              </tr>
              {expandedGroup[g.name] && (
                <tr>
                  <td colSpan={6} style={{ padding: '10px 8px' }}>
                    <div className="url-list">
                      {g.urls.map((url) => (
                        <div key={url}>
                          <a href={url} target="_blank" rel="noreferrer">{url}</a>
                          {!run.deepTarget && (
                            <button
                              className="btn btn-ghost btn-sm"
                              style={{ marginLeft: 6, padding: '0 4px' }}
                              title="이 페이지 정밀 재검사"
                              onClick={() => startDeepRecheck(run.id, url)}
                            >
                              재검사
                            </button>
                          )}
                        </div>
                      ))}
                      {g.urls.length === 0 && <div className="muted">URL 정보 없음</div>}
                    </div>
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        {guideFindings.length > 0 && (
          <div className="row" style={{ gap: 6, marginBottom: 12 }} role="tablist">
            <button
              role="tab"
              aria-selected={track === 'rule'}
              className={`tab ${track === 'rule' ? 'active' : ''}`}
              onClick={() => setTrack('rule')}
            >
              규칙 기반 검사 ({ruleFindings.filter((f) => f.verdict !== 'PASS').length})
            </button>
            <button
              role="tab"
              aria-selected={track === 'guide'}
              className={`tab ${track === 'guide' ? 'active' : ''}`}
              onClick={() => setTrack('guide')}
            >
              프로덕트 가이드 검사 ({guideFindings.filter((f) => f.verdict !== 'PASS').length})
            </button>
          </div>
        )}

        {track === 'guide' && guideFindings.length > 0 ? (
          <GuideResultTable findings={guideFindings} onSelect={setSelected} tokens={run.stats.guideTokens} />
        ) : (
          <>
        <div className="spread" style={{ marginBottom: 12 }}>
          <h3 style={{ marginBottom: 0 }}>상세 결과 ({filtered.length}건)</h3>
          <div className="row">
            <select className="input" style={{ width: 130 }} value={verdictFilter} onChange={(e) => setVerdictFilter(e.target.value)} aria-label="판정 필터">
              <option value="">판정 전체</option>
              <option value="FAIL">결함 발견</option>
              <option value="DATA_ISSUE">데이터 부족</option>
              <option value="NEEDS_REVIEW">확인 필요</option>
              <option value="PASS">정상</option>
            </select>
            <select className="input" style={{ width: 100 }} value={levelFilter} onChange={(e) => setLevelFilter(e.target.value)} aria-label="레벨 필터">
              <option value="">레벨 전체</option>
              {['L0', 'L1', 'L2', 'L3', 'L4'].map((l) => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>
            <select
              className="input"
              style={{ width: 180 }}
              value={checkFilter}
              onChange={(e) => setCheckFilter(e.target.value)}
              aria-label="검사 항목 필터"
              title="검사 항목(checkId)별로 결과를 좁혀 봅니다"
            >
              <option value="">검사 항목 전체</option>
              {checkOptions.map(([fam]) => (
                <option key={fam} value={fam}>
                  {checkLabelOf(fam)}
                </option>
              ))}
            </select>
            <select className="input" style={{ width: 120 }} value={diffFilter} onChange={(e) => setDiffFilter(e.target.value)} aria-label="변화분 필터">
              <option value="">변화 전체</option>
              <option value="NEW_FAIL">신규 결함</option>
              <option value="RESOLVED">해결됨</option>
              <option value="PERSISTENT">지속됨</option>
            </select>
            <label className="row" style={{ gap: 5, fontSize: 13 }}>
              <input type="checkbox" checked={showPass} onChange={(e) => setShowPass(e.target.checked)} /> 정상 포함
            </label>
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="empty">표시할 결과가 없습니다. {!showPass && '정상 판정만 있다면 "정상 포함"을 켜 보세요.'}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>판정</th>
                <th>레벨</th>
                <th>검사 항목</th>
                <th>페이지</th>
                <th>변화</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((f) => (
                <tr key={f.id} className="clickable" onClick={() => setSelected(f)}>
                  <td><VerdictBadge verdict={f.verdict} /></td>
                  <td><span className="badge-level">{f.level}</span></td>
                  <td>{checkLabelOf(f.checkId)}</td>
                  <td>
                    <div>{f.page?.semanticName}</div>
                    <div className="mono" style={{ fontSize: 11 }}>
                      {f.page?.url ? <ExtLink url={f.page.url} /> : null}
                    </div>
                  </td>
                  <td>
                    {f.diffTag === 'NEW_FAIL' && <span className="badge badge-fail">신규</span>}
                    {f.diffTag === 'RESOLVED' && <span className="badge badge-pass">해결</span>}
                    {f.diffTag === 'PERSISTENT' && <span className="badge badge-data">지속</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
          </>
        )}
      </div>

      {selected && (
        <FindingModal
          finding={selected}
          timing={timingStats}
          loadTiming={loadStats}
          runId={run.id}
          allowDeepRecheck={!run.deepTarget}
          onClose={() => setSelected(null)}
        />
      )}
    </>
  );
}

/**
 * 검사 항목(checkId)별 사람이 읽을 수 있는 요약 설명.
 * 판정은 규칙 엔진이 이미 내렸으므로 여기서는 "무슨 뜻인지"만 풀어서 보여준다.
 */
function explainFinding(f: FindingRow): string {
  const d = f.detail as Record<string, unknown>;
  const id = f.checkId;
  const pass = f.verdict === 'PASS';

  if (id === 'guide.judge') return String(d.note ?? '프로덕트 가이드 판정에 실패해 수동 확인이 필요합니다.');
  if (id.startsWith('guide.')) {
    const head = pass
      ? '프로덕트 가이드 기준을 준수합니다.'
      : f.verdict === 'FAIL'
        ? '프로덕트 가이드 위반 소지가 있습니다 (AI 판정 - 스크린샷으로 확인 후 조치하세요).'
        : 'AI가 화면만으로 확신하지 못한 항목입니다 - 직접 확인이 필요합니다.';
    const body = [d.check && `검사 내용: ${d.check}`, d.evidence && `화면 근거: ${d.evidence}`, d.guideSources && `가이드 출처: ${d.guideSources}`]
      .filter(Boolean)
      .join(' · ');
    return body ? `${head} ${body}` : head;
  }

  if (id === 'http.reachable')
    return '페이지에 접속하지 못했습니다. 서버가 응답하지 않거나 네트워크 오류가 발생해, 이 페이지의 나머지 검사를 진행할 수 없었습니다.';
  if (id === 'http.status') {
    if (pass) return '페이지가 정상 응답(2xx)을 반환했습니다.';
    const s = Number(d.status);
    const why =
      s >= 500
        ? '서버 내부 오류로 페이지가 열리지 않는 상태입니다.'
        : s === 404
          ? '페이지가 존재하지 않습니다. 삭제된 페이지거나 깨진 링크일 수 있습니다.'
          : '접근이 거부되었거나 잘못된 요청으로 처리됐습니다.';
    return `페이지가 정상 응답 대신 HTTP ${d.status}를 반환했습니다. ${why}`;
  }
  if (id === 'http.redirects')
    return pass
      ? '리다이렉트(자동 이동)가 기준 이내입니다.'
      : `페이지에 도달하기까지 자동 이동(리다이렉트)이 ${d.redirectCount}번 발생해 기준(${d.threshold}번)을 넘었습니다. 오래된 링크가 여러 번 갈아타고 있거나 설정 문제일 수 있어 확인이 필요합니다.`;
  if (id === 'http.responseTime')
    return pass
      ? '응답 시간이 기준 이내입니다.'
      : `페이지 응답에 ${((d.responseTimeMs as number) / 1000).toFixed(1)}초가 걸려 기준(${((d.thresholdMs as number) / 1000).toFixed(0)}초)을 초과했습니다. 사용자가 체감할 정도로 느린 상태라 확인이 필요합니다.`;
  if (id === 'levels.skipped')
    return '페이지 접속(L0) 단계에서 실패해서, 그 위 단계(렌더링·구조·콘텐츠·동선) 검사는 건너뛰었습니다.';
  if (id === 'page.webVitals') {
    const poor = (d.poorMetrics as string[] | undefined) ?? [];
    if (pass)
      return 'Google Web Vitals 공식 기준으로 Poor(나쁨) 구간에 해당하는 성능 지표가 없습니다. 아래 지표별 측정값과 공식 기준선을 참고하세요.';
    const names = poor.map((m) => WEB_VITAL_THRESHOLDS[m as WebVitalMetric]?.label ?? m).join(', ');
    return `Google Web Vitals 공식 기준으로 ${names} 지표가 Poor(나쁨) 구간입니다. 자동화 환경의 1회 측정이라 네트워크 상태의 영향을 받을 수 있어 '확인 필요'로 판정했습니다 - 여러 실행에서 반복되면 성능 개선 검토를 권장합니다.`;
  }
  if (id === 'page.loadEvent')
    return pass
      ? '페이지 로딩이 정상적으로 완료됐습니다.'
      : '페이지 로딩(load 이벤트)이 15초 안에 끝나지 않았습니다. 일부 리소스가 매우 느리거나 멈춰 있을 수 있습니다.';
  if (id === 'js.exception')
    return pass
      ? '자바스크립트 오류가 없었습니다.'
      : `페이지 실행 중 자바스크립트 오류가 ${d.count}건 발생했습니다. 화면 일부 기능(버튼·메뉴 등)이 동작하지 않을 수 있습니다. 아래 상세 정보의 오류 메시지를 개발팀에 전달하세요.`;
  if (id === 'console.error')
    return `브라우저 콘솔에 에러 로그가 ${d.count}건 찍혔습니다. 실제 결함일 수도, 무해한 로그일 수도 있어 자동 판정 대신 사람 확인이 필요합니다.`;
  if (id === 'resource.failed')
    return pass
      ? '모든 리소스가 정상 로드됐습니다.'
      : `페이지가 사용하는 리소스(이미지·스크립트·스타일 등) ${d.count}건이 로드에 실패했습니다. 이미지가 안 보이거나 스타일·기능이 깨질 수 있습니다.`;
  if (id === 'change.unchanged')
    return '지난 실행과 페이지 내용이 동일해서 구조·콘텐츠·동선 검사(L2~L4)를 건너뛰었습니다. 접속·렌더링(L0~L1)은 정상입니다.';
  if (id === 'structure.header' || id === 'structure.gnb' || id === 'structure.footer') {
    const name = id === 'structure.header' ? '헤더(상단 영역)' : id === 'structure.gnb' ? 'GNB(주 메뉴)' : '푸터(하단 영역)';
    return pass
      ? `${name}가 정상적으로 존재합니다.`
      : `모든 페이지에 있어야 할 ${name}를 찾지 못했습니다. 공통 레이아웃이 깨졌을 가능성이 높습니다.`;
  }
  if (id === 'image.loaded')
    return pass
      ? '모든 이미지가 정상 표시됩니다.'
      : `화면에 깨진 이미지가 ${d.brokenCount}건 있습니다. 파일이 없거나 경로가 잘못된 상태로, 사용자에게 빈 이미지로 보입니다.`;
  if (id === 'image.placeholder') {
    if (pass) return '실제 콘텐츠 대신 placeholder(대체) 이미지가 노출되는 곳이 없습니다. (더보기 콘텐츠까지 펼쳐서 확인)';
    const samples = (d.samples as { src: string; label: string }[] | undefined) ?? [];
    const names = samples.map((s) => s.label).filter(Boolean).slice(0, 3).join(', ');
    return `실제 콘텐츠 이미지 대신 placeholder(대체) 이미지가 ${d.count}곳에 노출되고 있습니다${names ? ` (${names} 등)` : ''}. 이미지 주소가 no-image/placeholder 계열 파일이라, 원래 이미지가 준비되지 않았거나 로드에 실패해 대체 이미지로 표시 중인 상태입니다. '더보기' 콘텐츠까지 펼쳐서 확인한 결과입니다.`;
  }
  if (id === 'image.suspect') {
    const samples = (d.samples as { label: string; dominantShare: number }[] | undefined) ?? [];
    const names = samples.map((s) => s.label).filter(Boolean).slice(0, 3).join(', ');
    return `대형 콘텐츠 이미지 ${d.count}건이 실사진이 아닌 단색/실루엣 형태로 보입니다${names ? ` (${names} 등)` : ''}. 파일명은 정상이지만 "이미지 준비 중" 같은 대체 그림일 수 있습니다 - 픽셀 분석(색 다양성·단일색 비중) 기반 의심 판정이므로 스크린샷을 보고 확인해 주세요.`;
  }
  if (id === 'image.duplicate') {
    const groups = (d.groups as { src: string; cardCount: number; labels: string[]; sampleText?: string }[] | undefined) ?? [];
    const g = groups[0];
    return `이미지뿐 아니라 텍스트(가격·설명 등)까지 완전히 동일한 컴포넌트(카드)가 여러 곳에 반복되고 있습니다${g ? ` (예: ${g.cardCount}곳 동일${g.sampleText ? ` - "${g.sampleText.slice(0, 50)}…"` : ''})` : ''}. 같은 데이터가 중복 노출되거나 렌더링이 잘못됐을 수 있어 확인이 필요합니다. (이미지만 같고 내용이 다른 카드는 정상으로 간주)`;
  }
  if (id === 'overlay.explored')
    return `버튼을 눌러야 열리는 오버레이(모달) ${d.overlaysOpened}개의 콘텐츠를 검사했고 문제가 없었습니다. (버튼 ${d.buttonsTried}개 시도 - 페이지 유형별 대표 페이지에서 1회 수행)`;
  if (id.startsWith('overlay.')) {
    const btn = `'${d.buttonText}' 버튼으로 열리는 화면(모달)`;
    if (id.startsWith('overlay.image.loaded:'))
      return `${btn} 안에 깨진 이미지가 ${d.count}건 있습니다. 스크린샷으로 해당 화면을 확인하세요.`;
    if (id.startsWith('overlay.image.placeholder:'))
      return `${btn} 안에서 실제 콘텐츠 대신 placeholder(대체) 이미지가 ${d.count}건 노출되고 있습니다. ('더보기' ${d.expandClicks}회 펼침 포함, 이미지 ${d.imagesScanned}개 검사)`;
    if (id.startsWith('overlay.image.duplicate:')) {
      const g = (d.groups as { cardCount: number; labels: string[]; sampleText?: string }[] | undefined)?.[0];
      return `${btn} 안에서 이미지와 텍스트가 완전히 동일한 컴포넌트(카드)가 반복되고 있습니다${g ? ` (${g.cardCount}곳 동일)` : ''}. 데이터 중복이거나 렌더링 오류일 수 있어 확인이 필요합니다.`;
    }
    if (id.startsWith('overlay.image.inconsistent:')) {
      const a = (d.aspectOutliers as unknown[] | undefined)?.length ?? 0;
      const b = (d.backgroundOutliers as { reason: string }[] | undefined) ?? [];
      const dim = (d.dimensionOutliers as { size: string; majority: string }[] | undefined) ?? [];
      const parts = [];
      if (a) parts.push(`가로세로 비율이 다른 이미지 ${a}건`);
      if (b.length) parts.push(`배경이 다른 이미지 ${b.length}건 (${b[0].reason})`);
      if (dim.length) parts.push(`해상도가 다른 이미지 ${dim.length}건 (예: ${dim[0].size}, 다수는 ${dim[0].majority})`);
      return `${btn} 안 이미지들의 시각적 일관성이 어긋나 보입니다: ${parts.join(', ')}. 스크린샷을 보고 실제로 문제인지 확인해 주세요.`;
    }
  }
  if (id === 'text.placeholder')
    return pass
      ? '치환되지 않은 템플릿 문구가 없습니다.'
      : `개발용 문구({{ }}, undefined, NaN 등)가 화면에 ${d.count}건 그대로 노출됐습니다. 데이터가 채워지지 않은 상태로 사용자에게 보이고 있습니다.`;
  if (id === 'chrome.links')
    return `모든 페이지에 공통으로 들어가는 영역(헤더·메뉴·푸터)의 이동 목적지 ${d.checkedLinks}개를 확인했고 모두 정상입니다. (호버 메뉴 ${d.hoveredMenus}개 펼침, 버튼 ${d.resolvedButtons ?? 0}개 클릭 확인 - Run당 1회 수행)`;
  if (id.startsWith('chrome.link:')) {
    const sources = (d.sources as { text: string; menuPath: string | null; via: string }[] | undefined) ?? [];
    const first = sources[0] ?? { text: d.linkText, menuPath: d.menuPath, via: d.via ?? 'link' };
    const where = first.menuPath ? `'${first.menuPath}' 메뉴를 펼쳤을 때 나오는` : d.region === 'footer' ? '푸터 영역의' : '헤더/내비게이션 영역의';
    const what =
      first.via === 'click'
        ? `'${first.text}' 버튼을 클릭하면 이동하는 주소(${d.targetUrl})`
        : `'${first.text}' 링크(${d.targetUrl})`;
    const extra = sources.length > 1 ? ` 같은 주소로 연결되는 진입점이 ${sources.length}곳입니다(상세 정보의 sources 참고).` : '';
    if (f.verdict === 'FAIL')
      return `모든 페이지에 공통으로 노출되는 내비게이션이 깨진 페이지로 연결됩니다. ${where} ${what}가 HTTP ${d.httpStatus ?? '응답 없음'}${d.httpStatus ? '' : '(연결 불가)'} 상태입니다. 사이트 전 페이지에서 노출되므로 우선 수정이 필요합니다.${extra}`;
    return `공통 영역 내비게이션이 에러 페이지로 연결되는 것으로 의심됩니다. ${where} ${what}는 정상 응답(HTTP ${d.httpStatus})을 반환하지만, ${d.signal ?? '에러 페이지 신호가 감지되었습니다'}. 실제 화면 확인이 필요합니다.${extra}`;
  }
  if (id === 'data.signature')
    return '사이트 결함이 아니라 테스트 데이터 부족으로 판정됐습니다. 등록된 시그니처 문구(예: "판매 중인 모델 없음")가 발견되어, 이 페이지의 실패는 데이터가 채워지면 해소될 가능성이 높습니다.';
  if (id.startsWith('scenario.')) {
    if (pass) return `동선 시나리오의 전체 ${d.totalSteps}개 스텝이 모두 정상 완료됐습니다.`;
    const step = d.step as { action?: string; selector?: string; pattern?: string } | undefined;
    if (d.stepIndex)
      return `동선 시나리오가 ${d.totalSteps}개 스텝 중 ${d.stepIndex}번째(${step?.action ?? ''} ${step?.selector ?? step?.pattern ?? ''})에서 실패했습니다. 사용자가 이 동선을 따라갈 때 같은 지점에서 막힐 수 있습니다.`;
    return '동선 시나리오 정의에 문제가 있어 실행하지 못했습니다. 상세 정보의 오류 내용을 확인하세요.';
  }
  // 템플릿별 커스텀 검사 (L2 필수 컴포넌트 / L3 콘텐츠 규칙)
  if (f.level === 'L2') {
    const target = d.selector ?? (d.targetText ? `"${d.targetText}" 문구` : id);
    return pass
      ? '이 페이지 유형에 필수로 정의된 컴포넌트가 정상 존재합니다.'
      : `이 페이지 유형에 필수로 정의된 컴포넌트(${target})를 찾지 못했습니다. 화면 구성 요소가 빠졌을 수 있습니다.`;
  }
  if (f.level === 'L3') {
    if (typeof d.rule === 'string' && String(d.rule).startsWith('currency'))
      return pass
        ? '가격 표기 형식이 올바릅니다.'
        : `가격 표기가 정해진 통화 형식(${String(d.rule).split(':')[1]})과 다르게 표시된 곳이 있습니다. 상세 정보의 예시를 확인하세요.`;
    if (d.note) return `자동 판정을 하지 못했습니다: ${d.note}`;
    return pass ? '콘텐츠 검사를 통과했습니다.' : `콘텐츠 검사(${id})에서 문제가 발견됐습니다. 상세 정보를 확인하세요.`;
  }
  if (d.note) return String(d.note);
  return pass ? '검사를 통과했습니다.' : '검사에서 문제가 발견됐습니다. 아래 상세 정보를 확인하세요.';
}

/**
 * 증적 스크린샷 뷰어 — 문제 요소의 좌표(evidenceRect)가 기록된 경우
 * 하이라이트(빨간 박스·주변 어둡게)를 캔버스로 이미지 픽셀에 직접 합성한다.
 * → 사용자가 이미지를 복사/저장해도 하이라이트가 함께 포함된다.
 */
function EvidenceScreenshot({ findingId, rects }: { findingId: string; rects: { x: number; y: number; width: number; height: number }[] }) {
  const src = `/api/findings/${findingId}/screenshot`;
  const [composited, setComposited] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const rectsKey = JSON.stringify(rects); // 렌더마다 새 배열이라 내용 기준으로 비교

  useEffect(() => {
    if (rects.length === 0) return;
    let alive = true;
    const img = new Image();
    img.onload = () => {
      if (!alive) return;
      try {
        const PAD = 8; // 요소 주변 살짝 여유
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('canvas unsupported');
        ctx.drawImage(img, 0, 0);
        const boxes = rects.map((r) => {
          const x = Math.max(0, r.x - PAD);
          const y = Math.max(0, r.y - PAD);
          return { x, y, w: Math.min(r.width + PAD * 2, canvas.width - x), h: Math.min(r.height + PAD * 2, canvas.height - y) };
        });
        // 박스가 1개일 때만 주변을 어둡게 하고 박스 안은 원본대로 복원
        if (boxes.length === 1) {
          ctx.fillStyle = 'rgba(23, 26, 33, 0.14)';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          const b = boxes[0];
          ctx.drawImage(img, b.x, b.y, b.w, b.h, b.x, b.y, b.w, b.h);
        }
        for (const b of boxes) {
          ctx.strokeStyle = 'rgba(201, 42, 42, 0.3)'; // 글로우 링
          ctx.lineWidth = 8;
          ctx.strokeRect(b.x - 5.5, b.y - 5.5, b.w + 11, b.h + 11);
          ctx.strokeStyle = '#c92a2a'; // 본 테두리
          ctx.lineWidth = 3;
          ctx.strokeRect(b.x, b.y, b.w, b.h);
        }
        setComposited(canvas.toDataURL('image/png'));
      } catch {
        setFailed(true);
      }
    };
    img.onerror = () => setFailed(true);
    img.src = src;
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, rectsKey]);

  if (rects.length === 0 || failed) return <img src={src} alt="검사 시점 전체 페이지 스크린샷" style={{ width: '100%', display: 'block', borderRadius: 8 }} />;

  return (
    <img
      src={composited ?? src}
      alt={`검사 시점 스크린샷 (문제 위치 ${rects.length}곳 하이라이트 포함)`}
      style={{ width: '100%', display: 'block', borderRadius: 8 }}
    />
  );
}

/** 프로덕트 가이드 판정의 관련 화면 뷰어 — 그 판정에 쓰인 화면 전부를 좌우 쉐브론(또는 키보드 ←/→)으로 넘겨 본다.
 *  화면은 모두 동등한 "검토한 화면"으로 보여준다. AI가 꼽은 화면(cited)은 순서상 앞에 올 뿐 따로 표시하지 않는다 —
 *  "어디에도 없다"류 판정은 본 화면 전체가 근거인데, AI는 예시로 든 화면 몇 장만 적는 경우가 많아 구분에 의미가 없다. */
function GuideScreens({ findingId, screens }: { findingId: string; screens: { label: string; cited: boolean }[] }) {
  const [idx, setIdx] = useState(0);
  const n = screens.length;
  const go = useCallback((d: number) => setIdx((i) => (i + d + n) % n), [n]);
  useEffect(() => {
    setIdx(0);
  }, [findingId]);
  useEffect(() => {
    if (n < 2) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [n, go]);
  const cur = screens[Math.min(idx, n - 1)];
  // 화면을 넘겨도 이미지 영역만 바뀌게 한다: 다음 이미지를 뒤에서 먼저 불러온 뒤 한 번에 교체하고,
  // 그동안은 이전 이미지를 그대로 둔다 (요소를 새로 만들면 로드 전까지 높이가 0이 되어 모달이 접혔다 펴진다).
  const srcOf = useCallback((i: number) => `/api/findings/${findingId}/screenshot?i=${i}`, [findingId]);
  const [shown, setShown] = useState<{ src: string; idx: number } | null>(null);
  useEffect(() => {
    let alive = true;
    const target = srcOf(idx);
    const im = new Image();
    im.onload = () => alive && setShown({ src: target, idx });
    im.onerror = () => alive && setShown({ src: target, idx });
    im.src = target;
    // 좌우 이웃 화면은 미리 받아 둔다 (다음 넘김이 즉시 바뀌게)
    if (n > 1) for (const d of [1, -1]) new Image().src = srcOf((idx + d + n) % n);
    return () => {
      alive = false;
    };
  }, [idx, n, srcOf]);
  const loading = shown !== null && shown.idx !== idx;
  const chevron: CSSProperties = {
    position: 'absolute',
    top: '50%',
    transform: 'translateY(-50%)',
    width: 36,
    height: 36,
    borderRadius: '50%',
    border: '1px solid var(--line)',
    background: 'rgba(255,255,255,0.94)',
    cursor: 'pointer',
    fontSize: 20,
    lineHeight: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxShadow: '0 1px 4px rgba(23,26,33,0.18)',
  };
  return (
    <>
      <div className="section-label" style={{ marginTop: 10 }}>
        스크린샷 {idx + 1} / {n}
        {n > 1 && (
          <span className="muted" style={{ fontWeight: 400, marginLeft: 8 }}>
            이 판정에서 검토한 화면 {n}장 · ←/→ 키로 넘기기
          </span>
        )}
      </div>
      <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>{noDash(cur.label)}</div>
      <div style={{ position: 'relative', minHeight: shown ? undefined : 320, background: shown ? undefined : '#f3f4f6', borderRadius: 8 }}>
        {shown && (
          <img
            src={shown.src}
            alt={`관련 화면 ${idx + 1}/${n} - ${cur.label}`}
            style={{
              width: '100%',
              display: 'block',
              borderRadius: 8,
              border: '1px solid var(--line)',
              opacity: loading ? 0.55 : 1,
              transition: 'opacity 0.12s',
            }}
          />
        )}
        {n > 1 && (
          <>
            <button type="button" aria-label="이전 화면" title="이전 화면" style={{ ...chevron, left: 8 }} onClick={() => go(-1)}>
              ‹
            </button>
            <button type="button" aria-label="다음 화면" title="다음 화면" style={{ ...chevron, right: 8 }} onClick={() => go(1)}>
              ›
            </button>
          </>
        )}
      </div>
      {n > 1 && (
        <div style={{ display: 'flex', gap: 5, justifyContent: 'center', flexWrap: 'wrap', marginTop: 8 }}>
          {screens.map((sc, i) => (
            <button
              key={i}
              type="button"
              aria-label={`화면 ${i + 1}: ${sc.label}`}
              title={sc.label}
              onClick={() => setIdx(i)}
              style={{
                width: i === idx ? 18 : 8,
                height: 8,
                borderRadius: 4,
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                background: i === idx ? 'var(--accent)' : 'var(--line)',
              }}
            />
          ))}
        </div>
      )}
    </>
  );
}

type TimingStats = { times: number[]; median: number; max: number; count: number } | null;

/**
 * 시간 비교 — 이 페이지가 실행 전체 대비 얼마나 느린지 가로 막대로 가시화.
 * ms가 null이면 "임계치 내 미완료"(측정 불가) 케이스로, 임계치 초과 막대 + 최하위로 표시한다.
 */
function TimingComparison({
  ms,
  thresholdMs,
  timing,
  title,
  thresholdLabel,
}: {
  ms: number | null;
  thresholdMs: number;
  timing: TimingStats;
  title: string;
  thresholdLabel: string;
}) {
  if (!timing) return null;
  const timedOut = ms === null;
  const displayMs = ms ?? thresholdMs * 1.15; // 미완료면 임계치 초과분으로 그림
  const scaleMax = Math.max(displayMs, thresholdMs, timing.median) * 1.15;
  const slowerRank = timedOut ? 1 : timing.times.filter((t) => t > ms).length + 1; // 1 = 가장 느림
  const percentile = Math.round((slowerRank / (timing.count + (timedOut ? 1 : 0))) * 100);
  const sec = (v: number) => (v < 1000 ? `${Math.round(v)}ms` : `${(v / 1000).toFixed(1)}초`);
  const rows: { label: string; value: number; color: string; text: string }[] = [
    {
      label: '이 페이지',
      value: displayMs,
      color: timedOut ? 'var(--fail)' : displayMs > thresholdMs ? 'var(--review)' : 'var(--accent)',
      text: timedOut ? `${sec(thresholdMs)}+` : sec(displayMs),
    },
    { label: `완료 페이지 중앙값 (${timing.count}개)`, value: timing.median, color: '#9aa3af', text: sec(timing.median) },
    { label: thresholdLabel, value: thresholdMs, color: 'var(--line)', text: sec(thresholdMs) },
  ];
  return (
    <div style={{ margin: '4px 0 12px', padding: '12px 14px', border: '1px solid var(--line)', borderRadius: 8, background: '#fafbfc' }}>
      <div className="section-label" style={{ marginBottom: 8 }}>{title}</div>
      {rows.map((r) => (
        <div key={r.label} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <span style={{ width: 180, fontSize: 12, flexShrink: 0 }}>{r.label}</span>
          <div style={{ flex: 1, height: 14, background: '#eef0f3', borderRadius: 7, overflow: 'hidden' }}>
            <div style={{ width: `${Math.min(100, (r.value / scaleMax) * 100)}%`, height: '100%', background: r.color }} />
          </div>
          <span className="mono" style={{ width: 60, fontSize: 12, textAlign: 'right', flexShrink: 0 }}>{r.text}</span>
        </div>
      ))}
      <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
        {timedOut ? (
          <>
            {sec(thresholdMs)} 안에 완료되지 않아 측정이 중단됐습니다 - <strong>이 실행에서 가장 느린 축</strong>이며, 완료된
            페이지 중앙값({sec(timing.median)})의 {timing.median > 0 ? `${(thresholdMs / timing.median).toFixed(1)}배 이상` : '-'}입니다.
          </>
        ) : (
          <>
            이 실행에서 검사한 {timing.count}개 페이지 중 느린 순 {slowerRank}번째
            {percentile <= 25 ? <> - <strong>가장 느린 축(상위 {percentile}%)</strong>에 속합니다</> : ' (느리지 않은 편)'}.
            실행 중앙값의 {timing.median > 0 ? (displayMs / timing.median).toFixed(1) : '-'}배입니다.
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Web Vitals 지표별 막대 — 측정값을 Google 공식 기준선(Good/Poor)과 한 축에서 비교한다.
 * 등급 색: 좋음(초록) / 개선 필요(주황) / 나쁨(빨강) — web.dev 3단계 분류 그대로.
 */
function WebVitalsBreakdown({ detail }: { detail: Record<string, unknown> }) {
  const ratings = (detail.ratings as Partial<Record<WebVitalMetric, WebVitalRating>>) ?? {};
  const valueOf: Record<WebVitalMetric, number | null> = {
    lcp: typeof detail.lcpMs === 'number' ? (detail.lcpMs as number) : null,
    cls: typeof detail.clsScore === 'number' ? (detail.clsScore as number) : null,
    fcp: typeof detail.fcpMs === 'number' ? (detail.fcpMs as number) : null,
    ttfb: typeof detail.ttfbMs === 'number' ? (detail.ttfbMs as number) : null,
  };
  const RATING_LABEL: Record<WebVitalRating, string> = { good: '좋음', needsImprovement: '개선 필요', poor: '나쁨' };
  const RATING_COLOR: Record<WebVitalRating, string> = { good: 'var(--pass)', needsImprovement: '#d97706', poor: 'var(--fail)' };
  const fmt = (m: WebVitalMetric, v: number) =>
    WEB_VITAL_THRESHOLDS[m].unit === 'score' ? String(v) : v < 1000 ? `${Math.round(v)}ms` : `${(v / 1000).toFixed(1)}초`;
  const metrics = (Object.keys(WEB_VITAL_THRESHOLDS) as WebVitalMetric[]).filter((m) => valueOf[m] !== null);
  if (metrics.length === 0) return null;
  return (
    <div style={{ margin: '4px 0 12px', padding: '12px 14px', border: '1px solid var(--line)', borderRadius: 8, background: '#fafbfc' }}>
      <div className="section-label" style={{ marginBottom: 8 }}>Web Vitals - Google 공식 기준 대비</div>
      {metrics.map((m) => {
        const t = WEB_VITAL_THRESHOLDS[m];
        const v = valueOf[m]!;
        const r = ratings[m] ?? 'good';
        const scaleMax = Math.max(v, t.poor) * 1.25;
        const pct = (x: number) => Math.min(100, (x / scaleMax) * 100);
        return (
          <div key={m} style={{ marginBottom: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 3 }}>
              <span>{t.label}</span>
              <span className="mono" style={{ color: RATING_COLOR[r], fontWeight: 600 }}>
                {fmt(m, v)} · {RATING_LABEL[r]}
              </span>
            </div>
            <div style={{ position: 'relative', height: 14, background: '#eef0f3', borderRadius: 7 }}>
              <div
                style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${pct(v)}%`, background: RATING_COLOR[r], borderRadius: 7 }}
              />
              <div
                title={`Good 기준: ${fmt(m, t.good)} 이하`}
                style={{ position: 'absolute', left: `${pct(t.good)}%`, top: -3, bottom: -3, width: 2, background: 'var(--pass)' }}
              />
              <div
                title={`Poor 기준: ${fmt(m, t.poor)} 초과`}
                style={{ position: 'absolute', left: `${pct(t.poor)}%`, top: -3, bottom: -3, width: 2, background: 'var(--fail)' }}
              />
            </div>
            <div className="muted" style={{ fontSize: 11, marginTop: 3 }}>
              Good ≤ {fmt(m, t.good)} · Poor &gt; {fmt(m, t.poor)}
            </div>
          </div>
        );
      })}
      <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
        기준 출처:{' '}
        <a href="https://web.dev/articles/vitals" target="_blank" rel="noreferrer">
          Google web.dev - Web Vitals
        </a>{' '}
        공식 경계값. 원래 실사용자 데이터의 75퍼센타일 판정용이며, 여기서는 자동화 1회 측정에 참고 기준으로 적용했습니다.
      </div>
    </div>
  );
}

/** 눌러 본 요소 목록을 읽기 좋게 줄인다: 같은 요소의 반복은 '×N', 끝 번호만 다른 요소(슬라이드 2, 3, 4…)는 '2~5'로 묶는다. */
function compactControls(items: string[]): string[] {
  const groups = new Map<string, { nums: number[]; plain: number; first: string }>();
  for (const raw of items) {
    const m = raw.match(/^(.*?)(\d+)$/);
    const key = m ? `${m[1]}#` : raw;
    const g = groups.get(key) ?? { nums: [], plain: 0, first: raw };
    if (m) g.nums.push(Number(m[2]));
    else g.plain++;
    groups.set(key, g);
  }
  return [...groups.entries()].map(([key, g]) => {
    if (g.nums.length === 0) return g.plain > 1 ? `${g.first} ×${g.plain}` : g.first;
    const uniq = [...new Set(g.nums)].sort((a, b) => a - b);
    const base = key.slice(0, -1);
    return uniq.length > 1 ? `${base}${uniq[0]}~${uniq[uniq.length - 1]}` : `${base}${uniq[0]}`;
  });
}

/** 프로덕트 가이드 판정 딱지. 결과 표와 상세 모달이 같은 표현을 쓰도록 한 곳에서 만든다
 *  (규칙 검사의 '결함 발견' 대신 '가이드 위반', '정상' 대신 '준수'). */
function GuideVerdictBadge({ finding }: { finding: FindingRow }) {
  const d = finding.detail as { adminDeviation?: boolean };
  if (d.adminDeviation === true)
    return (
      <span className="badge badge-muted" title="가이드 권장과 다르지만 Admin에서 자유롭게 설정할 수 있는 요소라 위반이 아닙니다">
        권장과 다름
      </span>
    );
  if (finding.verdict === 'FAIL') return <span className="badge badge-fail">가이드 위반</span>;
  if (finding.verdict === 'PASS') return <span className="badge badge-pass">준수</span>;
  return <VerdictBadge verdict={finding.verdict} />;
}

/** 프로덕트 가이드 검사 전용 결과 테이블 — 규칙 기반 검사와 다른 제목행을 쓴다
 *  (조항·검사 내용·가이드 문서 중심, 레벨/변화분 개념 없음) */
function GuideResultTable({
  findings: allFindings,
  onSelect,
  tokens,
}: {
  findings: FindingRow[];
  onSelect: (f: FindingRow) => void;
  tokens?: { inputTokens: number; outputTokens: number; calls: number };
}) {
  const [verdict, setVerdict] = useState('');
  const [showPass, setShowPass] = useState(false);
  // 검사 범위 안내(펼쳐 본 요소 / 검증 못 한 조항 / 없는 컴포넌트)는 기본으로 접어 두고, 누른 것만 펼친다
  const [metaOpen, setMetaOpen] = useState<'opened' | 'unverifiable' | 'absent' | null>(null);
  const [guideFilter, setGuideFilter] = useState('');
  const isDeviation = (f: FindingRow) => (f.detail as { adminDeviation?: boolean }).adminDeviation === true;
  const guideLabelOf = (f: FindingRow) => String((f.detail as { guideLabel?: string }).guideLabel ?? '');
  // 검사 범위 요약(…coverage)은 판정 행이 아니라 "화면으로 검증 못 한 조항" 안내용으로 따로 보여준다
  const coverage = allFindings.filter((f) => f.checkId.endsWith('.coverage'));
  // 유형별 대표 페이지 검사 안내: "차량 견적 구성기 28개 중 대표 6개 검사"
  const representatives = [
    ...new Map(
      coverage.flatMap((f) => {
        const r = (f.detail as { representativeOf?: { total: number; chosen: number; templateName: string } }).representativeOf;
        return r && r.total > r.chosen ? [[r.templateName, r] as const] : [];
      }),
    ).values(),
  ];
  const findings = allFindings.filter((f) => !f.checkId.endsWith('.coverage'));
  const unverifiable = coverage.flatMap((f) => {
    const d = f.detail as { notVerifiable?: { id: string; reason: string; guideTitle?: string; guideLabel?: string }[]; scope?: string };
    return (d.notVerifiable ?? []).map((n) => ({ ...n, region: d.scope === 'header' ? '헤더' : d.scope === 'footer' ? '푸터' : null, page: f.page }));
  });
  // 펼쳐서 검사한 영역(헤더·푸터)별로 어떤 요소를 열었는지
  const openedByRegion = coverage
    .map((f) => {
      const d = f.detail as { scope?: string; menusOpened?: string[] };
      const region = d.scope === 'footer' ? '푸터' : d.scope === 'header' ? '헤더' : `본문${f.page?.semanticName ? ` (${f.page.semanticName})` : ''}`;
      return { region, opened: d.menusOpened ?? [], note: (d as { interactionNote?: string }).interactionNote };
    })
    .filter((r) => r.opened.length > 0);
  const menusOpened = openedByRegion.flatMap((r) => r.opened);
  // 이 페이지에 없어서 판정하지 않은 컴포넌트 가이드 (섹션 짝짓기 결과)
  const absentDocs = coverage.flatMap((f) => {
    const d = f.detail as { absentDocs?: { guideTitle: string; reason: string }[] };
    return (d.absentDocs ?? []).map((a) => ({ ...a, page: f.page?.semanticName ?? '' }));
  });
  const rows = findings
    // "권장과 다름"(● Admin 조정 가능 요소)은 위반은 아니지만 알아둘 가치가 있어 기본으로 보여준다
    .filter((f) => (showPass ? true : f.verdict !== 'PASS' || isDeviation(f)))
    .filter((f) => !verdict || (verdict === 'DEVIATION' ? isDeviation(f) : f.verdict === verdict && !isDeviation(f)))
    .filter((f) => !guideFilter || guideLabelOf(f) === guideFilter)
    .sort((a, b) => {
      const order: Record<string, number> = { FAIL: 0, NEEDS_REVIEW: 1, PASS: 3 };
      const rank = (f: FindingRow) => (isDeviation(f) ? 2 : order[f.verdict] ?? 9);
      return rank(a) - rank(b);
    });
  const droppedUnquoted = coverage.reduce((sum, f) => sum + Number((f.detail as { droppedUnquoted?: number }).droppedUnquoted ?? 0), 0);
  const guideLabels = [...new Set(findings.map(guideLabelOf).filter(Boolean))];
  const clauseOf = (f: FindingRow) =>
    f.checkId.endsWith('.judge') ? '판정 실패' : String((f.detail as { clause?: string }).clause ?? f.checkId.replace(/^guide\.((header|footer)\.)?/, ''));
  return (
    <>
      <div className="spread" style={{ marginBottom: 12 }}>
        <h3 style={{ marginBottom: 0 }}>
          프로덕트 가이드 검사 결과 ({rows.length}건)
          {tokens && (
            <span className="muted" style={{ fontSize: 12, fontWeight: 400, marginLeft: 10 }}>
              H-Chat 토큰 입력 {tokens.inputTokens.toLocaleString()} · 출력 {tokens.outputTokens.toLocaleString()} ({tokens.calls}회 판정)
            </span>
          )}
        </h3>
        <div className="row">
          {guideLabels.length > 1 && (
            <select className="input" style={{ width: 190 }} value={guideFilter} onChange={(e) => setGuideFilter(e.target.value)} aria-label="가이드 필터">
              <option value="">가이드 전체</option>
              {guideLabels.map((g) => (
                <option key={g} value={g}>{g}</option>
              ))}
            </select>
          )}
          <select className="input" style={{ width: 130 }} value={verdict} onChange={(e) => setVerdict(e.target.value)} aria-label="판정 필터">
            <option value="">판정 전체</option>
            <option value="FAIL">가이드 위반</option>
            <option value="NEEDS_REVIEW">확인 필요</option>
            <option value="DEVIATION">권장과 다름</option>
            <option value="PASS">준수</option>
          </select>
          <label className="row" style={{ gap: 5, fontSize: 13 }}>
            <input type="checkbox" checked={showPass} onChange={(e) => setShowPass(e.target.checked)} /> 준수 포함
          </label>
        </div>
      </div>
      {droppedUnquoted > 0 && (
        <p className="muted" style={{ fontSize: 12, margin: '0 0 8px' }}>
          가이드 원문에서 근거 문장을 찾을 수 없는 AI 판정 {droppedUnquoted}건은 결과에서 제외했습니다.
        </p>
      )}
      {representatives.length > 0 && (
        <div className="guide-rep-note">
          {representatives.map((r, i) => (
            <div key={i}>
              <strong>{r.templateName}</strong>: 같은 유형 {r.total}개 페이지 중 대표 {r.chosen}개를 검사했습니다.
              <span className="muted"> 이 유형에 나타나는 화면 요소를 모두 한 번씩 포함하도록 고른 페이지입니다.</span>
            </div>
          ))}
        </div>
      )}
      {(menusOpened.length > 0 || unverifiable.length > 0 || absentDocs.length > 0) && (
        <div className="guide-meta">
          <div className="guide-meta-bar">
            <span className="guide-meta-title">검사 범위</span>
            {(
              [
                ['opened', `펼쳐서 검사한 요소 ${menusOpened.length}개`, menusOpened.length],
                ['unverifiable', `화면으로 검증하지 못한 조항 ${unverifiable.length}건`, unverifiable.length],
                ['absent', `이 페이지에 없는 컴포넌트 ${absentDocs.length}개`, absentDocs.length],
              ] as const
            )
              .filter(([, , count]) => count > 0)
              .map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`guide-meta-toggle ${metaOpen === key ? 'open' : ''}`}
                  aria-expanded={metaOpen === key}
                  onClick={() => setMetaOpen((cur) => (cur === key ? null : key))}
                >
                  {label} <span aria-hidden="true">{metaOpen === key ? '▾' : '▸'}</span>
                </button>
              ))}
          </div>
          {metaOpen === 'opened' && (
            <table className="table guide-meta-table">
              <thead>
                <tr>
                  <th style={{ width: 150 }}>영역</th>
                  <th style={{ width: 70 }}>개수</th>
                  <th>눌러서 펼쳐 본 요소</th>
                </tr>
              </thead>
              <tbody>
                {openedByRegion.flatMap((r, i) => {
                  // 본문은 섹션별로 한 줄씩 나눈다 (저장 형식: "섹션 2(제목) '요소'")
                  const bySection = new Map<string, string[]>();
                  for (const o of r.opened) {
                    const m = o.match(/^(섹션 \d+(?:\([^)]*\))?) '(.*)'$/);
                    const key = m ? m[1] : '';
                    const item = m ? m[2] : noDash(o).replace(/ (메뉴 )?펼침/, '').replace(/'/g, '');
                    bySection.set(key, [...(bySection.get(key) ?? []), noDash(item)]);
                  }
                  return [...bySection.entries()].map(([sec, items], k) => (
                    <tr key={`${i}-${k}`}>
                      <td>
                        {r.region}
                        {sec && <div className="muted" style={{ fontSize: 12 }}>{sec.replace(/^섹션 (\d+)\((.*)\)$/, '$2').replace(/^섹션 (\d+)$/, '섹션 $1')}</div>}
                      </td>
                      <td className="mono">{items.length}</td>
                      <td className="muted" style={{ fontSize: 12, lineHeight: 1.7 }}>
                        {compactControls(items).join(' · ')}
                        {r.note && k === 0 ? <div>{noDash(r.note)}</div> : null}
                      </td>
                    </tr>
                  ));
                })}
              </tbody>
            </table>
          )}
          {metaOpen === 'absent' && (
            <table className="table guide-meta-table">
              <thead>
                <tr>
                  <th>가이드 문서</th>
                  <th>판단 근거</th>
                </tr>
              </thead>
              <tbody>
                {absentDocs.map((a, i) => (
                  <tr key={i}>
                    <td>{a.guideTitle}</td>
                    <td className="muted" style={{ fontSize: 12 }}>{noDash(a.reason)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {metaOpen === 'unverifiable' && (
            <table className="table guide-meta-table">
              <thead>
                <tr>
                  <th>가이드 문서</th>
                  <th>조항</th>
                  <th>검증 못 한 이유</th>
                  <th>검사 대상</th>
                </tr>
              </thead>
              <tbody>
                {unverifiable.map((n, i) => (
                  <tr key={i}>
                    <td>
                      {n.guideLabel && <div style={{ fontWeight: 600, fontSize: 12 }}>{n.guideLabel}</div>}
                      {n.guideTitle ?? '-'}
                    </td>
                    <td className="mono">{n.id || '-'}</td>
                    <td>{noDash(n.reason)}</td>
                    <td className="muted" style={{ fontSize: 12 }}>{n.region ?? n.page?.semanticName ?? '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      {rows.length === 0 ? (
        <div className="empty">표시할 결과가 없습니다. {!showPass && '전부 준수였다면 "준수 포함"을 켜 보세요.'}</div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>판정</th>
              <th>가이드 · 문서</th>
              <th>조항</th>
              <th>Level</th>
              <th>검사 내용</th>
              <th>페이지</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((f) => {
              const d = f.detail as Record<string, unknown>;
              return (
                <tr key={f.id} className="clickable" onClick={() => onSelect(f)}>
                  <td>
                    <GuideVerdictBadge finding={f} />
                  </td>
                  <td style={{ maxWidth: 220 }}>
                    {typeof d.guideLabel === 'string' && d.guideLabel && (
                      <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 2 }}>{d.guideLabel}</div>
                    )}
                    {typeof d.guideUrl === 'string' ? (
                      <a href={d.guideUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                        {String(d.guideTitle ?? '가이드 열기')}
                      </a>
                    ) : (
                      <span>{String(d.guideTitle ?? '-')}</span>
                    )}
                  </td>
                  <td className="mono">{clauseOf(f)}</td>
                  <td style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{String(d.levelLabel ?? '-')}</td>
                  <td style={{ maxWidth: 380, whiteSpace: 'pre-wrap' }}>{noDash(String(d.check ?? d.note ?? ''))}</td>
                  <td>
                    <div>{f.page?.semanticName}</div>
                    <div className="mono" style={{ fontSize: 11 }}>{f.page?.url ? <ExtLink url={f.page.url} /> : null}</div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}

function FindingModal({
  finding,
  timing,
  loadTiming,
  runId,
  allowDeepRecheck,
  onClose,
}: {
  finding: FindingRow;
  timing?: TimingStats;
  loadTiming?: TimingStats;
  runId?: string;
  allowDeepRecheck?: boolean;
  onClose: () => void;
}) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="spread">
          <h3 className="finding-title">
            {finding.level === 'AI_GUIDE' ? <span className="badge badge-ink">프로덕트 가이드</span> : <span className="badge-level">{finding.level}</span>}
            <span className="mono">{finding.level === 'AI_GUIDE' ? `조항 ${String((finding.detail as { clause?: string }).clause ?? finding.checkId.replace(/^guide\.((header|footer)\.)?/, ''))}` : finding.checkId}</span>
            {finding.level === 'AI_GUIDE' ? <GuideVerdictBadge finding={finding} /> : <VerdictBadge verdict={finding.verdict} />}
          </h3>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>닫기</button>
        </div>
        <p style={{ margin: '8px 0' }}>
          {finding.page?.semanticName} ·{' '}
          {finding.page?.url && <ExtLink url={finding.page.url} className="mono" style={{ fontSize: 12 }} />}
          {finding.page?.url && runId && allowDeepRecheck && (
            <button
              className="btn btn-ghost btn-sm"
              style={{ marginLeft: 8 }}
              title="이 페이지만 FULL 레벨 + 딥 설정으로 즉시 재검사합니다"
              onClick={() => startDeepRecheck(runId, finding.page!.url)}
            >
              이 페이지 정밀 재검사
            </button>
          )}
        </p>
        {typeof finding.detail.targetUrl === 'string' && (
          <p style={{ margin: '4px 0 8px' }} >
            대상 링크: <ExtLink url={finding.detail.targetUrl} style={{ fontSize: 12 }} />
          </p>
        )}
        {finding.level === 'AI_GUIDE' ? (
          <div className={`finding-summary guide-summary verdict-${(finding.detail as { adminDeviation?: boolean }).adminDeviation ? 'neutral' : finding.verdict.toLowerCase()}`}>
            {(() => {
              const d = finding.detail as Record<string, unknown>;
              const str = (v: unknown) => (typeof v === 'string' && v ? noDash(v) : '');
              const head =
                d.adminDeviation === true
                  ? '가이드 권장과 다르지만 위반은 아닙니다. Admin에서 자유롭게 설정할 수 있는 요소입니다.'
                  : d.approvalDeviation === true
                    ? '가이드와 다릅니다. HQ 승인이 필요한 요소라 승인 여부를 확인해야 합니다.'
                    : finding.verdict === 'PASS'
                      ? '프로덕트 가이드 기준을 준수합니다.'
                      : finding.verdict === 'FAIL'
                        ? '프로덕트 가이드 위반 소지가 있습니다. 스크린샷으로 확인 후 조치하세요.'
                        : 'AI가 화면만으로 확신하지 못한 항목입니다. 직접 확인이 필요합니다.';
              // 위 안내 문장과 겹치는 시스템 메모(Level에 따른 판정 설명)는 다시 보여주지 않는다
              const note = d.adminDeviation === true || d.approvalDeviation === true ? '' : str(d.note);
              return (
                <>
                  <div className="guide-head">{head}</div>
                  <dl className="guide-fields">
                    {str(d.check) && (
                      <>
                        <dt>검사 내용</dt>
                        <dd>{str(d.check)}</dd>
                      </>
                    )}
                    {str(d.quote) && (
                      <>
                        <dt>가이드 원문</dt>
                        <dd>
                          “{String(d.quote)}”
                          {str(d.levelLabel) && <div className="guide-sub">Level: {str(d.levelLabel)}</div>}
                        </dd>
                      </>
                    )}
                    {str(d.evidence) && (
                      <>
                        <dt>화면 근거</dt>
                        <dd>
                          {str(d.evidence)}
                          {str(d.screenLabel) && <div className="guide-sub">대표 화면: {str(d.screenLabel)}</div>}
                        </dd>
                      </>
                    )}
                    {note && (
                      <>
                        <dt>참고</dt>
                        <dd>{note}</dd>
                      </>
                    )}
                    {str(d.guideTitle) && (
                      <>
                        <dt>가이드 출처</dt>
                        <dd>
                          {str(d.guideLabel) ? `${str(d.guideLabel)} › ` : ''}
                          {typeof d.guideUrl === 'string' ? (
                            <a href={d.guideUrl} target="_blank" rel="noreferrer">{String(d.guideTitle)} ↗</a>
                          ) : (
                            String(d.guideTitle)
                          )}
                          {str(d.clause) && <span> › 조항 {str(d.clause)}</span>}
                        </dd>
                      </>
                    )}
                  </dl>
                </>
              );
            })()}
          </div>
        ) : (
          <div className={`finding-summary verdict-${finding.verdict.toLowerCase()}`}>{noDash(explainFinding(finding))}</div>
        )}
        {finding.checkId === 'http.responseTime' && typeof finding.detail.responseTimeMs === 'number' && (
          <TimingComparison
            ms={finding.detail.responseTimeMs as number}
            thresholdMs={(finding.detail.thresholdMs as number) ?? 10000}
            timing={timing ?? null}
            title="응답 시간 비교"
            thresholdLabel="임계치"
          />
        )}
        {finding.checkId === 'page.loadEvent' && (
          <TimingComparison
            ms={typeof finding.detail.loadTimeMs === 'number' ? (finding.detail.loadTimeMs as number) : null}
            thresholdMs={(finding.detail.timeoutMs as number) ?? 15000}
            timing={loadTiming ?? null}
            title="로드 완료 시간 비교"
            thresholdLabel="대기 한도"
          />
        )}
        {finding.checkId === 'page.webVitals' && <WebVitalsBreakdown detail={finding.detail} />}
        {Array.isArray(finding.detail.screens) && (finding.detail.screens as unknown[]).length > 0 ? (
          <GuideScreens findingId={finding.id} screens={finding.detail.screens as { label: string; cited: boolean }[]} />
        ) : finding.screenshotKey && (
          <>
            {(() => {
              type Rect = { x: number; y: number; width: number; height: number };
              const rects =
                (finding.detail.evidenceRects as Rect[] | undefined) ??
                ((finding.detail.evidenceRect as Rect | undefined) ? [finding.detail.evidenceRect as Rect] : []);
              return (
                <>
                  <div className="section-label" style={{ marginTop: 10 }}>
                    스크린샷
                    {rects.length > 0 &&
                      ` - 문제 위치 ${rects.length}곳이 빨간 박스로 표시됩니다`}
                  </div>
                  <EvidenceScreenshot findingId={finding.id} rects={rects} />
                </>
              );
            })()}
          </>
        )}
        <div className="section-label" style={{ marginTop: 14 }}>상세 정보</div>
        {/* 화면 목록(screens)은 위 뷰어로 보여주므로 원시 정보에서는 뺀다 */}
        <pre>{noDash(JSON.stringify({ ...finding.detail, screens: undefined }, null, 2))}</pre>
        {finding.traceKey && (
          <p style={{ margin: '10px 0' }}>
            <a href={`/api/findings/${finding.id}/trace`} download>
              Playwright Trace 다운로드 (trace.playwright.dev 에서 열기)
            </a>
          </p>
        )}
      </div>
    </div>
  );
}

/* ================= AI 요약 탭 ================= */

interface BusinessSummary {
  overview?: string;
  byArea?: { semanticName: string; summary: string; userImpact: string; verdict: string }[];
  recommendations?: string[];
  verdictGuide?: string;
}

function AISummaryTab({ runId }: { runId: string }) {
  const [summary, setSummary] = useState<AISummary | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    api
      .get<AISummary>(`/api/runs/${runId}/summary?audience=BUSINESS`)
      .then((s) => {
        setSummary(s);
        setNotFound(false);
      })
      .catch(() => setNotFound(true));
  }, [runId, reloadKey]);

  // 생성 중이면 4초 간격으로 상태를 다시 확인 (완료되면 자동 표시)
  useEffect(() => {
    if (summary?.status !== 'PENDING') return;
    const t = setInterval(() => setReloadKey((k) => k + 1), 4000);
    return () => clearInterval(t);
  }, [summary?.status]);

  const regenerate = async () => {
    try {
      await api.post(`/api/runs/${runId}/summarize`, {});
      setSummary((s) => (s ? { ...s, status: 'PENDING' } : s));
      setNotFound(false);
      setTimeout(() => setReloadKey((k) => k + 1), 500);
    } catch (err) {
      alert((err as Error).message);
    }
  };
  const regenerateButton = (
    <div style={{ marginTop: 12 }}>
      <button className="btn btn-primary" onClick={regenerate}>
        AI 요약 생성하기
      </button>
    </div>
  );

  if (notFound)
    return (
      <div className="card empty">
        AI 요약이 아직 생성되지 않았습니다.
        {regenerateButton}
      </div>
    );
  if (!summary) return <div className="card empty">불러오는 중…</div>;
  if (summary.status === 'SKIPPED')
    return (
      <div className="card empty">
        이 실행의 AI 요약이 아직 없습니다.
        {regenerateButton}
      </div>
    );
  if (summary.status === 'PENDING')
    return (
      <div className="card empty">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 9 }}>
          <span className="spinner" aria-hidden="true" />
          AI 요약 생성 중… 완료되면 자동으로 표시됩니다.
        </div>
        <div style={{ maxWidth: 420, margin: '20px auto 0', display: 'grid', gap: 10 }} aria-hidden="true">
          <div className="skeleton-line" />
          <div className="skeleton-line" style={{ width: '78%' }} />
          <div className="skeleton-line" style={{ width: '56%' }} />
        </div>
      </div>
    );
  if (summary.status === 'FAILED')
    return (
      <div className="card empty">
        AI 요약 생성에 실패했습니다. 규칙 기반 결과(검사 결과 탭)를 이용하거나 다시 시도해 주세요.
        {regenerateButton}
      </div>
    );

  const content = summary.content as BusinessSummary;
  return (
    <div className="card">
      <h3>비즈니스 요약</h3>
      {content.overview && <p style={{ marginBottom: 14 }}>{content.overview}</p>}
      {content.byArea && content.byArea.length > 0 && (
        <table className="table" style={{ marginBottom: 14 }}>
          <thead>
            <tr>
              <th>영역</th>
              <th>내용</th>
              <th>예상 사용자 영향</th>
              <th>구분</th>
            </tr>
          </thead>
          <tbody>
            {content.byArea.map((area, i) => (
              <tr key={i}>
                <td style={{ fontWeight: 600 }}>{area.semanticName}</td>
                <td>{area.summary}</td>
                <td>{area.userImpact}</td>
                <td><VerdictBadge verdict={area.verdict as never} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {content.recommendations && content.recommendations.length > 0 && (
        <>
          <div className="section-label">권장 후속 조치</div>
          <ul style={{ paddingLeft: 20, marginBottom: 12 }}>
            {content.recommendations.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </>
      )}
      {content.verdictGuide && <p className="muted">{content.verdictGuide}</p>}
    </div>
  );
}

/* ================= Jira 초안 탭 ================= */

interface JiraTicket {
  findingIds: string[];
  title: string;
  description: string;
  reproSteps: string[];
  evidence: string;
  severity: string;
}

/** Jira 초안 기능 노출 여부 — 추후 업데이트 예정이라 잠시 꺼둠 (로직 유지, true로 바꾸면 복귀).
 *  생성 쪽 스위치는 worker ai.ts의 ENABLE_JIRA_DRAFT. */
const SHOW_JIRA_DRAFT = false;

function JiraTab({ runId }: { runId: string }) {
  const [summary, setSummary] = useState<AISummary | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [copied, setCopied] = useState<number | null>(null);

  useEffect(() => {
    api
      .get<AISummary>(`/api/runs/${runId}/summary?audience=JIRA_DRAFT`)
      .then(setSummary)
      .catch(() => setNotFound(true));
  }, [runId]);

  if (notFound || !summary) return <div className="card empty">Jira 초안이 아직 없습니다.</div>;
  if (summary.status !== 'DONE')
    return <div className="card empty">Jira 초안 상태: {summary.status} - AI 요약 설정을 확인해 주세요.</div>;

  const tickets = ((summary.content as { tickets?: JiraTicket[] })?.tickets ?? []) as JiraTicket[];
  if (tickets.length === 0) return <div className="card empty">FAIL 항목이 없어 생성된 티켓 초안이 없습니다.</div>;

  function copyTicket(ticket: JiraTicket, index: number) {
    const text = [
      `제목: ${ticket.title}`,
      `심각도: ${ticket.severity}`,
      '',
      ticket.description,
      '',
      '재현 경로:',
      ...ticket.reproSteps.map((s, i) => `${i + 1}. ${s}`),
      '',
      `증적: ${ticket.evidence}`,
    ].join('\n');
    navigator.clipboard.writeText(text).then(() => {
      setCopied(index);
      setTimeout(() => setCopied(null), 1500);
    });
  }

  return (
    <>
      {tickets.map((ticket, i) => (
        <div className="card" key={i}>
          <div className="spread">
            <h3 style={{ marginBottom: 0 }}>{ticket.title}</h3>
            <div className="row">
              <span className={`badge ${ticket.severity === 'High' ? 'badge-fail' : ticket.severity === 'Medium' ? 'badge-data' : 'badge-muted'}`}>
                {ticket.severity}
              </span>
              <button className="btn btn-ghost btn-sm" onClick={() => copyTicket(ticket, i)}>
                {copied === i ? '복사됨 ✓' : '티켓 내용 복사'}
              </button>
            </div>
          </div>
          <p style={{ margin: '10px 0' }}>{ticket.description}</p>
          <div className="section-label">재현 경로</div>
          <ol style={{ paddingLeft: 20, marginBottom: 10 }}>
            {ticket.reproSteps.map((step, j) => (
              <li key={j}>{step}</li>
            ))}
          </ol>
          <p className="muted" style={{ fontSize: 12.5 }}>{ticket.evidence}</p>
        </div>
      ))}
    </>
  );
}

/* ================= 링크 검사 탭 ================= */

const LINK_CATEGORY_LABEL: Record<string, string> = {
  ONEWEB_IN_SCOPE: '검사 범위 내',
  ONEWEB_OUT_SCOPE: '범위 밖 OneWeb',
  LEGACY: '레거시',
  EXTERNAL: '외부',
};

function LinkTab({ runId }: { runId: string }) {
  const [links, setLinks] = useState<LinkCheck[]>([]);
  useEffect(() => {
    api.get<LinkCheck[]>(`/api/runs/${runId}/linkchecks`).then((list) =>
      // 깨진 링크(도달 불가/4xx 이상)가 위로 오도록 정렬
      setLinks([...list].sort((a, b) => Number(a.reachable) - Number(b.reachable))),
    );
  }, [runId]);

  const checkedLinks = links.filter((l) => l.httpStatus !== null);
  if (links.length === 0) return <div className="card empty">기록된 외부·레거시 링크가 없습니다.</div>;

  return (
    <div className="card">
      <h3>링크 도달성 ({checkedLinks.length}/{links.length} 검사됨)</h3>
      {checkedLinks.length === 0 && (
        <p className="muted" style={{ marginBottom: 10 }}>
          링크 도달성 검사는 FULL 범위 실행에서만 수행됩니다. 아래는 탐색 중 발견된 링크 목록입니다.
        </p>
      )}
      <table className="table">
        <thead>
          <tr>
            <th>상태</th>
            <th>HTTP</th>
            <th>분류</th>
            <th>URL</th>
          </tr>
        </thead>
        <tbody>
          {[...links]
            .sort((a, b) => Number(a.reachable) - Number(b.reachable))
            .slice(0, 300)
            .map((link) => (
              <tr key={link.id}>
                <td>
                  {link.httpStatus === null ? (
                    <span className="badge badge-muted">미검사</span>
                  ) : link.reachable ? (
                    <span className="badge badge-pass">정상</span>
                  ) : (
                    <span className="badge badge-fail">도달 불가</span>
                  )}
                </td>
                <td className="mono">{link.httpStatus ?? '-'}</td>
                <td>{LINK_CATEGORY_LABEL[link.category] ?? link.category}</td>
                <td className="mono"><ExtLink url={link.targetUrl} /></td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}
