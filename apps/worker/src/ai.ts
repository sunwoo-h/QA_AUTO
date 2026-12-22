/**
 * AI 요약 레이어 (FR-7.x)
 * - Run COMPLETED 후 비동기 후처리로만 동작 (실행 경로 밖, 4.1 설계 원칙)
 * - 판정(verdict)은 절대 변경하지 않음 — 프롬프트 명시 + 후처리 검증 (FR-7.5, NG2)
 * - JSON 파싱 실패 시 1회 재시도, 그래도 실패하면 규칙 기반 리포트만 노출 (FR-7.4)
 */
import Anthropic from '@anthropic-ai/sdk';
import { createAiClient } from './ai-client.js';
import { chromium } from 'playwright';
import { ALLOWED_L4_ACTIONS, validateCheckScenarios, type CheckScenarios, type Finding } from '@oneweb-qa/shared';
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
