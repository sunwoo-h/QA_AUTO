/** API 클라이언트 — fetch 래퍼 */

export interface ApiError {
  error: string;
  details?: string[];
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  // 본문이 없는 요청에 JSON 헤더를 붙이면 서버가 400(빈 JSON 본문)으로 거부하므로,
  // Content-Type은 본문이 있을 때만 설정한다.
  const res = await fetch(path, {
    ...options,
    headers: options?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
  });
  if (!res.ok) {
    let message = `요청 실패 (${res.status})`;
    try {
      const body = (await res.json()) as ApiError;
      message = body.error + (body.details ? `\n${body.details.join('\n')}` : '');
    } catch {
      /* 본문 없음 */
    }
    throw new Error(message);
  }
  return res.json() as Promise<T>;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown) =>
    request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
  delete: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
};

/** Run 진행 SSE 구독 */
export function subscribeRunEvents(runId: string, onEvent: (e: Record<string, unknown>) => void): () => void {
  const source = new EventSource(`/api/runs/${runId}/events`);
  source.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(msg.data));
    } catch {
      /* 무시 */
    }
  };
  return () => source.close();
}
