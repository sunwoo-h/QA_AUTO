/**
 * AI 요약 레이어 (FR-7.x)
 * - Run COMPLETED 후 비동기 후처리로만 동작 (실행 경로 밖, 4.1 설계 원칙)
 * - 판정(verdict)은 절대 변경하지 않음 — 프롬프트 명시 + 후처리 검증 (FR-7.5, NG2)
 * - JSON 파싱 실패 시 1회 재시도, 그래도 실패하면 규칙 기반 리포트만 노출 (FR-7.4)
 */
import Anthropic from '@anthropic-ai/sdk';
import { createAiClient } from './ai-client.js';
import { chromium } from 'playwright';
import { ALLOWED_L4_ACTIONS, GT_CATALOG, validateCheckScenarios, type CheckScenarios, type Finding } from '@oneweb-qa/shared';
import type { WorkerDeps } from './deps.js';
import { autoScroll, dismissConsentBanners } from './explore.js';

/** 모듈 로드 시점이 아니라 호출 시점에 환경변수를 읽는다 — ESM import가 dotenv.config()보다
 *  먼저 평가되므로, 상수로 캡처하면 .env의 ANTHROPIC_MODEL이 무시된다. */
const modelId = () => process.env.ANTHROPIC_MODEL ?? 'claude-opus-5';

/** Jira 티켓 초안 생성 여부 — 추후 업데이트 예정이라 잠시 꺼둠 (생성 로직은 유지, true로 바꾸면 복귀).
 *  UI 쪽 스위치는 RunPage.tsx의 SHOW_JIRA_DRAFT. */
const ENABLE_JIRA_DRAFT = false;

interface FindingForAI {
  id: string;
  page: string;
  semanticName: string;
  level: string;
  checkId: string;
  verdict: string;
  /** 요약 보고 우선순위 (1=긴급, 2=높음, 3=일반) — 판정(verdict)과는 별개 */
  urgency: 1 | 2 | 3;
  detail: unknown;
  hasScreenshot: boolean;
}

/** ---- 요약 긴급도 ----
 * AI 요약이 모든 문제를 균등하게 나열하지 않도록, checkId 계열별로 "보고 우선순위"를 부여한다.
 * 판정(verdict)은 건드리지 않으며 어디까지나 요약에서 무엇을 앞세울지의 기준이다.
 * 기준은 잠정이고 사이트에 종속되지 않는 검사 계열(checkId 접두어) 단위다 — 아래 표만 고치면 조정된다.
 *  1 = 긴급: 페이지 접속 불가·오류 응답(404/5xx), 공통 내비게이션 깨진 링크, 콘솔·스크립트 오류
 *  2 = 높음: 이미지 정합성 (깨짐·placeholder·의심·중복, 오버레이 안 이미지 포함)
 *  3 = 일반: 그 외 전부 (성능·리다이렉트·텍스트 placeholder·구조·동선·커스텀 검사 등)
 */
const URGENCY_PREFIXES: [prefix: string, urgency: 1 | 2][] = [
  ['http.reachable', 1],
  ['http.status', 1],
  ['chrome.link', 1],
  ['console.error', 1],
  ['js.exception', 1],
  ['image.', 2],
  ['overlay.image.', 2],
];
const urgencyOf = (checkId: string): 1 | 2 | 3 =>
  URGENCY_PREFIXES.find(([prefix]) => checkId.startsWith(prefix))?.[1] ?? 3;

/** 모델에 넘길 문제 항목 상한 — 긴급도 1·2를 먼저 채우고, 3은 소량만 참고용으로 첨부 */
const MAX_PROBLEMS_FOR_AI = 120;
const MAX_LOW_URGENCY_FOR_AI = 30;

