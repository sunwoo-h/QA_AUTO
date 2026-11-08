import { describe, expect, it } from 'vitest';
import {
  abstractPathPatterns,
  classifyLink,
  inferIdentityParams,
  isNoiseParam,
  matchGlob,
  isLikelyBotBlocked,
  mergeGroupPattern,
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

  it('마지막 세그먼트가 * 인 추상화 패턴은 부모 기준으로 명명한다', () => {
    expect(suggestSemanticName('/de/pbv/vehicles/*')).toBe('Vehicles 상세 페이지');
  });

  it('병합 그룹 패턴은 첫 항목 기준으로 명명한다', () => {
    expect(suggestSemanticName('/de/{impressum,rechtliche-hinweise}')).toBe('Impressum 외 병합 그룹');
  });
});

describe('mergeGroupPattern (경로 병합 그룹 표시 패턴)', () => {
  it('공통 접두 세그먼트를 묶고 나머지를 {a,b}로 나열한다', () => {
    expect(mergeGroupPattern(['/de/impressum', '/de/rechtliche-hinweise'])).toBe(
      '/de/{impressum,rechtliche-hinweise}',
    );
    expect(mergeGroupPattern(['/de/service/faq', '/de/service/kontakt'])).toBe(
      '/de/service/{faq,kontakt}',
    );
  });

  it('정렬 후 생성하므로 입력 순서와 무관하게 같은 결과가 나온다', () => {
    expect(mergeGroupPattern(['/b', '/a'])).toBe(mergeGroupPattern(['/a', '/b']));
  });

  it('공통 접두가 없으면 루트에서 나열한다', () => {
    expect(mergeGroupPattern(['/kontakt', '/impressum'])).toBe('/{impressum,kontakt}');
  });
});

describe('isLikelyBotBlocked (외부 링크 봇 차단 판별)', () => {
  const base = 'https://www.genesis.com/kr/en';

  it('외부 도메인 + 400/403/429/999는 봇 차단 가능성으로 판별한다', () => {
    expect(isLikelyBotBlocked('https://www.facebook.com/GenesisWorldwide/', base, 400)).toBe(true);
    expect(isLikelyBotBlocked('https://www.linkedin.com/company/genesis', base, 999)).toBe(true);
    expect(isLikelyBotBlocked('https://www.instagram.com/genesis', base, 429)).toBe(true);
  });

  it('외부 도메인이라도 404/410/5xx는 실제 결함으로 남긴다', () => {
    expect(isLikelyBotBlocked('https://www.facebook.com/x', base, 404)).toBe(false);
    expect(isLikelyBotBlocked('https://www.facebook.com/x', base, 500)).toBe(false);
  });

  it('우리 사이트 내부 링크는 상태 코드와 무관하게 봇 차단으로 보지 않는다', () => {
    expect(isLikelyBotBlocked('https://www.genesis.com/kr/ko/models', base, 400)).toBe(false);
    expect(isLikelyBotBlocked('https://www.genesis.com/other', base, 403)).toBe(false);
  });

  it('상태 코드가 없으면(연결 실패) 판별하지 않는다', () => {
    expect(isLikelyBotBlocked('https://www.facebook.com/x', base, null)).toBe(false);
  });
});

