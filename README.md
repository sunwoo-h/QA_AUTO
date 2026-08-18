# OneWeb QA 자동화 웹서비스

OneWeb 사이트(예: Kia 이탈리아)의 주요 페이지와 구매 동선을 **자동으로 탐색·검사**하고,
개발자용 상세 리포트와 비즈니스 담당자용 AI 요약 리포트를 만들어 주는 웹서비스입니다.
(PRD v1.0 기반 구현)

- 프로필에 탐색 URL만 넣으면 하위 페이지를 자동 발견 → 검사 범위를 확인·승인 → QA 실행
- 링크(`a href`)가 없어 버튼 클릭으로만 이동하는 SPA 페이지도 **안전 클릭 탐색**으로 발견 — 완전 탐색은 템플릿당 N곳(Safety Cap, 기본 2)만 수행하고, 나머지 같은 유형 페이지에서는 완전 탐색에서 "실제로 이동을 만든" 버튼만 눌러보는 **경량 탐색**으로 페이지마다 목적지가 다른 버튼(예: 항목별 요약 보기)까지 저비용으로 수집
  (제출·결제·로그인류 버튼은 클릭하지 않음, Safety Cap "페이지당 최대 클릭 수"로 조절/끄기 가능)
- 헤더·GNB·푸터 등 **모든 페이지 공통 영역의 링크는 Run당 1회만** 대표 페이지에서 검사 (CORE 이상)
  — 호버해야 보이는 메뉴까지 펼쳐서 수집하고, 깨진 링크(4xx/5xx)와 "200이지만 에러 페이지"(soft-404)를 판별해 검사 결과에 기록
- 버튼으로 열리는 **오버레이(모달) 속 콘텐츠도 검사** (EXTENDED 이상, 템플릿 대표 페이지에서 1회)
  — 모달 안 '더보기'까지 펼친 뒤 placeholder·중복·배경/비율/해상도 일관성을 확인, 같은 버튼(공통 컴포넌트)은 Run 전체에서 1회만 탐색
- 검사는 L0(도달성) ~ L4(동선) 5단계, 결과는 **Pass / Fail / Data Issue / Needs Review** 4분류
- Fail 발생 시 스크린샷·Playwright Trace 증적 자동 저장
- 이전 실행과 비교해 **신규 Fail / 해결됨 / 지속됨** 변화를 표시
- 판정은 100% 규칙 엔진이 수행하고, AI는 결과를 쉬운 문장으로 요약만 합니다
- **안전 원칙**: 제출·결제·개인정보 입력은 절대 수행하지 않습니다 (코드 레벨에서 차단)

---

## 1. 처음 실행하기 (3단계)

> 필요한 것: **Node.js 20 이상** (터미널에서 `node --version` 으로 확인)

프로젝트 폴더에서 터미널을 열고 아래를 순서대로 실행하세요.

```bash
# ① 의존성 설치
npm install

# ② 검사용 브라우저(Chromium) 설치 — 최초 1회만
npm run setup:browser

# ③ 실행 (API 서버 + 대시보드 동시 실행)
npm run dev
```

브라우저에서 **http://localhost:5173** 을 열면 대시보드가 나타납니다.

> `npm run dev`는 API 서버가 준비된 뒤에 대시보드를 띄웁니다.
> 처음 몇 초간 `API 서버(포트 4000) 준비를 기다리는 중…` 이 보이는 것은 정상입니다.

> 💡 `npm install` 후 "install scripts not yet covered" 경고가 보이면 아래를 한 번 실행해 주세요.
> ```bash
> npm approve-scripts better-sqlite3 esbuild
> npm rebuild better-sqlite3 esbuild
> ```

### 개발 서버 대신 단일 서버로 실행하고 싶다면

```bash
npm run build   # 대시보드 빌드 (최초 1회 또는 코드 수정 시)
npm start       # http://localhost:4000 하나로 API + 대시보드 서빙
```

---

## 2. 사용 방법 (화면 흐름)

1. **실행 시작** — Site Profile 선택 → 범위 선택 → `페이지 탐색 시작`
   (탐색을 시작할 URL 목록은 **설정 → 프로필 상세 → 탐색 URL**에서 관리합니다)
   | 범위 | 검사 레벨 | 대상 |
   |---|---|---|
   | QUICK | L0–L1 | 템플릿당 1페이지 샘플 |
   | CORE | L0–L2 | 승인한 템플릿 전수 |
   | EXTENDED | L0–L3 | 전수 |
   | FULL | L0–L4 + 링크 검사 | 전수 |

