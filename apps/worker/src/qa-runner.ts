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
  type GuideBinding,
  type PageInstance,
  type PageTemplate,
  type QAJob,
  type RunStats,
} from '@oneweb-qa/shared';
import { loadGuideDocs, matchesBinding, type GuideDoc } from './guide-check.js';
import { QA_USER_AGENT } from './ua.js';
import type { WorkerDeps } from './deps.js';
import { executePageQA } from './checks.js';
import { installSafeguards } from './safeguard.js';
import { runLinkChecks } from './linkcheck.js';
import { runChromeCheck } from './chrome-check.js';
import { runRegionGuideCheck, type GuideRegion } from './guide-region.js';
import { normalizeUrl, pickRepresentatives, stableHash } from '@oneweb-qa/shared';

export interface SamplingOverride {
  templateId: string;
  samplingStrategy: 'ALL' | 'SAMPLE_N';
  sampleSize?: number;
  /** 프로덕트 가이드(AI) 검사를 유형의 대표 페이지에만 할지, 검사 대상 전부에 할지 */
  guideSampling?: 'REPRESENTATIVE' | 'ALL';
}

/** 작업 워치독: 한 페이지 검사가 이 시간을 넘기면 강제 실패 처리하고 다음으로 넘어간다.
 *  로그인 리다이렉트 등으로 페이지가 무한 대기에 빠지면 실행 전체가 영영 "진행 중"으로
 *  남는 것을 방지한다 (제네시스 KO application-history 사례).
 *  FULL 레벨의 정상 작업(오버레이·시나리오 포함)도 여유 있게 끝나는 상한으로 설정. */