export async function generateAISummaries(deps: WorkerDeps, runId: string): Promise<void> {
  const { repo, emit, log } = deps;

  if (!process.env.ANTHROPIC_API_KEY) {
    repo.upsertSummary({ runId, audience: 'BUSINESS', status: 'SKIPPED' });
    repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'SKIPPED' });
    log('ANTHROPIC_API_KEY 미설정 - AI 요약 스킵 (규칙 기반 리포트는 정상 제공)');
    return;
  }

  const run = repo.getRun(runId);
  if (!run) return;
  const profile = repo.getProfile(run.siteProfileId);
  const findings = repo.listFindings(runId);

  // 시맨틱 명칭 매핑 (G4: 리포트는 시맨틱 명칭 기반으로 안내)
  const jobToMeta = new Map<string, { url: string; semanticName: string }>();
  for (const job of repo.listJobs(runId)) {
    const instance = repo.getInstance(job.pageInstanceId);
    if (!instance) continue;
    const template = repo.getTemplate(instance.templateId);
    jobToMeta.set(job.id, {
      url: instance.normalizedUrl,
      semanticName: template?.semanticName ?? instance.normalizedUrl,
    });
  }

  const problems: FindingForAI[] = findings
    .filter((f) => f.verdict !== 'PASS')
    .map((f) => ({
      id: f.id,
      page: jobToMeta.get(f.qaJobId)?.url ?? '',
      semanticName: jobToMeta.get(f.qaJobId)?.semanticName ?? '',
      level: f.level,
      checkId: f.checkId,
      verdict: f.verdict,
      urgency: urgencyOf(f.checkId),
      detail: f.detail,
      hasScreenshot: !!f.screenshotKey,
    }));

  // 긴급도 우선 정렬 (같은 긴급도 안에서는 판정 심각도 순) 후, 긴급도 1·2를 먼저 상한까지 채운다.
  // 긴급도 3은 남는 자리에 소량만 첨부해 토큰을 아끼고, 나머지는 건수로만 전달한다.
  const severityOrder: Record<string, number> = { FAIL: 0, DATA_ISSUE: 1, NEEDS_REVIEW: 2 };
  const sortedProblems = [...problems].sort(
    (a, b) => a.urgency - b.urgency || (severityOrder[a.verdict] ?? 9) - (severityOrder[b.verdict] ?? 9),
  );
  const highUrgency = sortedProblems.filter((p) => p.urgency <= 2).slice(0, MAX_PROBLEMS_FOR_AI);
  const lowUrgency = sortedProblems
    .filter((p) => p.urgency === 3)
    .slice(0, Math.max(0, Math.min(MAX_LOW_URGENCY_FOR_AI, MAX_PROBLEMS_FOR_AI - highUrgency.length)));
  const problemsForAI = [...highUrgency, ...lowUrgency];

  const verdictCounts = {
    pass: findings.filter((f) => f.verdict === 'PASS').length,
    fail: findings.filter((f) => f.verdict === 'FAIL').length,
    dataIssue: findings.filter((f) => f.verdict === 'DATA_ISSUE').length,
    needsReview: findings.filter((f) => f.verdict === 'NEEDS_REVIEW').length,
  };

  repo.upsertSummary({ runId, audience: 'BUSINESS', status: 'PENDING' });
  repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'PENDING' });

  const client = createAiClient();
  const context = {
    site: profile?.name ?? '',
    baseUrl: profile?.baseUrl ?? '',
    scopeLevel: run.scopeLevel,
    verdictCounts,
    diffSummary: {
      newFails: findings.filter((f) => f.diffTag === 'NEW_FAIL').length,
      resolved: findings.filter((f) => f.diffTag === 'RESOLVED').length,
      persistent: findings.filter((f) => f.diffTag === 'PERSISTENT').length,
    },
    urgencyGuide:
      'urgency 1=긴급(접속 불가·오류 응답·공통 내비 깨진 링크·콘솔/스크립트 오류), 2=높음(이미지 정합성), 3=일반(그 외)',
    urgencyCounts: {
      urgent: problems.filter((p) => p.urgency === 1).length,
      high: problems.filter((p) => p.urgency === 2).length,
      normal: problems.filter((p) => p.urgency === 3).length,
    },
    problems: problemsForAI,
    /** 토큰 절약을 위해 problems에서 생략된 긴급도 3 항목 수 (요약에는 집계로만 반영) */
    omittedNormalProblems: problems.length - problemsForAI.length,
  };

  // ---- 비즈니스 요약 ----
  try {
    const businessSchemaHint = `{
  "overview": "전체 요약 2-3문장 (한국어)",
  "verdictCounts": { "pass": number, "fail": number, "dataIssue": number, "needsReview": number },
  "byArea": [{ "semanticName": "페이지 명칭", "summary": "쉬운 문장으로 문제 설명", "userImpact": "예상 사용자 영향", "verdict": "FAIL|DATA_ISSUE|NEEDS_REVIEW" }],
  "recommendations": ["권장 확인 사항·후속 조치"],
  "verdictGuide": "FAIL/DATA_ISSUE/NEEDS_REVIEW 구분 안내 1-2문장"
}`;
    const business = await callWithJsonRetry(client, {
      system:
        '너는 웹 QA 결과를 비즈니스 담당자용으로 설명하는 보조 도구다. ' +
        '판정(verdict)은 이미 규칙 엔진이 확정했다. 절대 판정을 변경·재해석·재분류하지 마라. ' +
        'verdictCounts는 입력의 verdictCounts를 그대로 복사해라. ' +
        '각 문제에는 urgency(1=긴급, 2=높음, 3=일반)가 부여되어 있다. ' +
        'overview·byArea·recommendations는 urgency 1과 2 항목 위주로 작성하고, ' +
        'urgency 3 항목은 개별 나열하지 말고 전체 건수와 성격을 한 문장으로만 집계해 언급해라. ' +
        '기술 용어를 비전문가가 이해할 수 있는 쉬운 한국어 문장으로 변환하고, 반드시 유효한 JSON만 출력해라. ' +
        '문장에 긴 줄표(U+2014) 기호를 쓰지 말고 쉼표나 마침표로 끊어 써라.',
      user: `다음 QA 실행 결과를 바탕으로 아래 JSON 스키마에 맞는 비즈니스 요약을 작성해라. 긴급도가 높은 문제 위주로 요약해라.\n스키마:\n${businessSchemaHint}\n\n입력 데이터:\n${JSON.stringify(context, null, 2)}`,
    });
    // verdict 변조 검증 (FR-7.5, AC-9): 집계 수치가 원본과 일치해야 함
    const counts = (business as { verdictCounts?: Record<string, number> }).verdictCounts;
    if (
      !counts ||
      counts.fail !== verdictCounts.fail ||
      counts.dataIssue !== verdictCounts.dataIssue ||
      counts.needsReview !== verdictCounts.needsReview ||
      counts.pass !== verdictCounts.pass
    ) {
      throw new Error('verdict 집계 불일치 - AI 출력 검증 실패 (FR-7.5)');
    }
    repo.upsertSummary({ runId, audience: 'BUSINESS', status: 'DONE', content: business, model: modelId() });
    emit({ type: 'summary.done', runId, audience: 'BUSINESS' });
  } catch (err) {
    repo.upsertSummary({ runId, audience: 'BUSINESS', status: 'FAILED', content: { error: (err as Error).message } });
    log(`비즈니스 요약 실패: ${(err as Error).message}`);
  }

  // ---- Jira 티켓 초안 (FAIL 항목만, FR-7.3) ----
  if (!ENABLE_JIRA_DRAFT) {
    // 추후 업데이트 예정 — AI 호출 없이 스킵 처리 (UI 탭에는 안내 문구 표시)
    repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'SKIPPED' });
    return;
  }
  try {
    const failFindings = sortedProblems.filter((p) => p.verdict === 'FAIL');
    if (failFindings.length === 0) {
      repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'DONE', content: { tickets: [] }, model: modelId() });
    } else {
      const jiraSchemaHint = `{
  "tickets": [{
    "findingIds": ["원본 finding id"],
    "title": "[QA] 간결한 제목 (한국어)",
    "description": "문제 설명",
    "reproSteps": ["재현 경로 단계"],
    "evidence": "증적 안내 (스크린샷 존재 여부 언급)",
    "severity": "High|Medium|Low"
  }]
}`;
      const jira = await callWithJsonRetry(client, {
        system:
          '너는 QA FAIL 결과를 Jira 티켓 초안으로 정리하는 보조 도구다. ' +
          'FAIL 판정 항목만 티켓으로 만들고, 판정 자체를 바꾸지 마라. 같은 원인으로 보이는 항목은 하나의 티켓으로 묶어라. ' +
          '반드시 유효한 JSON만 출력해라.',
        user: `다음 FAIL 항목들로 Jira 티켓 초안을 작성해라.\n스키마:\n${jiraSchemaHint}\n\nFAIL 항목:\n${JSON.stringify(failFindings, null, 2)}`,
      });
      // 검증: 티켓의 findingIds가 실제 FAIL finding만 참조하는지 (FR-7.5)
      const failIds = new Set(failFindings.map((f) => f.id));
      const tickets = (jira as { tickets?: { findingIds?: string[] }[] }).tickets ?? [];
      for (const ticket of tickets) {
        ticket.findingIds = (ticket.findingIds ?? []).filter((id) => failIds.has(id));
      }
      repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'DONE', content: { tickets }, model: modelId() });
    }
    emit({ type: 'summary.done', runId, audience: 'JIRA_DRAFT' });
  } catch (err) {
    repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'FAILED', content: { error: (err as Error).message } });
    log(`Jira 초안 생성 실패: ${(err as Error).message}`);
  }
}