2. **범위 승인** — 발견된 페이지 유형(템플릿) 목록에서 검사할 것만 체크.
   - 페이지 이름(✎)을 클릭해 알기 쉬운 명칭으로 수정 가능 → 리포트에 이 이름이 쓰입니다
   - `vehicleModelNo` 같은 **identity 파라미터**는 자동 추론되어 표시됩니다
   - "이 설정 저장"을 켜면 다음(예약) 실행에서 재사용됩니다
   - 샘플링(QUICK 1개·SAMPLE_N)은 **URL 해시 기반 무작위 추출**입니다 — 목록 상단/알파벳 편향 없이
     고르게 뽑히며, 같은 조건이면 실행 간 동일한 표본이라 이전 실행과의 비교(diff)가 유지됩니다

3. **실행 모니터링** — 진행률과 페이지별 처리 현황이 실시간(SSE)으로 표시됩니다.

4. **결과 보기**
   - 최상단: 직전 실행 대비 **신규 Fail / 해결됨 / 지속됨**
   - 검사 결과 탭: 판정·레벨·변화분 필터, 행 클릭 → 상세(스크린샷·Trace 다운로드)
   - AI 비즈니스 요약 탭 / Jira 초안 탭(복사 버튼)
   - 링크 검사 탭: 외부·Legacy 링크 도달성 (FULL 실행 시 검사됨)

5. **설정** — Site Profile 관리, Scope 규칙, DATA_ISSUE 시그니처,
   템플릿별 L2~L4 검사 정의(JSON), cron 예약 실행.

### 판정 4분류 읽는 법

판정은 항상 "검사를 정상 수행한 결과"입니다. 검사 자체를 수행하지 못한 경우는 판정이 아니라
별도의 **검사 불능** 상태로 결과 화면 상단에 표시됩니다.

| 판정 | 의미 |
|---|---|
| 🔴 **결함 발견** (FAIL) | 검사는 정상 수행됐고, 페이지가 기준을 충족하지 못함 (필수 요소 없음, 5xx, 이미지 깨짐 등) — 조치 필요 |
| 🟡 **데이터 부족** (DATA_ISSUE) | 테스트 데이터 부족 (예: "판매 중인 모델 없음" 문구) — 사이트 결함 아님 |
| 🟣 **확인 필요** (NEEDS_REVIEW) | 자동 판정 불가 — 사람이 확인 필요 |
| 🟢 **정상** (PASS) | 이상 없음 |
| ⚠ **검사 불능** (판정 아님) | 페이지 로드 실패 등으로 검사 자체를 수행하지 못함 (재시도 포함) — 판정 집계에 미포함, 별도 확인 필요 |

DATA_ISSUE로 분류할 문구·셀렉터는 **설정 → DATA_ISSUE 시그니처**에서 추가합니다.

<details>
<summary><strong>판정 기준 상세 (검사 항목별)</strong></summary>

#### 🔴 결함 발견 (FAIL) — 검사는 수행됐고, 페이지가 기준 미달

| 레벨 | 검사 항목 | 판정 기준 |
|---|---|---|
| L0 | 접속 (http.reachable) | 페이지 접속 자체가 실패 (서버 무응답·네트워크 오류) |
| L0 | HTTP 상태 (http.status) | 응답이 2xx가 아님 (404, 5xx 등) |
| L1 | 로드 완료 (page.loadEvent) | load 이벤트가 15초 안에 도달하지 않음 |
| L1 | JS 예외 (js.exception) | 페이지 실행 중 JS 예외 1건 이상 발생 |
| L1 | 리소스 실패 (resource.failed) | 스크립트·CSS·이미지·폰트 요청이 4xx/5xx 1건 이상 |
| L2 | 공통 구조 (structure.header/gnb/footer) | 헤더·GNB·푸터 요소가 존재하지 않음 |
| L2 | 템플릿 필수 컴포넌트 | 정의된 셀렉터가 0개 발견 **그리고** required가 true |
| L2 | 공통 영역 링크 (chrome.link:*) | 헤더·메뉴·푸터의 링크/버튼 목적지가 4xx/5xx 또는 무응답 |
| L3 | 이미지 로딩 (image.loaded) | 로드 실패한 이미지(naturalWidth=0) 존재 |
| L3 | placeholder 이미지 (image.placeholder) | 이미지 주소가 placeholder 관례 파일명(no-image, being-prepared 등) |
| L3 | placeholder 텍스트 (text.placeholder) | `{{ }}`, undefined, null, NaN 텍스트가 화면에 노출 |
| L3 | 가격 형식 (currency 규칙) | 가격 텍스트가 지정 통화 형식과 불일치, 또는 가격 요소 자체를 못 찾음 |
| L3 | notEmpty 규칙 | 지정 셀렉터의 내용이 비어 있음 |
| L3 | 모달 내 이미지 (overlay.image.loaded/placeholder) | 버튼으로 연 모달 안의 깨진 이미지 / placeholder 이미지 |
| L4 | 동선 시나리오 (scenario.*) | 시나리오 스텝 중 하나라도 실행 실패 (몇 번째 스텝인지 기록) |

