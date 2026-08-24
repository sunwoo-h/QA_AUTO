/**
 * L4 시나리오 스키마 검증 (AC-8, NFR-1)
 * submit / 입력(type·fill) 계열 액션은 화이트리스트에 존재하지 않으므로
 * 정의 단계에서 거부된다.
 */
import { ALLOWED_L4_ACTIONS, type CheckScenarios, type L4Scenario } from './types.js';

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

/** 명시적으로 금지하는 액션 키워드 (더 명확한 에러 메시지 제공용) */
const FORBIDDEN_KEYWORDS = ['submit', 'type', 'fill', 'press', 'upload', 'setinputfiles'];

export function validateL4Scenario(scenario: L4Scenario): ValidationResult {
  const errors: string[] = [];
  if (!scenario.scenario || typeof scenario.scenario !== 'string') {
    errors.push('scenario 이름이 필요합니다.');
  }
  if (!Array.isArray(scenario.steps) || scenario.steps.length === 0) {
    errors.push(`[${scenario.scenario}] steps 배열이 비어 있습니다.`);
    return { ok: errors.length === 0, errors };
  }
  scenario.steps.forEach((step, i) => {
    const action = String((step as { action?: unknown }).action ?? '').toLowerCase();
    if (FORBIDDEN_KEYWORDS.some((kw) => action.includes(kw))) {
      errors.push(
        `[${scenario.scenario}] step ${i + 1}: "${action}" 액션은 운영 안전 원칙(NG1)에 따라 금지되어 있습니다. ` +
          '제출·입력 계열 액션은 정의할 수 없습니다.',
      );
      return;
    }
    if (!(ALLOWED_L4_ACTIONS as readonly string[]).includes(step.action)) {
      errors.push(
        `[${scenario.scenario}] step ${i + 1}: 지원하지 않는 액션 "${step.action}". ` +
          `허용 목록: ${ALLOWED_L4_ACTIONS.join(', ')}`,
      );
    }
    if (
      ['click', 'hover', 'waitForSelector', 'assertVisible', 'assertText', 'scrollIntoView'].includes(step.action) &&
      !step.selector &&
      !step.targetText
    ) {
      errors.push(`[${scenario.scenario}] step ${i + 1}: "${step.action}" 액션에는 selector 또는 targetText(화면 텍스트)가 필요합니다.`);
    }
    if (step.action === 'waitForUrl' && !step.pattern) {
      errors.push(`[${scenario.scenario}] step ${i + 1}: waitForUrl 액션에는 pattern이 필요합니다.`);
    }
    if (step.action === 'assertText' && !step.text) {
      errors.push(`[${scenario.scenario}] step ${i + 1}: assertText 액션에는 text가 필요합니다.`);
    }
  });
  return { ok: errors.length === 0, errors };
}

/** PageTemplate.checkScenarios 전체 검증 (템플릿 저장 시 호출) */
export function validateCheckScenarios(scenarios: CheckScenarios): ValidationResult {
  const errors: string[] = [];
  for (const c of scenarios.L2 ?? []) {
    if (!c.checkId) errors.push('L2 검사에 checkId가 필요합니다.');
    if (!c.selector && !c.targetText) errors.push(`L2 검사 "${c.checkId}"에 selector 또는 targetText(화면 텍스트)가 필요합니다.`);
  }
  for (const c of scenarios.L3 ?? []) {
    if (!c.checkId) errors.push('L3 검사에 checkId가 필요합니다.');
  }
  for (const s of scenarios.L4 ?? []) {
    const r = validateL4Scenario(s);
    errors.push(...r.errors);
  }
  return { ok: errors.length === 0, errors };
}
