import { describe, expect, it } from 'vitest';
import { pickRepresentatives } from '../src/representatives.js';

const item = (id: string, features: string[] | null) => ({ id, url: `https://x.test/p?id=${id}`, features });

describe('pickRepresentatives', () => {
  it('요소 목록이 하나도 없으면 null', () => {
    expect(pickRepresentatives([item('a', null), item('b', [])])).toBeNull();
  });

  it('구성이 같은 페이지들은 하나만 고른다', () => {
    const pick = pickRepresentatives([item('a', ['x', 'y']), item('b', ['x', 'y']), item('c', ['x', 'y'])])!;
    expect(pick.chosen).toEqual(['a']);
    expect(pick.totalFeatures).toBe(2);
  });

  it('모든 요소가 덮일 때까지 가장 많이 덮는 페이지부터 고른다', () => {
    const pick = pickRepresentatives([
      item('small', ['x']),
      item('big', ['x', 'y', 'z']),
      item('extra', ['x', 'w']),
      item('dup', ['y', 'z']),
    ])!;
    expect(pick.chosen).toEqual(['big', 'extra']);
    expect(pick.steps.map((s) => s.cumulative)).toEqual([3, 4]);
    expect(pick.totalFeatures).toBe(4);
  });

  it('한 유형에 서로 다른 화면이 섞여 있으면 양쪽에서 대표가 나온다', () => {
    const pick = pickRepresentatives([
      item('stock1', ['map', 'stock-btn']),
      item('stock2', ['map', 'stock-btn']),
      item('conf1', ['accordion', 'quote-btn']),
      item('conf2', ['accordion', 'quote-btn']),
    ])!;
    expect(pick.chosen.length).toBe(2);
    expect(new Set(pick.chosen.map((id) => id.replace(/\d/, '')))).toEqual(new Set(['stock', 'conf']));
  });

  it('입력 순서가 달라도 결과가 같다 (동률이면 URL 순)', () => {
    const items = [item('c', ['x', 'y']), item('a', ['x', 'y']), item('b', ['z'])];
    const a = pickRepresentatives(items)!;
    const b = pickRepresentatives([...items].reverse())!;
    expect(a.chosen).toEqual(b.chosen);
    expect(a.chosen).toEqual(['a', 'b']);
  });

  it('요소 목록이 없는 페이지는 고르지 않고 수만 센다', () => {
    const pick = pickRepresentatives([item('a', ['x']), item('b', null)])!;
    expect(pick.chosen).toEqual(['a']);
    expect(pick.withoutFeatures).toBe(1);
  });
});
