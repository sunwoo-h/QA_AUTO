/**
 * OneWeb QA 자동화 — 도메인 타입 정의 (PRD 5장 데이터 모델 기준)
 */

export type ScopeLevel = 'QUICK' | 'CORE' | 'EXTENDED' | 'FULL';

export type RunStatus =
  | 'PENDING'
  | 'DISCOVERING'
  | 'AWAITING_APPROVAL'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELED';

export type QAJobStatus = 'QUEUED' | 'RUNNING' | 'DONE' | 'ERROR' | 'SKIPPED_UNCHANGED';

export type CheckLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';

export type Verdict = 'PASS' | 'FAIL' | 'DATA_ISSUE' | 'NEEDS_REVIEW';

export type DiffTag = 'NEW_FAIL' | 'RESOLVED' | 'PERSISTENT';

export type LinkCategory = 'ONEWEB_IN_SCOPE' | 'ONEWEB_OUT_SCOPE' | 'LEGACY' | 'EXTERNAL';

export type SamplingStrategy = 'ALL' | 'SAMPLE_N';

/** 범위 → 실행 레벨 매핑 (FR-4.1) */
export const SCOPE_LEVELS: Record<ScopeLevel, CheckLevel[]> = {
  QUICK: ['L0', 'L1'],
  CORE: ['L0', 'L1', 'L2'],
  EXTENDED: ['L0', 'L1', 'L2', 'L3'],
  FULL: ['L0', 'L1', 'L2', 'L3', 'L4'],
};

/** path별 파라미터 규칙 (Site Profile paramRules) */
export interface ParamRules {
  /** 기본 noise param에 추가할 패턴 (glob: utm_* 형태 지원) */
  extraNoiseParams?: string[];
  /** 기본 noise 목록에서 제외할 파라미터 */
  keepParams?: string[];
  /** pathPattern별 identity param 강제 지정 */
  identityByPath?: Record<string, string[]>;
}

export interface SafetyCaps {
  maxDepth: number;
  maxPagesTotal: number;
  maxInstancesPerTemplate: number;
  requestDelayMs: number;
  concurrency: number;
  /** L0 응답 시간 임계치(ms) 초과 시 NEEDS_REVIEW */
  responseTimeThresholdMs: number;
  /** SPA 클릭 탐색: 페이지당 최대 클릭 수 (0 = 클릭 탐색 끔) */
  maxClicksPerPage: number;
  /** SPA 클릭 탐색: 같은 템플릿에서 클릭 탐색을 수행할 페이지 수.
   *  동일 템플릿은 클릭 요소 구성이 같아 몇 곳만 눌러봐도 충분하지만,
   *  페이지마다 목적지가 다른 유형(예: 차종별 견적 페이지)은 값을 키우면 수집 폭이 넓어진다. */
  explorePagesPerTemplate: number;
}

export const DEFAULT_SAFETY_CAPS: SafetyCaps = {
  maxDepth: 3,
  maxPagesTotal: 500,
  maxInstancesPerTemplate: 100,
  requestDelayMs: 500,
  concurrency: 3,
  responseTimeThresholdMs: 10000,
  maxClicksPerPage: 120,
  explorePagesPerTemplate: 2,
};

/** DATA_ISSUE 시그니처 (FR-5.2) */
export interface DataIssueSignature {
  id: string;
  /** 페이지 본문에서 찾을 텍스트 (부분 일치) */
  text?: string;
  /** 존재하면 DATA_ISSUE로 보는 셀렉터 */
  selector?: string;
  description?: string;
}