/** JSON 강제 + 파싱 실패 시 1회 재시도 (FR-7.4) */
async function callWithJsonRetry(
  client: Anthropic,
  prompt: { system: string; user: string },
): Promise<unknown> {
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const userContent =
      attempt === 0
        ? prompt.user
        : `${prompt.user}\n\n[재시도] 직전 출력이 JSON 파싱에 실패했다 (${lastError}). 코드펜스·설명 없이 순수 JSON 객체만 출력해라.`;
    const response = await client.messages.create({
      model: modelId(),
      max_tokens: 8000,
      system: prompt.system,
      messages: [{ role: 'user', content: userContent }],
    });
    // 안전 분류기가 요청을 거절한 경우 (Claude Opus 5+) — 본문이 비므로 재시도 대신 즉시 실패 처리
    if (response.stop_reason === 'refusal') {
      throw new Error('모델이 요청 처리를 거절했습니다 (stop_reason: refusal)');
    }
    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    try {
      return JSON.parse(stripCodeFence(text));
    } catch (err) {
      lastError = (err as Error).message.slice(0, 200);
    }
  }
  throw new Error(`JSON 파싱 실패 (재시도 포함 2회): ${lastError}`);
}

function stripCodeFence(text: string): string {
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  return (match ? match[1] : text).trim();
}

