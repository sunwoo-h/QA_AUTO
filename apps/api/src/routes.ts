/**
 * REST API 라우트 (PRD 7장)
 */
import path from 'node:path';
import fs from 'node:fs';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  validateCheckScenarios,
  type CheckScenarios,
  type PageTemplate,
  type ScopeLevel,
  type SiteProfile,
} from '@oneweb-qa/shared';
import { generateAISummaries, generateScenarioDraft, matchesBinding, runDiscovery, runQa, type SamplingOverride, type WorkerDeps } from '@oneweb-qa/worker';
import { pickRepresentatives } from '@oneweb-qa/shared';
import type { Repo } from './repo.js';
import { eventHub } from './events.js';
import { STORAGE_DIR } from './db.js';

export interface RouteContext {
  repo: Repo;
  deps: WorkerDeps;
}

export async function registerRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const { repo, deps } = ctx;

  // 단순 토큰 인증 (NFR-7): API_TOKEN이 설정된 경우에만 활성.
  // <img> 스크린샷·SSE·다운로드 링크는 요청 헤더를 못 붙이므로 쿠키 기반으로 동작한다
  // (로그인 성공 시 HttpOnly 쿠키 발급). 스크립트 호출용으로 Authorization 헤더도 함께 허용.
  const apiToken = process.env.API_TOKEN;
  const cookieToken = (cookieHeader: string | undefined): string | null => {
    if (!cookieHeader) return null;
    for (const part of cookieHeader.split(';')) {
      const [k, ...rest] = part.trim().split('=');
      if (k === 'qa_auth') {
        try {
          return decodeURIComponent(rest.join('='));
        } catch {
          return null;
        }
      }
    }
    return null;
  };
  const isAuthed = (req: { headers: { cookie?: string; authorization?: string } }): boolean =>
    !apiToken ||
    req.headers.authorization === `Bearer ${apiToken}` ||
    cookieToken(req.headers.cookie) === apiToken;

  app.get('/api/auth/status', async (req) => ({ required: !!apiToken, authed: isAuthed(req) }));

  app.post('/api/auth/login', async (req, reply) => {
    if (!apiToken) return { ok: true };
    const { token } = (req.body ?? {}) as { token?: string };
    if (token !== apiToken) return reply.code(401).send({ error: '접속 암호가 올바르지 않습니다.' });
    reply.header(
      'set-cookie',
      `qa_auth=${encodeURIComponent(apiToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
    );
    return { ok: true };
  });

  if (apiToken) {
    app.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/api/') || req.url.startsWith('/api/auth/')) return;
      if (!isAuthed(req)) reply.code(401).send({ error: 'Unauthorized' });
    });
  }

  /* ---------- Site Profiles ---------- */

  app.get('/api/site-profiles', async () => repo.listProfiles());

  /** 해당 프로필에서 탐색·검사가 실제로 돌고 있는 실행 (승인 대기는 유휴 상태라 제외) */
  const findInFlightRun = (siteProfileId: string) =>
    repo.listRuns(siteProfileId).find((r) => ['PENDING', 'DISCOVERING', 'RUNNING'].includes(r.status));

  const invalidUrlIn = (urls: string[]): string | null => {
    for (const u of urls) {
      try {
        new URL(u);
      } catch {
        return u;
      }
    }
    return null;
  };

  app.post('/api/site-profiles', async (req, reply) => {
    const body = req.body as Partial<SiteProfile> & { name?: string; baseUrl?: string };
    if (!body?.name || !body?.baseUrl) {
      return reply.code(400).send({ error: 'name과 baseUrl은 필수입니다.' });
    }
    try {
      new URL(body.baseUrl);
    } catch {
      return reply.code(400).send({ error: 'baseUrl이 올바른 URL이 아닙니다.' });
    }
    if (body.startUrls) {
      const bad = invalidUrlIn(body.startUrls);
      if (bad) return reply.code(400).send({ error: `올바르지 않은 탐색 URL: ${bad}` });
    }
    return repo.createProfile(body as Parameters<Repo['createProfile']>[0]);
  });

  app.get('/api/site-profiles/:id', async (req, reply) => {
    const profile = repo.getProfile((req.params as { id: string }).id);
    return profile ?? reply.code(404).send({ error: 'Profile not found' });
  });

  app.patch('/api/site-profiles/:id', async (req, reply) => {
    const body = req.body as Partial<SiteProfile>;
    if (body.startUrls) {
      const bad = invalidUrlIn(body.startUrls);
      if (bad) return reply.code(400).send({ error: `올바르지 않은 탐색 URL: ${bad}` });
    }
    const updated = repo.updateProfile((req.params as { id: string }).id, body);
    return updated ?? reply.code(404).send({ error: 'Profile not found' });
  });

  // 구조 지문 병합 제안 승인 → 프로필 규칙으로 저장 (다음 탐색부터 결정적으로 적용)
  app.post('/api/site-profiles/:id/merge-groups', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const profile = repo.getProfile(id);
    if (!profile) return reply.code(404).send({ error: 'Profile not found' });
    const body = req.body as { groups?: string[][] };
    const groups = (body.groups ?? []).filter(
      (g) => Array.isArray(g) && g.length >= 2 && g.every((p) => typeof p === 'string' && p.startsWith('/')),
    );
    if (groups.length === 0) return reply.code(400).send({ error: '저장할 병합 그룹이 없습니다.' });
    const existing = profile.paramRules.pathMergeGroups ?? [];
    const keyOf = (g: string[]) => [...g].sort().join('|');
    const seen = new Set(existing.map(keyOf));
    const merged = [...existing];
    for (const g of groups) {
      if (!seen.has(keyOf(g))) {
        merged.push([...g].sort());
        seen.add(keyOf(g));
      }
    }
    repo.updateProfile(id, { paramRules: { ...profile.paramRules, pathMergeGroups: merged } });
    return { ok: true, total: merged.length };
  });

  app.delete('/api/site-profiles/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    // 탐색·검사가 돌고 있는 프로필은 삭제 불가 (워커가 쓰는 데이터가 cascade로 지워지는 것 방지)
    const inFlight = findInFlightRun(id);
    if (inFlight) {
      return reply.code(409).send({
        error: '이 프로필의 검사가 진행 중이라 삭제할 수 없습니다. 완료를 기다리거나 결과 탭에서 해당 실행을 취소한 뒤 삭제해 주세요.',
      });
    }
    repo.deleteProfile(id);
    return { ok: true };
  });

  /* ---------- Runs ---------- */

  app.get('/api/runs', async (req) => {
    const { siteProfileId } = req.query as { siteProfileId?: string };
    return repo.listRuns(siteProfileId);
  });

  // Run 생성 → Discovery 시작 (FR-8.1)
  // 탐색 URL은 프로필 설정(startUrls)에서 가져온다 — 실행 시 별도 입력 없음
  app.post('/api/runs', async (req, reply) => {
    const body = req.body as { siteProfileId?: string; scopeLevel?: ScopeLevel; excludeErrorPages?: boolean };
    if (!body?.siteProfileId || !body?.scopeLevel) {
      return reply.code(400).send({ error: 'siteProfileId, scopeLevel은 필수입니다.' });
    }
    const profile = repo.getProfile(body.siteProfileId);
    if (!profile) {
      return reply.code(404).send({ error: 'Site Profile을 찾을 수 없습니다.' });
    }
    const bad = invalidUrlIn(profile.startUrls);
    if (bad) {
      return reply.code(400).send({ error: `프로필의 탐색 URL이 올바르지 않습니다: ${bad} - 설정에서 수정해 주세요.` });
    }
    // 동시 실행 보호: 같은 프로필의 탐색·검사가 진행 중이면 새 실행을 막는다
    // (다중 사용자 환경에서 서버 과부하와 탐색 교차를 방지)
    const inFlight = findInFlightRun(body.siteProfileId);
    if (inFlight) {
      return reply.code(409).send({
        error: `이 프로필의 다른 검사가 이미 진행 중입니다 (${inFlight.status === 'RUNNING' ? '검사 실행' : '탐색'} 단계). 완료를 기다리거나 결과 탭에서 해당 실행을 취소한 뒤 다시 시작해 주세요.`,
      });
    }
    const run = repo.createRun({
      siteProfileId: body.siteProfileId,
      scopeLevel: body.scopeLevel,
      startUrls: profile.startUrls,
    });
    if (body.excludeErrorPages) {
      // 페이지 목록 추출용 옵션 — 탐색 시 HTTP 오류(4xx/5xx) 페이지를 인벤토리에서 제외.
      // 실행 단위 플래그라 run.stats에 보관한다 (탐색 종료 시 spread로 보존됨)
      repo.updateRun(run.id, { stats: { ...run.stats, excludeErrorPages: true } as never });
    }
    // 비동기 잡: API는 등록만 하고 즉시 반환 (4.1 설계 원칙)
    runDiscovery(deps, run.id).catch((err) => {
      deps.log(`Discovery 오류: ${err.message}`);
      repo.updateRun(run.id, { status: 'FAILED', error: String(err.message).slice(0, 500) });
      deps.emit({ type: 'run.status', runId: run.id, status: 'FAILED', error: err.message });
    });
    return reply.code(201).send(run);
  });

  app.get('/api/runs/:id', async (req, reply) => {
    const run = repo.getRun((req.params as { id: string }).id);
    return run ?? reply.code(404).send({ error: 'Run not found' });
  });

  // 승인 프리뷰용 템플릿 트리 (FR-3.1)
  app.get('/api/runs/:id/templates', async (req, reply) => {
    const run = repo.getRun((req.params as { id: string }).id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    const templates = repo.listTemplates(run.siteProfileId);
    const bindings = repo.getProfile(run.siteProfileId)?.guideBindings ?? [];
    return templates.map((t) => {
      const active = repo.listInstances(t.id, true);
      const all = repo.listInstances(t.id, false);
      // 프로덕트 가이드가 연결된 유형이면, 대표 페이지 선정 결과를 미리 계산해 승인 화면에 보여 준다
      // (본문 검사 방식의 가이드만 해당 - 헤더·푸터 가이드는 실행당 1회라 대표 선정과 무관)
      const guideBound = bindings.some((b) => (b.scope ?? 'both') !== 'interactive' && b.scope !== 'header' && matchesBinding(t.pathPattern, b));
      const pick = guideBound && active.length >= 2 ? pickRepresentatives(active.map((i) => ({ id: i.id, url: i.normalizedUrl, features: i.structureFeatures }))) : null;
      return {
        ...t,
        guideBound,
        representativeCount: guideBound ? (active.length < 2 ? active.length : pick ? pick.chosen.length : 1) : null,
        representativeFeatures: pick ? pick.totalFeatures : null,
        representativeUrls: pick ? pick.steps.map((s) => s.url) : [],
        instanceCount: active.length,
        lostCount: all.length - active.length,
        isNew: t.createdAt >= run.createdAt,
        sampleInstances: active.slice(0, 3).map((i) => i.normalizedUrl),
      };
    });
  });

  // 범위 승인 → QA 실행 시작 (FR-3.2, FR-3.3)
  app.post('/api/runs/:id/approve', async (req, reply) => {
    const runId = (req.params as { id: string }).id;
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    if (run.status !== 'AWAITING_APPROVAL') {
      return reply.code(409).send({ error: `승인 대기 상태가 아닙니다 (현재: ${run.status})` });
    }
    const body = req.body as {
      templateIds?: string[];
      samplingOverrides?: SamplingOverride[];
      saveSettings?: boolean;
    };
    if (!body?.templateIds?.length) {
      return reply.code(400).send({ error: '승인할 templateIds가 필요합니다.' });
    }
    // "이 설정 저장" → PageTemplate에 샘플링 반영해 다음 주기 실행에 재사용 (FR-3.3)
    if (body.saveSettings && body.samplingOverrides) {
      for (const o of body.samplingOverrides) {
        repo.updateTemplate(o.templateId, {
          samplingStrategy: o.samplingStrategy,
          ...(o.sampleSize ? { sampleSize: o.sampleSize } : {}),
          ...(o.guideSampling ? { guideSampling: o.guideSampling } : {}),
        });
      }
    }
    // 중복 실행 차단: 승인을 받는 즉시(동기) 상태를 RUNNING으로 바꾼다.
    // runQa는 시작 직후 Confluence 가이드를 불러오느라 수 초간 상태를 바꾸지 못하는데, 그 사이
    // 승인 버튼이 다시 눌리면 같은 실행에서 검사가 여러 번 동시에 돌아 결과가 중복 적재됐다
    // (2026-11-11 기아 이탈리아: 1페이지 실행에 검사 8세트). 위의 상태 확인과 이 갱신 사이에는
    // await가 없으므로 두 번째 요청은 반드시 409로 거절된다.
    repo.updateRun(runId, { status: 'RUNNING', approvedTemplateIds: body.templateIds });
    deps.emit({ type: 'run.status', runId, status: 'RUNNING' });
    runQa(deps, runId, body.templateIds, body.samplingOverrides ?? []).catch((err) => {
      deps.log(`QA 실행 오류: ${err.message}`);
      repo.updateRun(runId, { status: 'FAILED', error: String(err.message).slice(0, 500) });
      deps.emit({ type: 'run.status', runId, status: 'FAILED', error: err.message });
    });
    return { ok: true, status: 'RUNNING' };
  });

  // 정밀 재검사: 결과에서 지목한 페이지 1개를 탐색·승인 없이 FULL + 딥 설정으로 즉시 재검사
  app.post('/api/runs/:id/deep-recheck', async (req, reply) => {
    const originRunId = (req.params as { id: string }).id;
    const originRun = repo.getRun(originRunId);
    if (!originRun) return reply.code(404).send({ error: 'Run not found' });
    const body = req.body as { url?: string };
    if (!body?.url) return reply.code(400).send({ error: '대상 url이 필요합니다.' });
    const instance = repo.findInstanceByUrl(originRun.siteProfileId, body.url);
    if (!instance) return reply.code(404).send({ error: '해당 URL의 페이지 인스턴스를 찾을 수 없습니다.' });
    const template = repo.getTemplate(instance.templateId);
    if (!template) return reply.code(404).send({ error: 'Template not found' });
    const inFlight = findInFlightRun(originRun.siteProfileId);
    if (inFlight) {
      return reply.code(409).send({
        error: '이 프로필의 다른 검사가 이미 진행 중입니다. 완료 후 정밀 재검사를 시작해 주세요.',
      });
    }

    const run = repo.createRun({
      siteProfileId: originRun.siteProfileId,
      scopeLevel: 'FULL',
      startUrls: [instance.normalizedUrl],
      deepTarget: { instanceId: instance.id, url: instance.normalizedUrl, originRunId },
    });
    repo.updateRun(run.id, { startedAt: new Date().toISOString(), approvedTemplateIds: [template.id] });
    runQa(deps, run.id, [template.id], [], { deepInstanceId: instance.id }).catch((err) => {
      deps.log(`정밀 재검사 오류: ${err.message}`);
      repo.updateRun(run.id, { status: 'FAILED', error: String(err.message).slice(0, 500) });
      deps.emit({ type: 'run.status', runId: run.id, status: 'FAILED', error: err.message });
    });
    return reply.code(201).send(repo.getRun(run.id));
  });

  // Run 삭제 (상태 무관) — 진행 중이면 먼저 취소해 워커를 멈춘 뒤 삭제하고, 증적 파일도 정리
  app.delete('/api/runs/:id', async (req, reply) => {
    const runId = (req.params as { id: string }).id;
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    if (['PENDING', 'DISCOVERING', 'AWAITING_APPROVAL', 'RUNNING'].includes(run.status)) {
      repo.updateRun(runId, { status: 'CANCELED', finishedAt: new Date().toISOString() });
      deps.emit({ type: 'run.status', runId, status: 'CANCELED' });
    }
    repo.deleteRun(runId);
    for (const sub of ['screenshots', 'traces']) {
      fs.rmSync(path.join(STORAGE_DIR, sub, runId), { recursive: true, force: true });
    }
    return { ok: true };
  });

  app.post('/api/runs/:id/cancel', async (req, reply) => {
    const runId = (req.params as { id: string }).id;
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    repo.updateRun(runId, { status: 'CANCELED', finishedAt: new Date().toISOString() });
    deps.emit({ type: 'run.status', runId, status: 'CANCELED' });
    return { ok: true };
  });

  // 과거 진행 이벤트 로그 (페이지 재진입 시 피드 복원용, 서버 기동 이후 최근분)
  app.get('/api/runs/:id/eventlog', async (req, reply) => {
    const runId = (req.params as { id: string }).id;
    if (!repo.getRun(runId)) return reply.code(404).send({ error: 'Run not found' });
    return eventHub.getHistory(runId);
  });

  // SSE 진행 스트림 (FR-8.3)
  app.get('/api/runs/:id/events', async (req, reply) => {
    const runId = (req.params as { id: string }).id;
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    const send = (data: unknown) => reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    send({ type: 'connected', runId, run: repo.getRun(runId) });
    const unsubscribe = eventHub.subscribe(runId, send);
    const keepalive = setInterval(() => reply.raw.write(': keepalive\n\n'), 15000);
    req.raw.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
    });
    await new Promise(() => {}); // 연결 유지 (close 시 프로세스가 정리)
  });

  // Findings 조회 (필터: verdict, level, templateId, diffTag — FR-8.4)
  app.get('/api/runs/:id/findings', async (req, reply) => {
    const runId = (req.params as { id: string }).id;
    if (!repo.getRun(runId)) return reply.code(404).send({ error: 'Run not found' });
    const filters = req.query as { verdict?: string; level?: string; templateId?: string; diffTag?: string };
    const findings = repo.listFindings(runId, filters);
    // UI 표시용으로 페이지 URL·시맨틱 명칭 부가
    const jobMeta = new Map<string, { url: string; semanticName: string; templateId: string }>();
    for (const job of repo.listJobs(runId)) {
      const instance = repo.getInstance(job.pageInstanceId);
      if (!instance) continue;
      const template = repo.getTemplate(instance.templateId);
      jobMeta.set(job.id, {
        url: instance.normalizedUrl,
        semanticName: template?.semanticName ?? '',
        templateId: instance.templateId,
      });
    }
    return findings.map((f) => ({ ...f, page: jobMeta.get(f.qaJobId) ?? null }));
  });

  app.get('/api/runs/:id/jobs', async (req) => {
    const runId = (req.params as { id: string }).id;
    return repo.listJobs(runId).map((job) => ({
      ...job,
      url: repo.getInstance(job.pageInstanceId)?.normalizedUrl ?? null,
    }));
  });

  app.get('/api/runs/:id/linkchecks', async (req) => repo.listLinkChecks((req.params as { id: string }).id));

  // AI 요약 (재)생성 수동 트리거 — 키 설정 이전에 완료된 실행(SKIPPED)이나 실패한 요약을 다시 만든다
  app.post('/api/runs/:id/summarize', async (req, reply) => {
    const runId = (req.params as { id: string }).id;
    const run = repo.getRun(runId);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    if (run.status !== 'COMPLETED') {
      return reply.code(409).send({ error: `완료된 실행만 요약할 수 있습니다 (현재: ${run.status})` });
    }
    if (!process.env.ANTHROPIC_API_KEY) {
      return reply.code(400).send({ error: '.env의 ANTHROPIC_API_KEY가 설정되지 않았습니다. 키를 넣고 서버를 재시작해 주세요.' });
    }
    generateAISummaries(deps, runId).catch((err) => deps.log(`AI 요약 생성 오류: ${err.message}`));
    return { ok: true, status: 'PENDING' };
  });

  app.get('/api/runs/:id/summary', async (req, reply) => {
    const runId = (req.params as { id: string }).id;
    const { audience } = req.query as { audience?: string };
    const summary = repo.getSummary(runId, audience ?? 'BUSINESS');
    return summary ?? reply.code(404).send({ error: '요약이 아직 없습니다.' });
  });

  /* ---------- 증적 (스크린샷/Trace) ---------- */
  // 로컬 스토리지 파일 직접 서빙 (S3 전환 시 presigned URL 리다이렉트로 교체)

  app.get('/api/findings/:id/screenshot', async (req, reply) => {
    const finding = repo.getFinding((req.params as { id: string }).id);
    // ?i=N — 프로덕트 가이드 판정의 관련 화면 목록(detail.screens) 중 N번째 (결과 모달의 좌우 넘김용)
    const { i } = req.query as { i?: string };
    if (finding && i !== undefined) {
      const screens = (finding.detail as { screens?: { key?: string }[] }).screens;
      const key = Array.isArray(screens) ? screens[Number(i)]?.key : undefined;
      if (typeof key !== 'string' || !key.startsWith('screenshots/')) return reply.code(404).send({ error: '스크린샷 없음' });
      return sendEvidence(reply, key, 'image/png');
    }
    if (!finding?.screenshotKey) return reply.code(404).send({ error: '스크린샷 없음' });
    return sendEvidence(reply, finding.screenshotKey, 'image/png');
  });

  app.get('/api/findings/:id/trace', async (req, reply) => {
    const finding = repo.getFinding((req.params as { id: string }).id);
    if (!finding?.traceKey) return reply.code(404).send({ error: 'Trace 없음' });
    return sendEvidence(reply, finding.traceKey, 'application/zip');
  });

  function sendEvidence(reply: FastifyReply, key: string, mime: string) {
    const filePath = path.resolve(STORAGE_DIR, key);
    if (!filePath.startsWith(path.resolve(STORAGE_DIR)) || !fs.existsSync(filePath)) {
      return reply.code(404).send({ error: '파일 없음' });
    }
    reply.header('Content-Type', mime);
    return reply.send(fs.createReadStream(filePath));
  }

  /* ---------- Templates ---------- */

  app.get('/api/templates', async (req, reply) => {
    const { siteProfileId } = req.query as { siteProfileId?: string };
    if (!siteProfileId) return reply.code(400).send({ error: 'siteProfileId 쿼리가 필요합니다.' });
    return repo.listTemplates(siteProfileId).map((t) => ({
      ...t,
      instanceCount: repo.listInstances(t.id, true).length,
    }));
  });

  // 템플릿의 탐색된 페이지 URL 목록 (승인 화면 아코디언용)
  app.get('/api/templates/:id/instances', async (req, reply) => {
    const templateId = (req.params as { id: string }).id;
    if (!repo.getTemplate(templateId)) return reply.code(404).send({ error: 'Template not found' });
    return repo.listInstances(templateId, true).map((i) => i.normalizedUrl);
  });

  // 시맨틱 명칭·검사 시나리오·샘플링 수정 (FR-8.2, AC-8)
  app.patch('/api/templates/:id', async (req, reply) => {
    const body = req.body as Partial<PageTemplate>;
    if (body.checkScenarios) {
      const validation = validateCheckScenarios(body.checkScenarios as CheckScenarios);
      if (!validation.ok) {
        // submit 계열 등 금지 액션은 스키마 검증 단계에서 거부 (AC-8)
        return reply.code(400).send({ error: '검사 시나리오 검증 실패', details: validation.errors });
      }
    }
    const updated = repo.updateTemplate((req.params as { id: string }).id, body);
    return updated ?? reply.code(404).send({ error: 'Template not found' });
  });

  // AI 검사 시나리오 초안 — 한국어 요청 + 대표 페이지의 실제 화면 텍스트로 폼 초안 생성 (저장은 사용자가 검토 후)
  app.post('/api/templates/:id/suggest-scenarios', async (req, reply) => {
    const template = repo.getTemplate((req.params as { id: string }).id);
    if (!template) return reply.code(404).send({ error: 'Template not found' });
    const { request } = (req.body ?? {}) as { request?: string };
    if (!request?.trim()) return reply.code(400).send({ error: '어떤 검사를 원하는지 요청 문장이 필요합니다.' });
    if (!process.env.ANTHROPIC_API_KEY) {
      return reply.code(400).send({ error: '.env의 ANTHROPIC_API_KEY가 설정되지 않았습니다. AI 초안 기능을 쓰려면 키를 넣고 서버를 재시작해 주세요.' });
    }
    const profile = repo.getProfile(template.siteProfileId);
    const instance = repo.listInstances(template.id, true)[0] ?? null;
    try {
      const result = await generateScenarioDraft({
        userRequest: request.trim(),
        pathPattern: template.pathPattern,
        semanticName: template.semanticName,
        instanceUrl: instance?.normalizedUrl ?? null,
        locale: profile?.locale ?? 'en-US',
      });
      return result;
    } catch (err) {
      return reply.code(422).send({ error: (err as Error).message });
    }
  });

  /* ---------- Schedules ---------- */

  app.get('/api/schedules', async () => repo.listSchedules());

  app.post('/api/schedules', async (req, reply) => {
    const body = req.body as { siteProfileId?: string; cron?: string; scopeLevel?: string };
    if (!body?.siteProfileId || !body?.cron || !body?.scopeLevel) {
      return reply.code(400).send({ error: 'siteProfileId, cron, scopeLevel은 필수입니다.' });
    }
    if (!repo.getProfile(body.siteProfileId)) {
      return reply.code(404).send({ error: 'Site Profile을 찾을 수 없습니다.' });
    }
    const { validateCron } = await import('./scheduler.js');
    if (!validateCron(body.cron)) {
      return reply.code(400).send({ error: `올바르지 않은 cron 표현식: ${body.cron}` });
    }
    const schedule = repo.createSchedule(body as Parameters<Repo['createSchedule']>[0]);
    const { reloadSchedules } = await import('./scheduler.js');
    reloadSchedules(ctx);
    return reply.code(201).send(schedule);
  });

  app.patch('/api/schedules/:id', async (req, reply) => {
    const updated = repo.updateSchedule((req.params as { id: string }).id, req.body as never);
    if (!updated) return reply.code(404).send({ error: 'Schedule not found' });
    const { reloadSchedules } = await import('./scheduler.js');
    reloadSchedules(ctx);
    return updated;
  });

  app.delete('/api/schedules/:id', async (req) => {
    repo.deleteSchedule((req.params as { id: string }).id);
    const { reloadSchedules } = await import('./scheduler.js');
    reloadSchedules(ctx);
    return { ok: true };
  });
}
