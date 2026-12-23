/** 설정 화면: Site Profile CRUD · DATA_ISSUE 시그니처 · 템플릿 검사 정의 · 스케줄 */
import { useCallback, useEffect, useState } from 'react';
import type { CheckScenarios, L4Action, PageTemplate, Schedule, SiteProfile } from '@oneweb-qa/shared';
import { guideModeOf } from '@oneweb-qa/shared';
import { api } from '../api';
import { InfoTip } from '../shared';

export default function SettingsPage() {
  const [profiles, setProfiles] = useState<SiteProfile[]>([]);
  const [selectedId, setSelectedId] = useState('');

  const load = useCallback(() => {
    api.get<SiteProfile[]>('/api/site-profiles').then((list) => {
      setProfiles(list);
      setSelectedId((cur) => cur || list[0]?.id || '');
    });
  }, []);
  useEffect(load, [load]);

  const selected = profiles.find((p) => p.id === selectedId);

  return (
    <>
      <h1 className="page-title">설정</h1>
      <p className="page-desc">사이트 프로필, 데이터 부족 시그니처, 페이지 유형별 검사 정의를 관리합니다.</p>

      <div className="card">
        <div className="spread">
          <h3 style={{ marginBottom: 0 }}>사이트 프로필</h3>
          <div className="row">
            <select className="input" style={{ width: 260 }} value={selectedId} onChange={(e) => setSelectedId(e.target.value)} aria-label="프로필 선택">
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <button
              className="btn btn-ghost btn-sm"
              onClick={async () => {
                const name = prompt('새 프로필 이름 (예: Kia Germany)');
                if (!name) return;
                const baseUrl = prompt('기준 주소 (예: https://www.kia.com/de/de)');
                if (!baseUrl) return;
                const created = await api.post<SiteProfile>('/api/site-profiles', { name, baseUrl });
                load();
                setSelectedId(created.id);
              }}
            >
              + 새 프로필
            </button>
          </div>
        </div>
      </div>

      {selected && (
        <ProfileEditor
          key={selected.id}
          profile={selected}
          onSaved={load}
          onDeleted={() => {
            setSelectedId('');
            load();
          }}
        />
      )}
      {selected && <TemplateEditor key={`t-${selected.id}`} siteProfileId={selected.id} />}
      {SHOW_SCHEDULES && <ScheduleEditor profiles={profiles} />}
    </>
  );
}

/** 예약 실행 UI 노출 여부 — 백엔드 로직·에디터 컴포넌트는 그대로 두고 화면에서만 숨긴다 (추후 재사용 대비).
 *  다시 켜려면 true로 바꾸면 된다. */
const SHOW_SCHEDULES = false;

/* ================= 프로필 편집 ================= */

