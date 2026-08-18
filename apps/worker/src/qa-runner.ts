/**
 * QA Run 오케스트레이터
 * - 승인된 템플릿 → 샘플링 적용 → QA Job 생성 (페이지 = 잡 1개, 4.1 설계 원칙)
 * - 동시성 제어 + 잡당 최대 2회 재시도 (NFR-4)
 * - 완료 후: 결과 diff (FR-6.3) → LinkCheck(FULL) → 통계 → AI 요약 트리거
 */
import { chromium, type Browser } from 'playwright';
import {
  classifyLink,
  SCOPE_LEVELS,
  type CheckLevel,
  type PageInstance,
  type PageTemplate,
  type QAJob,
  type RunStats,
} from '@oneweb-qa/shared';
import type { WorkerDeps } from './deps.js';
import { executePageQA } from './checks.js';
import { installSafeguards } from './safeguard.js';
import { runLinkChecks } from './linkcheck.js';
import { runChromeCheck } from './chrome-check.js';
import { generateAISummaries } from './ai.js';
import { normalizeUrl, stableHash } from '@oneweb-qa/shared';

export interface SamplingOverride {
  templateId: string;
  samplingStrategy: 'ALL' | 'SAMPLE_N';
  sampleSize?: number;
}

export interface RunQaOptions {
  /** 정밀 재검사: 이 인스턴스 1개만 FULL 레벨 + 딥 설정으로 검사 */
  deepInstanceId?: string;
}

