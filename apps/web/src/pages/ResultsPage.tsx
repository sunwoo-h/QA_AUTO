/** 결과 탭 — 실행 목록(프로필 필터·삭제) 조회, 행 클릭 시 실행 상세로 이동 */
import { useEffect, useState } from 'react';
import type { Run, SiteProfile } from '@oneweb-qa/shared';
import { api } from '../api';
import { formatDate, navigate, StatusChip, VerdictStrip } from '../shared';

export default function ResultsPage() {
  const [profiles, setProfiles] = useState<SiteProfile[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [runFilter, setRunFilter] = useState(''); // '' = 전체 프로필
  const [error, setError] = useState('');

  useEffect(() => {
    api.get<SiteProfile[]>('/api/site-profiles').then(setProfiles);
  }, []);

  useEffect(() => {
    const load = () =>
      api.get<Run[]>(`/api/runs${runFilter ? `?siteProfileId=${runFilter}` : ''}`).then(setRuns);
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [runFilter]);

  async function removeRun(runId: string) {
    if (!window.confirm('이 실행 기록과 결과·증적(스크린샷/Trace)을 모두 삭제할까요? 되돌릴 수 없습니다.')) return;
    try {
      await api.delete(`/api/runs/${runId}`);
      setRuns((list) => list.filter((r) => r.id !== runId));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <h1 className="page-title">검사 결과</h1>
      <p className="page-desc">실행 이력을 조회하고, 행을 클릭하면 상세 결과를 볼 수 있습니다.</p>

      {error && <div className="error-box">{error}</div>}

      <div className="card">
        <div className="spread" style={{ marginBottom: 8 }}>
          <h3 style={{ marginBottom: 0 }}>실행 목록</h3>
          <select
            className="input"
            style={{ width: 220 }}
            value={runFilter}
            onChange={(e) => setRunFilter(e.target.value)}
            aria-label="프로필별 실행 필터"
          >
            <option value="">전체 프로필</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
        {runs.length === 0 ? (
          <div className="empty">
            {runFilter ? '이 프로필의 실행 기록이 없습니다.' : (
              <>아직 실행 기록이 없습니다. <a href="#/">실행 탭</a>에서 첫 QA를 시작해 보세요.</>
            )}
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>시작</th>
                <th>프로필</th>
                <th>범위</th>
                <th>상태</th>
                <th>진행</th>
                <th>판정 분포</th>
                <th>실행 방식</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id} className="clickable" onClick={() => navigate(`/runs/${run.id}`)}>
                  <td className="mono">{formatDate(run.createdAt)}</td>
                  <td>{profiles.find((p) => p.id === run.siteProfileId)?.name ?? '-'}</td>
                  <td className="mono">
                    {run.scopeLevel}
                    {run.deepTarget && (
                      <span className="badge badge-muted" title={`정밀 재검사: ${run.deepTarget.url}`} style={{ marginLeft: 6 }}>
                        정밀
                      </span>
                    )}
                  </td>
                  <td>
                    <StatusChip status={run.status} />
                  </td>
                  <td className="mono">
                    {run.stats.jobsTotal ? `${run.stats.jobsDone}/${run.stats.jobsTotal}` : '-'}
                  </td>
                  <td style={{ minWidth: 140 }}>
                    <VerdictStrip stats={run.stats} />
                  </td>
                  <td className="muted">{run.triggeredBy === 'SCHEDULED' ? '예약 자동 실행' : '직접 실행'}</td>
                  <td>
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeRun(run.id);
                      }}
                      aria-label="실행 삭제"
                    >
                      삭제
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
