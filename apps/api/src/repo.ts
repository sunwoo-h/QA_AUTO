/**
 * 저장소(Repository) 계층 — JSON 직렬화/파싱을 캡슐화한 DB 접근 함수 모음.
 * 워커는 이 모듈을 구조적 타입(WorkerDeps)으로 주입받아 사용한다.
 */
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SAFETY_CAPS,
  type AISummary,
  type CheckLevel,
  type DiffTag,
  type Finding,
  type LinkCategory,
  type LinkCheck,
  type PageInstance,
  type PageTemplate,
  type QAJob,
  type QAJobStatus,
  type Run,
  type RunStats,
  type RunStatus,
  type Schedule,
  type SiteProfile,
  type Verdict,
} from '@oneweb-qa/shared';

const now = () => new Date().toISOString();
const J = (v: unknown) => JSON.stringify(v ?? null);
const P = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== 'string' || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

export type Repo = ReturnType<typeof createRepo>;

export function createRepo(db: Database.Database) {
  /* ---------- Site Profile ---------- */

  function rowToProfile(r: any): SiteProfile {
    const startUrls = P<string[]>(r.start_urls, []);
    return {
      id: r.id,
      name: r.name,
      baseUrl: r.base_url,
      startUrls: startUrls.length ? startUrls : [r.base_url],
      locale: r.locale,
      scopeRules: P(r.scope_rules, { include: [], exclude: [] }),
      paramRules: P(r.param_rules, {}),
      selectorOverrides: P(r.selector_overrides, {}),
      dataIssueSignatures: P(r.data_issue_signatures, []),
      legacyDomains: P(r.legacy_domains, []),
      safetyCaps: { ...DEFAULT_SAFETY_CAPS, ...P(r.safety_caps, {}) },
      ignoreRobots: !!r.ignore_robots,
      skipUnchanged: !!r.skip_unchanged,
      guideBindings: P(r.guide_bindings, []),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  function createProfile(input: Partial<SiteProfile> & { name: string; baseUrl: string }): SiteProfile {
    const id = randomUUID();
    const t = now();
    db.prepare(
      `INSERT INTO site_profiles (id, name, base_url, start_urls, locale, scope_rules, param_rules, selector_overrides,
        data_issue_signatures, legacy_domains, safety_caps, ignore_robots, skip_unchanged, guide_bindings, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name,
      input.baseUrl,
      J(input.startUrls ?? [input.baseUrl]),
      input.locale ?? 'it-IT',
      J(input.scopeRules ?? { include: [], exclude: [] }),
      J(input.paramRules ?? {}),
      J(input.selectorOverrides ?? {}),
      J(input.dataIssueSignatures ?? []),
      J(input.legacyDomains ?? []),
      J(input.safetyCaps ?? {}),
      input.ignoreRobots ? 1 : 0,
      input.skipUnchanged ? 1 : 0,
      J(input.guideBindings ?? []),
      t,
      t,
    );
    return getProfile(id)!;
  }

  function getProfile(id: string): SiteProfile | null {
    const r = db.prepare('SELECT * FROM site_profiles WHERE id = ?').get(id);
    return r ? rowToProfile(r) : null;
  }

  function listProfiles(): SiteProfile[] {
    return db.prepare('SELECT * FROM site_profiles ORDER BY created_at').all().map(rowToProfile);
  }

  function updateProfile(id: string, patch: Partial<SiteProfile>): SiteProfile | null {
    const cur = getProfile(id);
    if (!cur) return null;
    const merged = { ...cur, ...patch };
    db.prepare(
      `UPDATE site_profiles SET name=?, base_url=?, start_urls=?, locale=?, scope_rules=?, param_rules=?,
        selector_overrides=?, data_issue_signatures=?, legacy_domains=?, safety_caps=?,
        ignore_robots=?, skip_unchanged=?, guide_bindings=?, updated_at=? WHERE id=?`,
    ).run(
      merged.name,
      merged.baseUrl,
      J(merged.startUrls),
      merged.locale,
      J(merged.scopeRules),
      J(merged.paramRules),
      J(merged.selectorOverrides),
      J(merged.dataIssueSignatures),
      J(merged.legacyDomains),
      J(merged.safetyCaps),
      merged.ignoreRobots ? 1 : 0,
      merged.skipUnchanged ? 1 : 0,
      J(merged.guideBindings),
      now(),
      id,
    );
    return getProfile(id);
  }

  function deleteProfile(id: string): void {
    db.prepare('DELETE FROM site_profiles WHERE id = ?').run(id);
  }

  /* ---------- Page Template ---------- */

  function rowToTemplate(r: any): PageTemplate {
    return {
      id: r.id,
      siteProfileId: r.site_profile_id,
      pathPattern: r.path_pattern,
      semanticName: r.semantic_name,
      identityParams: P(r.identity_params, []),
      checkScenarios: P(r.check_scenarios, {}),
      samplingStrategy: r.sampling_strategy,
      sampleSize: r.sample_size,
      guideSampling: r.guide_sampling === 'ALL' ? 'ALL' : 'REPRESENTATIVE',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  function findTemplate(siteProfileId: string, pathPattern: string): PageTemplate | null {
    const r = db
      .prepare('SELECT * FROM page_templates WHERE site_profile_id = ? AND path_pattern = ?')
      .get(siteProfileId, pathPattern);
    return r ? rowToTemplate(r) : null;
  }

  function createTemplate(input: {
    siteProfileId: string;
    pathPattern: string;
    semanticName: string;
    identityParams?: string[];
  }): PageTemplate {
    const id = randomUUID();
    const t = now();
    db.prepare(
      `INSERT INTO page_templates (id, site_profile_id, path_pattern, semantic_name, identity_params,
        check_scenarios, sampling_strategy, sample_size, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '{}', 'ALL', 5, ?, ?)`,
    ).run(id, input.siteProfileId, input.pathPattern, input.semanticName, J(input.identityParams ?? []), t, t);
    return rowToTemplate(db.prepare('SELECT * FROM page_templates WHERE id = ?').get(id));
  }

  function getTemplate(id: string): PageTemplate | null {
    const r = db.prepare('SELECT * FROM page_templates WHERE id = ?').get(id);
    return r ? rowToTemplate(r) : null;
  }

  function listTemplates(siteProfileId: string): PageTemplate[] {
    return db
      .prepare('SELECT * FROM page_templates WHERE site_profile_id = ? ORDER BY path_pattern')
      .all(siteProfileId)
      .map(rowToTemplate);
  }

  function updateTemplate(id: string, patch: Partial<PageTemplate>): PageTemplate | null {
    const cur = getTemplate(id);
    if (!cur) return null;
    const merged = { ...cur, ...patch };
    db.prepare(
      `UPDATE page_templates SET semantic_name=?, identity_params=?, check_scenarios=?,
        sampling_strategy=?, sample_size=?, guide_sampling=?, updated_at=? WHERE id=?`,
    ).run(
      merged.semanticName,
      J(merged.identityParams),
      J(merged.checkScenarios),
      merged.samplingStrategy,
      merged.sampleSize,
      merged.guideSampling === 'ALL' ? 'ALL' : 'REPRESENTATIVE',
      now(),
      id,
    );
    return getTemplate(id);
  }

  /* ---------- Page Instance ---------- */

  function rowToInstance(r: any): PageInstance {
    return {
      id: r.id,
      templateId: r.template_id,
      normalizedUrl: r.normalized_url,
      identityValues: P(r.identity_values, {}),
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
      isActive: !!r.is_active,
      contentFingerprint: r.content_fingerprint ?? null,
      structureFeatures: r.structure_features ? P(r.structure_features, null) : null,
    };
  }

  function upsertInstance(templateId: string, normalizedUrl: string, identityValues: Record<string, string>): PageInstance {
    const existing = db
      .prepare('SELECT * FROM page_instances WHERE template_id = ? AND normalized_url = ?')
      .get(templateId, normalizedUrl) as any;
    const t = now();
    if (existing) {
      db.prepare('UPDATE page_instances SET last_seen_at = ?, is_active = 1, identity_values = ? WHERE id = ?').run(
        t,
        J(identityValues),
        existing.id,
      );
      return rowToInstance(db.prepare('SELECT * FROM page_instances WHERE id = ?').get(existing.id));
    }
    const id = randomUUID();
    db.prepare(
      `INSERT INTO page_instances (id, template_id, normalized_url, identity_values, first_seen_at, last_seen_at, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
    ).run(id, templateId, normalizedUrl, J(identityValues), t, t);
    return rowToInstance(db.prepare('SELECT * FROM page_instances WHERE id = ?').get(id));
  }

  function listInstances(templateId: string, activeOnly = true): PageInstance[] {
    const sql = activeOnly
      ? 'SELECT * FROM page_instances WHERE template_id = ? AND is_active = 1 ORDER BY normalized_url'
      : 'SELECT * FROM page_instances WHERE template_id = ? ORDER BY normalized_url';
    return db.prepare(sql).all(templateId).map(rowToInstance);
  }

  function getInstance(id: string): PageInstance | null {
    const r = db.prepare('SELECT * FROM page_instances WHERE id = ?').get(id);
    return r ? rowToInstance(r) : null;
  }

  /** 프로필 내에서 정규화 URL로 인스턴스 검색 (정밀 재검사 대상 해석용) */
  function findInstanceByUrl(siteProfileId: string, normalizedUrl: string): PageInstance | null {
    const r = db
      .prepare(
        `SELECT pi.* FROM page_instances pi JOIN page_templates pt ON pi.template_id = pt.id
         WHERE pt.site_profile_id = ? AND pi.normalized_url = ? LIMIT 1`,
      )
      .get(siteProfileId, normalizedUrl);
    return r ? rowToInstance(r) : null;
  }

  /**
   * 템플릿의 인스턴스를 전부 비활성 처리 — Discovery 인벤토리가 "이번 탐색이 최종 선택한
   * 목록"을 upsert(재활성)하기 직전에 호출한다. 타임스탬프 컷 방식은 같은 프로필의 탐색이
   * 시간상 겹칠 때 다른 실행이 남긴 인스턴스가 살아남아 템플릿 상한을 초과시켰다.
   */
  function deactivateAllInstances(templateId: string): number {
    const res = db
      .prepare('UPDATE page_instances SET is_active = 0 WHERE template_id = ? AND is_active = 1')
      .run(templateId);
    return res.changes;
  }

  function updateInstanceFeatures(id: string, features: string[]): void {
    db.prepare('UPDATE page_instances SET structure_features = ? WHERE id = ?').run(J(features), id);
  }

  function updateInstanceFingerprint(id: string, fingerprint: string): void {
    db.prepare('UPDATE page_instances SET content_fingerprint = ? WHERE id = ?').run(fingerprint, id);
  }

  /* ---------- Run ---------- */

  function rowToRun(r: any): Run {
    return {
      id: r.id,
      siteProfileId: r.site_profile_id,
      scopeLevel: r.scope_level,
      status: r.status,
      triggeredBy: r.triggered_by,
      startUrls: P(r.start_urls, []),
      deepTarget: P(r.deep_target, null),
      approvedTemplateIds: P(r.approved_template_ids, []),
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      stats: P(r.stats, { total: 0, pass: 0, fail: 0, dataIssue: 0, needsReview: 0, jobsTotal: 0, jobsDone: 0 }),
      error: r.error,
      createdAt: r.created_at,
    };
  }

  function createRun(input: {
    siteProfileId: string;
    scopeLevel: string;
    startUrls: string[];
    triggeredBy?: 'MANUAL' | 'SCHEDULED';
    deepTarget?: Run['deepTarget'];
  }): Run {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO runs (id, site_profile_id, scope_level, status, triggered_by, start_urls, deep_target, stats, created_at)
       VALUES (?, ?, ?, 'PENDING', ?, ?, ?, '{}', ?)`,
    ).run(
      id,
      input.siteProfileId,
      input.scopeLevel,
      input.triggeredBy ?? 'MANUAL',
      J(input.startUrls),
      input.deepTarget ? J(input.deepTarget) : null,
      now(),
    );
    return getRun(id)!;
  }

  function getRun(id: string): Run | null {
    const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
    return r ? rowToRun(r) : null;
  }

  function listRuns(siteProfileId?: string): Run[] {
    const rows = siteProfileId
      ? db.prepare('SELECT * FROM runs WHERE site_profile_id = ? ORDER BY created_at DESC').all(siteProfileId)
      : db.prepare('SELECT * FROM runs ORDER BY created_at DESC').all();
    return rows.map(rowToRun);
  }

  function updateRun(
    id: string,
    patch: Partial<{
      status: RunStatus;
      approvedTemplateIds: string[];
      startedAt: string | null;
      finishedAt: string | null;
      stats: RunStats;
      error: string | null;
    }>,
  ): Run | null {
    const cur = getRun(id);
    if (!cur) return null;
    const merged = { ...cur, ...patch };
    db.prepare(
      `UPDATE runs SET status=?, approved_template_ids=?, started_at=?, finished_at=?, stats=?, error=? WHERE id=?`,
    ).run(merged.status, J(merged.approvedTemplateIds), merged.startedAt, merged.finishedAt, J(merged.stats), merged.error, id);
    return getRun(id);
  }

  /** Run 삭제 — 잡·결과·요약·링크검사는 FK CASCADE로 함께 삭제 */
  function deleteRun(id: string): void {
    db.prepare('DELETE FROM runs WHERE id = ?').run(id);
  }

  /** 직전 완료 Run (결과 diff 용, FR-6.3) */
  function previousCompletedRun(siteProfileId: string, beforeCreatedAt: string): Run | null {
    const r = db
      .prepare(
        `SELECT * FROM runs WHERE site_profile_id = ? AND status = 'COMPLETED' AND created_at < ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(siteProfileId, beforeCreatedAt);
    return r ? rowToRun(r) : null;
  }

  /* ---------- QA Job ---------- */

  function rowToJob(r: any): QAJob {
    return {
      id: r.id,
      runId: r.run_id,
      pageInstanceId: r.page_instance_id,
      status: r.status,
      levelsExecuted: P(r.levels_executed, []),
      durationMs: r.duration_ms,
      retryCount: r.retry_count,
      error: r.error,
    };
  }

  function createJob(runId: string, pageInstanceId: string): QAJob {
    const id = randomUUID();
    db.prepare('INSERT INTO qa_jobs (id, run_id, page_instance_id) VALUES (?, ?, ?)').run(id, runId, pageInstanceId);
    return rowToJob(db.prepare('SELECT * FROM qa_jobs WHERE id = ?').get(id));
  }

  function updateJob(
    id: string,
    patch: Partial<{ status: QAJobStatus; levelsExecuted: CheckLevel[]; durationMs: number; retryCount: number; error: string | null }>,
  ): void {
    const cur = rowToJob(db.prepare('SELECT * FROM qa_jobs WHERE id = ?').get(id));
    const merged = { ...cur, ...patch };
    db.prepare('UPDATE qa_jobs SET status=?, levels_executed=?, duration_ms=?, retry_count=?, error=? WHERE id=?').run(
      merged.status,
      J(merged.levelsExecuted),
      merged.durationMs,
      merged.retryCount,
      merged.error,
      id,
    );
  }

  function listJobs(runId: string): QAJob[] {
    return db.prepare('SELECT * FROM qa_jobs WHERE run_id = ?').all(runId).map(rowToJob);
  }

  /* ---------- Finding ---------- */

  function rowToFinding(r: any): Finding {
    return {
      id: r.id,
      qaJobId: r.qa_job_id,
      runId: r.run_id,
      level: r.level,
      checkId: r.check_id,
      verdict: r.verdict,
      detail: P(r.detail, {}),
      screenshotKey: r.screenshot_key,
      traceKey: r.trace_key,
      diffTag: r.diff_tag,
    };
  }

  function createFinding(input: {
    qaJobId: string;
    runId: string;
    level: CheckLevel;
    checkId: string;
    verdict: Verdict;
    detail: Record<string, unknown>;
    screenshotKey?: string | null;
    traceKey?: string | null;
  }): Finding {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO findings (id, qa_job_id, run_id, level, check_id, verdict, detail, screenshot_key, trace_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.qaJobId, input.runId, input.level, input.checkId, input.verdict, J(input.detail), input.screenshotKey ?? null, input.traceKey ?? null);
    return rowToFinding(db.prepare('SELECT * FROM findings WHERE id = ?').get(id));
  }

  function getFinding(id: string): Finding | null {
    const r = db.prepare('SELECT * FROM findings WHERE id = ?').get(id);
    return r ? rowToFinding(r) : null;
  }

  function listFindings(
    runId: string,
    filters?: { verdict?: string; level?: string; templateId?: string; diffTag?: string },
  ): Finding[] {
    let findings = db.prepare('SELECT * FROM findings WHERE run_id = ?').all(runId).map(rowToFinding);
    if (filters?.verdict) findings = findings.filter((f) => f.verdict === filters.verdict);
    if (filters?.level) findings = findings.filter((f) => f.level === filters.level);
    if (filters?.diffTag) findings = findings.filter((f) => f.diffTag === filters.diffTag);
    if (filters?.templateId) {
      const jobIds = new Set(
        db
          .prepare(
            `SELECT qa_jobs.id FROM qa_jobs JOIN page_instances ON qa_jobs.page_instance_id = page_instances.id
             WHERE qa_jobs.run_id = ? AND page_instances.template_id = ?`,
          )
          .all(runId, filters.templateId)
          .map((r: any) => r.id),
      );
      findings = findings.filter((f) => jobIds.has(f.qaJobId));
    }
    return findings;
  }

  function setFindingDiffTag(id: string, tag: DiffTag): void {
    db.prepare('UPDATE findings SET diff_tag = ? WHERE id = ?').run(tag, id);
  }

  /* ---------- AI Summary ---------- */

  function rowToSummary(r: any): AISummary {
    return {
      id: r.id,
      runId: r.run_id,
      audience: r.audience,
      status: r.status,
      content: P(r.content, null),
      model: r.model,
      generatedAt: r.generated_at,
    };
  }

  function upsertSummary(input: {
    runId: string;
    audience: 'BUSINESS' | 'JIRA_DRAFT';
    status: AISummary['status'];
    content?: unknown;
    model?: string | null;
  }): void {
    db.prepare(
      `INSERT INTO ai_summaries (id, run_id, audience, status, content, model, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, audience) DO UPDATE SET status=excluded.status, content=excluded.content,
         model=excluded.model, generated_at=excluded.generated_at`,
    ).run(randomUUID(), input.runId, input.audience, input.status, J(input.content ?? null), input.model ?? null, now());
  }

  function getSummary(runId: string, audience: string): AISummary | null {
    const r = db.prepare('SELECT * FROM ai_summaries WHERE run_id = ? AND audience = ?').get(runId, audience);
    return r ? rowToSummary(r) : null;
  }

  /* ---------- Link Check ---------- */

  function createLinkCheck(input: {
    runId: string;
    sourceInstanceId: string | null;
    targetUrl: string;
    category: LinkCategory;
    httpStatus: number | null;
    redirectChain: string[];
    reachable: boolean;
  }): void {
    db.prepare(
      `INSERT OR IGNORE INTO link_checks (id, run_id, source_instance_id, target_url, category, http_status, redirect_chain, reachable)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      input.runId,
      input.sourceInstanceId,
      input.targetUrl,
      input.category,
      input.httpStatus,
      J(input.redirectChain),
      input.reachable ? 1 : 0,
    );
  }

  function updateLinkCheck(
    id: string,
    r: { status: number | null; redirectChain: string[]; reachable: boolean },
  ): void {
    db.prepare('UPDATE link_checks SET http_status=?, redirect_chain=?, reachable=? WHERE id=?').run(
      r.status,
      J(r.redirectChain),
      r.reachable ? 1 : 0,
      id,
    );
  }

  function hasLinkCheck(runId: string, targetUrl: string): boolean {
    return !!db.prepare('SELECT 1 FROM link_checks WHERE run_id = ? AND target_url = ?').get(runId, targetUrl);
  }

  function listLinkChecks(runId: string): LinkCheck[] {
    return db
      .prepare('SELECT * FROM link_checks WHERE run_id = ?')
      .all(runId)
      .map((r: any) => ({
        id: r.id,
        runId: r.run_id,
        sourceInstanceId: r.source_instance_id,
        targetUrl: r.target_url,
        category: r.category,
        httpStatus: r.http_status,
        redirectChain: P(r.redirect_chain, []),
        reachable: !!r.reachable,
      }));
  }

  /* ---------- Schedule ---------- */

  function rowToSchedule(r: any): Schedule {
    return {
      id: r.id,
      siteProfileId: r.site_profile_id,
      cron: r.cron,
      scopeLevel: r.scope_level,
      enabled: !!r.enabled,
      lastRunAt: r.last_run_at,
    };
  }

  function createSchedule(input: { siteProfileId: string; cron: string; scopeLevel: string }): Schedule {
    const id = randomUUID();
    db.prepare('INSERT INTO schedules (id, site_profile_id, cron, scope_level) VALUES (?, ?, ?, ?)').run(
      id,
      input.siteProfileId,
      input.cron,
      input.scopeLevel,
    );
    return rowToSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id));
  }

  function listSchedules(): Schedule[] {
    return db.prepare('SELECT * FROM schedules').all().map(rowToSchedule);
  }

  function updateSchedule(id: string, patch: Partial<Schedule>): Schedule | null {
    const r = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
    if (!r) return null;
    const cur = rowToSchedule(r);
    const merged = { ...cur, ...patch };
    db.prepare('UPDATE schedules SET cron=?, scope_level=?, enabled=?, last_run_at=? WHERE id=?').run(
      merged.cron,
      merged.scopeLevel,
      merged.enabled ? 1 : 0,
      merged.lastRunAt,
      id,
    );
    return rowToSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id));
  }

  function deleteSchedule(id: string): void {
    db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
  }

  return {
    createProfile,
    getProfile,
    listProfiles,
    updateProfile,
    deleteProfile,
    findTemplate,
    createTemplate,
    getTemplate,
    listTemplates,
    updateTemplate,
    upsertInstance,
    listInstances,
    getInstance,
    findInstanceByUrl,
    deactivateAllInstances,
    updateInstanceFingerprint,
    updateInstanceFeatures,
    createRun,
    getRun,
    listRuns,
    updateRun,
    deleteRun,
    previousCompletedRun,
    createJob,
    updateJob,
    listJobs,
    createFinding,
    getFinding,
    listFindings,
    setFindingDiffTag,
    upsertSummary,
    getSummary,
    createLinkCheck,
    updateLinkCheck,
    hasLinkCheck,
    listLinkChecks,
    createSchedule,
    listSchedules,
    updateSchedule,
    deleteSchedule,
  };
}
