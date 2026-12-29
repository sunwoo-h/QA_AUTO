/**
 * Discovery Job — BFS 크롤링으로 템플릿 인벤토리 생성
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import {
  abstractPathPatterns,
  classifyLink,
  inferIdentityParams,
  mergeGroupPattern,
  normalizeUrl,
  paramsOf,
  pathPatternOf,
  stableHash,
  suggestSemanticName,
  type LinkCategory,
} from '@oneweb-qa/shared';
import { QA_USER_AGENT } from './ua.js';
import { ERROR_PATH, SOFT_404_TITLE, ERROR_HEADING } from './chrome-check.js';
import { suggestTemplateNames } from './ai.js';
import type { WorkerDeps } from './deps.js';
import { installSafeguards } from './safeguard.js';
import { isDisallowed, loadRobots, loadSitemapUrls, type RobotsRules } from './robots.js';
import { autoScroll, dismissConsentBanners, expandListContent, exploreClickNavigation, waitForDomStable } from './explore.js';

/** 경량 클릭 탐색(검증된 생산 그룹만)의 페이지당 클릭 상한 — 비용을 수 초 수준으로 묶는다 */
const LIGHT_EXPLORE_MAX_CLICKS = 10;

/**
 * 페이지의 locale 감지: html[lang] → og:locale 순으로 확인하고
 * "it-IT" 형태로 정규화한다 (지역 코드가 있는 신호를 우선).
 */
export async function detectPageLocale(page: Page): Promise<string | null> {
  const raw = await page
    .evaluate(() => ({
      lang: document.documentElement.getAttribute('lang') || null,
      og: document.querySelector('meta[property="og:locale"]')?.getAttribute('content') || null,
    }))
    .catch(() => null);
  if (!raw) return null;

  const normalize = (value: string): string | null => {
    const parts = value.trim().replace('_', '-').split('-');
    if (!/^[a-zA-Z]{2,3}$/.test(parts[0] ?? '')) return null;
    let out = parts[0].toLowerCase();
    if (parts[1] && /^[a-zA-Z]{2}$/.test(parts[1])) out += '-' + parts[1].toUpperCase();
    return out;
  };

  const lang = raw.lang ? normalize(raw.lang) : null;
  const og = raw.og ? normalize(raw.og) : null;
  if (lang?.includes('-')) return lang;
  if (og?.includes('-')) return og;
  return lang ?? og;
}

interface QueueItem {
  url: string;
  depth: number;
  /** 사이트맵에서 온 시드 여부 — 시드 방문에는 예산 상한(70%)을 적용해 링크 발견 몫을 보장 */
  sitemapSeed?: boolean;
  /** 브라우저 크래시로 실패해 한 번 재시도된 항목 (무한 재시도 방지) */
  crashRetried?: boolean;
  /** 레이트 리밋(429)으로 백오프 후 한 번 재시도된 항목 (무한 재큐 방지) */
  rateRetried?: boolean;
}

/** 방문 예산 중 사이트맵 시드가 쓸 수 있는 최대 비율 — 나머지는 링크·클릭 발견분 몫 */
const SITEMAP_VISIT_RATIO = 0.7;

/** 탐색 페이지 워치독: 한 페이지 처리(로드+클릭 탐색 포함)가 이 시간을 넘기면 건너뛴다.
 *  개별 동작에 타임아웃이 있어도 그 틈새에서 await가 영원히 안 풀리면 워커가 얼고,
 *  3개 워커가 다 얼면 실행이 영구 정지한다(현대 인도 736페이지 15시간 정지 사례).
 *  QA 잡 워치독(5분)과 같은 원리 — 클릭 탐색 예산(90초)을 여유 있게 넘는 3분. */
const CRAWL_WATCHDOG_MS = 3 * 60_000;

/**
 * 페이지의 "화면 요소 목록"을 뽑는다 (문자열 소스 - tsx/esbuild __name 문제 회피).
 * 같은 유형의 페이지들 가운데 대표를 고르는 데 쓴다: 유형에 나타나는 모든 요소가 한 번씩 포함되도록 최소한의 페이지를 고른다.
 *
 * 요소 = 화면에 보이는 조작 요소의 "모양"(태그 + 역할 + 클래스, 선택·열림 같은 상태 표시는 제외),
 *        선택 묶음의 이름(라디오·체크박스 name, 숫자는 #로), 드롭다운, 그리고 지도·영상·입력 폼 같은 큰 구성물의 유무.
 * 차량명·가격 같은 내용 문구는 넣지 않는다 - 내용이 아니라 화면 구성이 같은지를 보기 위한 것이다.
 * 사이트의 헤더·푸터·쿠키 배너는 모든 페이지에 공통이라 제외한다. 특정 사이트의 클래스 이름을 가정하지 않는다.
 */
const STRUCTURE_FEATURES_SOURCE = `(() => {
  const out = new Set();
  const chrome = 'header, footer, nav, [role="banner"], [role="contentinfo"], [role="navigation"], [id*="onetrust"], [class*="onetrust"], [id*="cookie"], [class*="cookie"], [id*="consent"]';
  const clsOf = (el) => (typeof el.className === 'string' ? el.className : '').split(/\\s+/).filter((c) => c && !/^(is-|has-)|^(active|selected|on|open|opened|current|checked|disabled|focus|hover)$|disabled$/i.test(c)).sort().join('.');
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  for (const el of document.querySelectorAll('button, [role="button"], [role="tab"], summary, a[href="#"], label')) {
    if (el.closest(chrome) || !shown(el)) continue;
    out.add('btn|' + el.tagName + '|' + (el.getAttribute('role') || '') + '|' + clsOf(el));
    if (out.size >= 300) break;
  }
  for (const el of document.querySelectorAll('input[type="radio"], input[type="checkbox"]')) {
    if (el.closest(chrome)) continue;
    out.add('grp|' + el.type + ':' + (el.name || '').replace(/\\d+/g, '#'));
  }
  for (const el of document.querySelectorAll('select')) { if (!el.closest(chrome) && shown(el)) out.add('sel|' + (el.name || '').replace(/\\d+/g, '#') + '|' + clsOf(el)); }
  const main = document.querySelector('main, [role="main"]') || document.body;
  if (main.querySelector('video')) out.add('media|video');
  if (main.querySelector('iframe')) out.add('media|iframe');
  if (main.querySelector('form')) out.add('media|form');
  if (main.querySelector('table')) out.add('media|table');
  if (main.querySelector('canvas')) out.add('media|canvas');
  return Array.from(out).sort();
})()`;