/* ================= AI 시맨틱 이름 초안 (G4 보조) =================
   새로 발견된 페이지 유형에 한국어 이름 초안을 배치 1회 호출로 생성한다.
   - 이름은 표시용일 뿐 판정·샘플링에 영향 없음 (AI는 초안만, 설정에서 수정 가능)
   - 실패·키 없음 시 null 반환 → 호출부는 규칙 기반 이름을 유지 (탐색은 AI 없이도 완결)
   - 이미 만들어진 유형은 다시 이름 짓지 않는다 (사용자 수정 보존 + 실행 간 안정성) */

interface TemplateNamingItem {
  pathPattern: string;
  /** 해당 유형에서 수집한 페이지 <title>/H1 표본 (최대 3개) */
  samples: string[];
}

export async function suggestTemplateNames(args: {
  items: TemplateNamingItem[];
  siteName: string;
  baseUrl: string;
  locale: string;
}): Promise<Record<string, string> | null> {
  if (!process.env.ANTHROPIC_API_KEY || args.items.length === 0) return null;
  try {
    const client = createAiClient();
    const system =
      '너는 웹사이트 QA 도구의 페이지 유형 인벤토리에 붙일 짧은 한국어 이름을 짓는다.\n' +
      '- 경로 패턴과 페이지 제목 표본을 보고 그 유형이 "어떤 페이지"인지 2~5어절 한국어 명사구로 짓는다 (예: "모델 상세 페이지", "서비스 예약 신청", "차량 갤러리")\n' +
      '- 경로의 * 는 와일드카드다: 값만 다른 여러 페이지가 병합된 유형이므로 개별 값이 아니라 유형 전체를 표현한다\n' +
      '- 현지어(독일어·이탈리아어 등) 경로·제목은 한국어로 의역한다. 브랜드명·사이트 공통 접미사는 생략한다\n' +
      '- 확신이 없으면 경로 마지막 세그먼트를 한국어로 옮긴 무난한 이름을 쓴다\n' +
      '- 출력은 코드펜스·설명 없이 순수 JSON 객체만: {"names": {"<pathPattern>": "<이름>"}}';
    const user =
      `사이트: ${args.siteName} (${args.baseUrl}, locale ${args.locale})\n` +
      '다음 페이지 유형들의 한국어 이름을 지어라.\n\n' +
      JSON.stringify(
        args.items.map((i) => ({ pathPattern: i.pathPattern, pageTitles: i.samples })),
        null,
        2,
      );
    const out = await callWithJsonRetry(client, { system, user });
    const names = (out as { names?: Record<string, unknown> }).names;
    if (!names || typeof names !== 'object') return null;
    const result: Record<string, string> = {};
    for (const item of args.items) {
      const name = names[item.pathPattern];
      if (typeof name === 'string' && name.trim() && name.trim().length <= 40) {
        result[item.pathPattern] = name.trim();
      }
    }
    return Object.keys(result).length > 0 ? result : null;
  } catch (err) {
    // 실패 사유를 서버 콘솔에 남긴다 (예: H-Chat 내부망 밖 403) — 탐색 자체는 계속된다
    console.log(`[worker] AI 이름 초안 호출 실패: ${(err as Error).message.slice(0, 200)}`);
    return null;
  }
}