export async function runQa(
  deps: WorkerDeps,
  runId: string,
  approvedTemplateIds: string[],
  samplingOverrides: SamplingOverride[] = [],
  options: RunQaOptions = {},
): Promise<void> {
  const { repo, emit, log } = deps;
  const run = repo.getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  const profile = repo.getProfile(run.siteProfileId);
  if (!profile) throw new Error(`Profile not found: ${run.siteProfileId}`);

  const levels = SCOPE_LEVELS[run.scopeLevel];
  const overrideMap = new Map(samplingOverrides.map((o) => [o.templateId, o]));

  // ---- 잡 목록 생성 (범위 매핑 FR-4.1, AC-3) ----
  // 현재 Scope 규칙으로 한 번 더 필터 — 탐색 이후 제외 패턴이 바뀌었거나
  // 옛 인스턴스가 남아 있어도 범위 밖 페이지는 검사하지 않는다 (이중 방어).
  let scopeFiltered = 0;
  const inScope = (url: string): boolean =>
    classifyLink({
      url,
      baseUrl: profile.baseUrl,
      scopeRules: profile.scopeRules,
      legacyDomains: profile.legacyDomains,
    }) === 'ONEWEB_IN_SCOPE';

  const deep = !!options.deepInstanceId;
  const jobPlans: { job: QAJob; instance: PageInstance; template: PageTemplate }[] = [];
  for (const templateId of approvedTemplateIds) {
    const template = repo.getTemplate(templateId);
    if (!template) continue;
    let instances = repo.listInstances(templateId, true);
    if (deep) {
      // 정밀 재검사: 사용자가 명시한 대상 1페이지만 (Scope 필터·샘플링 미적용)
      instances = instances.filter((i) => i.id === options.deepInstanceId);
    } else {
      const before = instances.length;
      instances = instances.filter((i) => inScope(i.normalizedUrl));
      scopeFiltered += before - instances.length;
      // 표본 추출: 알파벳/상단 편향을 피하기 위해 URL 해시 순서로 뽑는다
      // (무작위처럼 고르게 분산되지만 실행 간에는 동일 → diff 비교 유지)
      const byHash = (a: PageInstance, b: PageInstance) =>
        stableHash(a.normalizedUrl) - stableHash(b.normalizedUrl);
      if (run.scopeLevel === 'QUICK') {
        instances = [...instances].sort(byHash).slice(0, 1); // QUICK: 템플릿당 1개 샘플
      } else {
        const override = overrideMap.get(templateId);
        const strategy = override?.samplingStrategy ?? template.samplingStrategy;
        const size = override?.sampleSize ?? template.sampleSize;
        if (strategy === 'SAMPLE_N') instances = [...instances].sort(byHash).slice(0, Math.max(1, size));
      }
    }
    for (const instance of instances) {
      const job = repo.createJob(runId, instance.id);
      jobPlans.push({ job, instance, template });
    }
  }

  // '더보기' 펼치기 예산: 템플릿마다 "쿼리 파라미터가 가장 적은 인스턴스"(전체 목록일 가능성이 큼)
  // 하나만 완전히 펼치고, 나머지는 가볍게만 — 같은 콘텐츠를 페이지마다 전부 펼치는 낭비 방지
  const EXPAND_FULL = 20;
  const EXPAND_LIGHT = 2;
  const paramCountOf = (u: string): number => {
    try {
      return [...new URL(u).searchParams.keys()].length;
    } catch {
      return 99;
    }
  };
  const fullExpandByTemplate = new Map<string, { instanceId: string; params: number }>();
  for (const p of jobPlans) {
    const params = paramCountOf(p.instance.normalizedUrl);
    const best = fullExpandByTemplate.get(p.template.id);
    if (!best || params < best.params) {
      fullExpandByTemplate.set(p.template.id, { instanceId: p.instance.id, params });
    }
  }
  const expandBudgetOf = (plan: (typeof jobPlans)[number]): number =>
    fullExpandByTemplate.get(plan.template.id)?.instanceId === plan.instance.id ? EXPAND_FULL : EXPAND_LIGHT;

  // 오버레이(모달) 탐색: Run 전역에서 같은 버튼 텍스트는 1회만 (공통 컴포넌트 중복 방지)
  const overlaySeenTexts = new Set<string>();

  repo.updateRun(runId, {
    status: 'RUNNING',
    approvedTemplateIds,
    stats: { ...run.stats, jobsTotal: jobPlans.length, jobsDone: 0 },
  });
  emit({ type: 'run.status', runId, status: 'RUNNING', jobsTotal: jobPlans.length });
  log(`QA 실행 시작: ${jobPlans.length}개 잡 (범위 ${run.scopeLevel}, 레벨 ${levels.join(',')})`);
  if (scopeFiltered > 0) log(`Scope 규칙(제외 패턴 등)으로 페이지 ${scopeFiltered}건 검사 대상에서 제외됨`);

  let browser: Browser | null = null;
  let jobsDone = 0;
  try {
    browser = await chromium.launch({ headless: true });

    // ---- 공통 영역(헤더·메뉴·푸터) 검사: Run당 1회 (QUICK·정밀 재검사 제외) ----
    // 페이지마다 반복되는 공통 chrome은 대표 페이지 한 곳에서만 검사해 리소스를 아낀다.
    if (!deep && run.scopeLevel !== 'QUICK' && jobPlans.length > 0) {
      let representative = jobPlans[0].instance;
      try {
        const startNorm = normalizeUrl(run.startUrls[0] ?? '', profile.paramRules);
        representative = jobPlans.find((p) => p.instance.normalizedUrl === startNorm)?.instance ?? representative;
      } catch {
        /* 시작 URL 정규화 실패 시 첫 잡 인스턴스 사용 */
      }
      try {
        await runChromeCheck({ deps, runId, browser, profile, representative });
      } catch (err) {
        log(`공통 영역 검사 오류(무시하고 계속): ${(err as Error).message.slice(0, 300)}`);
      }
    }

    const queue = [...jobPlans];
    const workers = Array.from({ length: Math.max(1, profile.safetyCaps.concurrency) }, () =>
      (async () => {
        while (true) {
          const current = repo.getRun(runId);
          if (!current || current.status === 'CANCELED') return;
          const plan = queue.shift();
          if (!plan) return;
          await executeJobWithRetry(plan);
          jobsDone++;
          const stats = repo.getRun(runId)!.stats;
          repo.updateRun(runId, { stats: { ...stats, jobsDone } });
          emit({
            type: 'job.update',
            runId,
            jobId: plan.job.id,
            url: plan.instance.normalizedUrl,
            done: jobsDone,
            total: jobPlans.length,
          });
          await sleep(profile.safetyCaps.requestDelayMs);
        }
      })(),
    );
    await Promise.all(workers);
  } finally {
    await browser?.close().catch(() => {});
  }

  if (repo.getRun(runId)?.status === 'CANCELED') {
    log(`Run 취소됨: ${runId}`);
    return;
  }

  // ---- LinkCheck (FULL 범위에서만, FR-4.1) ----
  if (run.scopeLevel === 'FULL') {
    try {
      await runLinkChecks(deps, runId);
    } catch (err) {
      log(`LinkCheck 오류(무시): ${(err as Error).message}`);
    }
  }

  // ---- 결과 diff (FR-6.3, AC-7) ----
  try {
    applyDiffTags(deps, runId);
  } catch (err) {
    log(`diff 계산 오류(무시): ${(err as Error).message}`);
  }

  // ---- 통계 및 완료 ----
  const findings = repo.listFindings(runId);
  const stats: RunStats = {
    total: findings.length,
    pass: findings.filter((f) => f.verdict === 'PASS').length,
    fail: findings.filter((f) => f.verdict === 'FAIL').length,
    dataIssue: findings.filter((f) => f.verdict === 'DATA_ISSUE').length,
    needsReview: findings.filter((f) => f.verdict === 'NEEDS_REVIEW').length,
    jobsTotal: jobPlans.length,
    jobsDone,
  };
  repo.updateRun(runId, { status: 'COMPLETED', finishedAt: new Date().toISOString(), stats });
  emit({ type: 'run.status', runId, status: 'COMPLETED', stats });
  log(`Run 완료: PASS ${stats.pass} / FAIL ${stats.fail} / DATA_ISSUE ${stats.dataIssue} / NEEDS_REVIEW ${stats.needsReview}`);

  // ---- AI 요약 (비동기 후처리, 실패해도 Run에 영향 없음 — FR-7.1) ----
  generateAISummaries(deps, runId).catch((err) => {
    log(`AI 요약 실패(Run 결과에는 영향 없음): ${(err as Error).message}`);
  });

  /* ---------------- 내부 함수 ---------------- */

  async function executeJobWithRetry(plan: { job: QAJob; instance: PageInstance; template: PageTemplate }): Promise<void> {
    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // 취소되면 재시도 포함 즉시 중단
      if (repo.getRun(runId)?.status === 'CANCELED') {
        repo.updateJob(plan.job.id, { status: 'ERROR', error: '실행 취소됨' });
        return;
      }
      const started = Date.now();
      // 잡마다 독립 컨텍스트: 격리 + L4 Trace가 컨텍스트 단위이기 때문
      const context = await browser!.newContext({
        userAgent: 'OneWebQA-Bot/1.0 (internal site QA)',
        viewport: { width: 1440, height: 900 },
        locale: profile!.locale,
      });
      try {
        await installSafeguards(context);
        repo.updateJob(plan.job.id, { status: 'RUNNING', retryCount: attempt });

        const result = await executePageQA({
          context,
          instance: plan.instance,
          template: plan.template,
          profile: profile!,
          levels: levels as CheckLevel[],
          runId,
          jobId: plan.job.id,
          storageDir: deps.storageDir,
          skipUnchanged: deep ? false : profile!.skipUnchanged,
          maxExpandClicks: deep ? 60 : expandBudgetOf(plan),
          exploreOverlays: deep ? true : expandBudgetOf(plan) === EXPAND_FULL,
          overlaySeenTexts,
          deepMode: deep,
        });

        for (const f of result.findings) {
          repo.createFinding({
            qaJobId: plan.job.id,
            runId,
            level: f.level,
            checkId: f.checkId,
            verdict: f.verdict,
            detail: f.detail,
            screenshotKey: f.screenshotKey ?? null,
            traceKey: f.traceKey ?? null,
          });
        }
        if (result.fingerprint && !result.skippedUnchanged) {
          repo.updateInstanceFingerprint(plan.instance.id, result.fingerprint);
        }
        repo.updateJob(plan.job.id, {
          status: result.skippedUnchanged ? 'SKIPPED_UNCHANGED' : 'DONE',
          levelsExecuted: result.levelsExecuted,
          durationMs: Date.now() - started,
          error: null,
        });
        return;
      } catch (err) {
        const message = (err as Error).message.slice(0, 500);
        log(`잡 실패 (시도 ${attempt + 1}/${maxRetries + 1}) ${plan.instance.normalizedUrl}: ${message}`);
        if (attempt === maxRetries) {
          repo.updateJob(plan.job.id, {
            status: 'ERROR',
            durationMs: Date.now() - started,
            retryCount: attempt,
            error: message,
          });
        }
      } finally {
        await context.close().catch(() => {});
      }
    }
  }
}

