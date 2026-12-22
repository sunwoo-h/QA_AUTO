/**
 * OneWeb QA API 서버 부트스트랩
 * v1은 API + 워커를 한 프로세스에서 실행한다 (인프로세스 큐).
 * BullMQ/Redis 전환 시 WorkerDeps 인터페이스를 유지한 채 워커만 분리하면 된다.
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// .env는 프로젝트 루트 기준으로 로드 (실행 위치 무관)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
dotenv.config({ path: path.join(REPO_ROOT, '.env') });
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import type { WorkerDeps } from '@oneweb-qa/worker';
import { openDb, STORAGE_DIR } from './db.js';
import { createRepo } from './repo.js';
import { registerRoutes } from './routes.js';
import { eventHub } from './events.js';
import { reloadSchedules } from './scheduler.js';

const PORT = Number(process.env.PORT ?? 4000);

async function main(): Promise<void> {
  const db = openDb();
  const repo = createRepo(db);

  // 좀비 실행 복구: 이전 프로세스가 도중에 죽으면 실행이 DISCOVERING/RUNNING으로 영영 남아
  // "다른 검사가 이미 진행 중" 가드에 걸려 새 실행을 시작할 수 없게 된다.
  // 서버 부팅 시점에 진행 중이던 실행은 모두 실패 처리한다 (부팅 = 워커가 죽었다는 증거).
  for (const r of repo.listRuns()) {
    if (['PENDING', 'DISCOVERING', 'RUNNING'].includes(r.status)) {
      repo.updateRun(r.id, {
        status: 'FAILED',
        finishedAt: new Date().toISOString(),
        error: '서버가 재시작되어 실행이 중단되었습니다. 다시 실행해 주세요.',
      });
      console.log(`[recover] 중단된 실행 실패 처리: ${r.id} (${r.status} → FAILED)`);
    }
  }

  const app = Fastify({ logger: { level: 'warn' } });
  await app.register(cors, { origin: true });

  const deps: WorkerDeps = {
    repo,
    emit: (event) => eventHub.emit(event),
    storageDir: STORAGE_DIR,
    log: (message) => console.log(`[worker] ${message}`),
  };

  // 기본 Site Profile 시드 (최초 실행 시 Kia Italy 예시 생성 — PRD AC-1/AC-2 기준)
  if (repo.listProfiles().length === 0) {
    repo.createProfile({
      name: 'Kia Italy',
      baseUrl: 'https://www.kia.com/it/it',
      startUrls: ['https://www.kia.com/it/it'],
      locale: 'it-IT',
      scopeRules: { include: ['/it/it*'], exclude: [] },
      paramRules: {},
      dataIssueSignatures: [
        {
          id: 'no-models',
          text: 'Al momento non ci sono modelli disponibili',
          description: '판매 중인 모델 없음 (데이터 부족)',
        },
      ],
      legacyDomains: [],
    });
    console.log('[init] 기본 Site Profile "Kia Italy" 생성됨');
  }

  await registerRoutes(app, { repo, deps });

  // 프로덕션 빌드된 대시보드가 있으면 정적 서빙 (개발 시엔 Vite 데브서버 사용)
  const webDist = path.join(REPO_ROOT, 'apps', 'web', 'dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  }

  // 증적 보존 정책 (NFR-5): 90일 지난 스크린샷/Trace 삭제
  cleanupOldEvidence(90);

  reloadSchedules({ repo, deps });

  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`\nOneWeb QA 서버 실행 중: http://localhost:${PORT}`);
  if (fs.existsSync(webDist)) {
    // 사내망 공유용 주소 안내 (다른 PC에서 접속할 수 있는 IPv4 주소들)
    const lanIps = Object.values(os.networkInterfaces())
      .flat()
      .filter((n): n is os.NetworkInterfaceInfo => !!n && n.family === 'IPv4' && !n.internal)
      .map((n) => n.address);
    for (const ip of lanIps) {
      console.log(`   사내망 접속 주소 (동료 공유용): http://${ip}:${PORT}`);
    }
    if (!process.env.API_TOKEN) {
      console.log('   주의: API_TOKEN이 없어 접속 암호 없이 열려 있습니다 - .env에 API_TOKEN=원하는암호 추가를 권장합니다');
    }
    console.log('');
  } else {
    console.log(`   대시보드(개발): http://localhost:5173  |  배포 서빙은 npm run serve 사용\n`);
  }
}

function cleanupOldEvidence(retentionDays: number): void {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  for (const sub of ['screenshots', 'traces']) {
    const dir = path.join(STORAGE_DIR, sub);
    if (!fs.existsSync(dir)) continue;
    for (const runDir of fs.readdirSync(dir)) {
      const full = path.join(dir, runDir);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {
        /* 정리 실패 무시 */
      }
    }
  }
}

// 전역 안전망: 워커(Playwright)에서 새어 나온 비동기 예외가 서버 전체를 죽이지 않도록.
// Node 기본 동작은 unhandledRejection 시 프로세스 종료 → 실행이 좀비로 남고 API가 내려간다.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason instanceof Error ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err.message);
});

main().catch((err) => {
  console.error('서버 시작 실패:', err);
  process.exit(1);
});