/* ================= GT 현지어 사전 생성 (AI는 번역까지만) =================
   내부 기준표의 영어 어휘(유형명+비고)를 프로필 언어의 유의어로 확장한다.
   1회 생성 후 파일로 캐시되며, 이후 판정은 AI 없이 결정적 규칙으로만 동작한다. */

export async function translateGtDictionary(args: {
  seed: Record<string, string[]>;
  typeNames: Record<string, string>;
  locale: string;
  siteName: string;
}): Promise<{ dictionary: Record<string, string[]> | null; error?: string }> {
  if (!process.env.ANTHROPIC_API_KEY) return { dictionary: null, error: 'ANTHROPIC_API_KEY 미설정' };
  try {
    const client = createAiClient();
    const system =
      '너는 자동차 브랜드 웹사이트 QA 도구의 다국어 판단 사전을 만든다.\n' +
      '각 페이지 유형(Global Template)의 영어 어휘를 대상 언어로 번역하라.\n' +
      '이 어휘는 페이지 제목·소제목과 대조해 유형을 판정하는 데 쓰이므로, 정밀도가 최우선이다.\n' +
      '규칙:\n' +
      `- 대상 언어: ${args.locale} (해당 국가 자동차 웹사이트의 실제 표기)\n` +
      '- 각 영어 어휘의 가장 정확한 번역 1개만 제시하라 (유의어 남발 금지 - 흔한 단어는 오판을 만든다)\n' +
      '- **그 유형에서만 쓰이는 변별력 있는 표현만** 넣어라. 여러 유형·일반 페이지에 흔히 등장하는 단어\n' +
      '  (예: "정보", "서비스", "안내", "더보기", "자세히", 화폐 단위, "부터/from")는 절대 넣지 마라\n' +
      '- 2어절 이상의 구체적 구문을 선호하라 (단일 일반명사는 오매칭 위험이 크다)\n' +
      '- 영어 원문은 포함하지 마라 (영어 시드는 시스템이 별도 유지)\n' +
      '- 확신 없으면 그 유형은 비워라 - 적게 넣는 것이 항상 낫다\n' +
      '- 출력은 코드펜스 없이 순수 JSON만: {"dictionary": {"<typeId>": ["현지어1", ...]}}';
    const user =
      `사이트: ${args.siteName}\n유형별 영어 어휘:\n` +
      JSON.stringify(
        Object.fromEntries(
          Object.entries(args.seed)
            .filter(([id]) => id !== 'home')
            .map(([id, terms]) => [id, { name: args.typeNames[id], terms }]),
        ),
        null,
        1,
      );
    const out = await callWithJsonRetry(client, { system, user });
    const dict = (out as { dictionary?: Record<string, unknown> }).dictionary;
    if (!dict || typeof dict !== 'object') return { dictionary: null, error: 'AI 출력 형식 오류' };
    const result: Record<string, string[]> = {};
    for (const [id, terms] of Object.entries(dict)) {
      if (!(id in args.seed) || !Array.isArray(terms)) continue;
      const clean = terms
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && t.length <= 50);
      if (clean.length) result[id] = [...new Set(clean)];
    }
    return { dictionary: result };
  } catch (err) {
    const message = (err as Error).message.slice(0, 200);
    console.log(`[worker] GT 사전 번역 실패: ${message}`);
    return { dictionary: null, error: message };
  }
}

