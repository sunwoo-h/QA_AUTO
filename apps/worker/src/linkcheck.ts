/**
 * LinkCheck — 외부/Legacy/Out-of-scope 링크 도달성 검사 (FR-4.4)
 * HEAD 요청, 실패 시 GET 폴백. 동일 URL은 Run 내 1회만 검사(테이블 unique로 캐시).
 */
import { QA_USER_AGENT } from './ua.js';
import type { WorkerDeps } from './deps.js';

const MAX_REDIRECTS = 5;

export async function runLinkChecks(deps: WorkerDeps, runId: string): Promise<void> {
  const { repo, emit, log } = deps;
  const pending = repo.listLinkChecks(runId).filter((lc) => lc.httpStatus === null);
  log(`LinkCheck 시작: ${pending.length}건`);
  let done = 0;

  for (const lc of pending) {
    const result = await checkUrl(lc.targetUrl);
    repo.updateLinkCheck(lc.id, result);
    done++;
    if (done % 10 === 0) emit({ type: 'linkcheck.progress', runId, done, total: pending.length });
    await sleep(200);
  }
  emit({ type: 'linkcheck.progress', runId, done, total: pending.length });
  log(`LinkCheck 완료: ${done}건`);
}

export async function checkUrl(url: string): Promise<{ status: number | null; redirectChain: string[]; reachable: boolean }> {
  const redirectChain: string[] = [];
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response | null = null;
    for (const method of ['HEAD', 'GET'] as const) {
      try {
        res = await fetch(current, {
          method,
          redirect: 'manual',
          signal: AbortSignal.timeout(15000),
          headers: { 'user-agent': QA_USER_AGENT },
        });
        if (method === 'HEAD' && res.status >= 400 && res.status !== 404) continue; // HEAD 미지원 서버 → GET 폴백
        break;
      } catch {
        res = null;
      }
    }
    if (!res) return { status: null, redirectChain, reachable: false };
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return { status: res.status, redirectChain, reachable: false };
      current = new URL(location, current).toString();
      redirectChain.push(current);
      continue;
    }
    return { status: res.status, redirectChain, reachable: res.status >= 200 && res.status < 400 };
  }
  return { status: null, redirectChain, reachable: false };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