describe('abstractPathPatterns (FR-1.4, 경로 기반 라우팅 유형화)', () => {
  it('중간 세그먼트 값만 다른 형제 경로를 * 패턴으로 병합한다 (모델×탭 격자)', () => {
    const paths = [
      '/de/modelle/picanto/entdecken',
      '/de/modelle/stonic/entdecken',
      '/de/modelle/xceed/entdecken',
      '/de/modelle/k4/entdecken',
      '/de/modelle/seltos/entdecken',
      '/de/modelle/picanto/technische-daten',
      '/de/modelle/stonic/technische-daten',
      '/de/modelle/k4/technische-daten',
      '/de/modelle/picanto/galerie',
      '/de/modelle/stonic/galerie',
      '/de/modelle/niro-sg2/galerie',
    ];
    const map = abstractPathPatterns(paths, '/de');
    expect(map.get('/de/modelle/picanto/entdecken')).toBe('/de/modelle/*/entdecken');
    expect(map.get('/de/modelle/seltos/entdecken')).toBe('/de/modelle/*/entdecken');
    expect(map.get('/de/modelle/stonic/technische-daten')).toBe('/de/modelle/*/technische-daten');
    expect(map.get('/de/modelle/niro-sg2/galerie')).toBe('/de/modelle/*/galerie');
  });

  it('격자에서는 값이 많은 축(모델)을 추상화하고 적은 축(탭)은 유지한다', () => {
    const paths = [
      '/shop/m1/spec', '/shop/m2/spec', '/shop/m3/spec',
      '/shop/m4/spec', '/shop/m5/spec', '/shop/m6/spec',
      '/shop/m1/gallery', '/shop/m2/gallery', '/shop/m3/gallery',
    ];
    const map = abstractPathPatterns(paths, '');
    // 탭 자리(spec/gallery, 2종)가 아니라 모델 자리(6종)가 추상화되어야 한다
    expect(map.get('/shop/m1/spec')).toBe('/shop/*/spec');
    expect(map.get('/shop/m2/gallery')).toBe('/shop/*/gallery');
  });

  it('마지막 세그먼트는 6개 이상일 때만 병합한다 (하위 페이지 종류 오병합 방지)', () => {
    const few = [
      '/de/servicetermin/anfrage',
      '/de/servicetermin/contact-information',
      '/de/servicetermin/thank-you',
    ];
    expect(abstractPathPatterns(few, '/de').size).toBe(0);

    const many = [
      '/de/pbv/vehicles/pv5', '/de/pbv/vehicles/pv5-wav', '/de/pbv/vehicles/pv7',
      '/de/pbv/vehicles/pv1', '/de/pbv/vehicles/pv5-cargo', '/de/pbv/vehicles/pv9',
    ];
    const map = abstractPathPatterns(many, '/de');
    expect(map.get('/de/pbv/vehicles/pv5')).toBe('/de/pbv/vehicles/*');
  });

  it('base path 바로 다음 세그먼트(최상위 섹션)는 병합하지 않는다', () => {
    const paths = [
      '/de/modelle', '/de/pbv', '/de/servicetermin',
      '/de/angebote', '/de/probefahrt', '/de/haendlersuche',
    ];
    expect(abstractPathPatterns(paths, '/de').size).toBe(0);
  });

  it('중간 세그먼트도 형제가 2개뿐이면 병합하지 않는다', () => {
    const paths = ['/x/a/detail', '/x/b/detail'];
    expect(abstractPathPatterns(paths, '').size).toBe(0);
  });

  it('쿼리 기반 라우팅 사이트(경로 변화 없음)에는 영향이 없다', () => {
    const paths = [
      '/it/it',
      '/it/it/commerce/online-sales/configurator/build-yours',
      '/it/it/configurator/model-list',
    ];
    expect(abstractPathPatterns(paths, '/it/it').size).toBe(0);
  });

  it('base가 /it/it라도 실제 경로가 /it 아래면 겹치는 접두만 base로 본다 (기아 이탈리아 사례)', () => {
    const paths = [
      '/it/modelli/picanto/informazioni',
      '/it/modelli/ev6/informazioni',
      '/it/modelli/sportage/informazioni',
      '/it/modelli/stonic/informazioni',
    ];
    const map = abstractPathPatterns(paths, '/it/it');
    expect(map.get('/it/modelli/picanto/informazioni')).toBe('/it/modelli/*/informazioni');
  });

  it('base 불일치 상태에서도 최상위 섹션 보호는 유지된다', () => {
    const paths = ['/it/modelli', '/it/service', '/it/usato', '/it/kia-business'];
    expect(abstractPathPatterns(paths, '/it/it').size).toBe(0);
  });

  it('base의 .html 접미사는 비교 전에 제거한다 (현대 독일 사례)', () => {
    const paths = [
      '/de/de/service/a/x', '/de/de/service/b/x', '/de/de/service/c/x',
    ];
    // base /de/de.html → 실제 겹침 2세그먼트 → service(최상위 섹션) 보호, 그 아래 자리는 병합 가능
    const map = abstractPathPatterns(paths, '/de/de.html');
    expect(map.get('/de/de/service/a/x')).toBe('/de/de/service/*/x');
  });
});