/**
 * 직전 완료 Run 대비 diff 태그 부여 (FR-6.3)
 * 키: normalizedUrl + checkId
 */
export function applyDiffTags(deps: WorkerDeps, runId: string): void {
  const { repo } = deps;
  const run = repo.getRun(runId);
  if (!run) return;
  const prev = repo.previousCompletedRun(run.siteProfileId, run.createdAt);
  if (!prev) return;

  const urlByJob = (rid: string): Map<string, string> => {
    const map = new Map<string, string>();
    for (const job of repo.listJobs(rid)) {
      const instance = repo.getInstance(job.pageInstanceId);
      if (instance) map.set(job.id, instance.normalizedUrl);
    }
    return map;
  };

  const prevUrls = urlByJob(prev.id);
  const prevVerdicts = new Map<string, string>();
  for (const f of repo.listFindings(prev.id)) {
    const url = prevUrls.get(f.qaJobId);
    if (url) prevVerdicts.set(`${url}::${f.checkId}`, f.verdict);
  }

  const curUrls = urlByJob(runId);
  for (const f of repo.listFindings(runId)) {
    const url = curUrls.get(f.qaJobId);
    if (!url) continue;
    const prevVerdict = prevVerdicts.get(`${url}::${f.checkId}`);
    const isFailNow = f.verdict === 'FAIL' || f.verdict === 'DATA_ISSUE';
    const wasFail = prevVerdict === 'FAIL' || prevVerdict === 'DATA_ISSUE';
    if (isFailNow && wasFail) repo.setFindingDiffTag(f.id, 'PERSISTENT');
    else if (isFailNow && !wasFail) repo.setFindingDiffTag(f.id, 'NEW_FAIL');
    else if (!isFailNow && wasFail && f.verdict === 'PASS') repo.setFindingDiffTag(f.id, 'RESOLVED');
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
