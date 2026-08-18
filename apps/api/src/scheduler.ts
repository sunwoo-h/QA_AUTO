/**
 * 주기 실행 스케줄러 (FR-8.5, FR-3.4)
 * 예약 실행은 저장된 승인 설정(기존 템플릿)을 그대로 사용하고,
 * 신규 템플릿은 자동 포함하지 않는다 — Needs Review 배지로만 표시.
 */
import cron from 'node-cron';
import { runDiscovery, runQa } from '@oneweb-qa/worker';
import type { RouteContext } from './routes.js';

const activeTasks: cron.ScheduledTask[] = [];

export function validateCron(expression: string): boolean {
  return cron.validate(expression);
}

export function reloadSchedules(ctx: RouteContext): void {
  for (const task of activeTasks.splice(0)) task.stop();
  const schedules = ctx.repo.listSchedules().filter((s) => s.enabled);
  for (const schedule of schedules) {
    if (!cron.validate(schedule.cron)) {
      ctx.deps.log(`잘못된 cron 표현식 건너뜀: ${schedule.cron}`);
      continue;
    }
    const task = cron.schedule(schedule.cron, () => {
      executeScheduledRun(ctx, schedule.id).catch((err) =>
        ctx.deps.log(`예약 실행 오류: ${(err as Error).message}`),
      );
    });
    activeTasks.push(task);
  }
  ctx.deps.log(`스케줄 ${schedules.length}건 로드됨`);
}

async function executeScheduledRun(ctx: RouteContext, scheduleId: string): Promise<void> {
  const { repo, deps } = ctx;
  const schedule = repo.listSchedules().find((s) => s.id === scheduleId);
  if (!schedule || !schedule.enabled) return;
  const profile = repo.getProfile(schedule.siteProfileId);
  if (!profile) {
    deps.log(`예약 실행 건너뜀: 프로필을 찾을 수 없음 (${schedule.siteProfileId})`);
    return;
  }

  deps.log(`예약 실행 시작: profile=${schedule.siteProfileId} scope=${schedule.scopeLevel}`);
  const run = repo.createRun({
    siteProfileId: schedule.siteProfileId,
    scopeLevel: schedule.scopeLevel,
    startUrls: profile.startUrls,
    triggeredBy: 'SCHEDULED',
  });
  repo.updateSchedule(scheduleId, { lastRunAt: new Date().toISOString() });

  await runDiscovery(deps, run.id);

  const after = repo.getRun(run.id);
  if (after?.status !== 'AWAITING_APPROVAL') return; // 취소/실패 시 중단

  // FR-3.4: 기존(승인 이력이 있는) 템플릿만 자동 승인. 신규 템플릿은 제외.
  const approved = repo
    .listTemplates(schedule.siteProfileId)
    .filter((t) => t.createdAt < run.createdAt)
    .map((t) => t.id);

  if (approved.length === 0) {
    deps.log('예약 실행: 자동 승인할 기존 템플릿이 없어 승인 대기 상태로 둡니다.');
    return;
  }
  await runQa(deps, run.id, approved, []);
}
