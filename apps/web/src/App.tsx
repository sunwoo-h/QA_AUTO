import { useEffect, useState, type ReactNode } from 'react';
import { api } from './api';
import { useHashRoute } from './shared';
import StartPage from './pages/StartPage';
import ResultsPage from './pages/ResultsPage';
import RunPage from './pages/RunPage';
import SettingsPage from './pages/SettingsPage';

/** 접속 암호 게이트 — 서버에 API_TOKEN이 설정된 경우에만 암호 입력을 요구한다 (사내망 공유용) */
function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<'checking' | 'need' | 'ok'>('checking');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => {
    api
      .get<{ required: boolean; authed: boolean }>('/api/auth/status')
      .then((s) => setState(s.required && !s.authed ? 'need' : 'ok'))
      .catch(() => setState('ok')); // 상태 확인 실패 시 일단 진행 (개발 환경 편의)
  }, []);

  if (state === 'checking') return null;
  if (state === 'ok') return <>{children}</>;
  return (
    <main className="main" style={{ maxWidth: 420, margin: '80px auto' }}>
      <div className="card">
        <h3>OneWeb QA 접속</h3>
        <p className="muted" style={{ marginBottom: 12 }}>관리자에게 받은 접속 암호를 입력하세요.</p>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setErr('');
            try {
              await api.post('/api/auth/login', { token: pw });
              setState('ok');
            } catch {
              setErr('암호가 올바르지 않습니다.');
            }
          }}
        >
          <input
            className="input"
            type="password"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            autoFocus
            aria-label="접속 암호"
          />
          {err && <div className="error-box">{err}</div>}
          <button className="btn btn-primary" style={{ marginTop: 10 }} type="submit">
            접속
          </button>
        </form>
      </div>
    </main>
  );
}

export default function App() {
  const route = useHashRoute();
  const runMatch = route.match(/^\/runs\/(.+)$/);

  return (
    <AuthGate>
      <AppShell route={route} runMatch={runMatch} />
    </AuthGate>
  );
}

function AppShell({ route, runMatch }: { route: string; runMatch: RegExpMatchArray | null }) {
  return (
    <>
      <nav className="sidebar">
        <div className="logo">
          OneWeb <span>QA</span>
          <small>자동화 검사 대시보드</small>
        </div>
        <a className={`nav-item ${route === '/' ? 'active' : ''}`} href="#/">
          실행
        </a>
        <a className={`nav-item ${route === '/results' || runMatch ? 'active' : ''}`} href="#/results">
          결과
        </a>
        <a className={`nav-item ${route === '/settings' ? 'active' : ''}`} href="#/settings">
          설정
        </a>
      </nav>
      <main className="main">
        {runMatch ? (
          <RunPage runId={runMatch[1]} />
        ) : route === '/settings' ? (
          <SettingsPage />
        ) : route === '/results' ? (
          <ResultsPage />
        ) : (
          <StartPage />
        )}
      </main>
    </>
  );
}
