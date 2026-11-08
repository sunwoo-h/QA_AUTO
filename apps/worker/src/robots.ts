/**
 * robots.txt 존중 (FR-2.7) + sitemap.xml 시드 병합 (FR-2.3)
 * 외부 라이브러리 없이 단순 파서로 구현.
 */
import { QA_USER_AGENT } from './ua.js';

export interface RobotsRules {
  disallow: string[];
  sitemaps: string[];
}

export async function loadRobots(baseUrl: string): Promise<RobotsRules> {
  const rules: RobotsRules = { disallow: [], sitemaps: [] };
  try {
    const origin = new URL(baseUrl).origin;
    const res = await fetch(`${origin}/robots.txt`, { headers: { 'user-agent': QA_USER_AGENT }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return rules;
    const text = await res.text();
    let appliesToUs = false;
    for (const rawLine of text.split('\n')) {
      const line = rawLine.split('#')[0].trim();
      if (!line) continue;
      const [keyRaw, ...rest] = line.split(':');
      const key = keyRaw.trim().toLowerCase();
      const value = rest.join(':').trim();
      if (key === 'user-agent') {
        appliesToUs = value === '*';
      } else if (key === 'disallow' && appliesToUs && value) {
        rules.disallow.push(value);
      } else if (key === 'sitemap' && value) {
        rules.sitemaps.push(value);
      }
    }
  } catch {
    // robots.txt 접근 실패는 무시 (없는 것으로 간주)
  }
  return rules;
}

export function isDisallowed(url: string, rules: RobotsRules | null): boolean {
  if (!rules) return false;
  try {
    const path = new URL(url).pathname;
    return rules.disallow.some((rule) => path.startsWith(rule));
  } catch {
    return false;
  }
}

/** sitemap.xml에서 <loc> URL 추출 (sitemap index면 1단계 하위까지 병합).
 *  delayMs: 연속 fetch 사이 지연 — WAF 요청 제한 회피 (기본 500ms) */
export async function loadSitemapUrls(sitemapUrl: string, maxUrls = 2000, delayMs = 500): Promise<string[]> {
  const urls: string[] = [];
  try {
    const res = await fetch(sitemapUrl, { headers: { 'user-agent': QA_USER_AGENT }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return urls;
    const xml = await res.text();
    const locs = [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((m) => m[1]);
    if (/<sitemapindex/i.test(xml)) {
      for (const child of locs.slice(0, 10)) {
        await new Promise((ok) => setTimeout(ok, delayMs));
        const childUrls = await loadSitemapUrls(child, maxUrls - urls.length, delayMs);
        urls.push(...childUrls);
        if (urls.length >= maxUrls) break;
      }
    } else {
      urls.push(...locs);
    }
  } catch {
    // sitemap 없음/실패 무시
  }
  return urls.slice(0, maxUrls);
}
