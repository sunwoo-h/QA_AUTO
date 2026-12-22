/**
 * 대표 페이지 선정 (순수 함수).
 *
 * 같은 유형의 페이지가 수십~수백 개인 경우(차량별 구성 화면, 재고 차량별 요약 화면 등) 전부를 AI로 검사하면
 * 같은 화면 구성을 반복해서 판정하게 된다. 탐색 때 페이지마다 "화면 요소 목록"(버튼 종류·선택 묶음 등)을 뽑아 두고,
 * 그 유형에 나타나는 모든 요소가 최소 한 번씩 포함되도록 가장 적은 수의 페이지를 고른다 (탐욕 집합 덮개).
 *
 * - 구조가 완전히 같은 페이지끼리 묶는 방식은 쓰지 않는다. 실제 사이트에서는 페이지마다 한두 요소씩 달라
 *   묶음 수가 페이지 수와 비슷해진다 (기아 이탈리아 Build Yours: 28개가 25묶음). 덮개 방식은 28개 중 6개로 충분했다.
 * - 한 유형에 서로 다른 화면이 섞여 있어도(같은 경로의 재고 요약/구성 요약) 양쪽에서 대표가 뽑힌다.
 * - 결과는 입력 순서와 무관하게 항상 같다 (동률이면 URL 순).
 */

export interface RepresentativeInput {
  id: string;
  url: string;
  /** 탐색 때 수집한 화면 요소 목록. 비어 있거나 없으면 선정 대상에서 빠진다. */
  features: string[] | null | undefined;
}

export interface RepresentativePick {
  /** 고른 대표의 id (요소를 많이 덮는 순) */
  chosen: string[];
  /** 유형 전체에서 발견된 서로 다른 요소 수 */
  totalFeatures: number;
  /** 대표별로 새로 덮은 요소 수와 누적 수 */
  steps: { id: string; url: string; gain: number; cumulative: number }[];
  /** 요소 목록이 없어 판단에서 빠진 페이지 수 */
  withoutFeatures: number;
}

/** 요소 목록이 있는 페이지가 하나도 없으면 null (호출부가 다른 방식으로 대체) */
export function pickRepresentatives(items: RepresentativeInput[]): RepresentativePick | null {
  const usable = items
    .filter((i) => Array.isArray(i.features) && i.features.length > 0)
    .map((i) => ({ id: i.id, url: i.url, set: new Set(i.features as string[]) }))
    .sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  if (usable.length === 0) return null;
  const universe = new Set<string>();
  for (const u of usable) for (const f of u.set) universe.add(f);
  const covered = new Set<string>();
  const steps: RepresentativePick['steps'] = [];
  const remaining = [...usable];
  while (covered.size < universe.size && remaining.length > 0) {
    let bestIdx = -1;
    let bestGain = 0;
    for (let k = 0; k < remaining.length; k++) {
      let gain = 0;
      for (const f of remaining[k].set) if (!covered.has(f)) gain++;
      if (gain > bestGain) {
        bestGain = gain;
        bestIdx = k;
      }
    }
    if (bestIdx < 0) break;
    const [best] = remaining.splice(bestIdx, 1);
    for (const f of best.set) covered.add(f);
    steps.push({ id: best.id, url: best.url, gain: bestGain, cumulative: covered.size });
  }
  return {
    chosen: steps.map((s) => s.id),
    totalFeatures: universe.size,
    steps,
    withoutFeatures: items.length - usable.length,
  };
}
