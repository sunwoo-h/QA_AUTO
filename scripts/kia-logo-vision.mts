/** 로고(CI) 비전 판별 — 전체 화면 스크린샷을 H-Chat 비전에 보내 현재/과거 로고 판별.
 *  기준: 현재 로고 1개 + 기아로고 폴더의 과거 로고 전체(5개)를 앵커 이미지로 함께 제공한다.
 *  앵커 PNG는 render-logo-refs.mts로 미리 렌더해 둔다(폴더 로고가 바뀌면 재렌더). */
import dotenv from 'dotenv';
dotenv.config({ path: '.env' });
import fs from 'node:fs';
const { default: Anthropic } = await import('@anthropic-ai/sdk');

const OUT = 'C:/Users/innocean/.claude/jobs/0cde59fd/tmp/kia-audit';
const SHOT = `${OUT}/screenshots`;
const REF_DIR = `${OUT}/logo-refs`;
const results = JSON.parse(fs.readFileSync(`${OUT}/results.json`, 'utf-8')) as Record<string, unknown>[];

const img = (p: string) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: fs.readFileSync(p).toString('base64') } });

// 기준 로고 앵커 로드: current.png(현재) + old-*.png(과거 전체). 파일명 라벨을 프롬프트에 함께 넣는다.
const refFiles = fs.readdirSync(REF_DIR).filter((n) => n.endsWith('.png'));
const currentRef = refFiles.find((n) => n === 'current.png');
const oldRefs = refFiles.filter((n) => n.startsWith('old-')).sort();
if (!currentRef || oldRefs.length === 0) {
  console.log('앵커 이미지가 없습니다 — 먼저 render-logo-refs.mts를 실행하세요.');
  process.exit(1);
}
console.log(`앵커: 현재 1개 + 과거 ${oldRefs.length}개 (${oldRefs.map((n) => n.replace(/^old-|\.png$/g, '')).join(', ')})`);

const client = new Anthropic();
const model = process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-5';

async function judge(shotPath: string): Promise<{ verdict: string; detail: string } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // 앵커 이미지 블록 구성: 현재 로고 → 과거 로고들
      const anchorBlocks: Array<{ type: 'text'; text: string } | ReturnType<typeof img>> = [
        { type: 'text', text: '아래는 Kia 로고 기준 이미지입니다. [현재 로고 — 연결된 리드미컬 워드마크]:' },
        img(`${REF_DIR}/${currentRef}`),
        { type: 'text', text: `[과거 로고 ${oldRefs.length}종 — 아래 중 무엇이든 해당하면 "과거"]:` },
      ];
      for (const n of oldRefs) {
        anchorBlocks.push({ type: 'text', text: `· ${n.replace(/^old-|\.png$/g, '')}:` });
        anchorBlocks.push(img(`${REF_DIR}/${n}`));
      }
      const res = await client.messages.create({
        model,
        max_tokens: 300,
        messages: [{ role: 'user', content: [
          ...anchorBlocks,
          { type: 'text', text: '다음은 검사할 웹사이트 전체 화면입니다. 이 사이트의 헤더/푸터에 있는 Kia 로고가 위 기준 중 무엇에 해당하는지 판별하세요:' },
          img(shotPath),
          { type: 'text', text: '판정: 현재 로고면 "현재", 위 과거 로고(타원 KIA·밀레니엄 등 어느 것이든) 중 하나면 "과거", 로고가 안 보이면 "불명". 코드펜스 없이 순수 JSON만: {"verdict":"현재|과거|불명","detail":"근거 한 문장(과거면 어느 시대 로고인지 명시)"}' },
        ] }],
      });
      if (res.stop_reason === 'refusal') return { verdict: '불명', detail: '모델 거절' };
      const text = res.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
      const m = text.match(/\{[\s\S]*\}/);
      if (m) {
        const j = JSON.parse(m[0]);
        return { verdict: String(j.verdict ?? '불명'), detail: String(j.detail ?? '').slice(0, 150) };
      }
    } catch (err) {
      if (attempt === 1) { console.log('  판별 실패:', (err as Error).message.slice(0, 100)); return null; }
    }
  }
  return null;
}

let done = 0, old = 0;
for (const r of results) {
  if (!r.shot) { r.logoVision = '스크린샷 없음'; continue; }
  const shotPath = `${SHOT}/${r.shot}`;
  if (!fs.existsSync(shotPath)) { r.logoVision = '스크린샷 없음'; continue; }
  const v = await judge(shotPath);
  r.logoVision = v ? v.verdict : '판별 실패';
  r.logoVisionDetail = v?.detail ?? '';
  if (v?.verdict === '과거') old++;
  done++;
  if (done % 10 === 0) console.log(`[${done}] ${r.country}: ${r.logoVision}`);
  await new Promise((res) => setTimeout(res, 400));
}
fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 1));
console.log(`비전 판별 완료: ${done}건 | 과거 로고 의심: ${old}건`);
