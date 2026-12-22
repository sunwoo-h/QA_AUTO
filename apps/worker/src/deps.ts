/**
 * 워커가 필요로 하는 의존성 인터페이스.
 * API 서버가 repo(저장소)·이벤트 emit·스토리지 경로를 주입한다.
 * (BullMQ + 별도 프로세스 구조로 전환할 때도 이 인터페이스만 유지하면 된다.)
 */
import type {
  AISummary,
  CheckLevel,
  DiffTag,
  Finding,
  LinkCategory,
  LinkCheck,
  PageInstance,
  PageTemplate,
  QAJob,
  QAJobStatus,
  Run,
  RunStats,
  RunStatus,
  SiteProfile,
  Verdict,
} from '@oneweb-qa/shared';

export interface WorkerRepo {
  getProfile(id: string): SiteProfile | null;
  updateProfile(id: string, patch: Partial<SiteProfile>): SiteProfile | null;
  findTemplate(siteProfileId: string, pathPattern: string): PageTemplate | null;
  createTemplate(input: {
    siteProfileId: string;
    pathPattern: string;
    semanticName: string;
    identityParams?: string[];
  }): PageTemplate;
  getTemplate(id: string): PageTemplate | null;
  listTemplates(siteProfileId: string): PageTemplate[];
  updateTemplate(id: string, patch: Partial<PageTemplate>): PageTemplate | null;
  upsertInstance(templateId: string, normalizedUrl: string, identityValues: Record<string, string>): PageInstance;
  listInstances(templateId: string, activeOnly?: boolean): PageInstance[];
  getInstance(id: string): PageInstance | null;
  deactivateAllInstances(templateId: string): number;
  updateInstanceFingerprint(id: string, fingerprint: string): void;
  updateInstanceFeatures(id: string, features: string[]): void;
  getRun(id: string): Run | null;
  updateRun(
    id: string,
    patch: Partial<{
      status: RunStatus;
      approvedTemplateIds: string[];
      startedAt: string | null;
      finishedAt: string | null;
      stats: RunStats;
      error: string | null;
    }>,
  ): Run | null;
  previousCompletedRun(siteProfileId: string, beforeCreatedAt: string): Run | null;
  createJob(runId: string, pageInstanceId: string): QAJob;
  updateJob(
    id: string,
    patch: Partial<{
      status: QAJobStatus;
      levelsExecuted: CheckLevel[];
      durationMs: number;
      retryCount: number;
      error: string | null;
    }>,
  ): void;
  listJobs(runId: string): QAJob[];
  createFinding(input: {
    qaJobId: string;
    runId: string;
    level: CheckLevel;
    checkId: string;
    verdict: Verdict;
    detail: Record<string, unknown>;
    screenshotKey?: string | null;
    traceKey?: string | null;
  }): Finding;
  listFindings(
    runId: string,
    filters?: { verdict?: string; level?: string; templateId?: string; diffTag?: string },
  ): Finding[];
  setFindingDiffTag(id: string, tag: DiffTag): void;
  upsertSummary(input: {
    runId: string;
    audience: 'BUSINESS' | 'JIRA_DRAFT';
    status: AISummary['status'];
    content?: unknown;
    model?: string | null;
  }): void;
  createLinkCheck(input: {
    runId: string;
    sourceInstanceId: string | null;
    targetUrl: string;
    category: LinkCategory;
    httpStatus: number | null;
    redirectChain: string[];
    reachable: boolean;
  }): void;
  updateLinkCheck(id: string, r: { status: number | null; redirectChain: string[]; reachable: boolean }): void;
  hasLinkCheck(runId: string, targetUrl: string): boolean;
  listLinkChecks(runId: string): LinkCheck[];
}

export interface WorkerDeps {
  repo: WorkerRepo;
  /** SSE 허브로 진행 이벤트 전달 */
  emit(event: { type: string; runId: string; [key: string]: unknown }): void;
  /** 스크린샷·Trace 저장 루트 디렉터리 */
  storageDir: string;
  log(message: string): void;
}
