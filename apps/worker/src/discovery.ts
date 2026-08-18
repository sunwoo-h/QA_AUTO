/**
 * Discovery Job — BFS 크롤링으로 템플릿 인벤토리 생성 (FR-2.x)
 */
import { chromium, type Browser, type Page } from 'playwright';
import {
  classifyLink,
  inferIdentityParams,
  normalizeUrl,
  paramsOf,
  pathPatternOf,
  stableHash,
  suggestSemanticName,
  type LinkCategory,
} from '@oneweb-qa/shared';
import type { WorkerDeps } from './deps.js';
import { installSafeguards } from './safeguard.js';
import { isDisallowed, loadRobots, loadSitemapUrls, type RobotsRules } from './robots.js';
import { autoScroll, dismissConsentBanners, expandListContent, exploreClickNavigation } from './explore.js';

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
}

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

  // 시드: 시작 URL + sitemap.xml 병합 (FR-2.3)
  const seeds = [...run.startUrls];
  const sitemapSources = robots?.sitemaps?.length
    ? robots.sitemaps
    : [`${new URL(profile.baseUrl).origin}/sitemap.xml`];
  for (const sm of sitemapSources) {
    const sitemapUrls = await loadSitemapUrls(sm);
    const inScope = sitemapUrls.filter(
      (u) =>
        classifyLink({
          url: u,
          baseUrl: profile.baseUrl,
          scopeRules: profile.scopeRules,
          legacyDomains: profile.legacyDomains,
        }) === 'ONEWEB_IN_SCOPE',
    );
    if (inScope.length) {
      log(`sitemap에서 in-scope URL ${inScope.length}건 시드 병합`);
      seeds.push(...inScope);
    }
  }

  const visited = new Set<string>();
  const queue: QueueItem[] = [];
  const observedByPattern = new Map<string, Set<string>>();
  const outLinks = new Map<string, LinkCategory>();
  // 클릭 탐색 상태: 템플릿별 탐색 횟수 + 무반응으로 판명된 클릭 그룹
  const exploredByPattern = new Map<string, number>();
  const deadGroupsByPattern = new Map<string, Set<string>>();
  // 완전 클릭 탐색에서 "실제로 페이지 이동을 만들어낸" 버튼 그룹의 기억.
  // 같은 템플릿이라도 버튼의 목적지는 인스턴스마다 다를 수 있으므로(예: 항목별 상세로 가는 CTA),
  // 탐색 한도를 넘긴 나머지 인스턴스에서는 이 그룹만 눌러보는 경량 탐색으로 목적지를 수집한다.
  const productiveGroupsByPattern = new Map<string, Set<string>>();
  // locale 자동 감지: 페이지별 감지값 다수결 (FR-8.5 설정 자동화)
  const localeVotes = new Map<string, number>();

  for (const seed of seeds) {
    try {
      const normalized = normalizeUrl(seed, profile.paramRules);
      if (!visited.has(normalized)) {
        visited.add(normalized);
        queue.push({ url: normalized, depth: 0 });
      }
    } catch {
      log(`잘못된 시드 URL 무시: ${seed}`);
    }
  }

  let browser: Browser | null = null;
  let crawled = 0;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      userAgent: 'OneWebQA-Bot/1.0 (internal site QA)',
      viewport: { width: 1440, height: 900 },
      // 직전 실행에서 감지된 locale (첫 실행은 기본값) — 검사와 동일 조건으로 탐색
      locale: profile.locale,
    });
    await installSafeguards(context);

    // 동시 컨텍스트 수만큼 워커 페이지로 큐 소비 (FR-2.5)
    const workers: Promise<void>[] = [];
    let active = 0;

    const processNext = async (page: Page): Promise<void> => {
      while (true) {
        const current = repo.getRun(runId);
        if (!current || current.status === 'CANCELED') return;
        const item = queue.shift();
        if (!item) {
          if (active === 0) return;
          await sleep(200);
          continue;
        }
        if (crawled >= caps.maxPagesTotal) return;
        active++;
        try {
          await crawlPage(page, item);
        } catch (err) {
          log(`탐색 실패 (${item.url}): ${(err as Error).message}`);
        } finally {
          active--;
        }
        await sleep(caps.requestDelayMs);
      }
    };

    const crawlPage = async (page: Page, item: QueueItem): Promise<void> => {
      if (robots && isDisallowed(item.url, robots)) {
        log(`robots.txt disallow로 건너뜀: ${item.url}`);
        return;
      }
      crawled++;
      emit({ type: 'discovery.progress', runId, crawled, queued: queue.length, url: item.url });

      // 일시 오류 대비: 페이지 로드 1회 재시도
      try {
        await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      } catch {
        await sleep(2000);
        await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      }
      // SPA 대응: networkidle 대기 후 DOM 재스캔 (FR-2.2)
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      // 동의 배너가 상호작용·렌더링을 가리지 않도록 처리
      await dismissConsentBanners(page);
      // 지연 로딩 콘텐츠까지 렌더링되도록 스크롤 후 수집
      await autoScroll(page);
      await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});

      const pattern = pathPatternOf(item.url);
      if (!observedByPattern.has(pattern)) observedByPattern.set(pattern, new Set());
      observedByPattern.get(pattern)!.add(item.url);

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
          await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
          log(`목록 펼침 ${expandClicks}회 — 클릭 탐색 후보 풀 확장 (${item.url})`);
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

      // SPA 클릭 탐색: 앵커 없이 JS 클릭으로만 이동 가능한 링크 수집 (FR-2.2)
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
          log(`클릭 탐색 예산 초과로 일부만 확인함 (${item.url}) — Safety Cap의 '페이지당 최대 클릭 수'로 조정 가능`);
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
          if (visited.size >= caps.maxPagesTotal) continue;
          visited.add(normalized);
          queue.push({ url: normalized, depth: item.depth + 1 });
        } else {
          // ②③④는 진입하지 않고 LinkCheck 대상으로만 기록 (FR-2.4)
          const cleaned = absolute.split('#')[0];
          if (!outLinks.has(cleaned)) outLinks.set(cleaned, category);
        }
      }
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
      log(`locale 자동 감지: ${detected} (기존: ${profile.locale}) — 검사 브라우저에 적용됩니다`);
    }
  }

  // ---- 템플릿 인벤토리 생성 (FR-2.6) ----
  const newTemplateNames: string[] = [];
  for (const [pattern, urlSet] of observedByPattern.entries()) {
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
      newTemplateNames.push(`${template.semanticName} (${pattern})`);
    } else if (inferredIdentity.length > template.identityParams.length) {
      // 새로 관측된 identity 후보 병합 (프리뷰에서 사용자가 확정/해제 가능, FR-1.3)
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
      repo.upsertInstance(template.id, url, identityValues);
    }
  }

  // 이번 탐색에서 한 페이지도 관측되지 않은 템플릿(예: Scope 제외 패턴에 새로 걸린 경로)의
  // 기존 인스턴스도 소실 처리 — 그렇지 않으면 옛 인스턴스가 활성으로 남아 QA 대상이 된다.
  for (const t of repo.listTemplates(profile.id)) {
    if (observedByPattern.has(t.pathPattern)) continue;
    const deactivated = repo.deactivateAllInstances(t.id);
    if (deactivated > 0) {
      log(`미관측 템플릿 인스턴스 비활성: ${t.semanticName} (${t.pathPattern}) ${deactivated}건 — 범위 제외 또는 소실`);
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
    stats: { ...stats, ...(newTemplateNames.length ? { newTemplates: newTemplateNames } : {}) } as never,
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