const JOB_WATCHDOG_MS = 5 * 60_000;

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

  // ---- AI 가이드 검사 준비: 바인딩된 가이드 원문을 실행 시작 시 1회 로드 ----
  // (같은 런의 모든 페이지가 같은 가이드 버전을 기준으로 판정되도록 — 중간 문서 수정 무영향)
  const emitGuide = (message: string, url?: string) => emit({ type: 'guide.progress', runId, message, ...(url ? { url } : {}) });
  if (profile.guideBindings?.length) emitGuide(`가이드 문서 불러오는 중 - 연결된 가이드 ${profile.guideBindings.length}개`);
  const guideByBinding = profile.guideBindings?.length
    ? await loadGuideDocs(profile.guideBindings, deps.storageDir, log)
    : new Map<GuideBinding, GuideDoc[]>();
  if (guideByBinding.size > 0) {
    const total = [...guideByBinding.values()].reduce((a, d) => a + d.length, 0);
    emitGuide(`가이드 문서 ${total}건 로드 완료 (${[...guideByBinding.keys()].map((b) => b.label).join(', ')}) - 연결된 페이지 유형에서 프로덕트 가이드 검사를 수행합니다`);
    log(`프로덕트 가이드 검사 활성: 바인딩 ${guideByBinding.size}개 · 가이드 문서 ${total}건 로드 (${[...guideByBinding.values()].flat().map((d) => d.source).join(', ')})`);
  }
  /** 이 템플릿에 적용할 가이드 문서들 (없으면 AI_GUIDE 미실행) */
  /** 펼쳐서 검사할 영역 판별 — 가이드 이름과 대표 문서 제목에서 읽는다. 어느 쪽인지 알 수 없으면 두 영역 모두에 쓴다. */
  const regionsOf = (b: GuideBinding, docs: GuideDoc[]): GuideRegion[] => {
    const name = `${b.label} ${docs[0]?.title ?? ''}`;
    if (/footer|푸터/i.test(name)) return ['footer'];
    if (/header|gnb|utility|헤더/i.test(name)) return ['header'];
    return ['header', 'footer'];
  };
  const guideDocsFor = (template: PageTemplate, scope: 'page' | GuideRegion = 'page'): GuideDoc[] => {
    const out: GuideDoc[] = [];
    const seen = new Set<string>();
    for (const [b, docs] of guideByBinding) {
      const mode = b.scope === 'header' ? 'interactive' : b.scope ?? 'both';
      if (scope === 'page' ? mode === 'interactive' : mode === 'page' || !regionsOf(b, docs).includes(scope)) continue;
      if (!matchesBinding(template.pathPattern, b)) continue;
      // 같은 문서가 여러 바인딩에 걸려도 한 번만 (문서 1건 = AI 호출 1회)
      for (const d of docs) if (!seen.has(d.source)) { seen.add(d.source); out.push(d); }
    }
    return out;
  };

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
      // 검사 대상 선정은 범위(QUICK~FULL)와 무관하게 동일 — 범위는 검사 "깊이"만 조절한다.
      // (QUICK도 승인한 대상 전체를 보되 L0~L1만 간단히 검사)
      const override = overrideMap.get(templateId);
      const strategy = override?.samplingStrategy ?? template.samplingStrategy;
      const size = override?.sampleSize ?? template.sampleSize;
      if (strategy === 'SAMPLE_N') instances = [...instances].sort(byHash).slice(0, Math.max(1, size));
    }
    for (const instance of instances) {
      const job = repo.createJob(runId, instance.id);
      jobPlans.push({ job, instance, template });
    }
  }

  // ---- 프로덕트 가이드 검사 대상: 유형별 대표 페이지 선정 ----
  // 같은 유형의 페이지가 많으면(차량별 구성 화면 등) 전부를 AI로 검사하는 대신, 탐색 때 모아 둔 화면 요소 목록으로
  // "유형에 나타나는 모든 요소를 한 번씩 포함하는 최소한의 페이지"를 골라 그 페이지에만 가이드 검사를 한다.
  // 규칙 기반 검사(L0~L4)는 영향받지 않고 검사 대상 전부에서 그대로 돈다.
  const guideSkip = new Set<string>(); // 가이드 검사를 하지 않는 인스턴스 id
  const representativeInfo = new Map<string, { total: number; chosen: number; templateName: string }>(); // 템플릿 id → 표시용
  if (!deep) {
    const byTemplate = new Map<string, typeof jobPlans>();
    for (const p of jobPlans) byTemplate.set(p.template.id, [...(byTemplate.get(p.template.id) ?? []), p]);
    for (const [tid, plans] of byTemplate) {
      const template = plans[0].template;
      if (plans.length < 2 || guideDocsFor(template).length === 0) continue;
      const mode = overrideMap.get(tid)?.guideSampling ?? template.guideSampling ?? 'REPRESENTATIVE';
      if (mode === 'ALL') continue;
      const pick = pickRepresentatives(plans.map((p) => ({ id: p.instance.id, url: p.instance.normalizedUrl, features: p.instance.structureFeatures })));
      if (!pick) {
        // 화면 요소 목록이 없는 옛 탐색 결과: 전부 검사하면 비용이 페이지 수만큼 늘어나므로 한 페이지만 검사하고 알린다
        const first = [...plans].sort((a, b) => stableHash(a.instance.normalizedUrl) - stableHash(b.instance.normalizedUrl))[0];
        for (const p of plans) if (p !== first) guideSkip.add(p.instance.id);
        representativeInfo.set(tid, { total: plans.length, chosen: 1, templateName: template.semanticName });
        deps.log(`프로덕트 가이드 대표 선정: ${template.semanticName} - 화면 요소 정보가 없어 1개만 검사합니다 (다시 탐색하면 대표를 제대로 고릅니다)`);
        continue;
      }
      const chosen = new Set(pick.chosen);
      for (const p of plans) if (!chosen.has(p.instance.id)) guideSkip.add(p.instance.id);
      representativeInfo.set(tid, { total: plans.length, chosen: chosen.size, templateName: template.semanticName });
      deps.log(`프로덕트 가이드 대표 선정: ${template.semanticName} - ${plans.length}개 중 ${chosen.size}개 (화면 요소 ${pick.totalFeatures}가지를 모두 포함)`);
      emitGuide(`${template.semanticName}: ${plans.length}개 페이지 중 대표 ${chosen.size}개만 가이드 검사 (화면 요소 ${pick.totalFeatures}가지를 모두 포함하는 최소 조합)`);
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
  // 프로덕트 가이드 검사 토큰 사용량 누적 (H-Chat 실측 — 각 판정 호출의 usage 합산)
  const guideTokens = { inputTokens: 0, outputTokens: 0, calls: 0 };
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

    // ---- 펼쳐서 검사하는 공통 영역(헤더·푸터) 프로덕트 가이드 검사: 영역별 Run당 1회 (정밀 재검사 제외) ----
    // 페이지 단위 가이드 검사는 정적 화면만 보므로, 호버·클릭해야 보이는 내용은 여기서 한 번만 펼쳐 검사한다.
    // 대상: 그 영역의 가이드가 연결된 유형의 페이지 중 시작 URL(없으면 첫 페이지), 그 유형에 연결된 가이드 문서 기준.
    if (!deep && guideByBinding.size > 0) {
      for (const region of ['header', 'footer'] as GuideRegion[]) {
        if (repo.getRun(runId)?.status === 'CANCELED') break;
        const guidePlans = jobPlans.filter((p) => guideDocsFor(p.template, region).length > 0);
        if (guidePlans.length === 0) continue;
        let target = guidePlans[0];
        try {
          const startNorm = normalizeUrl(run.startUrls[0] ?? '', profile.paramRules);
          target = guidePlans.find((p) => p.instance.normalizedUrl === startNorm) ?? target;
        } catch {
          /* 시작 URL 정규화 실패 시 첫 대상 사용 */
        }
        const usage = await runRegionGuideCheck({
          region,
          deps,
          runId,
          browser,
          profile,
          instance: target.instance,
          docs: guideDocsFor(target.template, region),
        });
        if (usage) {
          guideTokens.inputTokens += usage.inputTokens;
          guideTokens.outputTokens += usage.outputTokens;
          guideTokens.calls += usage.calls;
        }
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
    ...(guideTokens.calls > 0 ? { guideTokens } : {}),
  };
  repo.updateRun(runId, { status: 'COMPLETED', finishedAt: new Date().toISOString(), stats });
  emit({ type: 'run.status', runId, status: 'COMPLETED', stats });
  log(`Run 완료: PASS ${stats.pass} / FAIL ${stats.fail} / DATA_ISSUE ${stats.dataIssue} / NEEDS_REVIEW ${stats.needsReview}`);
  if (guideTokens.calls > 0) {
    log(`프로덕트 가이드 검사 토큰 합계: 입력 ${guideTokens.inputTokens.toLocaleString()} · 출력 ${guideTokens.outputTokens.toLocaleString()} (판정 ${guideTokens.calls}회)`);
  }

  // AI 요약은 자동 생성하지 않는다 — 결과 화면의 'AI 요약 생성' 버튼(POST /api/runs/:id/summarize)으로만 수행.
  // (불필요한 API 비용 방지 + 필요한 실행만 사용자가 선택해 요약)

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
      // 호출 시점에 env를 읽는다 (ESM import가 dotenv보다 먼저 평가되므로 모듈 상수로 캡처 금지)
      const planGuideDocs = guideSkip.has(plan.instance.id) ? [] : guideDocsFor(plan.template);
      // AI 가이드 판정은 문서 1건당 H-Chat 호출 1회(3개씩 병렬)라 문서 수에 비례해 걸린다 — 워치독을 그만큼 연장
      const watchdogMs =
        (Number(process.env.QA_JOB_WATCHDOG_MS ?? '') || JOB_WATCHDOG_MS) +
        // + 섹션 안 조작 탐색(전 요소를 눌러 보므로 최대 8분)
        (planGuideDocs.length ? 12 * 60_000 + Math.ceil(planGuideDocs.length / 3) * 90_000 : 0);
      // 잡마다 독립 컨텍스트: 격리 + L4 Trace가 컨텍스트 단위이기 때문
      const context = await browser!.newContext({
        userAgent: QA_USER_AGENT,
        viewport: { width: 1440, height: 900 },
        locale: profile!.locale,
      });
      try {
        await installSafeguards(context);
        repo.updateJob(plan.job.id, { status: 'RUNNING', retryCount: attempt });

        const qaPromise = executePageQA({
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
          guideDocs: planGuideDocs,
          guideRepresentative: planGuideDocs.length ? representativeInfo.get(plan.template.id) : undefined,
          onGuideProgress: (message) => emitGuide(message, plan.instance.normalizedUrl),
        });
        // 워치독 발동 시 finally의 context.close()로 걸린 페이지가 정리되며 이 프로미스가
        // 뒤늦게 거부될 수 있다 — unhandledRejection이 되지 않도록 미리 흡수해 둔다.
        qaPromise.catch(() => {});
        let watchdogTimer: NodeJS.Timeout | undefined;
        const result = await Promise.race([
          qaPromise,
          new Promise<never>((_, reject) => {
            watchdogTimer = setTimeout(
              () => reject(new Error(`WATCHDOG: 작업 시간 초과 (${Math.round(watchdogMs / 1000)}초)`)),
              watchdogMs,
            );
          }),
        ]).finally(() => clearTimeout(watchdogTimer));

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
        if (result.guideUsage) {
          guideTokens.inputTokens += result.guideUsage.inputTokens;
          guideTokens.outputTokens += result.guideUsage.outputTokens;
          guideTokens.calls += result.guideUsage.calls;
          log(`프로덕트 가이드 판정 토큰 (${plan.instance.normalizedUrl.slice(0, 60)}): 입력 ${result.guideUsage.inputTokens.toLocaleString()} · 출력 ${result.guideUsage.outputTokens.toLocaleString()}`);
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
        // 워치독 초과는 재시도하지 않는다 — 로그인 리다이렉트 등 같은 원인으로 또 걸릴
        // 가능성이 높아, 재시도만큼(최대 5분×3회) 실행이 늘어지는 것을 막는다.
        const isWatchdog = message.startsWith('WATCHDOG');
        log(`잡 실패 (시도 ${attempt + 1}/${maxRetries + 1}) ${plan.instance.normalizedUrl}: ${message}`);
        if (isWatchdog || attempt === maxRetries) {
          repo.updateJob(plan.job.id, {
            status: 'ERROR',
            durationMs: Date.now() - started,
            retryCount: attempt,
            error: isWatchdog
              ? '작업 시간 초과(워치독) - 페이지가 응답하지 않아 이 페이지만 건너뛰었습니다'
              : message,
          });
          if (isWatchdog) return;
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