/* ================= GT AI 보조 판정 (규칙 미분류 유형 한정) =================
   규칙(키워드) 판정이 못 잡은 페이지 유형에 대해서만, 탐색 때 수집한 "페이지 시그널
   번들"(제목·소제목·CTA·폼 유무 등)을 근거로 GT 유형 후보를 제안한다.
   - 결과는 어디까지나 "AI 제안"으로 별도 표기되며 규칙 판정을 덮어쓰지 않는다
   - 사용자가 버튼으로 실행할 때만 호출 (자동 실행 없음, AI 요약과 동일 원칙) */

export interface GtAiItem {
  pathPattern: string;
  url: string;
  signals: Record<string, unknown>;
}

export interface GtAiSuggestion {
  typeId: string | null;
  confidence: 'high' | 'low';
  reason: string;
}

/** 한 번의 호출에 넣는 항목 수 — 크면 모델이 근거를 항목 간에 복붙하는 경향이 관찰됨 */
const GT_AI_BATCH_SIZE = 12;

export async function suggestGtTypes(args: {
  items: GtAiItem[];
  siteName: string;
  baseUrl: string;
  locale: string;
}): Promise<{ suggestions: Record<string, GtAiSuggestion> | null; error?: string }> {
  if (!process.env.ANTHROPIC_API_KEY) return { suggestions: null, error: 'ANTHROPIC_API_KEY 미설정' };
  if (args.items.length === 0) return { suggestions: null };
  const validIds = new Set(GT_CATALOG.map((d) => d.id));
  const catalogDesc = GT_CATALOG.filter((d) => d.id !== 'home')
    .map((d) => `- ${d.id}: ${d.name}${d.remarks ? ` (하위 포함: ${d.remarks})` : ''}`)
    .join('\n');
  const system =
    '너는 자동차 브랜드 웹사이트의 페이지를 Global Template(GT) 유형으로 분류한다.\n' +
    '페이지의 언어·레이아웃이 아니라 "기능"으로 판단한다 - 시승 페이지는 어느 언어든 예약 폼이 있고, 딜러 찾기는 검색/지도가 있다.\n\n' +
    'GT 유형 목록 (이 목록의 정의에 정확히 부합할 때만 typeId를 부여한다):\n' + catalogDesc + '\n\n' +
    '다음은 GT가 아니다 - 해당하면 반드시 typeId를 null로 하고 localCategory에 기재하라:\n' +
    '- lead-form: 견적/오퍼 요청(Request Offer), 서비스·정비 예약(Book a Service), 상담 신청 등 리드 수집 폼\n' +
    '  (주의: 폼이 있다고 Contact Us가 아니다 - Contact Us는 일반 고객 문의 창구만 해당)\n' +
    '- used-cars: 중고차/인증중고차 관련 페이지\n' +
    '- finance: 금융/리스/할부 계산기·상품 안내 (목록이 있어도 PLP가 아니다)\n' +
    '- business-fleet: 법인/플릿/B2B/상용(PBV 솔루션 포함) 사업 페이지\n' +
    '- promotions: 프로모션·특가·캠페인 랜딩\n' +
    '- charging: 충전 서비스/월박스/충전 요금\n' +
    '- membership: 멤버십/회원 혜택\n' +
    '- other-local: 그 외 마켓 자체 페이지 (검색, 규제 고지, 뉴스레터 등)\n\n' +
    '판정 규칙:\n' +
    '- "가장 비슷한 유형"을 고르지 마라. 정의에 정확히 부합하지 않으면 null + localCategory가 정답이다.\n' +
    '- reason은 반드시 그 항목의 시그널(제목·CTA·폼)이나 URL에서 인용한 구체적 단서를 포함한 한국어 한 문장으로 쓴다.\n' +
    '  서로 다른 항목에 동일하거나 유사한 reason 문구를 반복하는 것을 금지한다 - 항목마다 개별적으로 판단하라.\n' +
    '- 시그널이 없는 항목(note에 "시그널 없음" 표기)은 URL 경로에 명백한 단서가 있을 때만 typeId를 부여하고, 아니면 null로 하라.\n' +
    '- 확신이 높으면 confidence "high", 조금이라도 애매하면 "low".\n' +
    '- 출력은 코드펜스·설명 없이 순수 JSON만:\n' +
    '  {"suggestions": {"<pathPattern>": {"typeId": "...또는 null", "localCategory": "...(typeId가 null일 때)", "confidence": "high|low", "reason": "..."}}}';

  try {
    const client = createAiClient();
    const result: Record<string, GtAiSuggestion> = {};
    for (let i = 0; i < Math.min(args.items.length, 96); i += GT_AI_BATCH_SIZE) {
      const batch = args.items.slice(i, i + GT_AI_BATCH_SIZE);
      const user =
        `사이트: ${args.siteName} (${args.baseUrl}, locale ${args.locale})\n` +
        '다음 페이지들을 분류하라.\n\n' +
        JSON.stringify(batch, null, 1);
      const out = await callWithJsonRetry(client, { system, user });
      const suggestions = (out as { suggestions?: Record<string, unknown> }).suggestions;
      if (!suggestions || typeof suggestions !== 'object') continue;
      for (const item of batch) {
        const raw = suggestions[item.pathPattern] as
          | (Partial<GtAiSuggestion> & { localCategory?: string })
          | undefined;
        if (!raw) continue;
        const typeId = typeof raw.typeId === 'string' && validIds.has(raw.typeId) ? raw.typeId : null;
        // 시그널 없이 URL만 보고 판정한 항목은 확신 등급을 신뢰하지 않는다 (강제 low)
        const urlOnly = !('title' in item.signals);
        const reason = typeof raw.reason === 'string' ? raw.reason.slice(0, 200) : '';
        result[item.pathPattern] = {
          typeId,
          confidence: raw.confidence === 'high' && !urlOnly ? 'high' : 'low',
          reason: typeId === null && raw.localCategory ? `[${String(raw.localCategory).slice(0, 30)}] ${reason}` : reason,
        };
      }
    }
    return { suggestions: Object.keys(result).length > 0 ? result : null };
  } catch (err) {
    const message = (err as Error).message.slice(0, 200);
    console.log(`[worker] GT AI 판정 호출 실패: ${message}`);
    return { suggestions: null, error: message };
  }
}

