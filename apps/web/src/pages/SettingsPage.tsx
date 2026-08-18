/** 설정 화면 (FR-8.5): Site Profile CRUD · DATA_ISSUE 시그니처 · 템플릿 검사 정의 · 스케줄 */
import { useCallback, useEffect, useState } from 'react';
import type { PageTemplate, Schedule, SiteProfile } from '@oneweb-qa/shared';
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
      <p className="page-desc">사이트 프로필, 데이터 이슈 시그니처, 템플릿별 검사 정의, 예약 실행을 관리합니다.</p>

      <div className="card">
        <div className="spread">
          <h3 style={{ marginBottom: 0 }}>Site Profile</h3>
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
                const baseUrl = prompt('base URL (예: https://www.kia.com/de/de)');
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

      {selected && <ProfileEditor key={selected.id} profile={selected} onSaved={load} />}
      {selected && <TemplateEditor key={`t-${selected.id}`} siteProfileId={selected.id} />}
      <ScheduleEditor profiles={profiles} />
    </>
  );
}

/* ================= 프로필 편집 ================= */

function ProfileEditor({ profile, onSaved }: { profile: SiteProfile; onSaved: () => void }) {
  const [form, setForm] = useState({
    name: profile.name,
    baseUrl: profile.baseUrl,
    startUrls: profile.startUrls.join('\n'),
    include: profile.scopeRules.include.join('\n'),
    exclude: profile.scopeRules.exclude.join('\n'),
    legacyDomains: profile.legacyDomains.join('\n'),
    extraNoiseParams: (profile.paramRules.extraNoiseParams ?? []).join('\n'),
    signatures: profile.dataIssueSignatures,
    maxDepth: profile.safetyCaps.maxDepth,
    maxPagesTotal: profile.safetyCaps.maxPagesTotal,
    maxInstancesPerTemplate: profile.safetyCaps.maxInstancesPerTemplate,
    requestDelayMs: profile.safetyCaps.requestDelayMs,
    concurrency: profile.safetyCaps.concurrency,
    maxClicksPerPage: profile.safetyCaps.maxClicksPerPage,
    explorePagesPerTemplate: profile.safetyCaps.explorePagesPerTemplate ?? 2,
    ignoreRobots: profile.ignoreRobots,
    skipUnchanged: profile.skipUnchanged,
  });
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

  async function save() {
    setMessage('');
    setError('');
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
          maxDepth: form.maxDepth,
          maxPagesTotal: form.maxPagesTotal,
          maxInstancesPerTemplate: form.maxInstancesPerTemplate,
          requestDelayMs: form.requestDelayMs,
          concurrency: form.concurrency,
          maxClicksPerPage: form.maxClicksPerPage,
          explorePagesPerTemplate: form.explorePagesPerTemplate,
        },
        ignoreRobots: form.ignoreRobots,
        skipUnchanged: form.skipUnchanged,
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
      <h3>프로필 상세 — {profile.name}</h3>
      <div className="row" style={{ alignItems: 'flex-start', gap: 24 }}>
        <div style={{ flex: 1, minWidth: 280 }}>
          <div className="field">
            <label>
              이름
              <InfoTip text="이 사이트 설정을 구분하는 표시용 이름입니다. 예: Kia Italy" />
            </label>
            <input className="input" value={form.name} onChange={(e) => set('name', e.target.value)} />
          </div>
          <div className="field">
            <label>
              Base URL
              <InfoTip text="검사 대상 사이트의 기준 주소입니다. 이 주소와 같은 도메인 안에서만 페이지를 탐색합니다." />
            </label>
            <input className="input mono" value={form.baseUrl} onChange={(e) => set('baseUrl', e.target.value)} />
          </div>
          <div className="field">
            <label>
              탐색 URL (한 줄에 하나)
              <InfoTip text="페이지 탐색을 시작할 주소 목록입니다. 각 주소에서 최대 탐색 깊이만큼 링크를 따라가며 페이지를 수집합니다. 비워두면 Base URL 하나에서 시작합니다." />
            </label>
            <textarea
              className="input mono"
              value={form.startUrls}
              onChange={(e) => set('startUrls', e.target.value)}
              placeholder={'https://www.kia.com/it/it\nhttps://www.kia.com/it/it/commerce/online-sales/configurator/model-list'}
            />
            <div className="hint">실행·예약 실행 모두 이 목록에서 탐색을 시작합니다.</div>
          </div>
          <div className="field">
            <div className="hint">
              언어(locale)는 탐색 시 페이지에서 자동 감지되어 검사 브라우저의 언어 설정에 적용됩니다.
              {' '}현재 감지값: <span className="mono">{profile.locale}</span>
            </div>
          </div>
          <div className="field">
            <label>
              Scope 포함 패턴 (한 줄에 하나, * 와일드카드)
              <InfoTip text="이 경로 패턴에 맞는 페이지만 탐색·검사합니다. 비워두면 도메인 전체를 허용합니다. * 는 아무 문자나 대신합니다. 예: /it/it*" />
            </label>
            <textarea className="input mono" value={form.include} onChange={(e) => set('include', e.target.value)} placeholder="/it/it*" />
          </div>
          <div className="field">
            <label>
              Scope 제외 패턴
              <InfoTip text="포함 패턴에 맞더라도 여기에 걸리는 경로는 검사하지 않습니다. 예: /it/it/private*" />
            </label>
            <textarea className="input mono" value={form.exclude} onChange={(e) => set('exclude', e.target.value)} placeholder="/it/it/private*" />
          </div>
          <div className="field">
            <label>
              Legacy 도메인
              <InfoTip text="옛 시스템 도메인 목록입니다. 이 도메인의 페이지 안으로는 들어가지 않고, 링크가 살아있는지(도달성)만 확인합니다." />
            </label>
            <textarea className="input mono" value={form.legacyDomains} onChange={(e) => set('legacyDomains', e.target.value)} placeholder="legacy.kia.com" />
          </div>
          <div className="field">
            <label>
              추가 Noise 파라미터
              <InfoTip text="URL에서 지워도 페이지 내용이 달라지지 않는 파라미터(광고 추적용 등)입니다. 여기 등록하면 값이 달라도 같은 페이지로 취급합니다." />
            </label>
            <textarea className="input mono" value={form.extraNoiseParams} onChange={(e) => set('extraNoiseParams', e.target.value)} placeholder="sessionId" />
            <div className="hint">utm_*, gclid, fbclid, mc_*, _ga 는 기본 제거됩니다.</div>
          </div>
        </div>

        <div style={{ flex: 1, minWidth: 280 }}>
          <div className="section-label">
            Safety Cap (부하 예절)
            <InfoTip text="검사가 대상 사이트에 부담을 주지 않도록 탐색량과 속도를 제한하는 안전장치입니다." />
          </div>
          {(
            [
              ['maxDepth', '최대 탐색 깊이', '시작 URL에서 링크를 몇 단계까지 따라갈지 정합니다. 숫자가 클수록 더 깊이, 더 많이 탐색합니다.'],
              ['maxPagesTotal', '최대 페이지 수', '한 번의 탐색에서 수집할 전체 페이지 수의 상한입니다. 이 수에 도달하면 탐색을 멈춥니다.'],
              ['maxInstancesPerTemplate', '템플릿당 최대 인스턴스', '같은 유형(템플릿)의 페이지를 최대 몇 개까지 저장할지 정합니다. 파라미터 조합으로 페이지가 폭증하는 것을 막습니다.'],
              ['requestDelayMs', '요청 간 지연 (ms)', '페이지 요청 사이에 쉬는 시간(밀리초)입니다. 값을 키우면 대상 사이트 부하가 줄어드는 대신 검사가 느려집니다.'],
              ['concurrency', '동시 브라우저 수', '동시에 여는 브라우저 컨텍스트 수입니다. 높이면 검사가 빨라지지만 사이트와 내 PC의 부하가 커집니다.'],
              ['maxClicksPerPage', '페이지당 최대 클릭 수 (SPA 탐색)', '링크(a href)가 아닌 버튼·카드 클릭으로만 이동하는 페이지를 찾기 위해, 탐색 중 페이지당 눌러보는 클릭 요소 수의 상한입니다. 0이면 클릭 탐색을 끕니다. 제출·결제류 버튼은 절대 클릭하지 않습니다.'],
              ['explorePagesPerTemplate', '템플릿당 클릭 탐색 페이지 수', '같은 유형(템플릿)의 페이지 중 몇 곳에서 클릭 탐색을 수행할지 정합니다. 같은 유형은 버튼 구성이 동일해 기본 2곳이면 충분하지만, 페이지마다 버튼의 목적지가 다른 유형(예: 차종별 견적 페이지)이 많은 사이트는 값을 키우면 수집 범위가 넓어집니다. 클릭 탐색은 페이지당 1~2분이 걸리므로 값을 키우면 탐색이 그만큼 느려집니다.'],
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
                onChange={(e) => set(key, Number(e.target.value) as never)}
              />
            </div>
          ))}
          <div className="field">
            <label className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={form.skipUnchanged} onChange={(e) => set('skipUnchanged', e.target.checked)} />
              변경 없는 페이지는 L2 이상 스킵 (skipUnchanged)
              <InfoTip text="페이지 내용이 지난 실행과 같으면 구조·콘텐츠·동선 검사(L2~L4)를 건너뛰어 시간을 아낍니다. 도달성·렌더링 검사(L0~L1)는 항상 수행합니다." />
            </label>
          </div>
          <div className="field">
            <label className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={form.ignoreRobots} onChange={(e) => set('ignoreRobots', e.target.checked)} />
              robots.txt 무시 (자사 사이트 검사용)
              <InfoTip text="사이트의 크롤링 차단 규칙(robots.txt)을 무시하고 탐색합니다. 검사 권한이 있는 자사 사이트에만 사용하세요." />
            </label>
          </div>

          <div className="section-label" style={{ marginTop: 16 }}>
            DATA_ISSUE 시그니처
            <InfoTip text="이 문구나 셀렉터가 페이지에서 발견되면 사이트 결함(FAIL)이 아니라 테스트 데이터 부족(DATA_ISSUE)으로 분류합니다. 예: '판매 중인 모델이 없습니다'" />
          </div>
          <div className="hint" style={{ marginBottom: 8 }}>
            아래 문구/셀렉터가 페이지에서 발견되면 결함(FAIL)이 아닌 데이터 부족(DATA_ISSUE)으로 분류합니다.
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
        </div>
      </div>

      {error && <div className="error-box">{error}</div>}
      {message && <p style={{ color: 'var(--pass)', fontWeight: 600, margin: '8px 0' }}>{message}</p>}
      <button className="btn btn-primary" style={{ marginTop: 10 }} onClick={save}>
        프로필 저장
      </button>
    </div>
  );
}

