/**
 * AI 가이드 검사 (AI_GUIDE 레벨) — Confluence 프로덕트 가이드 기준의 적합성 판정.
 *
 * 기존 규칙 기반 검사(L0~L4)와 독립된 트랙이다: 프로필의 guideBindings에 연결된
 * 페이지 유형에서만 실행되고, 가이드 문서 + 화면 증거(스크린샷 슬라이스·보이는 텍스트)를
 * H-Chat에 투입해 조항별 {준수|위반|판단불가}를 받는다. Admin 설정처럼 화면으로
 * 알 수 없는 조항은 모델이 "화면검증불가"로 분리하므로 findings에 적재하지 않는다.
 *
 * 가이드 소스 우선순위:
 *  1) Confluence REST (CONFLUENCE_BASE_URL + CONFLUENCE_EMAIL + CONFLUENCE_API_TOKEN 필요)
 *  2) 로컬 파일 폴백: {storageDir}/guides/{file} — 토큰 발급 전이나 망 차단 시 사용
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import type { GuideBinding } from '@oneweb-qa/shared';
import Anthropic from '@anthropic-ai/sdk';

const modelId = () => process.env.ANTHROPIC_MODEL ?? 'claude-opus-5';

/* ---------- 1) 가이드 로드 ---------- */

export interface GuideDoc {
  title: string;
  text: string;
  /** 추적용 출처 — Confluence 페이지 ID+버전 또는 로컬 파일명 */
  source: string;
  /** 사람이 바로 열어볼 수 있는 가이드 페이지 링크 (Confluence 소스만, 로컬 파일은 없음) */
  url?: string;
}