/* ================= AI 검사 시나리오 초안 (FR-7 확장) =================
   사용자의 한국어 요청 + 대표 페이지에서 관찰한 "실제 화면 텍스트"를 근거로
   checkScenarios 초안을 생성한다. 판정 규칙 자체는 만들지 않는다 - 어디까지나
   폼에 채워질 초안이며, 스키마 검증을 통과해야 하고 최종 저장은 사람이 한다. */

// 페이지에서 실제 관찰된 텍스트 수집 — 초안의 targetText가 실제 화면 문구와 일치하도록 근거 제공
// (tsx/esbuild 헬퍼 주입 문제를 피하기 위해 문자열 소스로 전달)
const PAGE_TEXT_SOURCE = `
(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden';
  };
  const clickables = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('a, button, [role="button"], [onclick]')) {
    if (!vis(el)) continue;
    const t = clean(el.innerText || el.textContent).slice(0, 60);
    if (!t || t.length < 2 || seen.has(t)) continue;
    seen.add(t);
    clickables.push(t);
    if (clickables.length >= 80) break;
  }
  const headings = [];
  for (const el of document.querySelectorAll('h1, h2, h3')) {
    if (!vis(el)) continue;
    const t = clean(el.innerText).slice(0, 80);
    if (t && !headings.includes(t)) headings.push(t);
    if (headings.length >= 20) break;
  }
  const prices = [];
  const priceRe = /([€$£₩]\\s?[\\d.,]+)|([\\d.,]+\\s?(€|원))/;
  for (const el of document.querySelectorAll('span, div, p, td, strong, b')) {
    if (prices.length >= 10) break;
    if (el.children.length > 2 || !vis(el)) continue;
    const t = clean(el.innerText).slice(0, 80);
    if (t && priceRe.test(t) && !prices.includes(t)) prices.push(t);
  }
  return { clickables, headings, prices };
})()
`;

interface ScenarioDraftResult {
  scenarios: CheckScenarios;
  /** 근거로 쓴 페이지 (없으면 페이지 관찰 없이 요청 문장만으로 생성됨) */
  contextUrl: string | null;
}