/* ================= 템플릿 검사 정의 편집 ================= */

function TemplateEditor({ siteProfileId }: { siteProfileId: string }) {
  const [templates, setTemplates] = useState<(PageTemplate & { instanceCount: number })[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api.get<(PageTemplate & { instanceCount: number })[]>(`/api/templates?siteProfileId=${siteProfileId}`).then(setTemplates);
  }, [siteProfileId]);
  useEffect(load, [load]);

  async function saveScenarios(templateId: string) {
    setError('');
    try {
      const parsed = JSON.parse(draft);
      await api.patch(`/api/templates/${templateId}`, { checkScenarios: parsed });
      setEditing(null);
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (templates.length === 0) return null;

  return (
    <div className="card">
      <h3>페이지 템플릿 · 검사 시나리오</h3>
      <p className="muted" style={{ marginBottom: 12 }}>
        템플릿별 L2(필수 컴포넌트)·L3(콘텐츠 규칙)·L4(동선 시나리오) 검사를 JSON으로 정의합니다.
        제출(submit)·입력(type/fill) 계열 액션은 안전 원칙에 따라 저장 자체가 거부됩니다.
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
                <td className="mono">{counts.length ? counts.join(' ') : <span className="muted">기본 검사만</span>}</td>
                <td>
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setEditing(t.id);
                      setDraft(JSON.stringify(
                        Object.keys(t.checkScenarios).length ? t.checkScenarios : SCENARIO_EXAMPLE,
                        null,
                        2,
                      ));
                      setError('');
                    }}
                  >
                    검사 정의 편집
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {editing && (
        <div style={{ marginTop: 14 }}>
          <div className="section-label">checkScenarios JSON</div>
          <textarea className="input mono" style={{ minHeight: 220 }} value={draft} onChange={(e) => setDraft(e.target.value)} />
          {error && <div className="error-box">{error}</div>}
          <div className="row" style={{ marginTop: 8 }}>
            <button className="btn btn-primary btn-sm" onClick={() => saveScenarios(editing)}>저장</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setEditing(null)}>취소</button>
          </div>
        </div>
      )}
    </div>
  );
}

const SCENARIO_EXAMPLE = {
  L2: [{ checkId: 'component.priceArea', selector: "[data-qa='price-summary']", required: true }],
  L3: [{ checkId: 'price.format', selector: '.price-value', rule: 'currency:EUR' }],
  L4: [
    {
      scenario: 'configurator-flow',
      steps: [
        { action: 'click', selector: '[data-model-card]:first-child' },
        { action: 'waitForUrl', pattern: '**/build-yours*' },
        { action: 'assertVisible', selector: "[data-qa='trim-selector']" },
      ],
    },
  ],
};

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
            <InfoTip text="예약 실행에 사용할 사이트 설정(Site Profile)입니다." />
          </label>
          <select className="input" value={form.siteProfileId} onChange={(e) => setForm((f) => ({ ...f, siteProfileId: e.target.value }))}>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
        <div className="field" style={{ marginBottom: 0 }}>
          <label>
            cron (분 시 일 월 요일)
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
