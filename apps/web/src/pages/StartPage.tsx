/** 실행 시작 화면 (FR-8.1) — 실행 이력은 결과 탭(ResultsPage)에서 조회 */
import { Fragment, useEffect, useState, type CSSProperties } from 'react';
import type { PageTemplate, Run, ScopeLevel, SiteProfile } from '@oneweb-qa/shared';
import { api } from '../api';
import { navigate } from '../shared';

const SCOPE_OPTIONS: { value: ScopeLevel; levels: string; desc: [string, string] }[] = [
  { value: 'QUICK', levels: 'L0–L1', desc: ['접속·렌더링까지 검사.', '유형당 1페이지 샘플로 빠르게 훑어봅니다.'] },
  { value: 'CORE', levels: 'L0–L2', desc: ['화면 구조까지 검사.', '전체 페이지 대상, 일상 점검에 적합합니다.'] },
  { value: 'EXTENDED', levels: 'L0–L3', desc: ['이미지·가격 등 콘텐츠까지 검사.', '전체 페이지를 꼼꼼히 봅니다.'] },
  { value: 'FULL', levels: 'L0–L4', desc: ['사용자 동선과 외부 링크까지 검사.', '가장 촘촘한 전체 점검입니다.'] },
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

/** 선택한 검사 범위를 표현하는 모션 인포그래픽.
 *  좌: 페이지 커버리지(스캔 물결) · 중: 실제 검사 로직을 재현한 미니 브라우저
 *  (L0 접속 응답 → L1 렌더링 → L2 구조 골격 하이라이트 → L3 이미지·가격 콘텐츠 채움 → L4 클릭 동선·페이지 이동)
 *  · 우: 깊이 파이프라인 칩 */
function ScopeMotion({ scope }: { scope: ScopeLevel }) {
  const DEPTH: Record<ScopeLevel, number> = { QUICK: 1, CORE: 2, EXTENDED: 3, FULL: 4 };
  const LEVELS = [
    ['L0', '접속'],
    ['L1', '렌더링'],
    ['L2', '구조'],
    ['L3', '콘텐츠'],
    ['L4', '동선'],
  ] as const;
  const CAPTIONS: Record<number, string> = {
    1: '접속 응답(HTTP)과 화면 렌더링·스크립트 오류를 확인합니다',
    2: '+ 헤더·메뉴·푸터 등 화면 골격과 공통 영역 링크를 확인합니다',
    3: '+ 이미지·가격 등 콘텐츠가 제대로 채워졌는지 확인합니다',
    4: '+ 버튼을 눌러 이동하는 사용자 동선과 외부 링크까지 확인합니다',
  };
  const depth = DEPTH[scope];
  const sampled = scope === 'QUICK';
  const sampleIdx = new Set([1, 6, 11]);
  const d = (s: string) => ({ '--d': s } as CSSProperties);
  return (
    <div className="scope-motion" key={scope} aria-hidden="true">
      <div>
        <div className="sm-pages">
          {Array.from({ length: 12 }).map((_, i) => {
            const on = sampled ? sampleIdx.has(i) : true;
            return (
              <span
                key={i}
                className={`sm-page ${on ? 'on' : ''}`}
                style={on ? { animationDelay: `${(i % 4) * 0.18 + Math.floor(i / 4) * 0.12}s` } : undefined}
              />
            );
          })}
        </div>
        <div className="sm-caption">{sampled ? '페이지 유형당 1곳만 샘플' : '승인한 페이지 전수'}</div>
      </div>

      {/* 미니 브라우저: 검사 단계가 실제로 하는 일을 재현 */}
      <div className="sm-stage">
        <div className="smb">
          <div className="smb-bar">
            <span className="smb-ping" />
            <span className="smb-addr">kia.com/it/it</span>
            <span className="smb-status">200</span>
          </div>
          <div className="smb-body">
            <div className={`smb-el smb-header ${depth >= 2 ? 'st' : ''}`} style={d('0.45s')} />
            <div className={`smb-el smb-nav ${depth >= 2 ? 'st' : ''}`} style={d('0.55s')} />
            <div className="smb-imgs">
              <span className={`smb-el smb-img ${depth >= 3 ? 'ct' : ''}`} style={d('0.65s')} />
              <span className={`smb-el smb-img ${depth >= 3 ? 'ct' : ''}`} style={d('0.73s')} />
            </div>
            <div className="smb-el smb-line" style={{ ...d('0.82s'), width: '88%' }} />
            <div className="smb-row">
              {depth >= 3 ? (
                <span className="smb-price mono">€ 25.900</span>
              ) : (
                <div className="smb-el smb-line" style={{ ...d('0.88s'), width: '42%' }} />
              )}
              <div className={`smb-el smb-btn ${depth >= 4 ? 'tg' : ''}`} style={d('0.92s')} />
            </div>
            <div className={`smb-el smb-footer ${depth >= 2 ? 'st' : ''}`} style={d('0.98s')} />
          </div>
          {depth >= 4 && <span className="smb-cursor" />}
        </div>
        {depth >= 4 && (
          <>
            <span className="smb-go">→</span>
            <div className="smb smb-next">
              <div className="smb-bar">
                <span className="smb-addr">…/summary</span>
                <span className="smb-status" style={{ animationDelay: '3.6s' }}>200</span>
              </div>
              <div className="smb-body">
                <div className="smb-el" style={{ ...d('3.6s'), height: 8 }} />
                <div className="smb-el" style={{ ...d('3.7s'), height: 4, width: '72%' }} />
                <div className="smb-el" style={{ ...d('3.8s'), height: 4, width: '50%' }} />
              </div>
            </div>
          </>
        )}
      </div>

      <div className="sm-flow">
        <div className="sm-chips">
          {LEVELS.map(([id, name], i) => (
            <Fragment key={id}>
              {i > 0 && <span className={`sm-arrow ${i <= depth ? 'on' : ''}`}>→</span>}
              <span className={`sm-chip ${i <= depth ? 'on' : ''}`} style={i <= depth ? { animationDelay: `${i * 0.18}s` } : undefined}>
                <span className="mono">{id}</span> {name}
              </span>
            </Fragment>
          ))}
          {scope === 'FULL' && (
            <>
              <span className="sm-arrow on">＋</span>
              <span className="sm-chip on" style={{ animationDelay: '0.9s' }}>외부 링크</span>
            </>
          )}
        </div>
        <div className="sm-caption">{CAPTIONS[depth]}</div>
      </div>
    </div>
  );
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
          <label htmlFor="profile">사이트 프로필</label>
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
                  <div className="desc">
                    {opt.desc[0]}
                    <br />
                    {opt.desc[1]}
                  </div>
                  <div className="desc estimate">
                    {est ? `예상 약 ${est.min}~${est.max}분` : '첫 탐색 후 예상 시간 표시'}
                  </div>
                </div>
              );
            })}
          </div>
          <ScopeMotion scope={scope} />
          {inventory && inventory.totalPages > 0 && (
            <div className="hint" style={{ marginTop: 6 }}>
              예상 시간은 지난 탐색 기준 {inventory.totalPages}페이지·현재 안전장치 설정으로 추정한 값이며(승인 대기 시간 제외),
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