#### 🟡 데이터 부족 (DATA_ISSUE)

| 조건 | 동작 |
|---|---|
| 프로필에 등록한 시그니처(문구/셀렉터)가 페이지에서 발견 | `data.signature` 판정 생성 + 그 페이지의 L2·L3 결함 발견을 전부 데이터 부족으로 재분류 |

#### 🟣 확인 필요 (NEEDS_REVIEW) — 자동 판정이 애매해 사람 확인 필요

| 레벨 | 검사 항목 | 판정 기준 |
|---|---|---|
| L0 | 리다이렉트 (http.redirects) | 자동 이동이 3회 초과 |
| L0 | 응답 시간 (http.responseTime) | 임계치 초과 (기본 10초, Safety Cap으로 조정) |
| L0 | 상위 레벨 스킵 (levels.skipped) | L0 실패로 L1~L4를 건너뛰었음을 안내 |
| L1 | 콘솔 에러 (console.error) | 콘솔 에러 로그 존재 (결함일 수도, 무해한 로그일 수도) |
| L1 | Web Vitals (page.webVitals) | LCP·CLS·FCP·TTFB 중 하나라도 [Google 공식 기준](https://web.dev/articles/vitals)의 Poor 구간 — LCP >4초, CLS >0.25, FCP >3초, TTFB >1.8초 (랩 1회 측정이라 결함이 아닌 확인 필요로만 판정) |
| L2 | 템플릿 컴포넌트 (required 아님) | 셀렉터 0개 발견이지만 required가 false |
| L2 | 공통 영역 soft-404 (chrome.link:*) | 링크가 200 응답이지만 제목·URL이 에러 페이지로 보임 |
| L3 | 동일 컴포넌트 반복 (image.duplicate) | 이미지 + 카드 텍스트(가격·설명 등)까지 완전히 동일한 컴포넌트가 3곳 이상 반복 (이미지만 같은 경우는 정상) |
| L3 | placeholder 의심 (image.suspect) | 파일명은 정상이지만 내용이 단색/실루엣형인 대형 이미지 — 픽셀 분석(색 다양성·단일색 비중·채도) 기반 |
| L3 | 모달 내 일관성 (overlay.image.duplicate/inconsistent) | 모달 안 동일 컴포넌트 반복, 비율·배경·해상도가 그룹과 다른 이미지 |
| L3 | 판정 불능 규칙 | 검사 정의에 selector/rule 누락, 지원하지 않는 통화, 알 수 없는 규칙 |
| L4 | 시나리오 정의 오류 | 시나리오 스키마 검증 실패로 실행 불가 |

#### 🟢 정상 (PASS)

| 조건 |
|---|
| 위의 결함·확인 필요 조건에 해당하지 않고 검사를 통과 |
| 콘텐츠 지문이 지난 실행과 동일해 L2+를 스킵 (change.unchanged — L0·L1은 통과) |
| 공통 영역·모달 검사에서 문제 0건 (chrome.links / overlay.explored 요약) |

#### ⚠ 검사 불능 (판정 아님 — 별도 상태)

| 조건 | 표시 |
|---|---|
| 페이지 로드 실패 등으로 검사 자체를 수행하지 못함 (재시도 2회 포함 실패) | 판정 집계 미포함, 실행 상세 상단 "검사 불능 N페이지" 배너에 URL·원인 표시 |

임계치가 있는 항목(응답 시간·리다이렉트 등)은 설정의 Safety Cap에서, 템플릿별 검사(L2 컴포넌트·L3 규칙·L4 시나리오)는 설정 → 검사 정의 편집에서 조정할 수 있습니다.

**성능 판정의 근거 체계 (2층 구조)**
- **공식 UX 기준** — Web Vitals(LCP/CLS/FCP/TTFB)는 [Google web.dev 공식 경계값](https://web.dev/articles/vitals)으로 판정합니다 (Good/개선 필요/Poor 3단계, Poor → 확인 필요). INP는 실사용자 상호작용이 필요해 자동화 측정에서 제외했습니다. 공식 기준은 실사용자 데이터 75퍼센타일 판정용이므로, 랩 1회 측정인 본 서비스에서는 결함 확정이 아닌 확인 필요로만 매핑합니다.
- **고장 감지 기준** — 응답 10초·로드 15초·접속 30초 타임아웃은 UX 기준이 아니라 "환경과 무관하게 고장"을 거르는 보수적 브레이크입니다 (Safety Cap으로 조정 가능).

</details>

---

## 3. AI 요약 켜기 (선택)

AI 요약 없이도 모든 검사·리포트는 정상 동작합니다. AI 요약을 켜려면:

```bash
# 프로젝트 루트에서
copy .env.example .env      # (macOS/Linux는 cp)
```

`.env` 파일을 열어 `ANTHROPIC_API_KEY=` 뒤에 Anthropic API 키를 넣고 서버를 재시작하세요.
Run 완료 후 자동으로 비즈니스 요약과 Jira 티켓 초안이 생성됩니다.
(모델 기본값: `claude-sonnet-4-6`, `.env`의 `ANTHROPIC_MODEL`로 변경 가능)

> AI는 판정을 절대 바꾸지 못합니다. 요약의 집계 수치가 원본과 다르면 시스템이 요약을 폐기합니다.

---

## 4. 프로젝트 구조

```
QA-AUTO/
├── PRD.md               # 요구사항 문서
├── packages/shared/     # 도메인 타입 · URL 정규화(순수 함수) · L4 스키마 검증 + 단위 테스트
├── apps/api/            # Fastify REST API · SQLite 저장소 · SSE · 스케줄러
│   └── data/            # (자동 생성) DB · 스크린샷 · Trace
├── apps/worker/         # Playwright 워커: Discovery 크롤러 · L0~L4 검사 엔진 · AI 요약
└── apps/web/            # React 대시보드 (Vite)
```

### 검사 레벨

| 레벨 | 이름 | 검사 내용 |
|---|---|---|
| L0 | 도달성 | HTTP 2xx, 리다이렉트 체인(3회 초과 시 검토), 응답 시간 |
| L1 | 렌더링 | 콘솔 에러, 실패 리소스(JS/CSS/이미지), load 이벤트, JS 예외 |
| L2 | 구조 | Header/GNB/Footer + 템플릿별 필수 컴포넌트(셀렉터) |
| L3 | 콘텐츠 | 이미지 실제 로딩, **placeholder 이미지 노출**(no-image류·중복 이미지), 가격 형식(통화), `{{ }}`·undefined·NaN 노출 — '더보기'류 버튼을 펼친 뒤 검사 |
| L4 | 동선 | 시나리오 스텝 실행 (클릭·이동·확인만 — **제출류 액션은 정의 자체가 불가**) |

### 단위 테스트

```bash
npm test          # URL 정규화 · 시나리오 스키마 검증 30개 테스트
npm run typecheck # 전체 타입 검사
```

---

## 5. PRD 대비 구현 노트

초보자도 **설치 한 번으로 실행**되도록, v1 인프라를 다음과 같이 단순화했습니다.
기능 요구사항(FR)·안전 원칙(NG/NFR)·수용 기준(AC)은 PRD를 따릅니다.

| PRD 원안 | 이 구현 (v1) | 전환 방법 |
|---|---|---|
| PostgreSQL + Prisma | SQLite (better-sqlite3) | `apps/api/src/repo.ts`만 교체 |
| BullMQ + Redis | 인프로세스 큐 (동시성·재시도 동일) | 워커가 `WorkerDeps` 인터페이스로 분리되어 있음 |
| S3/MinIO 증적 | 로컬 파일 (`apps/api/data/storage`) | 증적 서빙 라우트만 presigned URL로 교체 |
| NestJS 또는 Fastify | Fastify (PRD가 선택 허용) | — |
| Docker Compose | `npm run dev` | — |

- 예약 실행(cron)은 서버가 켜져 있는 동안 동작합니다.
- 증적은 90일 후 서버 시작 시 자동 삭제됩니다 (NFR-5).
- 사내 배포 시 `.env`의 `API_TOKEN`을 설정하면 Bearer 토큰 인증이 켜집니다 (NFR-7).

---

## 6. 문제 해결

| 증상 | 해결 |
|---|---|
| `better-sqlite3` 관련 실행 오류 | `npm approve-scripts better-sqlite3 esbuild` 후 `npm rebuild` |
| 브라우저 실행 오류 (`Executable doesn't exist`) | `npm run setup:browser` 재실행 |
| 포트 충돌 (4000/5173 사용 중) | `.env`의 `PORT` 변경, 또는 사용 중인 프로세스 종료 |
| 탐색이 페이지를 못 찾음 | 설정에서 Scope 포함 패턴 확인 (예: `/it/it*`), robots.txt 차단 시 "robots.txt 무시" 체크 |
| `http proxy error ... ECONNREFUSED` | API 서버가 아직 준비되지 않았을 때 나옵니다. `npm run dev`는 순서를 맞춰 주므로 보이지 않아야 정상이며, 계속 나온다면 `[api]` 로그에서 서버 시작 오류를 확인하세요 |
| 데이터 전부 초기화하고 싶음 | 서버 끄고 `apps/api/data` 폴더 삭제 (재시작 시 기본 프로필 재생성) |
