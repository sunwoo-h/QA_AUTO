/**
 * AI 요약 레이어 (FR-7.x)
 * - Run COMPLETED 후 비동기 후처리로만 동작 (실행 경로 밖, 4.1 설계 원칙)
 * - 판정(verdict)은 절대 변경하지 않음 — 프롬프트 명시 + 후처리 검증 (FR-7.5, NG2)
 * - JSON 파싱 실패 시 1회 재시도, 그래도 실패하면 규칙 기반 리포트만 노출 (FR-7.4)
 */
import Anthropic from '@anthropic-ai/sdk';
import type { Finding } from '@oneweb-qa/shared';
import type { WorkerDeps } from './deps.js';

const MODEL = process.env.ANTHROPIC_MODEL ?? 'claude-opus-5';

interface FindingForAI {
  id: string;
  page: string;
  semanticName: string;
  level: string;
  checkId: string;
  verdict: string;
  detail: unknown;
  hasScreenshot: boolean;
}

export async function generateAISummaries(deps: WorkerDeps, runId: string): Promise<void> {
  const { repo, emit, log } = deps;

  if (!process.env.ANTHROPIC_API_KEY) {
    repo.upsertSummary({ runId, audience: 'BUSINESS', status: 'SKIPPED' });
    repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'SKIPPED' });
    log('ANTHROPIC_API_KEY 미설정 — AI 요약 스킵 (규칙 기반 리포트는 정상 제공)');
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
      detail: f.detail,
      hasScreenshot: !!f.screenshotKey,
    }));

  const verdictCounts = {
    pass: findings.filter((f) => f.verdict === 'PASS').length,
    fail: findings.filter((f) => f.verdict === 'FAIL').length,
    dataIssue: findings.filter((f) => f.verdict === 'DATA_ISSUE').length,
    needsReview: findings.filter((f) => f.verdict === 'NEEDS_REVIEW').length,
  };

  repo.upsertSummary({ runId, audience: 'BUSINESS', status: 'PENDING' });
  repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'PENDING' });

  const client = new Anthropic();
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
    problems: problems.slice(0, 120),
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
        '기술 용어를 비전문가가 이해할 수 있는 쉬운 한국어 문장으로 변환하고, 반드시 유효한 JSON만 출력해라.',
      user: `다음 QA 실행 결과를 바탕으로 아래 JSON 스키마에 맞는 비즈니스 요약을 작성해라.\n스키마:\n${businessSchemaHint}\n\n입력 데이터:\n${JSON.stringify(context, null, 2)}`,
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
      throw new Error('verdict 집계 불일치 — AI 출력 검증 실패 (FR-7.5)');
    }
    repo.upsertSummary({ runId, audience: 'BUSINESS', status: 'DONE', content: business, model: MODEL });
    emit({ type: 'summary.done', runId, audience: 'BUSINESS' });
  } catch (err) {
    repo.upsertSummary({ runId, audience: 'BUSINESS', status: 'FAILED', content: { error: (err as Error).message } });
    log(`비즈니스 요약 실패: ${(err as Error).message}`);
  }

  // ---- Jira 티켓 초안 (FAIL 항목만, FR-7.3) ----
  try {
    const failFindings = problems.filter((p) => p.verdict === 'FAIL');
    if (failFindings.length === 0) {
      repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'DONE', content: { tickets: [] }, model: MODEL });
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
      repo.upsertSummary({ runId, audience: 'JIRA_DRAFT', status: 'DONE', content: { tickets }, model: MODEL });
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
      model: MODEL,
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
