import { useHashRoute } from './shared';
import StartPage from './pages/StartPage';
import ResultsPage from './pages/ResultsPage';
import RunPage from './pages/RunPage';
import SettingsPage from './pages/SettingsPage';

export default function App() {
  const route = useHashRoute();
  const runMatch = route.match(/^\/runs\/(.+)$/);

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