export async function generateScenarioDraft(args: {
  userRequest: string;
  pathPattern: string;
  semanticName: string;
  /** 대표 인스턴스 URL — 없으면 페이지 관찰 없이 생성 */
  instanceUrl: string | null;
  locale: string;
}): Promise<ScenarioDraftResult> {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY가 설정되지 않았습니다 - .env에 키를 넣고 서버를 재시작해 주세요.');
  }

  // ① 대표 페이지에서 실제 화면 텍스트 수집 (실패해도 초안 생성은 계속)
  interface PageTexts { clickables: string[]; headings: string[]; prices: string[] }
  let pageContext: PageTexts | null = null;
  if (args.instanceUrl) {
    let browser;
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(args.instanceUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await dismissConsentBanners(page);
      await autoScroll(page, 8);
      pageContext = (await page.evaluate(PAGE_TEXT_SOURCE)) as PageTexts;
    } catch {
      pageContext = null;
    } finally {
      await browser?.close().catch(() => {});
    }
  }

  // ② 스키마 강제 프롬프트로 초안 생성 → 스키마 검증 실패 시 오류를 알려주고 1회 재시도
  const client = createAiClient();
  const schemaHint = `{
  "L2": [{ "checkId": "이름(영문 슬러그)", "targetText": "화면에 보이는 문구" 또는 "selector": "CSS 셀렉터", "required": true|false }],
  "L3": [{ "checkId": "...", "targetText"|"selector": "...", "rule": "currency:EUR|currency:USD|currency:KRW|currency:GBP|notEmpty" }],
  "L4": [{ "scenario": "짧은 한국어 이름", "steps": [{ "action": "${ALLOWED_L4_ACTIONS.join('|')}", "targetText"|"selector": "...", "pattern": "URL 글롭(waitForUrl 전용, 예: **/summary*)", "text": "기대 문구(assertText 전용)" }] }]
}`;
  const system =
    '너는 웹 QA 검사 시나리오 초안을 만드는 보조 도구다. 반드시 유효한 JSON 객체만 출력해라. ' +
    '규칙: (1) 사용자가 요청한 검사만 만들고 요청하지 않은 검사는 추가하지 마라. ' +
    '(2) 대상 지정은 가능하면 targetText를 쓰고, "페이지에서 관찰된 텍스트" 목록에 있는 문자열을 정확히 그대로 사용해라 - 사용자가 한국어로 지칭해도 실제 화면 문구가 외국어면 그 외국어 문구를 써라. ' +
    '(3) 관찰 목록에 없는 대상은 사용자의 표현을 targetText로 쓰되 추측 셀렉터를 지어내지 마라. ' +
    '(4) 허용된 action 외에는 절대 사용 금지 (입력·제출류는 스키마에 없다). ' +
    '(5) 필요 없는 최상위 키(L2/L3/L4)는 아예 생략해라.';
  const contextBlock = pageContext
    ? `\n\n페이지에서 관찰된 텍스트 (실제 화면 문구 - targetText는 여기서 골라라):\n- 클릭 가능한 요소: ${JSON.stringify(pageContext.clickables)}\n- 제목: ${JSON.stringify(pageContext.headings)}\n- 가격 표기 예: ${JSON.stringify(pageContext.prices)}`
    : '\n\n(페이지 관찰 데이터 없음 - 사용자 표현을 targetText로 사용)';

  let lastErrors = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const retryNote = attempt > 0 ? `\n\n[재시도] 직전 출력이 스키마 검증에 실패했다: ${lastErrors}. 위 스키마를 정확히 지켜 다시 출력해라.` : '';
    const draft = (await callWithJsonRetry(client, {
      system,
      user:
        `페이지 유형: ${args.semanticName} (경로 ${args.pathPattern}, locale ${args.locale})\n` +
        `사용자 요청:\n${args.userRequest}\n\n출력 스키마:\n${schemaHint}${contextBlock}${retryNote}`,
    })) as CheckScenarios;
    const validation = validateCheckScenarios(draft);
    if (validation.ok) {
      return { scenarios: draft, contextUrl: pageContext ? args.instanceUrl : null };
    }
    lastErrors = validation.errors.join(' / ').slice(0, 500);
  }
  throw new Error(`AI 초안이 스키마 검증을 통과하지 못했습니다: ${lastErrors}`);
}
