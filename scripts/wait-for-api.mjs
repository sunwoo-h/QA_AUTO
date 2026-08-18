/**
 * API 서버가 요청을 받을 준비가 될 때까지 기다린다.
 * 대시보드(Vite)를 이보다 먼저 띄우면 브라우저가 API를 호출했다가
 * ECONNREFUSED 프록시 에러를 쏟아내므로, dev 스크립트에서 이 단계를 거친다.
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** .env의 PORT를 반영 (API 서버와 같은 규칙) */
function resolvePort() {
  if (process.env.PORT) return Number(process.env.PORT);
  const envPath = path.join(REPO_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    const match = fs.readFileSync(envPath, 'utf8').match(/^\s*PORT\s*=\s*(\d+)/m);
    if (match) return Number(match[1]);
  }
  return 4000;
}

const PORT = resolvePort();
const TIMEOUT_MS = 90000;
const RETRY_INTERVAL_MS = 200;

function canConnect() {
  return new Promise((resolve) => {
    const socket = net.connect({ port: PORT, host: '127.0.0.1' });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

const startedAt = Date.now();
let notified = false;

while (Date.now() - startedAt < TIMEOUT_MS) {
  if (await canConnect()) {
    console.log(`API 서버 준비 완료 (${((Date.now() - startedAt) / 1000).toFixed(1)}초). 대시보드를 시작합니다.`);
    process.exit(0);
  }
  if (!notified) {
    console.log(`API 서버(포트 ${PORT}) 준비를 기다리는 중…`);
    notified = true;
  }
  await new Promise((r) => setTimeout(r, RETRY_INTERVAL_MS));
}

// 시간이 초과돼도 대시보드는 띄운다 — API 로그에서 원인을 볼 수 있도록.
console.warn(
  `API 서버가 ${TIMEOUT_MS / 1000}초 안에 준비되지 않았습니다. 위쪽 [api] 로그에서 오류를 확인하세요. 대시보드는 그대로 시작합니다.`,
);
process.exit(0);
