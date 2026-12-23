/**
 * OneWeb QA 자동화 — 도메인 타입 정의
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

export type CheckLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4' | 'AI_GUIDE';

export type Verdict = 'PASS' | 'FAIL' | 'DATA_ISSUE' | 'NEEDS_REVIEW';

export type DiffTag = 'NEW_FAIL' | 'RESOLVED' | 'PERSISTENT';

export type LinkCategory = 'ONEWEB_IN_SCOPE' | 'ONEWEB_OUT_SCOPE' | 'LEGACY' | 'EXTERNAL';

export type SamplingStrategy = 'ALL' | 'SAMPLE_N';

/** 프로덕트 가이드(AI) 검사를 그 유형의 어느 페이지에 적용할지.
 *  REPRESENTATIVE(기본): 유형에 나타나는 모든 화면 요소를 한 번씩 포함하는 최소한의 대표 페이지만 검사
 *  ALL: 검사 대상 페이지 전부.  규칙 기반 검사(L0~L4)에는 영향을 주지 않는다 - 그쪽은 samplingStrategy를 따른다. */
export type GuideSampling = 'REPRESENTATIVE' | 'ALL';

/** 범위 → 실행 레벨 매핑 */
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
  /** 승인된 경로 병합 그룹 (구조 지문 제안 → 사용자 승인) — 나열된 경로들을 하나의 페이지 유형으로 취급.
   *  프로필별로 보관되며, 저장 이후의 탐색은 이 규칙으로 결정적으로 동작한다. */
  pathMergeGroups?: string[][];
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

/** DATA_ISSUE 시그니처 */
export interface DataIssueSignature {
  id: string;
  /** 페이지 본문에서 찾을 텍스트 (부분 일치) */
  text?: string;
  /** 존재하면 DATA_ISSUE로 보는 셀렉터 */
  selector?: string;
  description?: string;
}

/** 프로덕트 가이드 바인딩 — 페이지 유형(pathPattern)에 Confluence 가이드 문서를 연결한다.
 *  바인딩이 걸린 유형의 페이지에서만 AI 가이드 검사(AI_GUIDE 레벨)가 실행된다. */
export interface GuideBinding {
  /** 표시용 이름 (예: "Home 영역 가이드") */
  label: string;
  /** 적용할 페이지 유형의 pathPattern 글롭 목록 (예: "/it", "/it/index") — '*'는 한 세그먼트 */
  appliesTo: string[];
  /** 가이드 원문 소스 — Confluence 페이지 ID(REST, 토큰 필요) 또는 로컬 파일명(storage/guides/).
   *  includeChildren이 true면 해당 Confluence 페이지의 직계 하위 페이지도 함께 로드한다
   *  (깊이 1단계 — 가이드에 하위 문서가 추가되면 다음 실행부터 자동 반영).
   *  confluenceFolderId는 Confluence 폴더 ID - 그 폴더 안의 페이지를 모두 로드한다 (폴더 자체는 본문이 없다).
   *  한 프로덕트 가이드가 페이지별 폴더로 나뉘어 있을 때(예: Configurator의 Model List / Build Yours) 폴더 단위로 연결하는 데 쓴다. */
  sources: { confluencePageId?: string; includeChildren?: boolean; confluenceFolderId?: string; file?: string; title?: string }[];
  /** 이 가이드를 어떤 방식으로 검사할지 (실제 적용값은 guideModeOf로 읽는다).
   *  page(기본): 화면 그대로 검사 - 그 유형의 페이지 본문으로 판정 (본문 컴포넌트 가이드)
   *  interactive: 펼쳐서 검사 - 헤더 또는 푸터의 메뉴를 하나씩 열어 판정 (공통 영역 가이드, Run당 1회).
   *    헤더인지 푸터인지는 가이드 이름과 문서 제목에서 자동 판별한다.
   *  'header'는 interactive의 옛 이름, 'both'는 없어진 선택지로 page로 처리한다 (옛 설정 호환). */
  scope?: 'page' | 'interactive' | 'both' | 'header';
}

/** 가이드 연결의 실제 검사 방식. 값이 없거나 옛 값('both')이면 본문 검사로 본다. */
export function guideModeOf(b: Pick<GuideBinding, 'scope'>): 'page' | 'interactive' {
  return b.scope === 'interactive' || b.scope === 'header' ? 'interactive' : 'page';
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
  /** 프로덕트 가이드 바인딩 — 비어 있으면 AI 가이드 검사 없음 */
  guideBindings: GuideBinding[];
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
  guideSampling: GuideSampling;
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
  /** 탐색 때 수집한 화면 요소 목록 (버튼 종류·선택 묶음 등) - 대표 페이지 선정에 쓴다. 수집 전이면 null */
  structureFeatures: string[] | null;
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
  /** 이번 탐색에서 새로 발견된 유형 이름 목록 (승인 화면 안내용) */
  newTemplates?: string[];
  /** 프로덕트 가이드 검사의 H-Chat 토큰 사용량 합계 (실측) */
  guideTokens?: { inputTokens: number; outputTokens: number; calls: number };
  /** 레이트 리밋 백오프 진행 상태 — 대기 중에는 탐색 진행이 멈추므로 "멈춘 것"과 구분해 보여준다.
   *  untilEpochMs가 현재 시각보다 미래면 대기 중. 재개 시 untilEpochMs를 0으로 되돌린다. */
  rateLimitBackoff?: { untilEpochMs: number; waitSec: number; count: number; max: number };
  /** 탐색 방문 시도 수 (성공+실패) */
  crawlAttempts?: number;
  /** 탐색 중 페이지 로드 실패 수 — 크면 WAF 차단·부하 설정 문제 신호 */
  crawlFailures?: number;
  /** 사이트맵에서 시드로 병합된 URL 수 — 0이면 사이트맵 부재 또는 로드 실패 */
  sitemapSeeded?: number;
  /** 이 탐색이 "링크 오류 페이지 제외" 모드로 수행되었는지 (페이지 목록 추출용 옵션) */
  excludeErrorPages?: boolean;
  /** 탐색 중 주기 저장되는 진행 스냅샷 — 실행이 멈췄을 때 마지막 위치 확인용 */
  queueRemaining?: number;
  lastCrawledUrl?: string;
  /** 링크 오류(HTTP 4xx/5xx)로 인벤토리에서 제외된 페이지 수 */
  excludedErrorPages?: number;
  /** 구조 지문 병합 제안 — 각 항목은 하나의 유형으로 묶자고 제안된 경로 목록 (승인 시 프로필 규칙으로 저장) */
  structureMergeProposals?: string[][];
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

/* ---------- 선언형 검사 정의 ---------- */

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
 * 안전 원칙: submit·개인정보 입력(type/fill) 계열은 스키마 자체에 존재하지 않는다.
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
