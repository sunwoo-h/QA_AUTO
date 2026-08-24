import { describe, expect, it } from 'vitest';
import { validateCheckScenarios, validateL4Scenario } from '../src/scenario.js';
import type { L4Scenario, L4Step } from '../src/types.js';

describe('validateL4Scenario (AC-8, NG1)', () => {
  it('정상 시나리오는 통과한다', () => {
    const scenario: L4Scenario = {
      scenario: 'configurator-flow',
      steps: [
        { action: 'click', selector: '[data-model-card]:first-child' },
        { action: 'waitForUrl', pattern: '**/build-yours*' },
        { action: 'assertVisible', selector: "[data-qa='trim-selector']" },
      ],
    };
    expect(validateL4Scenario(scenario).ok).toBe(true);
  });

  it('targetText(화면 텍스트)로도 대상을 지정할 수 있다', () => {
    const scenario: L4Scenario = {
      scenario: 'text-target-flow',
      steps: [
        { action: 'click', targetText: '요약 보기' },
        { action: 'waitForUrl', pattern: '**/summary*' },
        { action: 'assertVisible', targetText: '총 가격' },
      ],
    };
    expect(validateL4Scenario(scenario).ok).toBe(true);
  });

  it('selector와 targetText 둘 다 없으면 거부된다', () => {
    const result = validateL4Scenario({ scenario: 'no-target', steps: [{ action: 'click' }] });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain('targetText');
  });

  it('L2 검사도 targetText만으로 유효하다', () => {
    expect(validateCheckScenarios({ L2: [{ checkId: 'c1', targetText: '견적 시작' }] }).ok).toBe(true);
    expect(validateCheckScenarios({ L2: [{ checkId: 'c1' }] }).ok).toBe(false);
  });

  it('submit 계열 액션은 스키마 검증 단계에서 거부된다', () => {
    const scenario = {
      scenario: 'bad-flow',
      steps: [{ action: 'submit', selector: 'form' } as unknown as L4Step],
    } as L4Scenario;
    const result = validateL4Scenario(scenario);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain('금지');
  });

  it('type/fill 등 입력 계열 액션도 거부된다', () => {
    for (const action of ['type', 'fill', 'press', 'setInputFiles']) {
      const scenario = {
        scenario: 'bad',
        steps: [{ action, selector: 'input' } as unknown as L4Step],
      } as L4Scenario;
      expect(validateL4Scenario(scenario).ok).toBe(false);
    }
  });

  it('화이트리스트에 없는 임의 액션은 거부된다', () => {
    const scenario = {
      scenario: 'bad',
      steps: [{ action: 'evaluate', selector: 'body' } as unknown as L4Step],
    } as L4Scenario;
    const result = validateL4Scenario(scenario);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain('지원하지 않는 액션');
  });

  it('필수 필드 누락을 검출한다', () => {
    const scenario = {
      scenario: 'incomplete',
      steps: [{ action: 'waitForUrl' } as L4Step, { action: 'click' } as L4Step],
    } as L4Scenario;
    const result = validateL4Scenario(scenario);
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
  });
});

describe('validateCheckScenarios', () => {
  it('L2 selector 누락을 검출한다', () => {
    const result = validateCheckScenarios({
      L2: [{ checkId: 'component.priceArea', selector: '' }],
    });
    expect(result.ok).toBe(false);
  });

  it('PRD 예시 checkScenarios가 통과한다', () => {
    const result = validateCheckScenarios({
      L2: [{ checkId: 'component.priceArea', selector: "[data-qa='price-summary']", required: true }],
      L3: [{ checkId: 'price.format', selector: '.price-value', rule: 'currency:EUR' }],
      L4: [
        {
          scenario: 'configurator-flow',
          steps: [
            { action: 'click', selector: '[data-model-card]:first-child' },
            { action: 'waitForUrl', pattern: '**/build-yours*' },
            { action: 'assertVisible', selector: "[data-qa='trim-selector']" },
          ],
        },
      ],
    });
    expect(result.ok).toBe(true);
  });
});