function ProfileEditor({ profile, onSaved, onDeleted }: { profile: SiteProfile; onSaved: () => void; onDeleted: () => void }) {
  const [form, setForm] = useState({
    name: profile.name,
    baseUrl: profile.baseUrl,
    startUrls: profile.startUrls.join('\n'),
    include: profile.scopeRules.include.join('\n'),
    exclude: profile.scopeRules.exclude.join('\n'),
    legacyDomains: profile.legacyDomains.join('\n'),
    extraNoiseParams: (profile.paramRules.extraNoiseParams ?? []).join('\n'),
    signatures: profile.dataIssueSignatures,
    // 숫자 필드는 입력 중 문자열로 유지 (비우면 0이 되살아나거나 "0200"처럼 보이는 문제 방지) — 저장 시 숫자로 변환
    maxDepth: String(profile.safetyCaps.maxDepth),
    maxPagesTotal: String(profile.safetyCaps.maxPagesTotal),
    maxInstancesPerTemplate: String(profile.safetyCaps.maxInstancesPerTemplate),
    requestDelayMs: String(profile.safetyCaps.requestDelayMs),
    concurrency: String(profile.safetyCaps.concurrency),
    maxClicksPerPage: String(profile.safetyCaps.maxClicksPerPage),
    explorePagesPerTemplate: String(profile.safetyCaps.explorePagesPerTemplate ?? 2),
    ignoreRobots: profile.ignoreRobots,
    skipUnchanged: profile.skipUnchanged,
    // AI 가이드 바인딩 — 편집용 평탄화 (appliesTo는 줄 단위, 소스는 종류+값 쌍)
    guideBindings: (profile.guideBindings ?? []).map((b) => ({
      label: b.label,
      scope: guideModeOf(b),
      appliesTo: b.appliesTo.join('\n'),
      sources: b.sources.map((s) =>
        s.confluenceFolderId
          ? { kind: 'confluence' as const, value: `folder:${s.confluenceFolderId}`, includeChildren: false }
          : s.confluencePageId
            ? { kind: 'confluence' as const, value: s.confluencePageId, includeChildren: !!s.includeChildren }
            : { kind: 'file' as const, value: s.file ?? '', includeChildren: false },
      ),
    })),
  });
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

  const capKeys = [
    'maxDepth',
    'maxPagesTotal',
    'maxInstancesPerTemplate',
    'requestDelayMs',
    'concurrency',
    'maxClicksPerPage',
    'explorePagesPerTemplate',
  ] as const;

  async function save() {
    setMessage('');
    setError('');
    for (const key of capKeys) {
      if (form[key].trim() === '' || Number.isNaN(Number(form[key]))) {
        setError('안전장치 값이 비어 있거나 숫자가 아닙니다 - 확인 후 다시 저장해 주세요.');
        return;
      }
    }
    // 바인딩 폼 → 저장 형태 변환. Confluence 입력은 URL이어도 페이지 ID를 자동 추출한다.
    const pageIdOf = (v: string): string | null => {
      const t = v.trim();
      if (/^\d+$/.test(t)) return t;
      const m = t.match(/\/pages\/(\d+)/);
      return m ? m[1] : null;
    };
    // 폴더 URL(.../folder/123) 또는 folder:123 → 폴더 단위 연결
    const folderIdOf = (v: string): string | null => {
      const m = v.trim().match(/\/folder\/(\d+)|^folder:(\d+)$/);
      return m ? m[1] ?? m[2] : null;
    };
    const guideBindings = [];
    for (const b of form.guideBindings) {
      const appliesTo = lines(b.appliesTo);
      const sources = [];
      for (const s of b.sources) {
        if (!s.value.trim()) continue;
        if (s.kind === 'confluence') {
          const folderId = folderIdOf(s.value);
          if (folderId) {
            sources.push({ confluenceFolderId: folderId });
            continue;
          }
          const id = pageIdOf(s.value);
          if (!id) {
            setError(`가이드 '${b.label || '(이름 없음)'}'의 Confluence 입력을 인식할 수 없습니다 - 페이지 또는 폴더 URL, 숫자 ID를 넣어주세요: "${s.value.slice(0, 50)}"`);
            return;
          }
          sources.push({ confluencePageId: id, ...(s.includeChildren ? { includeChildren: true } : {}) });
        } else {
          sources.push({ file: s.value.trim() });
        }
      }
      if (!b.label.trim() && appliesTo.length === 0 && sources.length === 0) continue; // 빈 카드 무시
      if (appliesTo.length === 0 || sources.length === 0) {
        setError(`가이드 '${b.label || '(이름 없음)'}'에 적용 경로 패턴과 가이드 문서가 각각 1개 이상 필요합니다.`);
        return;
      }
      guideBindings.push({ label: b.label.trim() || '가이드', appliesTo, sources, scope: b.scope });
    }
    try {
      await api.patch(`/api/site-profiles/${profile.id}`, {
        name: form.name,
        baseUrl: form.baseUrl,
        startUrls: lines(form.startUrls),
        scopeRules: { include: lines(form.include), exclude: lines(form.exclude) },
        legacyDomains: lines(form.legacyDomains),
        paramRules: { ...profile.paramRules, extraNoiseParams: lines(form.extraNoiseParams) },
        dataIssueSignatures: form.signatures.filter((s) => s.text || s.selector),
        safetyCaps: {
          ...profile.safetyCaps,
          maxDepth: Number(form.maxDepth),
          maxPagesTotal: Number(form.maxPagesTotal),
          maxInstancesPerTemplate: Number(form.maxInstancesPerTemplate),
          requestDelayMs: Number(form.requestDelayMs),
          concurrency: Number(form.concurrency),
          maxClicksPerPage: Number(form.maxClicksPerPage),
          explorePagesPerTemplate: Number(form.explorePagesPerTemplate),
        },
        ignoreRobots: form.ignoreRobots,
        skipUnchanged: form.skipUnchanged,
        guideBindings,
      });
      setMessage('저장되었습니다.');
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  return (
    <div className="card">
      <h3>프로필 상세 - {profile.name}</h3>
      <div className="profile-grid">
        <div>
          <div className="section-label">기본 정보</div>
          <div className="field">
            <label>
              이름
              <InfoTip text="이 사이트 설정을 구분하는 표시용 이름입니다. 예: Kia Italy" />
            </label>
            <input className="input" value={form.name} onChange={(e) => set('name', e.target.value)} />
          </div>
          <div className="field">
            <label>
              기준 주소
              <InfoTip text="검사 대상 사이트의 기준 주소입니다. 이 주소와 같은 도메인 안에서만 페이지를 탐색합니다." />
            </label>
            <input className="input mono" value={form.baseUrl} onChange={(e) => set('baseUrl', e.target.value)} />
          </div>

          <div className="section-label">탐색 범위</div>
          <div className="field">
            <label>
              탐색 URL (한 줄에 하나)
              <InfoTip text="페이지 탐색을 시작할 주소 목록입니다. 각 주소에서 링크를 따라가며 페이지를 수집하고, 비워두면 기준 주소에서 시작합니다." />
            </label>
            <textarea
              className="input mono"
              style={{ minHeight: 117 }}
              value={form.startUrls}
              onChange={(e) => set('startUrls', e.target.value)}
              placeholder={'https://www.kia.com/it/it\nhttps://www.kia.com/it/it/commerce/online-sales/configurator/model-list'}
            />
            <div className="hint">검사 실행은 이 목록의 주소들에서 탐색을 시작합니다.</div>
          </div>
          {/* 포함·제외는 짝을 이루는 설정이라 나란히 배치 (패턴은 짧아 반폭이면 충분) */}
          <div className="cap-grid">
            <div className="field">
              <label>
                포함 경로 패턴
                <InfoTip text="이 패턴에 맞는 경로만 탐색·검사합니다. 한 줄에 하나씩 적고 *는 아무 문자나 대신하며, 비워두면 도메인 전체를 허용합니다. 예: /it/it*" />
              </label>
              <textarea className="input mono" value={form.include} onChange={(e) => set('include', e.target.value)} placeholder="/it/it*" />
            </div>
            <div className="field">
              <label>
                제외 경로 패턴
                <InfoTip text="포함 패턴에 맞더라도 여기에 걸리는 경로는 검사하지 않습니다. 예: /it/it/private*" />
              </label>
              <textarea className="input mono" value={form.exclude} onChange={(e) => set('exclude', e.target.value)} placeholder="/it/it/private*" />
            </div>
          </div>
          <div className="field">
            <label>
              레거시 도메인
              <InfoTip text="옛 시스템(레거시) 도메인 목록입니다. 이 도메인의 페이지 안으로는 들어가지 않고, 링크가 살아있는지(도달성)만 확인합니다." />
            </label>
            <textarea className="input mono" style={{ minHeight: 117 }} value={form.legacyDomains} onChange={(e) => set('legacyDomains', e.target.value)} placeholder="legacy.kia.com" />
          </div>
          <div className="section-label">
            프로덕트 가이드 검사
            <InfoTip text="Confluence 프로덕트 가이드를 기준으로 AI가 화면을 판정하는 검사입니다. 아래에 연결한 페이지 유형에서만 실행되고, 비워두면 프로덕트 가이드 검사를 하지 않습니다. 가이드 문서를 수정하면 다음 검사 실행부터 자동 반영됩니다." />
          </div>
          {form.guideBindings.map((b, i) => {
            const setB = (patch: Partial<typeof b>) =>
              set('guideBindings', form.guideBindings.map((x, j) => (j === i ? { ...x, ...patch } : x)));
            return (
              <div key={i} className="card" style={{ padding: 10, marginBottom: 8 }}>
                <div className="row" style={{ marginBottom: 6 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="가이드 이름 (예: Home 영역 가이드)"
                    value={b.label}
                    onChange={(e) => setB({ label: e.target.value })}
                  />
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => set('guideBindings', form.guideBindings.filter((_, j) => j !== i))}
                    aria-label="가이드 바인딩 삭제"
                  >
                    ✕
                  </button>
                </div>
                <div className="field">
                  <label>
                    적용할 페이지 유형 (경로 패턴)
                    <InfoTip text="이 패턴에 맞는 유형의 페이지에서만 프로덕트 가이드 검사를 합니다. 승인 화면에 보이는 유형의 경로 패턴을 한 줄에 하나씩 적으세요. *는 경로 한 칸을 대신합니다. 예: /it/it (홈)" />
                  </label>
                  <textarea
                    className="input mono"
                    style={{ minHeight: 48 }}
                    value={b.appliesTo}
                    onChange={(e) => setB({ appliesTo: e.target.value })}
                    placeholder={'/it/it'}
                  />
                </div>
                <div className="field">
                  <label>
                    검사 방식
                    <InfoTip text="이 가이드 문서가 화면의 어느 부분에 관한 것인지에 맞춰 고릅니다. '화면 그대로 검사'는 이 유형의 페이지 본문을 검사합니다(본문 안의 탭, 슬라이드, 팝업은 눌러서 확인). '펼쳐서 검사'는 헤더 또는 푸터의 메뉴를 하나씩 펼쳐 검사하며, 모든 페이지에 공통이라 실행당 1회만 수행합니다. 한 페이지에서 본문, 헤더, 푸터를 모두 검사하려면 가이드 연결을 각각 따로 만듭니다." />
                  </label>
                  <select
                    className="input"
                    style={{ width: 330 }}
                    value={b.scope}
                    onChange={(e) => setB({ scope: e.target.value as 'page' | 'interactive' })}
                    aria-label="가이드 검사 방식"
                  >
                    <option value="page">화면 그대로 검사 (페이지 본문)</option>
                    <option value="interactive">펼쳐서 검사 (헤더·푸터 등 호버·클릭 영역)</option>
                  </select>
                  <div className="hint">
                    {b.scope === 'interactive'
                      ? '헤더 또는 푸터만 검사합니다 (본문 제외, 실행당 1회). 어느 쪽인지는 가이드 이름으로 구분하므로 이름에 Header 또는 Footer를 넣어 주세요.'
                      : '이 유형의 페이지 본문을 검사합니다. 헤더와 푸터는 포함되지 않습니다.'}
                  </div>
                </div>
                <label style={{ fontSize: 12, color: 'var(--text-dim, #6b7280)' }}>가이드 문서</label>
                {b.sources.map((s, k) => (
                  <div className="row" key={k} style={{ marginTop: 4 }}>
                    <select
                      className="input"
                      style={{ width: 150 }}
                      value={s.kind}
                      onChange={(e) =>
                        setB({ sources: b.sources.map((x, m) => (m === k ? { ...x, kind: e.target.value as 'confluence' | 'file' } : x)) })
                      }
                      aria-label="가이드 소스 종류"
                    >
                      <option value="confluence">Confluence</option>
                      <option value="file">로컬 파일</option>
                    </select>
                    <input
                      className="input mono"
                      style={{ flex: 1 }}
                      placeholder={s.kind === 'confluence' ? '페이지 또는 폴더 URL 붙여넣기 (페이지는 숫자 ID도 가능)' : 'storage/guides/ 안의 파일명 (예: guide-home.md)'}
                      value={s.value}
                      onChange={(e) =>
                        setB({ sources: b.sources.map((x, m) => (m === k ? { ...x, value: e.target.value } : x)) })
                      }
                    />
                    {s.kind === 'confluence' && /\/folder\/\d+|^folder:\d+$/.test(s.value.trim()) && (
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, whiteSpace: 'nowrap' }}>
                        폴더 안 문서 전체
                        <InfoTip text="Confluence 폴더를 연결했습니다. 폴더 안의 페이지를 모두 가이드로 불러오며, 폴더에 문서가 추가되면 다음 검사부터 자동 반영됩니다." />
                      </span>
                    )}
                    {s.kind === 'confluence' && !/\/folder\/\d+|^folder:\d+$/.test(s.value.trim()) && (
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, whiteSpace: 'nowrap' }}>
                        <input
                          type="checkbox"
                          checked={!!s.includeChildren}
                          onChange={(e) =>
                            setB({ sources: b.sources.map((x, m) => (m === k ? { ...x, includeChildren: e.target.checked } : x)) })
                          }
                        />
                        하위 포함
                        <InfoTip text="체크하면 이 페이지의 바로 아래 하위 페이지들도 가이드로 함께 불러옵니다 (1단계). 가이드에 하위 문서가 추가되면 다음 검사부터 자동 반영됩니다." />
                      </label>
                    )}
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => setB({ sources: b.sources.filter((_, m) => m !== k) })}
                      aria-label="가이드 문서 삭제"
                    >
                      ✕
                    </button>
                  </div>
                ))}
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ marginTop: 4 }}
                  onClick={() => setB({ sources: [...b.sources, { kind: 'confluence' as const, value: '', includeChildren: false }] })}
                >
                  + 가이드 문서 추가
                </button>
              </div>
            );
          })}
          <button
            className="btn btn-ghost btn-sm"
            onClick={() =>
              set('guideBindings', [
                ...form.guideBindings,
                { label: '', scope: 'page' as const, appliesTo: '', sources: [{ kind: 'confluence' as const, value: '', includeChildren: false }] },
              ])
            }
          >
            + 프로덕트 가이드 연결 추가
          </button>
        </div>

        <div>
          <div className="section-label">
            안전장치 (부하 제한)
            <InfoTip text="검사가 대상 사이트에 부담을 주지 않도록 탐색량과 속도를 제한하는 안전장치입니다." />
          </div>
          <div className="cap-grid">
            {(
              [
                ['maxDepth', '최대 탐색 깊이', '시작 URL에서 링크를 몇 단계까지 따라갈지 정합니다. 숫자가 클수록 더 깊이, 더 많이 탐색합니다.'],
                ['maxPagesTotal', '최대 페이지 수', '한 번의 탐색에서 수집할 전체 페이지 수의 상한입니다. 이 수에 도달하면 탐색을 멈춥니다.'],
                ['maxInstancesPerTemplate', '유형당 최대 저장 페이지', '같은 유형의 페이지를 최대 몇 개까지 저장할지 정합니다. 파라미터 조합으로 페이지가 폭증하는 것을 막습니다.'],
                ['requestDelayMs', '요청 간 지연 (ms)', '페이지 요청 사이에 쉬는 시간(밀리초)입니다. 값을 키우면 대상 사이트 부하가 줄어드는 대신 검사가 느려집니다.'],
                ['concurrency', '동시 브라우저 수', '동시에 여는 브라우저 컨텍스트 수입니다. 높이면 검사가 빨라지지만 사이트와 내 PC의 부하가 커집니다.'],
                ['maxClicksPerPage', '페이지당 최대 클릭 수', '링크 없이 버튼 클릭으로만 이동하는 페이지를 찾기 위해, 탐색 중 페이지마다 눌러보는 요소 수의 상한입니다. 0이면 클릭 탐색을 끄며, 제출·결제류 버튼은 절대 클릭하지 않습니다.'],
                ['explorePagesPerTemplate', '유형당 클릭 탐색 페이지', '같은 유형의 페이지 중 클릭 탐색을 수행할 곳의 수입니다. 보통 2곳이면 충분하지만, 페이지마다 버튼 목적지가 다른 유형이 많다면 값을 키워 수집 범위를 넓힐 수 있습니다. 클릭 탐색은 페이지당 1~2분이 걸립니다.'],
              ] as const
            ).map(([key, label, tip]) => (
              <div className="field" key={key}>
                <label>
                  {label}
                  <InfoTip text={tip} />
                </label>
                <input
                  type="number"
                  className="input mono"
                  value={form[key]}
                  onChange={(e) => set(key, e.target.value as never)}
                />
              </div>
            ))}
          </div>
          <div className="field">
            <label className="row">
              <input type="checkbox" checked={form.skipUnchanged} onChange={(e) => set('skipUnchanged', e.target.checked)} />
              변경 없는 페이지는 L2 이상 검사 생략
              <InfoTip text="페이지 내용이 지난 실행과 같으면 구조·콘텐츠·동선 검사(L2~L4)를 건너뛰어 시간을 아낍니다. 도달성·렌더링 검사(L0~L1)는 항상 수행합니다." />
            </label>
          </div>
          <div className="field">
            <label className="row">
              <input type="checkbox" checked={form.ignoreRobots} onChange={(e) => set('ignoreRobots', e.target.checked)} />
              robots.txt 무시 (자사 사이트 검사용)
              <InfoTip text="사이트의 크롤링 차단 규칙(robots.txt)을 무시하고 탐색합니다. 검사 권한이 있는 자사 사이트에만 사용하세요." />
            </label>
          </div>

          <div className="section-label" style={{ marginTop: 16 }}>
            데이터 부족 시그니처
            <InfoTip text={"이 문구나 셀렉터가 페이지에서 발견되면 '결함 발견'이 아니라 '데이터 부족'으로 분류합니다. 예: '판매 중인 모델이 없습니다'"} />
          </div>
          <div className="hint" style={{ marginBottom: 8 }}>
            아래 문구/셀렉터가 페이지에서 발견되면 '결함 발견'이 아닌 '데이터 부족'으로 분류합니다.
          </div>
          {form.signatures.map((sig, i) => (
            <div className="row" key={i} style={{ marginBottom: 6 }}>
              <input
                className="input"
                style={{ flex: 2 }}
                placeholder="검출 문구 (예: 판매 중인 모델이 없습니다)"
                value={sig.text ?? ''}
                onChange={(e) =>
                  set('signatures', form.signatures.map((s, j) => (j === i ? { ...s, text: e.target.value } : s)))
                }
              />
              <input
                className="input mono"
                style={{ flex: 1 }}
                placeholder="또는 셀렉터"
                value={sig.selector ?? ''}
                onChange={(e) =>
                  set('signatures', form.signatures.map((s, j) => (j === i ? { ...s, selector: e.target.value } : s)))
                }
              />
              <button className="btn btn-ghost btn-sm" onClick={() => set('signatures', form.signatures.filter((_, j) => j !== i))} aria-label="시그니처 삭제">
                ✕
              </button>
            </div>
          ))}
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => set('signatures', [...form.signatures, { id: `sig-${Date.now()}`, text: '' }])}
          >
            + 시그니처 추가
          </button>

          <div className="section-label">URL 정규화</div>
          <div className="field">
            <label>
              무시할 URL 파라미터
              <InfoTip text="URL에서 지워도 페이지 내용이 달라지지 않는 파라미터(광고 추적용 등)입니다. 여기 등록하면 값이 달라도 같은 페이지로 취급합니다." />
            </label>
            <textarea className="input mono" value={form.extraNoiseParams} onChange={(e) => set('extraNoiseParams', e.target.value)} placeholder="sessionId" />
            <div className="hint">utm_*, gclid, fbclid, mc_*, _ga 는 기본 제거됩니다.</div>
          </div>
        </div>
      </div>

      {error && <div className="error-box">{error}</div>}
      {message && <p style={{ color: 'var(--pass)', fontWeight: 600, margin: '8px 0' }}>{message}</p>}
      <div className="spread" style={{ marginTop: 10 }}>
        <button className="btn btn-primary" onClick={save}>
          프로필 저장
        </button>
        <button
          className="btn btn-danger"
          onClick={async () => {
            const ok = window.confirm(
              `'${profile.name}' 프로필을 삭제할까요?\n\n이 프로필의 페이지 유형·검사 기록·결과가 모두 함께 삭제되며 되돌릴 수 없습니다.`,
            );
            if (!ok) return;
            setError('');
            try {
              await api.delete(`/api/site-profiles/${profile.id}`);
              onDeleted();
            } catch (err) {
              setError((err as Error).message);
            }
          }}
        >
          프로필 삭제
        </button>
      </div>
    </div>
  );
}

