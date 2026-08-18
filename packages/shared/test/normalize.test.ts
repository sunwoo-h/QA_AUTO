import { describe, expect, it } from 'vitest';
import {
  classifyLink,
  inferIdentityParams,
  isNoiseParam,
  matchGlob,
  normalizeUrl,
  paramsOf,
  pathPatternOf,
  suggestSemanticName,
} from '../src/normalize.js';

describe('normalizeUrl (FR-1.1)', () => {
  it('host를 소문자화한다', () => {
    expect(normalizeUrl('https://WWW.KIA.COM/it/it')).toBe('https://www.kia.com/it/it');
  });

  it('trailing slash를 제거한다', () => {
    expect(normalizeUrl('https://www.kia.com/it/it/')).toBe('https://www.kia.com/it/it');
  });

  it('루트 경로 "/"는 유지한다', () => {
    expect(normalizeUrl('https://www.kia.com/')).toBe('https://www.kia.com/');
  });

  it('fragment를 제거한다', () => {
    expect(normalizeUrl('https://www.kia.com/it/it#section')).toBe('https://www.kia.com/it/it');
  });

  it('noise param을 제거한다 (FR-1.2)', () => {
    expect(
      normalizeUrl('https://www.kia.com/it/it?utm_source=fb&gclid=abc&fbclid=x&mc_cid=1&_ga=2'),
    ).toBe('https://www.kia.com/it/it');
  });

  it('쿼리 파라미터를 키 알파벳순으로 정렬한다', () => {
    expect(
      normalizeUrl(
        'https://www.kia.com/it/it/build-yours?vehicleModelNo=8&localTrimNo=29',
      ),
    ).toBe('https://www.kia.com/it/it/build-yours?localTrimNo=29&vehicleModelNo=8');
  });

  it('noise 제거와 정렬을 함께 적용한다', () => {
    expect(
      normalizeUrl('https://www.kia.com/x?b=2&utm_campaign=c&a=1'),
    ).toBe('https://www.kia.com/x?a=1&b=2');
  });

  it('Site Profile 추가 noise param을 반영한다', () => {
    expect(
      normalizeUrl('https://www.kia.com/x?sessionId=99&a=1', { extraNoiseParams: ['sessionId'] }),
    ).toBe('https://www.kia.com/x?a=1');
  });

  it('keepParams는 기본 noise 목록보다 우선한다', () => {
    expect(
      normalizeUrl('https://www.kia.com/x?gclid=abc', { keepParams: ['gclid'] }),
    ).toBe('https://www.kia.com/x?gclid=abc');
  });
});

describe('isNoiseParam / matchGlob', () => {
  it('utm_* 패턴이 utm_source, utm_medium에 매칭된다', () => {
    expect(isNoiseParam('utm_source')).toBe(true);
    expect(isNoiseParam('utm_medium')).toBe(true);
    expect(isNoiseParam('vehicleModelNo')).toBe(false);
  });

  it('matchGlob은 대소문자를 무시한다', () => {
    expect(matchGlob('/it/it/*', '/IT/IT/configurator')).toBe(true);
  });
});

describe('pathPatternOf / paramsOf', () => {
  it('pathname을 패턴으로 추출한다', () => {
    expect(
      pathPatternOf('https://www.kia.com/it/it/build-yours?localTrimNo=29&vehicleModelNo=8'),
    ).toBe('/it/it/build-yours');
  });

  it('쿼리 파라미터를 객체로 반환한다', () => {
    expect(
      paramsOf('https://www.kia.com/x?localTrimNo=29&vehicleModelNo=8'),
    ).toEqual({ localTrimNo: '29', vehicleModelNo: '8' });
  });
});

describe('inferIdentityParams (FR-1.3, AC-2)', () => {
  it('서로 다른 값이 2개 이상 관측된 파라미터를 후보로 등록한다', () => {
    const urls = [
      'https://www.kia.com/build-yours?localTrimNo=29&vehicleModelNo=8',
      'https://www.kia.com/build-yours?localTrimNo=30&vehicleModelNo=8',
      'https://www.kia.com/build-yours?localTrimNo=31&vehicleModelNo=9',
    ];
    expect(inferIdentityParams(urls)).toEqual(['localTrimNo', 'vehicleModelNo']);
  });

  it('값이 항상 같은 파라미터는 후보에서 제외한다', () => {
    const urls = [
      'https://www.kia.com/build-yours?lang=it&vehicleModelNo=8',
      'https://www.kia.com/build-yours?lang=it&vehicleModelNo=9',
    ];
    expect(inferIdentityParams(urls)).toEqual(['vehicleModelNo']);
  });
});

describe('classifyLink (FR-2.4)', () => {
  const base = {
    baseUrl: 'https://www.kia.com/it/it',
    scopeRules: { include: ['/it/it*'], exclude: ['/it/it/private*'] },
    legacyDomains: ['legacy.kia.com', '*.kiamotors.com'],
  };

  it('같은 host + include 매칭이면 ONEWEB_IN_SCOPE', () => {
    expect(classifyLink({ ...base, url: 'https://www.kia.com/it/it/configurator' })).toBe(
      'ONEWEB_IN_SCOPE',
    );
  });

  it('같은 host라도 exclude에 걸리면 ONEWEB_OUT_SCOPE', () => {
    expect(classifyLink({ ...base, url: 'https://www.kia.com/it/it/private/admin' })).toBe(
      'ONEWEB_OUT_SCOPE',
    );
  });

  it('같은 host라도 include 밖이면 ONEWEB_OUT_SCOPE', () => {
    expect(classifyLink({ ...base, url: 'https://www.kia.com/de/de' })).toBe('ONEWEB_OUT_SCOPE');
  });

  it('legacy 도메인은 LEGACY (glob 지원)', () => {
    expect(classifyLink({ ...base, url: 'https://legacy.kia.com/old' })).toBe('LEGACY');
    expect(classifyLink({ ...base, url: 'https://www.kiamotors.com/x' })).toBe('LEGACY');
  });

  it('다른 host는 EXTERNAL', () => {
    expect(classifyLink({ ...base, url: 'https://www.google.com' })).toBe('EXTERNAL');
  });

  it('잘못된 URL은 EXTERNAL 처리', () => {
    expect(classifyLink({ ...base, url: 'mailto:someone@kia.com' })).toBe('EXTERNAL');
  });
});

describe('suggestSemanticName (G4)', () => {
  it('알려진 세그먼트는 한국어 명칭을 제안한다', () => {
    expect(
      suggestSemanticName('/it/it/commerce/online-sales/configurator/build-yours'),
    ).toBe('차량 견적(빌드) 페이지');
    expect(suggestSemanticName('/it/it/configurator/model-list')).toBe('모델 목록 페이지');
  });

  it('루트는 홈으로 표시한다', () => {
    expect(suggestSemanticName('/')).toBe('홈');
  });
});
