/**
 * Run 진행 상황 SSE 허브 (FR-8.3).
 * 워커가 emit()을 호출하면 해당 run을 구독 중인 모든 SSE 클라이언트에 전달된다.
 */
import { EventEmitter } from 'node:events';

export interface RunEvent {
  type: string;
  runId: string;
  [key: string]: unknown;
}

/** run별 이벤트 히스토리 보관 한도 */
const MAX_EVENTS_PER_RUN = 300;
const MAX_RUNS_TRACKED = 20;

class EventHub {
  private emitter = new EventEmitter();
  /** run별 최근 이벤트 링 버퍼 — 페이지 이탈/새로고침 후에도 진행 로그를 복원하기 위함 */
  private history = new Map<string, (RunEvent & { seq: number })[]>();
  private seq = 0;

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit(event: RunEvent): void {
    const stamped = { ...event, seq: ++this.seq };
    let buffer = this.history.get(event.runId);
    if (!buffer) {
      // 추적 run 수 상한: 가장 오래된 run 버퍼부터 제거 (Map은 삽입 순서 유지)
      if (this.history.size >= MAX_RUNS_TRACKED) {
        const oldest = this.history.keys().next().value;
        if (oldest !== undefined) this.history.delete(oldest);
      }
      this.history.set(event.runId, (buffer = []));
    }
    buffer.push(stamped);
    if (buffer.length > MAX_EVENTS_PER_RUN) buffer.splice(0, buffer.length - MAX_EVENTS_PER_RUN);

    this.emitter.emit(`run:${event.runId}`, stamped);
    this.emitter.emit('run:*', stamped);
  }

  /** run의 과거 이벤트 (서버 기동 이후, 최근 MAX_EVENTS_PER_RUN건) */
  getHistory(runId: string): (RunEvent & { seq: number })[] {
    return this.history.get(runId) ?? [];
  }

  subscribe(runId: string, listener: (e: RunEvent) => void): () => void {
    const channel = `run:${runId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }
}

export const eventHub = new EventHub();