export interface SiteProfile {
  id: string;
  name: string;
  baseUrl: string;
  /** 탐색을 시작할 URL 목록 — 비어 있으면 baseUrl 하나로 간주 */
  startUrls: string[];
  locale: string;
  scopeRules: { include: string[]; exclude: string[] };
  paramRules: ParamRules;
  selectorOverrides: Record<string, string>;
  dataIssueSignatures: DataIssueSignature[];
  legacyDomains: string[];
  safetyCaps: SafetyCaps;
  ignoreRobots: boolean;
  skipUnchanged: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PageTemplate {
  id: string;
  siteProfileId: string;
  pathPattern: string;
  semanticName: string;
  identityParams: string[];
  checkScenarios: CheckScenarios;
  samplingStrategy: SamplingStrategy;
  sampleSize: number;
  createdAt: string;
  updatedAt: string;
}

export interface PageInstance {
  id: string;
  templateId: string;
  normalizedUrl: string;
  identityValues: Record<string, string>;
  firstSeenAt: string;
  lastSeenAt: string;
  isActive: boolean;
  contentFingerprint: string | null;
}

export interface Run {
  id: string;
  siteProfileId: string;
  scopeLevel: ScopeLevel;
  status: RunStatus;
  triggeredBy: 'MANUAL' | 'SCHEDULED';
  startUrls: string[];
  /** 정밀 재검사 Run이면 대상 페이지 정보 (탐색·승인 없이 1페이지만 딥 스캔) */
  deepTarget?: { instanceId: string; url: string; originRunId: string | null } | null;
  approvedTemplateIds: string[];
  startedAt: string | null;
  finishedAt: string | null;
  stats: RunStats;
  error: string | null;
  createdAt: string;
}

export interface RunStats {
  total: number;
  pass: number;
  fail: number;
  dataIssue: number;
  needsReview: number;
  jobsTotal: number;
  jobsDone: number;
}

export interface QAJob {
  id: string;
  runId: string;
  pageInstanceId: string;
  status: QAJobStatus;
  levelsExecuted: CheckLevel[];
  durationMs: number | null;
  retryCount: number;
  error: string | null;
}

export interface Finding {
  id: string;
  qaJobId: string;
  runId: string;
  level: CheckLevel;
  checkId: string;
  verdict: Verdict;
  detail: Record<string, unknown>;
  screenshotKey: string | null;
  traceKey: string | null;
  diffTag: DiffTag | null;
}

export interface AISummary {
  id: string;
  runId: string;
  audience: 'BUSINESS' | 'JIRA_DRAFT';
  status: 'PENDING' | 'DONE' | 'FAILED' | 'SKIPPED';
  content: unknown;
  model: string | null;
  generatedAt: string | null;
}

export interface LinkCheck {
  id: string;
  runId: string;
  sourceInstanceId: string | null;
  targetUrl: string;
  category: LinkCategory;
  httpStatus: number | null;
  redirectChain: string[];
  reachable: boolean;
}

export interface Schedule {
  id: string;
  siteProfileId: string;
  cron: string;
  scopeLevel: ScopeLevel;
  enabled: boolean;
  lastRunAt: string | null;
}

/* ---------- 선언형 검사 정의 (FR-4.2) ---------- */

export interface L2Check {
  checkId: string;
  /** CSS 셀렉터로 대상 지정 (targetText와 둘 중 하나 필수) */
  selector?: string;
  /** 화면에 보이는 텍스트로 대상 지정 — 비개발자용 (셀렉터 불필요) */
  targetText?: string;
  required?: boolean;
}

export interface L3Check {
  checkId: string;
  selector?: string;
  /** 화면에 보이는 텍스트로 대상 지정 — 비개발자용 */
  targetText?: string;
  /** "currency:EUR" | "notEmpty" 등 */
  rule?: string;
}

/**
 * L4 스텝 액션 화이트리스트.
 * NG1/NFR-1: submit·개인정보 입력(type/fill) 계열은 스키마 자체에 존재하지 않는다.
 */
export const ALLOWED_L4_ACTIONS = [
  'click',
  'hover',
  'waitForUrl',
  'waitForSelector',
  'assertVisible',
  'assertText',
  'scrollIntoView',
] as const;

export type L4Action = (typeof ALLOWED_L4_ACTIONS)[number];

export interface L4Step {
  action: L4Action;
  selector?: string;
  /** 화면에 보이는 텍스트로 대상 지정 (selector 대안) — 예: "요약 보기" 버튼 */
  targetText?: string;
  pattern?: string;
  /** assertText 전용: 기대 문구 */
  text?: string;
  timeoutMs?: number;
}

export interface L4Scenario {
  scenario: string;
  steps: L4Step[];
}

export interface CheckScenarios {
  L2?: L2Check[];
  L3?: L3Check[];
  L4?: L4Scenario[];
}

/* ---------- Discovery 결과 ---------- */

export interface DiscoveredTemplate {
  pathPattern: string;
  semanticName: string;
  identityParamCandidates: string[];
  instances: { normalizedUrl: string; identityValues: Record<string, string> }[];
  isNew: boolean;
}
