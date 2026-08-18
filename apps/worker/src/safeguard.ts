/**
 * 운영 안전 세이프가드 (NG1, NFR-1)
 * - 모든 form submit 이벤트를 문서 캡처 단계에서 차단
 * - HTMLFormElement.submit / requestSubmit 프로그래매틱 호출 무력화
 * L4 스텝 스키마에 입력·제출 액션이 없는 것(1차 방어)에 더한 2차 방어선.
 */
import type { BrowserContext } from 'playwright';

export async function installSafeguards(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    document.addEventListener(
      'submit',
      (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        console.warn('[QA-SAFEGUARD] form submit blocked');
      },
      true,
    );
    try {
      HTMLFormElement.prototype.submit = function () {
        console.warn('[QA-SAFEGUARD] programmatic form.submit() blocked');
      };
      HTMLFormElement.prototype.requestSubmit = function () {
        console.warn('[QA-SAFEGUARD] form.requestSubmit() blocked');
      };
    } catch {
      /* 일부 페이지에서 프로토타입 수정이 막혀도 이벤트 차단은 유지됨 */
    }
  });
}
