/** 실행 시작 화면 (FR-8.1) — 실행 이력은 결과 탭(ResultsPage)에서 조회 */
import { useEffect, useState } from 'react';
import type { PageTemplate, Run, ScopeLevel, SiteProfile } from '@oneweb-qa/shared';
import { api } from '../api';
import { navigate } from '../shared';

const SCOPE_OPTIONS: { value: ScopeLevel; levels: string; desc: string }[] = [
  { value: 'QUICK', levels: 'L0–L1', desc: '도달성·렌더링만, 템플릿당 1페이지 샘플. 가장 빠른 훑어보기.' },
  { value: 'CORE', levels: 'L0–L2', desc: '구조 검사 포함, 승인한 템플릿 전수. 일상 점검용.' },
  { value: 'EXTENDED', levels: 'L0–L3', desc: '이미지·가격·placeholder 등 콘텐츠 검사까지 전수.' },
  { value: 'FULL', levels: 'L0–L4', desc: '동선 시나리오 + 외부 링크 검사까지 전부. 가장 꼼꼼.' },
];

/**
 * 범위별 예상 소요 시간(분) — 프로필의 페이지 인벤토리(지난 탐색 결과)와 Safety Cap 기반 추정.
 * 승인 대기 시간은 포함하지 않으며, 사이트 응답 속도에 따라 달라지므로 범위로 표시한다.
 */
function estimateMinutes(
  scope: ScopeLevel,
  totalPages: number,
  templateCount: number,
  caps: { requestDelayMs: number; concurrency: number },
): { min: number; max: number } | null {
  if (totalPages === 0) return null;
  const conc = Math.max(1, caps.concurrency);
  const delaySec = caps.requestDelayMs / 1000;
  // 탐색: 페이지당 로드+수집 ~7초 + 지연, 클릭 탐색 등 오버헤드 소량
  const discoverySec = (totalPages * (delaySec + 7)) / conc + 40;
  // 검사: 레벨이 깊을수록 페이지당 비용 증가 (펼치기·이미지 검사·시나리오)
  const perPageSec: Record<ScopeLevel, number> = { QUICK: 8, CORE: 13, EXTENDED: 22, FULL: 28 };
  const pages = scope === 'QUICK' ? templateCount : totalPages;
  let qaSec = (pages * (perPageSec[scope] + delaySec)) / conc;
  if (scope !== 'QUICK') qaSec += 120; // 공통 영역(헤더·메뉴) 검사 1회
  if (scope === 'FULL') qaSec += 180; // 링크 검사
  const total = discoverySec + qaSec;
  return { min: Math.max(1, Math.round((total * 0.7) / 60)), max: Math.max(2, Math.ceil((total * 1.4) / 60)) };
}

export default function StartPage() {
  const [profiles, setProfiles] = useState<SiteProfile[]>([]);
  const [profileId, setProfileId] = useState('');
  const [scope, setScope] = useState<ScopeLevel>('CORE');
  const [inventory, setInventory] = useState<{ totalPages: number; templateCount: number } | null>(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    api.get<SiteProfile[]>('/api/site-profiles').then((list) => {
      setProfiles(list);
      if (list.length > 0) {
        setProfileId((cur) => cur || list[0].id);
      }
    });
  }, []);

  // 예상 소요 시간 계산용: 프로필의 페이지 인벤토리(지난 탐색 결과)
  useEffect(() => {
    if (!profileId) return;
    setInventory(null);
    api
      .get<(PageTemplate & { instanceCount: number })[]>(`/api/templates?siteProfileId=${profileId}`)
      .then((templates) =>
        setInventory({
          totalPages: templates.reduce((sum, t) => sum + t.instanceCount, 0),
          templateCount: templates.filter((t) => t.instanceCount > 0).length,
        }),
      )
      .catch(() => setInventory({ totalPages: 0, templateCount: 0 }));
  }, [profileId]);

  const selectedProfile = profiles.find((p) => p.id === profileId);

  async function start() {
    setError('');
    setStarting(true);
    try {
      const run = await api.post<Run>('/api/runs', { siteProfileId: profileId, scopeLevel: scope });
      navigate(`/runs/${run.id}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStarting(false);
    }
  }

  return (
    <>
      <h1 className="page-title">QA 실행 시작</h1>
      <p className="page-desc">프로필과 검사 범위를 고르면, 프로필에 저장된 탐색 URL에서 하위 페이지를 자동으로 찾아 검사 범위를 제안합니다.</p>

      <div className="card">
        <div className="field">
          <label htmlFor="profile">Site Profile</label>
          <select id="profile" className="input" value={profileId} onChange={(e) => setProfileId(e.target.value)}>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} — {p.baseUrl}
              </option>
            ))}
          </select>
          <div className="hint">
            사이트별 설정 묶음입니다. <a href="#/settings">설정</a>에서 추가·수정할 수 있어요.
          </div>
        </div>

        {selectedProfile && (
          <div className="field">
            <label>탐색 URL</label>
            <div className="url-list" style={{ background: '#fff' }}>
              {selectedProfile.startUrls.map((u) => (
                <div key={u}>
                  <a href={u} target="_blank" rel="noreferrer">{u}</a>
                </div>
              ))}
            </div>
            <div className="hint">
              이 주소들에서 탐색을 시작합니다. 변경은 <a href="#/settings">설정 → 프로필 상세</a>에서 할 수 있어요.
            </div>
          </div>
        )}

        <div className="field">
          <label>검사 범위</label>
          <div className="scope-grid" role="radiogroup" aria-label="검사 범위">
            {SCOPE_OPTIONS.map((opt) => {
              const est =
                inventory && selectedProfile
                  ? estimateMinutes(opt.value, inventory.totalPages, inventory.templateCount, selectedProfile.safetyCaps)
                  : null;
              return (
                <div
                  key={opt.value}
                  role="radio"
                  aria-checked={scope === opt.value}
                  tabIndex={0}
                  className={`scope-option ${scope === opt.value ? 'selected' : ''}`}
                  onClick={() => setScope(opt.value)}
                  onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && setScope(opt.value)}
                >
                  <div className="name">{opt.value}</div>
                  <div className="levels">{opt.levels}</div>
                  <div className="desc">{opt.desc}</div>
                  <div className="desc estimate">
                    {est ? `⏱ 예상 약 ${est.min}~${est.max}분` : '⏱ 첫 탐색 후 예상 시간 표시'}
                  </div>
                </div>
              );
            })}
          </div>
          {inventory && inventory.totalPages > 0 && (
            <div className="hint" style={{ marginTop: 6 }}>
              예상 시간은 지난 탐색 기준 {inventory.totalPages}페이지·현재 Safety Cap 설정으로 추정한 값이며(승인 대기 시간 제외),
              사이트 응답 속도에 따라 달라질 수 있습니다.
            </div>
          )}
        </div>

        {error && <div className="error-box">{error}</div>}

        <button className="btn btn-primary" onClick={start} disabled={starting || !profileId}>
          {starting ? '시작하는 중…' : '페이지 탐색 시작'}
        </button>
        <div className="hint" style={{ marginTop: 8 }}>
          탐색이 끝나면 발견된 페이지 목록을 확인하고 검사 범위를 승인하는 단계가 이어집니다.
          지난 실행 이력은 <a href="#/results">결과</a> 탭에서 볼 수 있어요.
        </div>
      </div>
    </>
  );
}