export async function runDiscovery(deps: WorkerDeps, runId: string): Promise<void> {
  const { repo, emit, log } = deps;
  const run = repo.getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  const profile = repo.getProfile(run.siteProfileId);
  if (!profile) throw new Error(`Site profile not found: ${run.siteProfileId}`);

  const caps = profile.safetyCaps;
  const discoveryStartedAt = new Date().toISOString();
  repo.updateRun(runId, { status: 'DISCOVERING', startedAt: discoveryStartedAt });
  emit({ type: 'run.status', runId, status: 'DISCOVERING' });

  const robots: RobotsRules | null = profile.ignoreRobots ? null : await loadRobots(profile.baseUrl);

  // 시드: 시작 URL + sitemap.xml 병합
  const seeds = [...run.startUrls];
  // robots.txt에 전 마켓 사이트맵이 수십 개 등재된 사이트(kia.com 등)가 있으므로,
  // 프로필 범위에 해당하는 사이트맵만 골라 fetch한다 — 무관 마켓 fetch 연발은
  // 낭비일 뿐 아니라 WAF 요청 제한(429·IP 밴)을 유발한다.
  const basePath = new URL(profile.baseUrl).pathname.replace(/\/$/, '');
  const sitemapInScope = (sm: string): boolean => {
    try {
      const u = new URL(sm);
      if (u.host !== new URL(profile.baseUrl).host) return false;
      if (basePath && u.pathname.startsWith(basePath)) return true;
      return (
        classifyLink({ url: sm, baseUrl: profile.baseUrl, scopeRules: profile.scopeRules, legacyDomains: profile.legacyDomains }) ===
        'ONEWEB_IN_SCOPE'
      );
    } catch {
      return false;
    }
  };
  const allSitemaps = robots?.sitemaps?.length ? robots.sitemaps : [`${new URL(profile.baseUrl).origin}/sitemap.xml`];
  // 사이트맵 파일이 사이트 최상위(/sitemap.xml 등)에 하나로 있는 사이트는, 포함 경로 패턴(/en* 등)이
  // 사이트맵 파일 주소와 맞지 않아 통째로 빠진다. 범위에 맞는 사이트맵이 하나도 없으면 같은 호스트의
  // 최상위 사이트맵을 쓴다 (그 안의 주소는 아래에서 다시 범위로 거른다).
  const isRootSitemap = (sm: string): boolean => {
    try {
      const u = new URL(sm);
      return u.host === new URL(profile.baseUrl).host && u.pathname.split('/').filter(Boolean).length <= 1;
    } catch {
      return false;
    }
  };
  const scopedSitemaps = allSitemaps.filter(sitemapInScope);
  const sitemapSources = (scopedSitemaps.length ? scopedSitemaps : allSitemaps.filter(isRootSitemap)).slice(0, 10);
  if (allSitemaps.length > sitemapSources.length) {
    log(`sitemap ${allSitemaps.length}개 중 범위 내 ${sitemapSources.length}개만 사용 (무관 마켓 제외)`);
  }
  const sitemapDelayMs = Math.max(500, caps.requestDelayMs);
  let sitemapSeeded = 0;
  for (const sm of sitemapSources) {
    const sitemapUrls = await loadSitemapUrls(sm, 2000, sitemapDelayMs);
    await sleep(sitemapDelayMs);
    if (sitemapUrls.length === 0) {
      // 조용히 묻히면 "탐색이 유난히 작게 나온" 원인을 알 수 없게 된다 (기아 인도 사례)
      log(`사이트맵을 불러오지 못했거나 비어 있음: ${sm} - 링크 탐색만으로 진행`);
      continue;
    }
    const inScope = sitemapUrls.filter(
      (u) =>
        classifyLink({
          url: u,
          baseUrl: profile.baseUrl,
          scopeRules: profile.scopeRules,
          legacyDomains: profile.legacyDomains,
        }) === 'ONEWEB_IN_SCOPE',
    );
    log(`sitemap ${sm} → ${sitemapUrls.length}건 중 in-scope ${inScope.length}건 시드 병합`);
    if (inScope.length) {
      sitemapSeeded += inScope.length;
      seeds.push(...inScope);
    }
  }
  if (sitemapSources.length === 0) log('사용할 사이트맵 없음 - 링크 탐색만으로 진행');
  log(`시드 구성: 시작 URL ${run.startUrls.length}건 + 사이트맵 ${sitemapSeeded}건`);

  const visited = new Set<string>();
  const queue: QueueItem[] = [];
  const observedByPattern = new Map<string, Set<string>>();
  /** 방문한 페이지별 화면 요소 목록 (대표 페이지 선정용) */
  const featuresByUrl = new Map<string, string[]>();
  // AI 이름 초안용 페이지 <title>/H1 표본 (유형당 최대 3개) — 표시용 컨텍스트일 뿐 판정과 무관
  const titleSamplesByPattern = new Map<string, string[]>();
  // 구조 지문: 유형당 첫 페이지의 DOM 구조 해시 — 병합 "제안" 근거로만 쓰인다 (판정과 무관)
  const fingerprintByPattern = new Map<string, number>();
  // GT AI 보조 판정용 페이지 시그널 (유형당 첫 페이지) — 탐색 종료 시 파일로 저장
  const gtSignalsByPattern = new Map<string, Record<string, unknown>>();
  const outLinks = new Map<string, LinkCategory>();
  // 클릭 탐색 상태: 템플릿별 탐색 횟수 + 무반응으로 판명된 클릭 그룹
  const exploredByPattern = new Map<string, number>();
  const deadGroupsByPattern = new Map<string, Set<string>>();
  // 완전 클릭 탐색에서 "실제로 페이지 이동을 만들어낸" 버튼 그룹의 기억.
  // 같은 템플릿이라도 버튼의 목적지는 인스턴스마다 다를 수 있으므로(예: 항목별 상세로 가는 CTA),
  // 탐색 한도를 넘긴 나머지 인스턴스에서는 이 그룹만 눌러보는 경량 탐색으로 목적지를 수집한다.
  const productiveGroupsByPattern = new Map<string, Set<string>>();
  // locale 자동 감지: 페이지별 감지값 다수결 (설정 자동화)
  const localeVotes = new Map<string, number>();

  // ---- 유형 인지 크롤 예산 ----
  // "유형당 최대 저장 페이지" 상한을 저장 단계가 아니라 크롤 단계부터 적용한다:
  // 이미 표본이 찬 유형의 페이지는 방문을 생략하고 존재만 기록해, 방문 예산(maxPagesTotal)을
  // 아직 못 본 유형의 발견에 쓴다. 병합 패턴(경로 추상화·승인 그룹)은 크롤 중 주기적으로 재계산.
  const storedGroupOf = new Map<string, string>();
  for (const group of profile.paramRules.pathMergeGroups ?? []) {
    const gp = mergeGroupPattern(group);
    for (const p of group) storedGroupOf.set(p, gp);
  }
  const visitedByConcrete = new Map<string, number>(); // 실제 방문한 페이지 수 (크롤 시점 경로 패턴 기준)
  let crawlAbstract = new Map<string, string>(); // 크롤 중 재계산되는 경로 병합 매핑
  let visitsSinceAbstract = 0;
  let saturatedSkips = 0;
  const crawlTargetOf = (concrete: string): string =>
    storedGroupOf.get(concrete) ?? crawlAbstract.get(concrete) ?? concrete;
  const visitedInType = (target: string): number => {
    let n = 0;
    for (const [cp, c] of visitedByConcrete) if (crawlTargetOf(cp) === target) n += c;
    return n;
  };

  // 시작 URL(사용자 지정)은 시드 상한의 예외 — 사이트맵에서 온 시드만 sitemapSeed로 표시
  const startUrlSet = new Set<string>();
  for (const s of run.startUrls) {
    try {
      startUrlSet.add(normalizeUrl(s, profile.paramRules));
    } catch {
      /* 무시 */
    }
  }
  for (const seed of seeds) {
    try {
      const normalized = normalizeUrl(seed, profile.paramRules);
      if (!visited.has(normalized)) {
        visited.add(normalized);
        queue.push({ url: normalized, depth: 0, sitemapSeed: !startUrlSet.has(normalized) });
      }
    } catch {
      log(`잘못된 시드 URL 무시: ${seed}`);
    }
  }

  // 실행 옵션: 링크 오류(4xx/5xx) 페이지를 인벤토리에서 제외 (페이지 목록 추출용, 기본 꺼짐)
  const excludeErrorPages = Boolean((run.stats as { excludeErrorPages?: boolean }).excludeErrorPages);
  if (excludeErrorPages) log('링크 오류 페이지 제외 모드로 탐색 - QA 검사 목적이면 이 옵션을 끄고 재탐색하세요');
  let excludedErrorCount = 0;

  let browser: Browser | null = null;
  let crawled = 0;
  let loadFailures = 0;
  let sitemapVisits = 0;
  let seedBudgetSkips = 0;
  const sitemapVisitBudget = Math.max(1, Math.floor(caps.maxPagesTotal * SITEMAP_VISIT_RATIO));

  // ---- 레이트 리밋(429) 백오프 — 모든 워커 공유 ----
  // Cloudflare 등 WAF는 요청률 초과 시 429(error 1015)를 내는데, 멈추지 않고 계속 요청하면
  // 차단이 연장·강화된다(기아 독일/영국 동시 탐색에서 실패 69%/24% 사례). 429 감지 시
  // 전 워커가 함께 쉬었다가 재개하고, 그래도 반복되면 수집분을 보존한 채 탐색을 접는다.
  let backoffUntil = 0;        // 이 시각까지 모든 워커 대기
  let backoffCount = 0;        // 백오프 발동 횟수 (점증 대기 산정)
  let rateLimitHits = 0;       // 429로 응답받은 요청 수 (통계)
  let rateLimitGiveUp = false; // 상한 초과 → 남은 큐 포기
  const BACKOFF_BASE_MS = 60_000;      // 1분부터 시작
  const BACKOFF_MAX_MS = 8 * 60_000;   // 회당 최대 8분
  const BACKOFF_GIVEUP = 6;            // 6회(누적 약 30분) 넘게 반복되면 포기
  /** 429 감지 시 호출 — 백오프 창을 열고, 상한 초과면 give-up 플래그를 세운다 */
  const triggerBackoff = (status: number, url: string) => {
    rateLimitHits++;
    if (Date.now() < backoffUntil || rateLimitGiveUp) return; // 이미 대기 중이면 중복 발동 방지
    backoffCount++;
    if (backoffCount > BACKOFF_GIVEUP) {
      rateLimitGiveUp = true;
      backoffUntil = 0;
      log(`레이트 리밋이 백오프 ${BACKOFF_GIVEUP}회 후에도 계속됨 - 남은 큐를 포기하고 수집분으로 마무리 (대상 서버가 이 IP를 장기 차단 중, 시간을 두고 재탐색 권장)`);
      writeBackoffState(0, 0);
      return;
    }
    const waitMs = Math.min(BACKOFF_BASE_MS * 2 ** (backoffCount - 1), BACKOFF_MAX_MS);
    backoffUntil = Date.now() + waitMs;
    log(`레이트 리밋(HTTP ${status}) 감지 (${url}) - 전체 탐색을 ${Math.round(waitMs / 1000)}초 쉬었다가 재개 (백오프 ${backoffCount}/${BACKOFF_GIVEUP})`);
    // 대기 상태를 DB에도 남긴다 — 통계가 갱신되지 않는 동안 화면이 "멈춤"으로 보이는 것을 막는다
    writeBackoffState(backoffUntil, Math.round(waitMs / 1000));
  };
  /** 백오프 상태를 run.stats에 기록 (untilEpochMs=0이면 대기 해제) */
  const writeBackoffState = (untilEpochMs: number, waitSec: number) => {
    try {
      const cur = repo.getRun(runId);
      if (!cur) return;
      repo.updateRun(runId, {
        stats: {
          ...cur.stats,
          rateLimitBackoff: { untilEpochMs, waitSec, count: backoffCount, max: BACKOFF_GIVEUP },
        } as never,
      });
    } catch {
      /* 상태 표시용이므로 실패해도 탐색은 계속 */
    }
  };
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      userAgent: QA_USER_AGENT,
      viewport: { width: 1440, height: 900 },
      // 직전 실행에서 감지된 locale (첫 실행은 기본값) — 검사와 동일 조건으로 탐색
      locale: profile.locale,
    });
    // 탐색 단계 리소스 차단: 링크 수집에 이미지·폰트·미디어는 필요 없다.
    // 페이지 로드가 크게 빨라지고 대상 서버 부하(=WAF 차단 리스크)도 줄어든다.
    // 이미지 로딩 검사는 QA 단계에서 차단 없이 원본 그대로 수행한다.
    // catch 필수: 페이지 이동·종료와 겹치면 abort/continue가 거부되는데,
    // 잡지 않으면 unhandledRejection으로 서버 프로세스 전체가 죽는다.
    await context.route('**/*', (route) => {
      const blocked = ['image', 'font', 'media'].includes(route.request().resourceType());
      return (blocked ? route.abort() : route.continue()).catch(() => {});
    });
    await installSafeguards(context);

    // 동시 컨텍스트 수만큼 워커 페이지로 큐 소비
    const workers: Promise<void>[] = [];
    let active = 0;

    const processNext = async (initialPage: Page): Promise<void> => {
      let page = initialPage;
      while (true) {
        const current = repo.getRun(runId);
        if (!current || current.status === 'CANCELED') return;
        if (rateLimitGiveUp) return; // 레이트 리밋 포기 — 남은 큐를 돌지 않고 수집분으로 마무리
        // 백오프 창: 전 워커 공동 대기. 창이 끝나면 첫 워커가 대기 표시를 해제한다.
        if (Date.now() < backoffUntil) { await sleep(1000); continue; }
        if (backoffUntil > 0) {
          backoffUntil = 0;
          log(`레이트 리밋 대기 종료 - 탐색 재개 (백오프 ${backoffCount}/${BACKOFF_GIVEUP})`);
          writeBackoffState(0, 0);
        }
        const item = queue.shift();
        if (!item) {
          if (active === 0) return;
          await sleep(200);
          continue;
        }
        if (crawled >= caps.maxPagesTotal) return;
        active++;
        let didVisit = false;
        try {
          // 워치독: 페이지 하나가 어디선가 영구 대기에 빠져도 워커는 계속 전진한다.
          // 초과 시 아래 catch가 크래시와 동일하게 페이지를 교체해 잔여 대기를 정리한다.
          const crawlPromise = crawlPage(page, item);
          crawlPromise.catch(() => {}); // 페이지 교체 후 늦게 거부되어도 unhandledRejection 방지
          let watchdog: NodeJS.Timeout | undefined;
          didVisit = await Promise.race([
            crawlPromise,
            new Promise<never>((_, reject) => {
              watchdog = setTimeout(
                () => reject(new Error('CRAWL_WATCHDOG: 페이지 크래시 수준의 무응답 - 페이지 교체')),
                CRAWL_WATCHDOG_MS,
              );
            }),
          ]).finally(() => clearTimeout(watchdog));
        } catch (err) {
          didVisit = true;
          const message = (err as Error).message;
          // 무거운 페이지가 브라우저 탭을 죽이면(Page crashed) 페이지 객체가 영구 오염되어
          // 이 워커의 이후 방문이 전부 연쇄 실패한다(기아 인도 사례: 207회 중 148회 실패).
          // 새 페이지로 교체해 워커를 살리고, 크래시 유발 항목은 1회에 한해 재시도한다.
          if (/crashed|has been closed|CRAWL_WATCHDOG/i.test(message)) {
            await page.close().catch(() => {});
            try {
              page = await context.newPage();
              log(`브라우저 페이지 크래시 감지 → 새 페이지로 교체 (${item.url})`);
            } catch {
              /* 컨텍스트 종료 중이면 워커 루프가 곧 정리된다 */
            }
            // 워치독 초과는 재시도하지 않는다 — 같은 페이지가 또 3분을 태울 가능성이 높다
            if (message.includes('CRAWL_WATCHDOG')) {
              loadFailures++;
              log(`탐색 워치독 초과로 건너뜀 (${item.url})`);
            } else if (!item.crashRetried) {
              queue.push({ ...item, crashRetried: true });
            } else {
              loadFailures++;
              log(`탐색 실패 (재시도 포함, ${item.url}): ${message}`);
            }
          } else {
            loadFailures++;
            log(`탐색 실패 (${item.url}): ${message}`);
          }
        } finally {
          active--;
        }
        // 방문 생략(유형 포화·robots 스킵)은 요청을 만들지 않았으므로 지연도 생략
        if (didVisit) await sleep(caps.requestDelayMs);
      }
    };

    /** @returns 실제로 페이지를 방문했으면 true (방문 생략 시 false — 예산·지연 미소모) */
    const crawlPage = async (page: Page, item: QueueItem): Promise<boolean> => {
      if (robots && isDisallowed(item.url, robots)) {
        log(`robots.txt disallow로 건너뜀: ${item.url}`);
        return false;
      }

      // 유형 포화 검사: 이 유형에서 이미 상한(maxInstancesPerTemplate)만큼 방문했다면
      // 페이지를 열지 않고 건너뛴다. 인벤토리에도 넣지 않는다 — maxPagesTotal은 "검사 대상
      // 규모"에 대한 약속이기도 하므로, 방문하지 않은 URL이 검사 목록을 부풀리면 안 된다.
      const concretePattern = pathPatternOf(item.url);
      if (visitedInType(crawlTargetOf(concretePattern)) >= caps.maxInstancesPerTemplate) {
        saturatedSkips++;
        return false;
      }

      // 사이트맵 시드 예산 상한: 시드 방문이 예산의 70%에 닿으면 남은 시드는 건너뛴다.
      // 링크·클릭으로 발견되는 페이지(사이트맵에 없는 커머스·쿼리 라우팅 영역) 몫 30%를 보장한다.
      if (item.sitemapSeed && sitemapVisits >= sitemapVisitBudget) {
        seedBudgetSkips++;
        return false;
      }

      crawled++;
      if (item.sitemapSeed) sitemapVisits++;
      emit({ type: 'discovery.progress', runId, crawled, queued: queue.length, url: item.url });
      // 진행 상태를 주기적으로 DB에도 남긴다 — 진행 이벤트는 메모리 전용이라 서버 재시작 시
      // 사라지는데, 실행이 중간에 멈추면 "어디까지 갔는지"를 알 길이 없었다 (현대 인도 사례)
      if (crawled % 10 === 0) {
        const cur = repo.getRun(runId);
        if (cur) {
          repo.updateRun(runId, {
            stats: { ...cur.stats, crawlAttempts: crawled, queueRemaining: queue.length, lastCrawledUrl: item.url } as never,
          });
        }
      }

      // 일시 오류 대비: 페이지 로드 1회 재시도
      let response = null as Awaited<ReturnType<typeof page.goto>>;
      try {
        response = await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      } catch {
        await sleep(2000);
        response = await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      }

      // 레이트 리밋 감지: 429, 또는 403 중 WAF 챌린지 화면(Cloudflare 등).
      // 백오프 창을 열고 이 URL은 한 번만 재큐한다 — 429 페이지를 긁어 봐야 쓰레기 템플릿만 생긴다.
      {
        const rlStatus = response?.status() ?? 0;
        let rateLimited = rlStatus === 429;
        if (!rateLimited && rlStatus === 403) {
          const t = await page.title().catch(() => '');
          rateLimited = /just a moment|access denied|attention required|rate limit/i.test(t);
        }
        if (rateLimited) {
          triggerBackoff(rlStatus, item.url);
          if (!item.rateRetried && !rateLimitGiveUp) queue.push({ ...item, rateRetried: true });
          return true; // 요청은 발생했으므로 방문으로 집계(지연 적용)
        }
      }

      // "링크 오류 페이지 제외" 모드 (실행 옵션, 페이지 목록 추출용) — 렌더 전 빠른 판정:
      // ① HTTP 4xx/5xx ② 최종 URL이 에러 경로(/404/ 등)로 리다이렉트 ③ 제목이 에러 페이지 패턴.
      // 많은 사이트가 없는 페이지를 200 + /404/ 리다이렉트로 응답하므로(soft-404) 상태 코드만으로는 부족하다.
      // QA 목적의 일반 탐색에서는 꺼져 있어 404도 검사 대상에 포함된다.
      if (excludeErrorPages) {
        let isError = (response?.status() ?? 0) >= 400;
        if (!isError) {
          try {
            isError = ERROR_PATH.test(new URL(page.url()).pathname);
          } catch {
            /* URL 파싱 실패 무시 */
          }
        }
        if (!isError) {
          const title = await page.title().catch(() => '');
          isError = SOFT_404_TITLE.test(title);
        }
        if (isError) {
          excludedErrorCount++;
          return true;
        }
      }
      // SPA 대응: 로드 완료 후 DOM 안정화 대기
      // networkidle은 트래킹이 많은 사이트에서 매번 타임아웃까지 기다리게 되어 DOM 관찰로 대체
      await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
      await waitForDomStable(page, 4000);

      // 렌더 후 본문 판정 — 제목·URL·상태는 정상인데 화면에 에러가 그려지는 페이지(JS로 나중에
      // 렌더되는 SPA 에러 화면 등)를 잡는다. 본문 대표 제목(h1)에만 적용해 오탐을 막는다.
      if (excludeErrorPages) {
        const heading = await page
          .evaluate(() => {
            const main = document.querySelector('main, [role="main"]') || document.body;
            const h1 = main.querySelector('h1');
            const h2 = main.querySelector('h2');
            return ((h1?.textContent || '') + ' | ' + (h2?.textContent || '')).replace(/\s+/g, ' ').trim().slice(0, 160);
          })
          .catch(() => '');
        if (heading && ERROR_HEADING.test(heading)) {
          excludedErrorCount++;
          return true;
        }
      }
      // 동의 배너가 상호작용·렌더링을 가리지 않도록 처리
      await dismissConsentBanners(page);
      // 지연 로딩 콘텐츠까지 렌더링되도록 스크롤 후 수집
      await autoScroll(page);
      await waitForDomStable(page, 1500);

      const pattern = concretePattern;
      if (!observedByPattern.has(pattern)) observedByPattern.set(pattern, new Set());
      observedByPattern.get(pattern)!.add(item.url);
      // 대표 페이지 선정용 화면 요소 목록 (AI 없음, 화면을 바꾸지 않는 읽기 전용 수집)
      const features = (await page.evaluate(STRUCTURE_FEATURES_SOURCE).catch(() => null)) as string[] | null;
      if (features && features.length > 0) featuresByUrl.set(item.url, features);

      // 유형별 방문 수 기록 + 병합 매핑 주기적 재계산 (25방문마다).
      // 주의: 방문 스킵(포화) 판단에는 "마지막 세그먼트 와일드카드(…/*)" 병합을 쓰지 않는다 —
      // 그 형태는 서로 다른 페이지들의 섹션 묶음일 수 있어서(예: base 오설정 시 /de/* 가
      // 최상위 전체를 삼켜 probefahrt·broschuere까지 스킵된 사고), 확신이 높은
      // 중간 세그먼트 병합(/modelle/*/entdecken 등)만 포화 판단에 사용한다.
      // 인벤토리 병합(저장 단계)은 기존대로 전체 병합 규칙을 쓴다.
      visitedByConcrete.set(pattern, (visitedByConcrete.get(pattern) ?? 0) + 1);
      if (++visitsSinceAbstract >= 25) {
        visitsSinceAbstract = 0;
        crawlAbstract = new Map(
          [...abstractPathPatterns([...observedByPattern.keys()], basePath)].filter(
            ([, target]) => !target.endsWith('/*'),
          ),
        );
      }

      if ((titleSamplesByPattern.get(pattern)?.length ?? 0) < 3) {
        const meta = await page
          .evaluate(() => ({
            title: (document.title || '').replace(/\s+/g, ' ').trim().slice(0, 120),
            h1: (document.querySelector('h1')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
          }))
          .catch(() => null);
        if (meta && (meta.title || meta.h1)) {
          const arr = titleSamplesByPattern.get(pattern) ?? [];
          arr.push(meta.title && meta.h1 && meta.title !== meta.h1 ? `${meta.title} - ${meta.h1}` : meta.title || meta.h1);
          titleSamplesByPattern.set(pattern, arr);
        }
      }

      // GT AI 보조 판정용 "페이지 시그널 번들" (유형당 첫 페이지 1회) —
      // 언어·레이아웃과 무관하게 페이지의 "기능"을 드러내는 신호를 압축 수집한다.
      // (규칙이 못 잡은 유형에 한해, 사용자가 버튼으로 AI 판정을 실행할 때 근거로 쓰임)
      if (!gtSignalsByPattern.has(pattern)) {
        const sig = await page
          .evaluate(() => ({
            title: (document.title || '').replace(/\s+/g, ' ').trim().slice(0, 120),
            h1: (document.querySelector('h1')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
            h2: Array.from(document.querySelectorAll('main h2, [role="main"] h2, h2'))
              .slice(0, 8)
              .map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80))
              .filter((t) => t.length > 0),
            // 레이아웃 구조 신호 (언어·URL 무관): 모델 상세(PIP)는 제원 표·갤러리·색상 스와치가
            // 한 페이지에 모인다. 이 co-occurrence로 PIP를 구조 지문으로 식별한다.
            // 주의: evaluate 안에서 이름 있는 함수(화살표 포함)를 선언하면 tsx(esbuild)의 __name
            // 래핑 때문에 브라우저에서 ReferenceError가 난다 — 반드시 인라인 표현식만 쓴다.
            layout: {
              specTable:
                (document.querySelector('main, [role="main"]') || document.body).querySelectorAll('table').length >= 1 ||
                (document.querySelector('main, [role="main"]') || document.body).querySelector('[class*="spec" i], [class*="techni" i], [id*="spec" i]') != null,
              gallery:
                (document.querySelector('main, [role="main"]') || document.body).querySelector('[class*="galler" i], [class*="carousel" i], [class*="slider" i]') != null,
              colorSwatch:
                (document.querySelector('main, [role="main"]') || document.body).querySelectorAll('[class*="color" i] button, [class*="colour" i] button, [class*="swatch" i]').length >= 2,
              trim:
                (document.querySelector('main, [role="main"]') || document.body).querySelector('[class*="trim" i], [class*="grade" i], [class*="variant" i]') != null,
              priceOrConfig: /€|£|\$|₹|kr\b|from\b|ab\b|fra\b|configur|konfigur/i.test(
                ((document.querySelector('main, [role="main"]') || document.body).textContent || '').slice(0, 20000),
              ),
            },
            ctas: Array.from(
              document.querySelectorAll('main a, main button, [role="main"] a, [role="main"] button').length > 0
                ? document.querySelectorAll('main a, main button, [role="main"] a, [role="main"] button')
                : document.querySelectorAll('button, a[class*="btn"], a[class*="cta"], form a'),
            )
              .map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim())
              .filter((t) => t.length >= 2 && t.length <= 40)
              .slice(0, 10),
            formFields: document.querySelectorAll('form input, form select, form textarea').length,
            // 앵커 텍스트만 모아 경로 형태로 — 컨테이너 통짜 텍스트는 JSON-LD 스크립트가 섞일 수 있음
            breadcrumb: Array.from(
              document.querySelectorAll('nav[aria-label*="readcrumb"] a, .breadcrumb a, .breadcrumbs a'),
            )
              .map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim())
              .filter((t) => t.length > 0 && t.length <= 40)
              .slice(0, 6)
              .join(' > '),
          }))
          .catch(() => null);
        if (sig && (sig.title || sig.h1)) gtSignalsByPattern.set(pattern, { url: item.url, ...sig });
      }

      if (!fingerprintByPattern.has(pattern)) {
        const fp = await page
          .evaluate(() => {
            // 페이지의 구조적 골격만 추출: 본문 상위 3단계의 (태그+대표 클래스) 시퀀스.
            // 언어·URL 설계와 무관하게 "화면 구조가 같으면 같은 유형"이라는 신호를 만든다.
            // 반복 형제(카드 목록 등)는 개수 버킷(1,2,n)으로 축약해 항목 수 차이에 흔들리지 않는다.
            // 주의: evaluate 안에서 이름 있는 내부 함수를 선언하면 tsx(esbuild)의 __name 래핑
            // 때문에 브라우저에서 ReferenceError가 난다 — 재귀 대신 스택 순회 + 익명 콜백만 사용.
            const sig: string[] = [];
            const skip = ['SCRIPT', 'STYLE', 'NOSCRIPT', 'LINK', 'META', 'TEMPLATE', 'IFRAME'];
            const stack: [Element, number][] = [[(document.querySelector('main') ?? document.body) as Element, 0]];
            while (stack.length > 0 && sig.length <= 400) {
              const [el, depth] = stack.pop()!;
              if (depth > 3) continue;
              const kids = Array.from(el.children).filter((c) => skip.indexOf(c.tagName) < 0);
              const keys = kids.map((c) => {
                const cls = (typeof (c as HTMLElement).className === 'string' ? ((c as HTMLElement).className as string) : '')
                  .split(/\s+/)
                  .filter((t) => /^[a-zA-Z][a-zA-Z0-9_-]{2,30}$/.test(t) && !/\d{3,}/.test(t))
                  .slice(0, 2)
                  .sort()
                  .join('.');
                return c.tagName + ':' + cls;
              });
              const toVisit: [Element, number][] = [];
              let i = 0;
              while (i < kids.length && sig.length <= 400) {
                let j = i;
                while (j + 1 < kids.length && keys[j + 1] === keys[i]) j++;
                const n = j - i + 1;
                sig.push(depth + '|' + keys[i] + '|' + (n >= 3 ? 'n' : n));
                toVisit.push([kids[i], depth + 1]);
                i = j + 1;
              }
              for (let k = toVisit.length - 1; k >= 0; k--) stack.push(toVisit[k]);
            }
            return sig.join('\n');
          })
          .catch(() => null);
        if (fp) fingerprintByPattern.set(pattern, stableHash(fp));
      }

      const pageLocale = await detectPageLocale(page);
      if (pageLocale) localeVotes.set(pageLocale, (localeVotes.get(pageLocale) ?? 0) + 1);

      // 클릭 탐색 대상 페이지에서는 '더보기'를 먼저 펼쳐 후보 풀을 목록 전체로 확장한다.
      // 풀을 넓힌 뒤 해시 순서로 클릭 표본을 뽑아야 "상단 카드만" 수집되는 편향이 사라진다.
      // (수집량 자체는 클릭 예산·템플릿당 인스턴스 상한이 그대로 제한 → 전수 수집 아님)
      const maxClicks = caps.maxClicksPerPage ?? 0;
      const exploredCount = exploredByPattern.get(pattern) ?? 0;
      // 같은 템플릿은 클릭 요소 구성이 같으므로 앞쪽 몇 곳만 클릭 탐색한다 (Safety Cap으로 조정)
      const willExplore = maxClicks > 0 && exploredCount < caps.explorePagesPerTemplate;
      if (willExplore) {
        const expandClicks = await expandListContent(page, 15);
        if (expandClicks > 0) {
          await autoScroll(page);
          await waitForDomStable(page, 1500);
          log(`목록 펼침 ${expandClicks}회 - 클릭 탐색 후보 풀 확장 (${item.url})`);
        }
      }

      const hrefs: string[] = await page.evaluate(() => {
        const out: string[] = [];
        document.querySelectorAll('a[href]').forEach((a) => out.push((a as HTMLAnchorElement).href));
        // href를 속성에서 유추할 수 있는 네비게이션 요소
        document.querySelectorAll('[data-href], [router-link]').forEach((el) => {
          const v = el.getAttribute('data-href') || el.getAttribute('router-link');
          if (v) out.push(v);
        });
        return out;
      });

      // SPA 클릭 탐색: 앵커 없이 JS 클릭으로만 이동 가능한 링크 수집
      if (willExplore) {
        exploredByPattern.set(pattern, exploredCount + 1);
        let dead = deadGroupsByPattern.get(pattern);
        if (!dead) deadGroupsByPattern.set(pattern, (dead = new Set()));
        const result = await exploreClickNavigation({
          page,
          maxClicks,
          deadGroups: dead,
          shouldStop: () => repo.getRun(runId)?.status === 'CANCELED',
        });
        if (result.productiveGroups.length) {
          let prod = productiveGroupsByPattern.get(pattern);
          if (!prod) productiveGroupsByPattern.set(pattern, (prod = new Set()));
          for (const g of result.productiveGroups) prod.add(g);
        }
        if (result.urls.length) {
          log(`클릭 탐색: 링크 ${result.urls.length}건 발견 (클릭 ${result.clicks}회, ${item.url})`);
          hrefs.push(...result.urls);
        }
        if (result.truncated) {
          log(`클릭 탐색 예산 초과로 일부만 확인함 (${item.url}) - Safety Cap의 '페이지당 최대 클릭 수'로 조정 가능`);
        }
      } else if (maxClicks > 0 && (productiveGroupsByPattern.get(pattern)?.size ?? 0) > 0) {
        // 경량 클릭 탐색: 완전 탐색에서 검증된 "이동을 만드는" 버튼 그룹만 눌러본다.
        // 페이지당 수 초 수준이라, 목적지가 인스턴스마다 다른 템플릿의 수집 폭을 저비용으로 넓힌다.
        const productive = productiveGroupsByPattern.get(pattern)!;
        const result = await exploreClickNavigation({
          page,
          maxClicks: Math.min(maxClicks, LIGHT_EXPLORE_MAX_CLICKS),
          deadGroups: deadGroupsByPattern.get(pattern) ?? new Set(),
          onlyGroups: productive,
          shouldStop: () => repo.getRun(runId)?.status === 'CANCELED',
        });
        if (result.urls.length) {
          log(`경량 클릭 탐색: 검증된 버튼 그룹 ${productive.size}종 → 링크 ${result.urls.length}건 발견 (${item.url})`);
          hrefs.push(...result.urls);
        }
      }

      for (const raw of hrefs) {
        let absolute: string;
        try {
          absolute = new URL(raw, item.url).toString();
        } catch {
          continue;
        }
        if (!/^https?:/i.test(absolute)) continue;

        const category = classifyLink({
          url: absolute,
          baseUrl: profile.baseUrl,
          scopeRules: profile.scopeRules,
          legacyDomains: profile.legacyDomains,
        });

        if (category === 'ONEWEB_IN_SCOPE') {
          let normalized: string;
          try {
            normalized = normalizeUrl(absolute, profile.paramRules);
          } catch {
            continue;
          }
          if (visited.has(normalized)) continue;
          if (item.depth + 1 > caps.maxDepth) continue;
          // 큐 등록은 실방문 예산(crawled)과 분리한다 — 사이트맵 시드가 예산보다 커도
          // 링크 발견 경로가 막히지 않는다 (기아 이탈리아 커머스 누락 사례).
          // 폭주 방지를 위한 완충 상한만 유지 (예산의 20배).
          if (visited.size >= caps.maxPagesTotal * 20) continue;
          visited.add(normalized);
          queue.push({ url: normalized, depth: item.depth + 1 });
        } else {
          // ②③④는 진입하지 않고 LinkCheck 대상으로만 기록
          const cleaned = absolute.split('#')[0];
          if (!outLinks.has(cleaned)) outLinks.set(cleaned, category);
        }
      }
      return true;
    };

    const contextPages = await Promise.all(
      Array.from({ length: Math.max(1, caps.concurrency) }, () => context.newPage()),
    );
    for (const page of contextPages) workers.push(processNext(page));
    await Promise.all(workers);
    await context.close();
  } finally {
    await browser?.close().catch(() => {});
  }

  const canceled = repo.getRun(runId)?.status === 'CANCELED';
  if (canceled) {
    log(`Discovery 취소됨 (run ${runId})`);
    return;
  }

  // ---- locale 자동 감지 확정 (다수결, 지역 코드 있는 변형 우선) ----
  if (localeVotes.size > 0) {
    const sorted = [...localeVotes.entries()].sort((a, b) => b[1] - a[1]);
    let detected = sorted[0][0];
    if (!detected.includes('-')) {
      // "it"이 다수라도 같은 언어의 "it-IT" 관측이 있으면 그 형태를 사용
      const regional = sorted.find(([l]) => l.startsWith(detected + '-'));
      if (regional) detected = regional[0];
    }
    if (detected !== profile.locale) {
      repo.updateProfile(profile.id, { locale: detected });
      log(`locale 자동 감지: ${detected} (기존: ${profile.locale}) - 검사 브라우저에 적용됩니다`);
    }
  }

  if (excludeErrorPages && excludedErrorCount > 0) {
    log(`링크 오류(4xx/5xx)로 제외된 페이지 ${excludedErrorCount}건`);
  }
  if (loadFailures > 0) {
    log(`페이지 로드 실패 ${loadFailures}건 / 시도 ${crawled}건 - 실패가 많으면 대상 사이트의 봇 차단(WAF) 또는 부하 설정 점검 필요`);
  }
  if (rateLimitHits > 0) {
    log(`레이트 리밋(429) 응답 ${rateLimitHits}건 · 백오프 ${backoffCount}회${rateLimitGiveUp ? ' · 상한 초과로 잔여 큐 포기' : ''} - 같은 호스트 동시 탐색을 피하고 요청 지연을 늘리세요`);
  }
  if (saturatedSkips > 0 || seedBudgetSkips > 0) {
    log(
      `방문 생략: 유형 포화 ${saturatedSkips}건 · 사이트맵 시드 상한 ${seedBudgetSkips}건 - ` +
        `실방문 ${crawled}건(시드 ${sitemapVisits}·발견 ${crawled - sitemapVisits})`,
    );
  }

  // ---- 경로 세그먼트 추상화: 경로 기반 라우팅 유형화 ----
  // 식별자가 쿼리가 아닌 경로에 들어가는 사이트(/modelle/picanto/entdecken 등)는
  // pathname만으로는 전부 다른 유형이 되므로, 전체 관측 경로를 보고 병합 패턴을 계산한다.
  const abstractMap = abstractPathPatterns([...observedByPattern.keys()], basePath);
  // 승인된 병합 그룹(storedGroupOf, 크롤 단계에서 선언됨)을 경로 추상화보다 우선 적용한다
  const mergedByPattern = new Map<string, Set<string>>();
  const mergedTitleSamples = new Map<string, string[]>();
  for (const [pattern, urlSet] of observedByPattern.entries()) {
    const target = storedGroupOf.get(pattern) ?? abstractMap.get(pattern) ?? pattern;
    let set = mergedByPattern.get(target);
    if (!set) mergedByPattern.set(target, (set = new Set()));
    for (const u of urlSet) set.add(u);
    const acc = mergedTitleSamples.get(target) ?? [];
    for (const s of titleSamplesByPattern.get(pattern) ?? []) {
      if (acc.length < 3) acc.push(s);
    }
    mergedTitleSamples.set(target, acc);
  }
  // GT 시그널 저장: 병합된 패턴 기준으로 파일에 누적 (파생 데이터 — AI 보조 판정 버튼에서 사용)
  try {
    const mergedSignals: Record<string, unknown> = {};
    for (const pattern of observedByPattern.keys()) {
      const target = storedGroupOf.get(pattern) ?? abstractMap.get(pattern) ?? pattern;
      const sig = gtSignalsByPattern.get(pattern);
      if (sig && !(target in mergedSignals)) mergedSignals[target] = sig;
    }
    const dir = path.join(deps.storageDir, 'gt-signals');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${profile.id}.json`);
    let prev: Record<string, unknown> = {};
    try {
      prev = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    } catch {
      /* 기존 파일 없음 */
    }
    fs.writeFileSync(file, JSON.stringify({ ...prev, ...mergedSignals }, null, 1));
  } catch (err) {
    log(`GT 시그널 저장 실패(무시): ${(err as Error).message}`);
  }

  const mergeCounts = new Map<string, number>();
  for (const target of abstractMap.values()) mergeCounts.set(target, (mergeCounts.get(target) ?? 0) + 1);
  for (const [target, count] of mergeCounts.entries()) {
    log(`경로 유형 병합: ${target} ← 경로 ${count}개 (세그먼트 값만 다른 형제 페이지)`);
  }

  // ---- 템플릿 인벤토리 생성 ----
  const createdTemplates: { id: string; pathPattern: string }[] = [];
  for (const [pattern, urlSet] of mergedByPattern.entries()) {
    const urls = [...urlSet];
    let template = repo.findTemplate(profile.id, pattern);
    const inferredIdentity =
      profile.paramRules.identityByPath?.[pattern] ?? inferIdentityParams(urls);
    if (!template) {
      template = repo.createTemplate({
        siteProfileId: profile.id,
        pathPattern: pattern,
        semanticName: suggestSemanticName(pattern),
        identityParams: inferredIdentity,
      });
      createdTemplates.push({ id: template.id, pathPattern: pattern });
    } else if (inferredIdentity.length > template.identityParams.length) {
      // 새로 관측된 identity 후보 병합 (프리뷰에서 사용자가 확정/해제 가능)
      const merged = [...new Set([...template.identityParams, ...inferredIdentity])].sort();
      repo.updateTemplate(template.id, { identityParams: merged });
      template = repo.getTemplate(template.id)!;
    }

    // 상한을 넘으면 "먼저 발견된 순"이 아니라 URL 해시 순으로 골라 담는다
    // (상단/발견 순서 편향 없이 고르게, 실행 간에는 동일한 표본 유지)
    const capped = [...urls].sort((a, b) => stableHash(a) - stableHash(b)).slice(0, caps.maxInstancesPerTemplate);
    // "이번 탐색이 최종 선택한 목록"만 활성으로 남긴다: 전체 비활성 후 선택분을 upsert로 재활성.
    // (탐색이 겹쳐도 마지막 완료된 탐색의 선택이 기준 — 템플릿 상한이 항상 보장된다)
    repo.deactivateAllInstances(template.id);
    for (const url of capped) {
      const allParams = paramsOf(url);
      const identityValues: Record<string, string> = {};
      for (const key of template.identityParams) {
        if (allParams[key] !== undefined) identityValues[key] = allParams[key];
      }
      const inst = repo.upsertInstance(template.id, url, identityValues);
      const feats = featuresByUrl.get(url);
      if (feats) repo.updateInstanceFeatures(inst.id, feats);
    }
  }

  // ---- AI 시맨틱 이름 초안 (새 유형만, 배치 1회) ----
  // 실패해도 규칙 기반 이름이 이미 있으므로 탐색은 그대로 완결된다.
  // 기존 유형은 다시 이름 짓지 않는다 — 사용자가 수정한 이름 보존 + 실행 간 안정성.
  if (createdTemplates.length > 0) {
    const named = await suggestTemplateNames({
      items: createdTemplates.slice(0, 80).map((t) => ({
        pathPattern: t.pathPattern,
        samples: mergedTitleSamples.get(t.pathPattern) ?? [],
      })),
      siteName: profile.name,
      baseUrl: profile.baseUrl,
      locale: profile.locale,
    });
    if (named) {
      let renamed = 0;
      for (const t of createdTemplates) {
        const name = named[t.pathPattern];
        if (name) {
          repo.updateTemplate(t.id, { semanticName: name });
          renamed++;
        }
      }
      log(`AI 이름 초안 적용: 새 유형 ${renamed}/${createdTemplates.length}개 (나머지는 규칙 이름 유지, 설정에서 수정 가능)`);
    } else if (process.env.ANTHROPIC_API_KEY) {
      log('AI 이름 초안 생성 실패 - 규칙 기반 이름 유지');
    }
  }
  const newTemplateNames = createdTemplates.map((t) => {
    const fresh = repo.getTemplate(t.id);
    return `${fresh?.semanticName ?? ''} (${t.pathPattern})`;
  });

  // ---- 구조 지문 병합 제안 ----
  // 경로 규칙이 못 묶은 소규모 유형들 중 DOM 구조가 동일한 것들을 "제안"으로만 기록한다.
  // 자동 병합하지 않는다 — 승인 화면에서 사용자가 확인하면 프로필 규칙으로 저장되고,
  // 이후의 탐색부터 결정적으로 병합된다 (증거는 제안하고, 규칙이 집행한다).
  const fpBuckets = new Map<number, string[]>();
  for (const [pattern, urlSet] of mergedByPattern.entries()) {
    if (urlSet.size > 2) continue; // 이미 여러 페이지로 잘 묶인 유형은 후보에서 제외
    if (pattern.includes('*') || pattern.includes('{')) continue; // 이미 병합된 유형 제외
    if (storedGroupOf.has(pattern) || pattern === (basePath || '/') ) continue;
    const fp = fingerprintByPattern.get(pattern);
    if (fp === undefined) continue;
    const arr = fpBuckets.get(fp) ?? [];
    arr.push(pattern);
    fpBuckets.set(fp, arr);
  }
  const structureMergeProposals = [...fpBuckets.values()]
    .filter((paths) => paths.length >= 2 && paths.length <= 6)
    .map((paths) => [...paths].sort())
    .slice(0, 8);
  if (structureMergeProposals.length > 0) {
    log(`구조 지문 병합 제안 ${structureMergeProposals.length}건 - 승인 화면에서 확인해 규칙으로 저장할 수 있습니다`);
  }

  // 이번 탐색에서 한 페이지도 관측되지 않은 템플릿(예: Scope 제외 패턴에 새로 걸린 경로)의
  // 기존 인스턴스도 소실 처리 — 그렇지 않으면 옛 인스턴스가 활성으로 남아 QA 대상이 된다.
  for (const t of repo.listTemplates(profile.id)) {
    if (mergedByPattern.has(t.pathPattern)) continue;
    const deactivated = repo.deactivateAllInstances(t.id);
    if (deactivated > 0) {
      log(`미관측 템플릿 인스턴스 비활성: ${t.semanticName} (${t.pathPattern}) ${deactivated}건 - 범위 제외 또는 소실`);
    }
  }

  // 외부/Legacy/Out-of-scope 링크를 LinkCheck 대상으로 기록 (검사는 FULL 실행 시)
  for (const [url, category] of outLinks.entries()) {
    repo.createLinkCheck({
      runId,
      sourceInstanceId: null,
      targetUrl: url,
      category,
      httpStatus: null,
      redirectChain: [],
      reachable: false,
    });
  }

  const stats = repo.getRun(runId)!.stats;
  repo.updateRun(runId, {
    status: 'AWAITING_APPROVAL',
    stats: {
      ...stats,
      crawlAttempts: crawled,
      crawlFailures: loadFailures,
      sitemapSeeded,
      ...(rateLimitHits > 0 ? { rateLimitHits, rateLimitBackoffs: backoffCount, rateLimitGiveUp } : {}),
      rateLimitBackoff: undefined, // 탐색 종료 — 대기 표시 해제
      ...(excludeErrorPages ? { excludeErrorPages: true, excludedErrorPages: excludedErrorCount } : {}),
      ...(newTemplateNames.length ? { newTemplates: newTemplateNames } : {}),
      ...(structureMergeProposals.length ? { structureMergeProposals } : {}),
    } as never,
  });
  emit({
    type: 'run.status',
    runId,
    status: 'AWAITING_APPROVAL',
    crawled,
    templates: observedByPattern.size,
    newTemplates: newTemplateNames,
  });
  log(`Discovery 완료: ${crawled}페이지 탐색, 템플릿 ${observedByPattern.size}개, 신규 ${newTemplateNames.length}개`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}