/* ================= 템플릿 검사 정의 편집 ================= */

function TemplateEditor({ siteProfileId }: { siteProfileId: string }) {
  const [templates, setTemplates] = useState<(PageTemplate & { instanceCount: number })[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const load = useCallback(() => {
    api.get<(PageTemplate & { instanceCount: number })[]>(`/api/templates?siteProfileId=${siteProfileId}`).then(setTemplates);
  }, [siteProfileId]);
  useEffect(load, [load]);

  if (templates.length === 0) return null;

  return (
    <div className="card">
      <h3>페이지 유형 · 검사 시나리오</h3>
      <p className="muted" style={{ marginBottom: 12 }}>
        페이지 유형별로 이 유형에서만 추가 확인할 기준을 정의합니다.
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>명칭</th>
            <th>URL 패턴</th>
            <th>페이지 수</th>
            <th>정의된 검사</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {templates.map((t) => {
            const counts = [
              t.checkScenarios.L2?.length && `L2×${t.checkScenarios.L2.length}`,
              t.checkScenarios.L3?.length && `L3×${t.checkScenarios.L3.length}`,
              t.checkScenarios.L4?.length && `L4×${t.checkScenarios.L4.length}`,
            ].filter(Boolean);
            return (
              <tr key={t.id}>
                <td>{t.semanticName}</td>
                <td className="mono">{t.pathPattern}</td>
                <td className="mono">{t.instanceCount}</td>
                <td>{counts.length ? counts.join(' ') : <span className="muted">기본 검사만</span>}</td>
                <td>
                  <button className="btn btn-ghost btn-sm" onClick={() => setEditing(editing === t.id ? null : t.id)}>
                    검사 정의 편집
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {editing && (
        <ScenarioBuilder
          key={editing}
          template={templates.find((t) => t.id === editing)!}
          onCancel={() => setEditing(null)}
          onSave={async (scenarios) => {
            await api.patch(`/api/templates/${editing}`, { checkScenarios: scenarios });
            setEditing(null);
            load();
          }}
        />
      )}
    </div>
  );
}

/* ---------- 검사 시나리오 폼 빌더 ----------
   JSON은 저장 형식으로만 쓰고, 사용자는 구조화된 폼으로 편집한다.
   고급 사용자를 위해 JSON 직접 편집 모드도 토글로 제공. */

const L3_RULES: [string, string][] = [
  ['notEmpty', '내용이 비어있지 않아야 함'],
  ['currency:EUR', '가격 형식: 유로 (€ 25.900)'],
  ['currency:USD', '가격 형식: 달러 ($25,900)'],
  ['currency:KRW', '가격 형식: 원화 (2,590만원·₩)'],
  ['currency:GBP', '가격 형식: 파운드 (£25,900)'],
];

const L4_ACTIONS: { value: L4Action; label: string; needs: 'selector' | 'pattern' | 'selector+text' }[] = [
  { value: 'click', label: '클릭', needs: 'selector' },
  { value: 'hover', label: '마우스 올리기', needs: 'selector' },
  { value: 'waitForUrl', label: 'URL 이동 대기', needs: 'pattern' },
  { value: 'waitForSelector', label: '요소가 나타날 때까지 대기', needs: 'selector' },
  { value: 'assertVisible', label: '요소가 보이는지 확인', needs: 'selector' },
  { value: 'assertText', label: '요소의 문구 확인', needs: 'selector+text' },
  { value: 'scrollIntoView', label: '요소로 스크롤', needs: 'selector' },
];

/** 대상 지정 방식: 화면에 보이는 텍스트(비개발자용, 기본) 또는 CSS 셀렉터(고급) */
type TargetMode = 'text' | 'selector';
interface L4StepRow { action: L4Action; mode: TargetMode; target: string; pattern: string; text: string }
interface L4Row { scenario: string; steps: L4StepRow[] }

const modeOf = (t: { selector?: string; targetText?: string }): TargetMode => (t.selector ? 'selector' : 'text');
const targetOf = (t: { selector?: string; targetText?: string }): string => t.selector ?? t.targetText ?? '';
/** mode+target → 저장용 {selector} 또는 {targetText} */
const asTarget = (mode: TargetMode, target: string) =>
  mode === 'selector' ? { selector: target.trim() } : { targetText: target.trim() };

function TargetModeSelect({ value, onChange }: { value: TargetMode; onChange: (m: TargetMode) => void }) {
  return (
    <select
      className="input"
      style={{ width: 118, flexShrink: 0 }}
      value={value}
      onChange={(e) => onChange(e.target.value as TargetMode)}
      aria-label="대상 지정 방식"
      title="화면 텍스트: 화면에 보이는 문구로 요소를 찾습니다 (쉬움) · 셀렉터: CSS 셀렉터로 정확히 지정합니다 (고급)"
    >
      <option value="text">화면 텍스트</option>
      <option value="selector">셀렉터</option>
    </select>
  );
}

const TARGET_PLACEHOLDER: Record<TargetMode, string> = {
  text: '화면에 보이는 문구 (예: 요약 보기)',
  selector: 'CSS 셀렉터 (예: .price-summary)',
};

function ScenarioBuilder({
  template,
  onSave,
  onCancel,
}: {
  template: PageTemplate;
  onSave: (scenarios: CheckScenarios) => Promise<void>;
  onCancel: () => void;
}) {
  const init = template.checkScenarios;
  const [l2, setL2] = useState(
    (init.L2 ?? []).map((c) => ({ checkId: c.checkId, mode: modeOf(c), target: targetOf(c), required: c.required ?? true })),
  );
  const [l3, setL3] = useState(
    (init.L3 ?? []).map((c) => ({ checkId: c.checkId, mode: modeOf(c), target: targetOf(c), rule: c.rule ?? 'notEmpty' })),
  );
  const [l4, setL4] = useState<L4Row[]>(
    (init.L4 ?? []).map((s) => ({
      scenario: s.scenario,
      steps: s.steps.map((st) => ({
        action: st.action,
        mode: modeOf(st),
        target: targetOf(st),
        pattern: st.pattern ?? '',
        text: st.text ?? '',
      })),
    })),
  );
  const [error, setError] = useState('');
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonDraft, setJsonDraft] = useState('');
  const [aiRequest, setAiRequest] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiNote, setAiNote] = useState('');

  /** AI 초안(CheckScenarios)을 폼 상태로 반영 */
  const applyDraft = (s: CheckScenarios) => {
    setL2((s.L2 ?? []).map((c) => ({ checkId: c.checkId, mode: modeOf(c), target: targetOf(c), required: c.required ?? true })));
    setL3((s.L3 ?? []).map((c) => ({ checkId: c.checkId, mode: modeOf(c), target: targetOf(c), rule: c.rule ?? 'notEmpty' })));
    setL4(
      (s.L4 ?? []).map((sc) => ({
        scenario: sc.scenario,
        steps: sc.steps.map((st) => ({
          action: st.action,
          mode: modeOf(st),
          target: targetOf(st),
          pattern: st.pattern ?? '',
          text: st.text ?? '',
        })),
      })),
    );
  };

  const generateDraft = async () => {
    if (!aiRequest.trim()) return;
    const hasContent = l2.length + l3.length + l4.length > 0;
    if (hasContent && !window.confirm('현재 폼에 작성된 내용을 AI 초안으로 교체할까요?')) return;
    setAiLoading(true);
    setError('');
    setAiNote('');
    try {
      const result = await api.post<{ scenarios: CheckScenarios; contextUrl: string | null }>(
        `/api/templates/${template.id}/suggest-scenarios`,
        { request: aiRequest },
      );
      applyDraft(result.scenarios);
      setAiNote(
        result.contextUrl
          ? `초안이 채워졌습니다 - 실제 페이지(${result.contextUrl})의 화면 문구를 참고해 생성했습니다. 검토 후 저장하세요.`
          : '초안이 채워졌습니다 (페이지 관찰 없이 요청 문장 기반). 화면 문구와 일치하는지 확인 후 저장하세요.',
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAiLoading(false);
    }
  };

  /** 폼 상태 → 저장용 CheckScenarios (빈 행은 버림) */
  const buildScenarios = (): CheckScenarios => {
    const out: CheckScenarios = {};
    const l2Rows = l2.filter((r) => r.target.trim());
    if (l2Rows.length) {
      out.L2 = l2Rows.map((r, i) => ({
        checkId: r.checkId.trim() || `component.${i + 1}`,
        ...asTarget(r.mode, r.target),
        required: r.required,
      }));
    }
    const l3Rows = l3.filter((r) => r.target.trim());
    if (l3Rows.length) {
      out.L3 = l3Rows.map((r, i) => ({
        checkId: r.checkId.trim() || `content.${i + 1}`,
        ...asTarget(r.mode, r.target),
        rule: r.rule,
      }));
    }
    const l4Rows = l4
      .map((s) => ({
        scenario: s.scenario.trim() || '동선 검사',
        steps: s.steps
          .filter((st) => {
            const needs = L4_ACTIONS.find((a) => a.value === st.action)?.needs;
            if (needs === 'pattern') return st.pattern.trim();
            if (needs === 'selector+text') return st.target.trim() && st.text.trim();
            return st.target.trim();
          })
          .map((st) => {
            const needs = L4_ACTIONS.find((a) => a.value === st.action)?.needs;
            return {
              action: st.action,
              ...(needs !== 'pattern' && st.target.trim() ? asTarget(st.mode, st.target) : {}),
              ...(st.pattern.trim() ? { pattern: st.pattern.trim() } : {}),
              ...(st.text.trim() ? { text: st.text.trim() } : {}),
            };
          }),
      }))
      .filter((s) => s.steps.length > 0);
    if (l4Rows.length) out.L4 = l4Rows;
    return out;
  };

  const save = async () => {
    setError('');
    try {
      const scenarios = jsonMode ? (JSON.parse(jsonDraft) as CheckScenarios) : buildScenarios();
      await onSave(scenarios);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const rowStyle = { marginBottom: 6 } as const;
  const targetInput = (step: L4StepRow, update: (patch: Partial<L4StepRow>) => void) => {
    const needs = L4_ACTIONS.find((a) => a.value === step.action)?.needs ?? 'selector';
    if (needs === 'pattern') {
      return (
        <input
          className="input mono"
          style={{ flex: 2 }}
          placeholder="URL 패턴 (예: **/summary*)"
          value={step.pattern}
          onChange={(e) => update({ pattern: e.target.value })}
        />
      );
    }
    return (
      <>
        <TargetModeSelect value={step.mode} onChange={(mode) => update({ mode })} />
        <input
          className={step.mode === 'selector' ? 'input mono' : 'input'}
          style={{ flex: 2 }}
          placeholder={step.mode === 'text' ? '버튼·요소에 보이는 문구 (예: 요약 보기)' : 'CSS 셀렉터 (예: button.view-summary)'}
          value={step.target}
          onChange={(e) => update({ target: e.target.value })}
        />
        {needs === 'selector+text' && (
          <input
            className="input"
            style={{ flex: 1 }}
            placeholder="기대 문구"
            value={step.text}
            onChange={(e) => update({ text: e.target.value })}
          />
        )}
      </>
    );
  };

  return (
    <div style={{ marginTop: 14, border: '1px solid var(--line)', borderRadius: 8, padding: 16 }}>
      <div className="spread" style={{ marginBottom: 10 }}>
        <strong>{template.semanticName} - 검사 정의</strong>
        <button className="btn btn-ghost btn-sm" onClick={() => {
          if (!jsonMode) setJsonDraft(JSON.stringify(buildScenarios(), null, 2));
          setJsonMode(!jsonMode);
          setError('');
        }}>
          {jsonMode ? '폼으로 편집' : 'JSON으로 직접 편집 (고급)'}
        </button>
      </div>

      {jsonMode ? (
        <textarea className="input mono" style={{ minHeight: 220 }} value={jsonDraft} onChange={(e) => setJsonDraft(e.target.value)} />
      ) : (
        <>
          <div style={{ background: 'var(--accent-soft)', border: '1px solid var(--line)', borderRadius: 8, padding: '10px 12px', marginBottom: 14 }}>
            <div className="section-label" style={{ marginBottom: 6 }}>
              AI로 초안 만들기
              <InfoTip text="원하는 검사를 한국어 문장으로 쓰면, 이 유형의 실제 페이지 화면 문구를 참고해 아래 폼을 채워줍니다. 저장 전 반드시 내용을 검토하세요." />
            </div>
            <div className="row">
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="예: '요약 보기' 버튼이 꼭 있어야 하고, 가격은 유로 형식이어야 하고, 버튼을 누르면 summary 페이지로 이동해야 해"
                value={aiRequest}
                onChange={(e) => setAiRequest(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') generateDraft(); }}
                disabled={aiLoading}
              />
              <button className="btn btn-primary btn-sm" onClick={generateDraft} disabled={aiLoading || !aiRequest.trim()}>
                {aiLoading ? '생성 중…' : 'AI로 초안 만들기'}
              </button>
            </div>
            {aiLoading && (
              <div className="ai-loading">
                <span className="spinner" aria-hidden="true" />
                실제 페이지를 열어 화면 문구를 수집하고 초안을 만들고 있습니다… (최대 1분 정도 걸릴 수 있어요)
              </div>
            )}
            {aiNote && <div className="hint" style={{ marginTop: 6 }}>{aiNote}</div>}
          </div>

          <div className="section-label">
            필수 컴포넌트 (L2 · CORE 이상)
            <InfoTip text="이 유형의 페이지에 반드시 있어야 하는 화면 요소입니다. 화면 문구 또는 CSS 셀렉터로 지정하며, 요소가 없으면 '필수'는 결함 발견으로, 그 외에는 확인 필요로 판정됩니다." />
          </div>
          {l2.map((row, i) => (
            <div className="row" key={i} style={rowStyle}>
              <input className="input" style={{ flex: 1 }} placeholder="검사 이름 (선택)" value={row.checkId}
                onChange={(e) => setL2(l2.map((r, j) => (j === i ? { ...r, checkId: e.target.value } : r)))} />
              <TargetModeSelect value={row.mode} onChange={(mode) => setL2(l2.map((r, j) => (j === i ? { ...r, mode } : r)))} />
              <input className={row.mode === 'selector' ? 'input mono' : 'input'} style={{ flex: 2 }}
                placeholder={TARGET_PLACEHOLDER[row.mode]} value={row.target}
                onChange={(e) => setL2(l2.map((r, j) => (j === i ? { ...r, target: e.target.value } : r)))} />
              <label className="row" style={{ gap: 4, fontSize: 13, flexShrink: 0 }}>
                <input type="checkbox" checked={row.required}
                  onChange={(e) => setL2(l2.map((r, j) => (j === i ? { ...r, required: e.target.checked } : r)))} />
                필수
              </label>
              <button className="btn btn-ghost btn-sm" aria-label="행 삭제" onClick={() => setL2(l2.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          <button className="btn btn-ghost btn-sm" style={{ marginBottom: 14 }}
            onClick={() => setL2([...l2, { checkId: '', mode: 'text' as TargetMode, target: '', required: true }])}>+ 필수 컴포넌트 추가</button>

          <div className="section-label">
            콘텐츠 규칙 (L3 · EXTENDED 이상)
            <InfoTip text="화면 요소의 '내용'을 검사합니다 - 가격이 정해진 통화 형식인지, 내용이 비어 있지 않은지. 대상은 화면 문구 또는 셀렉터로 지정합니다." />
          </div>
          {l3.map((row, i) => (
            <div className="row" key={i} style={rowStyle}>
              <input className="input" style={{ flex: 1 }} placeholder="검사 이름 (선택)" value={row.checkId}
                onChange={(e) => setL3(l3.map((r, j) => (j === i ? { ...r, checkId: e.target.value } : r)))} />
              <TargetModeSelect value={row.mode} onChange={(mode) => setL3(l3.map((r, j) => (j === i ? { ...r, mode } : r)))} />
              <input className={row.mode === 'selector' ? 'input mono' : 'input'} style={{ flex: 2 }}
                placeholder={row.mode === 'text' ? '대상 영역에 보이는 문구 (예: 총 가격)' : 'CSS 셀렉터 (예: .price-value)'} value={row.target}
                onChange={(e) => setL3(l3.map((r, j) => (j === i ? { ...r, target: e.target.value } : r)))} />
              <select className="input" style={{ width: 210 }} value={row.rule}
                onChange={(e) => setL3(l3.map((r, j) => (j === i ? { ...r, rule: e.target.value } : r)))}>
                {L3_RULES.map(([v, label]) => (
                  <option key={v} value={v}>{label}</option>
                ))}
              </select>
              <button className="btn btn-ghost btn-sm" aria-label="행 삭제" onClick={() => setL3(l3.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          <button className="btn btn-ghost btn-sm" style={{ marginBottom: 14 }}
            onClick={() => setL3([...l3, { checkId: '', mode: 'text' as TargetMode, target: '', rule: 'notEmpty' }])}>+ 콘텐츠 규칙 추가</button>

          <div className="section-label">
            동선 시나리오 (L4 · FULL에서만)
            <InfoTip text="버튼 클릭, 이동 대기, 도착 확인 같은 스텝을 나열해 사용자 동선을 재현합니다. 스텝이 하나라도 실패하면 어느 스텝에서 막혔는지와 함께 결함으로 기록됩니다." />
          </div>
          {l4.map((sc, si) => (
            <div key={si} style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '10px 12px', marginBottom: 8 }}>
              <div className="row" style={{ marginBottom: 8 }}>
                <input className="input" style={{ flex: 1 }} placeholder="시나리오 이름 (예: 요약 페이지 이동)" value={sc.scenario}
                  onChange={(e) => setL4(l4.map((s, j) => (j === si ? { ...s, scenario: e.target.value } : s)))} />
                <button className="btn btn-ghost btn-sm" onClick={() => setL4(l4.filter((_, j) => j !== si))}>시나리오 삭제</button>
              </div>
              {sc.steps.map((step, ti) => {
                const updateStep = (patch: Partial<L4StepRow>) =>
                  setL4(l4.map((s, j) => (j === si ? { ...s, steps: s.steps.map((t, k) => (k === ti ? { ...t, ...patch } : t)) } : s)));
                const moveStep = (dir: -1 | 1) =>
                  setL4(l4.map((s, j) => {
                    if (j !== si) return s;
                    const steps = [...s.steps];
                    const to = ti + dir;
                    if (to < 0 || to >= steps.length) return s;
                    [steps[ti], steps[to]] = [steps[to], steps[ti]];
                    return { ...s, steps };
                  }));
                return (
                  <div className="row" key={ti} style={rowStyle}>
                    <span className="mono muted" style={{ width: 18, flexShrink: 0, textAlign: 'right' }}>{ti + 1}</span>
                    <select className="input" style={{ width: 190, flexShrink: 0 }} value={step.action}
                      onChange={(e) => updateStep({ action: e.target.value as L4Action })}>
                      {L4_ACTIONS.map((a) => (
                        <option key={a.value} value={a.value}>{a.label}</option>
                      ))}
                    </select>
                    {targetInput(step, updateStep)}
                    <button className="btn btn-ghost btn-sm" aria-label="위로" disabled={ti === 0} onClick={() => moveStep(-1)}>↑</button>
                    <button className="btn btn-ghost btn-sm" aria-label="아래로" disabled={ti === sc.steps.length - 1} onClick={() => moveStep(1)}>↓</button>
                    <button className="btn btn-ghost btn-sm" aria-label="스텝 삭제"
                      onClick={() => setL4(l4.map((s, j) => (j === si ? { ...s, steps: s.steps.filter((_, k) => k !== ti) } : s)))}>✕</button>
                  </div>
                );
              })}
              <button className="btn btn-ghost btn-sm"
                onClick={() => setL4(l4.map((s, j) => (j === si ? { ...s, steps: [...s.steps, { action: 'click' as L4Action, mode: 'text' as TargetMode, target: '', pattern: '', text: '' }] } : s)))}>
                + 스텝 추가
              </button>
            </div>
          ))}
          <button className="btn btn-ghost btn-sm"
            onClick={() => setL4([...l4, { scenario: '', steps: [{ action: 'click' as L4Action, mode: 'text' as TargetMode, target: '', pattern: '', text: '' }] }])}>
            + 동선 시나리오 추가
          </button>
        </>
      )}

      {error && <div className="error-box">{error}</div>}
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn btn-primary btn-sm" onClick={save}>저장</button>
        <button className="btn btn-ghost btn-sm" onClick={onCancel}>취소</button>
        <span className="muted" style={{ fontSize: 12 }}>내용이 비어 있는 행은 저장 시 자동으로 제외됩니다.</span>
      </div>
    </div>
  );
}

/* ================= 스케줄 ================= */

function ScheduleEditor({ profiles }: { profiles: SiteProfile[] }) {
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [form, setForm] = useState({ siteProfileId: '', cron: '0 9 * * 1', scopeLevel: 'CORE' });
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api.get<Schedule[]>('/api/schedules').then(setSchedules);
  }, []);
  useEffect(load, [load]);

  useEffect(() => {
    if (!form.siteProfileId && profiles.length) {
      setForm((f) => ({ ...f, siteProfileId: profiles[0].id }));
    }
  }, [profiles, form.siteProfileId]);

  async function create() {
    setError('');
    try {
      await api.post('/api/schedules', {
        siteProfileId: form.siteProfileId,
        cron: form.cron,
        scopeLevel: form.scopeLevel,
      });
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="card">
      <h3>예약 실행</h3>
      <p className="muted" style={{ marginBottom: 12 }}>
        cron 표현식으로 주기 실행을 등록합니다. 예약 실행은 저장된 승인 설정을 재사용하며, 새로 발견된 페이지 유형은
        자동 포함하지 않고 검토 대상으로만 표시합니다. (서버가 켜져 있는 동안 동작)
      </p>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <div className="field" style={{ marginBottom: 0 }}>
          <label>
            프로필
            <InfoTip text="예약 실행에 사용할 사이트 프로필입니다." />
          </label>
          <select className="input" value={form.siteProfileId} onChange={(e) => setForm((f) => ({ ...f, siteProfileId: e.target.value }))}>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
        <div className="field" style={{ marginBottom: 0 }}>
          <label>
            실행 주기 (cron: 분 시 일 월 요일)
            <InfoTip text="실행 주기를 정하는 5칸짜리 표현식입니다. 왼쪽부터 분·시·일·월·요일이고 * 는 '매번'을 뜻합니다. 예: 0 9 * * 1 = 매주 월요일 오전 9시" />
          </label>
          <input className="input mono" style={{ width: 130 }} value={form.cron} onChange={(e) => setForm((f) => ({ ...f, cron: e.target.value }))} />
        </div>
        <div className="field" style={{ marginBottom: 0 }}>
          <label>
            범위
            <InfoTip text="예약 실행에서 수행할 검사 깊이입니다. QUICK(빠른 확인) → CORE(구조까지) → EXTENDED(콘텐츠까지) → FULL(동선·링크까지) 순으로 꼼꼼해집니다." />
          </label>
          <select className="input" value={form.scopeLevel} onChange={(e) => setForm((f) => ({ ...f, scopeLevel: e.target.value }))}>
            {['QUICK', 'CORE', 'EXTENDED', 'FULL'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </div>
        <button className="btn btn-primary" onClick={create}>등록</button>
      </div>
      <div className="hint" style={{ marginTop: 6 }}>
        예: 매주 월요일 오전 9시 = <span className="mono">0 9 * * 1</span> · 탐색 URL은 프로필 상세의 목록을 사용합니다.
      </div>
      {error && <div className="error-box">{error}</div>}

      {schedules.length > 0 && (
        <table className="table" style={{ marginTop: 14 }}>
          <thead>
            <tr>
              <th>cron</th>
              <th>범위</th>
              <th>프로필</th>
              <th>마지막 실행</th>
              <th>상태</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {schedules.map((s) => (
              <tr key={s.id}>
                <td className="mono">{s.cron}</td>
                <td className="mono">{s.scopeLevel}</td>
                <td>{profiles.find((p) => p.id === s.siteProfileId)?.name ?? '-'}</td>
                <td className="mono">{s.lastRunAt ? new Date(s.lastRunAt).toLocaleString('ko-KR') : '-'}</td>
                <td>{s.enabled ? <span className="badge badge-pass">활성</span> : <span className="badge badge-muted">중지</span>}</td>
                <td className="row">
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => api.patch(`/api/schedules/${s.id}`, { enabled: !s.enabled }).then(load)}
                  >
                    {s.enabled ? '중지' : '재개'}
                  </button>
                  <button className="btn btn-danger btn-sm" onClick={() => api.delete(`/api/schedules/${s.id}`).then(load)}>
                    삭제
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
