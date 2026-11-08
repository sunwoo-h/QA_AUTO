/**
 * 검사에 사용하는 User-Agent.
 * 실제 브라우저와 동일한 UA를 쓴다 — 일부 마켓의 WAF(Cloudflare 등)가 비브라우저 UA 요청을
 * 즉시 요청 제한(429)·IP 일시 밴으로 처리해, 탐색 시작만으로 사이트 전체가 차단되는 사례가 있었음
 * (예: kia.com 독일 마켓 — robots/sitemap을 node 기본 UA로 fetch하는 순간 밴).
 * robots.txt 존중 옵션은 별도로 유지되므로 크롤링 매너는 UA가 아닌 설정으로 지킨다.
 */
export const QA_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
