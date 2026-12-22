/**
 * AI(H-Chat) 클라이언트를 한 곳에서 만든다.
 *
 * H-Chat에는 Claude를 부르는 주소가 두 가지 있고, 과금 방식이 다르다 (2026-11-18 실측):
 *  - Chat API   https://internal-apigw-kr.hmg-corp.io/hchat-in/api/v3  (POST /claude/messages, Authorization: Bearer)
 *      캐시를 직접 지정하지 않으면 전부 일반 입력으로 과금된다. 이 서비스는 호출마다 내용이 달라 캐시를
 *      재사용할 일이 없으므로 이 주소를 쓴다.
 *  - Claude Code 연동  https://h-chat-api.autoever.com/claude-code/v2  (Anthropic SDK 기본 경로)
 *      모든 요청을 1시간 캐시 쓰기(입력 단가의 2배)로 처리한다.
 *
 * ANTHROPIC_BASE_URL이 Chat API 주소면 SDK의 경로(/v1/messages)와 인증 헤더(x-api-key)를 Chat API 규격으로
 * 바꿔 보낸다. 그 밖의 주소(Claude Code 연동, Anthropic 공식 API)는 SDK 기본 동작 그대로다.
 */
import Anthropic from '@anthropic-ai/sdk';

type ClientOptions = NonNullable<ConstructorParameters<typeof Anthropic>[0]>;

export function isHChatApiBase(baseUrl: string | undefined): boolean {
  return /\/hchat-in\/api(\/|$)/.test(baseUrl ?? '');
}

export function createAiClient(opts: ClientOptions = {}): Anthropic {
  const base = (process.env.ANTHROPIC_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (!isHChatApiBase(base)) return new Anthropic(opts);
  return new Anthropic({
    ...opts,
    baseURL: base,
    apiKey: null,
    authToken: process.env.ANTHROPIC_API_KEY ?? '',
    fetch: (input, init) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return fetch(raw.replace(/\/v1\/messages(?=$|\?)/, '/claude/messages'), init);
    },
  });
}