/** Confluence storage HTML → 평문 (판정 프롬프트용 — 표 구조는 셀 구분만 유지하면 충분) */
function htmlToText(html: string): string {
  return html
    .replace(/<(td|th)[^>]*>/gi, ' | ')
    .replace(/<(tr|p|li|h[1-6]|div|br)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function confluenceAuth(): { base: string; headers: Record<string, string> } | null {
  const base = process.env.CONFLUENCE_BASE_URL;
  const email = process.env.CONFLUENCE_EMAIL;
  const token = process.env.CONFLUENCE_API_TOKEN;
  if (!base || !email || !token) return null;
  return {
    base: base.replace(/\/$/, ''),
    headers: { Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` },
  };
}

async function fetchConfluencePage(pageId: string): Promise<GuideDoc | null> {
  const auth = confluenceAuth();
  if (!auth) return null;
  const res = await fetch(`${auth.base}/wiki/api/v2/pages/${pageId}?body-format=storage`, { headers: auth.headers });
  if (!res.ok) throw new Error(`Confluence ${pageId} 응답 ${res.status}`);
  const j = (await res.json()) as { title?: string; version?: { number?: number }; body?: { storage?: { value?: string } } };
  const html = j.body?.storage?.value ?? '';
  return {
    title: j.title ?? pageId,
    text: htmlToText(html),
    source: `confluence:${pageId}@v${j.version?.number ?? '?'}`,
    url: `${auth.base}/wiki/pages/viewpage.action?pageId=${pageId}`,
  };
}

/** 하위 가이드 페이지 ID 수집 — 직계 자식 페이지 1단계 + 폴더는 투과.
 *  가이드 공간은 "페이지 > 폴더(GNB Menu 등) > 컴포넌트 페이지" 구조가 흔한데, 폴더는
 *  본문이 없는 묶음일 뿐이므로 깊이로 세지 않고 통과해 그 안의 페이지까지 담는다.
 *  (페이지의 하위 페이지로는 내려가지 않음 — "1단계" 약속 유지. 폴더 중첩은 3겹까지, 총 40페이지 상한) */
async function fetchConfluenceChildIds(pageId: string): Promise<string[]> {
  const auth = confluenceAuth();
  if (!auth) return [];
  const out: string[] = [];
  const queue: { id: string; kind: 'pages' | 'folders'; folderDepth: number }[] = [{ id: pageId, kind: 'pages', folderDepth: 0 }];
  while (queue.length && out.length < 40) {
    const cur = queue.shift()!;
    const res = await fetch(`${auth.base}/wiki/api/v2/${cur.kind}/${cur.id}/direct-children?limit=50`, { headers: auth.headers });
    if (!res.ok) throw new Error(`Confluence ${cur.id} 하위 목록 응답 ${res.status}`);
    const j = (await res.json()) as { results?: { id?: string; type?: string }[] };
    for (const r of j.results ?? []) {
      if (!r.id) continue;
      if (r.type === 'page') out.push(String(r.id));
      else if (r.type === 'folder' && cur.folderDepth < 3) queue.push({ id: String(r.id), kind: 'folders', folderDepth: cur.folderDepth + 1 });
    }
  }
  return out.slice(0, 40);
}

/** 바인딩들의 가이드 원문을 모두 로드한다. 실패한 소스는 건너뛰고 로그로 알린다. */
export async function loadGuideDocs(
  bindings: GuideBinding[],
  storageDir: string,
  log: (m: string) => void,
): Promise<Map<GuideBinding, GuideDoc[]>> {
  const out = new Map<GuideBinding, GuideDoc[]>();
  for (const b of bindings) {
    const docs: GuideDoc[] = [];
    for (const s of b.sources) {
      try {
        if (s.confluencePageId) {
          const d = await fetchConfluencePage(s.confluencePageId);
          if (d) {
            docs.push(d);
            // 하위 페이지 포함: 직계 자식(깊이 1단계)을 함께 로드 — 가이드에 문서가
            // 추가되면 설정 변경 없이 다음 실행부터 자동 반영된다.
            if (s.includeChildren) {
              const childIds = await fetchConfluenceChildIds(s.confluencePageId);
              for (const cid of childIds) {
                try {
                  const cd = await fetchConfluencePage(cid);
                  if (cd) docs.push(cd);
                } catch (err) {
                  log(`가이드 '${b.label}' 하위 페이지 ${cid} 로드 실패: ${(err as Error).message.slice(0, 80)}`);
                }
              }
              if (childIds.length) log(`가이드 '${b.label}': ${s.confluencePageId}의 하위 페이지 ${childIds.length}건 포함`);
            }
            continue;
          }
          log(`가이드 '${b.label}': Confluence 토큰 미설정 — 로컬 파일 폴백 시도`);
        }
        if (s.file) {
          const p = path.join(storageDir, 'guides', s.file);
          if (fs.existsSync(p)) {
            docs.push({ title: s.title ?? s.file, text: fs.readFileSync(p, 'utf-8'), source: `file:${s.file}` });
          } else {
            log(`가이드 '${b.label}': 로컬 파일 없음 — ${p}`);
          }
        }
      } catch (err) {
        log(`가이드 '${b.label}' 소스 로드 실패: ${(err as Error).message.slice(0, 120)}`);
      }
    }
    if (docs.length) out.set(b, docs);
    else log(`가이드 '${b.label}': 사용 가능한 소스가 없어 이 바인딩은 건너뜀`);
  }
  return out;
}

/* ---------- 2) 유형 매칭 ---------- */

/** pathPattern 글롭 매칭 — '*'는 한 세그먼트, '**'는 임의 깊이 */
export function matchesBinding(pathPattern: string, binding: GuideBinding): boolean {
  for (const g of binding.appliesTo) {
    const esc = g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*\\\*/g, '.*').replace(/\\\*/g, '[^/]+');
    if (new RegExp(`^${esc}/?$`).test(pathPattern)) return true;
  }
  return false;
}

/* ---------- 3) 증거 수집 + 판정 ---------- */

export interface GuideCheckResult {
  checkId: string; // guide.{조항}
  verdict: 'PASS' | 'FAIL' | 'NEEDS_REVIEW';
  detail: Record<string, unknown>;
  /** 판정 근거가 된 화면 슬라이스 번호(1부터) — 위반 영역이 보이는 스크린샷 연결용 */
  sliceIndex?: number;
}

const img = (b: Buffer) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: b.toString('base64') } });

/** 페이지 전체를 뷰포트 높이(900px) 단위 슬라이스로 수집 + 보이는 텍스트.
 *  페이지 길이에 맞춰 동적으로 자르되 최대 8장(= 상단 7,200px) — 푸터·하단 컴포넌트까지 커버.
 *  kia.com류 내부 스크롤 구조 대응을 위해 fullPage 스크린샷을 페이지 내 캔버스로 분할한다. */
export async function collectGuideEvidence(page: Page): Promise<{ slices: Buffer[]; topText: string[] }> {
  const full = await page.screenshot({ fullPage: true, timeout: 25000 });
  const cut = await page.evaluate(
    async ({ b64, sliceH, maxSlices }) => {
      const im = new Image();
      im.src = 'data:image/png;base64,' + b64;
      await im.decode();
      const out: string[] = [];
      for (let i = 0; i < maxSlices; i++) {
        const y = i * sliceH;
        const h = Math.min(sliceH, im.naturalHeight - y);
        if (h < 120) break;
        const c = document.createElement('canvas');
        c.width = im.naturalWidth;
        c.height = h;
        c.getContext('2d')!.drawImage(im, 0, y, im.naturalWidth, h, 0, 0, im.naturalWidth, h);
        out.push(c.toDataURL('image/png').split(',')[1]);
      }
      return out;
    },
    { b64: full.toString('base64'), sliceH: 900, maxSlices: 8 },
  );
  const topText = await page
    .evaluate(() => {
      const out: string[] = [];
      for (const el of Array.from(document.querySelectorAll('h1,h2,h3,a,button,p,span'))) {
        const r = el.getBoundingClientRect();
        if (r.top > 7200 || r.width === 0 || r.height === 0) continue;
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && t.length > 1 && t.length < 160 && !out.includes(t)) out.push(t);
        if (out.length >= 250) break;
      }
      return out;
    })
    .catch(() => [] as string[]);
  return { slices: cut.map((d) => Buffer.from(d, 'base64')), topText };
}

interface JudgeOut {
  checks: { id: string; check: string; verdict: string; evidence: string; source?: string; screen?: number }[];
  notVerifiable: { id: string; reason: string }[];
}

export interface GuideJudgeOutcome {
  results: GuideCheckResult[];
  /** H-Chat 실측 사용량 (판정 1회분) */
  usage: { inputTokens: number; outputTokens: number };
}

/** 가이드 + 증거 → 조항별 판정. 실패 시 null (호출부에서 NEEDS_REVIEW 1건으로 기록). */
export async function judgeGuideCompliance(args: {
  url: string;
  docs: GuideDoc[];
  evidence: { slices: Buffer[]; topText: string[] };
}): Promise<GuideJudgeOutcome | null> {
  const { url, docs, evidence } = args;
  const guideText = docs.map((d, i) => `### [문서${i + 1}] ${d.title}\n${d.text}`).join('\n\n---\n\n');
  const client = new Anthropic({ timeout: 180000, maxRetries: 2 });
  // 이미지 블록 사이에 화면 번호 라벨을 끼워, 판정이 어느 화면에서 나왔는지 특정할 수 있게 한다
  const screenBlocks = evidence.slices.flatMap((b, i) => [
    { type: 'text' as const, text: `[화면 ${i + 1}/${evidence.slices.length}]` },
    img(b),
  ]);
  const res = await client.messages.create({
    model: modelId(),
    // 이 모델은 내부 추론이 출력 예산을 함께 소모한다 — 작게 주면 응답이 통째로 잘린다(PoC에서 확인)
    max_tokens: 16000,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: `당신은 OneWeb 표준 프로덕트 가이드 감사관입니다. 아래는 적용 가이드 전문입니다 (문서 ${docs.length}건).\n\n<가이드>\n${guideText}\n</가이드>` },
          { type: 'text', text: `검사 대상 페이지(${url})의 상단 화면(위→아래 순서, 번호 라벨 참조)과 상단 영역 텍스트 목록입니다.` },
          ...screenBlocks,
          { type: 'text', text: `<상단 텍스트>\n${evidence.topText.join('\n')}\n</상단 텍스트>` },
          {
            type: 'text',
            text: [
              '가이드 조항 중 "화면 스크린샷과 텍스트만으로 검증 가능한 것"만 하나씩 판정하세요.',
              'Admin 설정값·CMS 내부·동영상 재생 동작처럼 정적 화면으로 알 수 없는 조항은 판정하지 말고 notVerifiable에 넣으세요.',
              '확신이 없으면 "판단불가"로 분류하고 추측하지 마세요.',
              '각 판정에는 근거가 된 가이드 문서 제목(source — 위 문서 제목 그대로)과 판정 근거가 보이는 화면 번호(screen)를 반드시 넣으세요.',
              '간결하게: checks는 최대 15개, evidence·reason은 각 한 문장 이내.',
              '코드펜스 없이 순수 JSON만 출력:',
              '{"checks":[{"id":"조항(예: 1-2)","check":"검사 내용 한 줄","verdict":"준수|위반|판단불가","evidence":"화면 근거 한 문장","source":"근거 가이드 문서 제목","screen":1}],"notVerifiable":[{"id":"조항","reason":"짧은 사유"}]}',
            ].join('\n'),
          },
        ],
      },
    ],
  });
  if (res.stop_reason === 'refusal') return null;
  const t = res.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let parsed: JudgeOut;
  try {
    parsed = JSON.parse(m[0]) as JudgeOut;
  } catch {
    return null;
  }
  const toVerdict = (v: string): GuideCheckResult['verdict'] =>
    v === '위반' ? 'FAIL' : v === '준수' ? 'PASS' : 'NEEDS_REVIEW';
  // 모델이 답한 근거 문서 제목 → 실제 문서 매칭 (제목 부분일치 허용, 못 찾으면 첫 문서)
  const docOf = (title?: string): GuideDoc => {
    if (title) {
      const tnorm = title.trim().toLowerCase();
      const hit = docs.find((d) => d.title.toLowerCase() === tnorm) ?? docs.find((d) => d.title.toLowerCase().includes(tnorm) || tnorm.includes(d.title.toLowerCase()));
      if (hit) return hit;
    }
    return docs[0];
  };
  const results = (parsed.checks ?? []).map((c) => {
    const doc = docOf(c.source);
    const slice = Number(c.screen);
    return {
      checkId: `guide.${String(c.id ?? '').replace(/[^\w가-힣.-]/g, '-').slice(0, 40) || 'item'}`,
      verdict: toVerdict(String(c.verdict ?? '판단불가')),
      sliceIndex: Number.isInteger(slice) && slice >= 1 && slice <= evidence.slices.length ? slice : undefined,
      detail: { check: c.check, evidence: c.evidence, guideTitle: doc?.title, guideUrl: doc?.url, guideSource: doc?.source, url },
    };
  });
  return {
    results,
    usage: { inputTokens: res.usage?.input_tokens ?? 0, outputTokens: res.usage?.output_tokens ?? 0 },
  };
}
