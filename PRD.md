# PRD: OneWeb QA 자동화 웹서비스

- **문서 버전**: v1.0
- **작성일**: 2026-08-03
- **대상 독자**: 구현 담당 (Claude Code)
- **상태**: 구현 착수 가능

---

## 1. 개요

### 1.1 배경
OneWeb 주요 페이지와 Commerce 구매 동선(예: Kia 이탈리아 사이트의 configurator)에 대한 반복적인 수동 QA는 검토 시간이 오래 걸리고, 담당자마다 판단 기준이 달라지는 문제가 있다. 이를 Playwright 기반 자동화로 대체하되, 판정은 규칙 기반으로 일관성을 유지하고 AI는 결과 해석·보고서 작성 보조에만 활용한다.

### 1.2 목적
사용자가 웹 화면에서 시작 URL과 QA 범위를 선택하면, 시스템이 대상 페이지를 자동 탐색·검사하고 개발자용 상세 리포트와 비즈니스 담당자용 요약 리포트를 생성하는 웹서비스를 구축한다.

### 1.3 해결하려는 핵심 문제
1. **탐색 범위 정의**: 단일 페이지 검사(예: `/it/it` 홈)와 하위 페이지 전체 검사(예: `/configurator/model-list` → 모델·트림별 `build-yours` 페이지 전부)를 하나의 일관된 규칙 체계로 처리해야 한다.
2. **URL 폭발**: `build-yours?vehicleModelNo=8&localTrimNo=29`처럼 파라미터 조합으로 수십 개 페이지가 생기는 구조를 효율적으로 다뤄야 한다.
3. **판정 일관성**: Pass/Fail 판정은 자동화 규칙이 수행하고, AI는 설명·요약만 담당한다.

---

## 2. 목표 / 비목표

### 2.1 목표 (Goals)
- G1. 시작 URL 입력만으로 검사 대상 페이지를 자동 발견하고, 사용자가 범위를 확인·조정한 뒤 QA를 실행할 수 있다.
- G2. 검사를 L0~L4 레벨로 세분화하고 Quick / Core / Extended / Full 4단계 범위로 선택 실행할 수 있다.
- G3. 결과를 Fail / Data Issue / Needs Review / Pass 4분류로 판정하고 스크린샷·Trace 증적을 자동 수집한다.
- G4. 페이지 템플릿 단위로 시맨틱 명칭을 부여·수정할 수 있고, 리포트는 이 명칭 기반으로 안내한다.
- G5. 주기 실행 시 이전 실행 대비 변화분(신규 Fail / 해결됨 / 지속됨)을 보여준다.
- G6. AI가 기술 오류를 비즈니스 문장으로 변환한 요약 리포트와 Jira 티켓 초안을 생성한다.
- G7. 국가별 Site Profile 구조로 다른 OneWeb 사이트로 확장 가능하다.

### 2.2 비목표 (Non-Goals)
- NG1. **실제 고객 액션 수행 금지**: 개인정보 입력, Lead 제출, 구매·예약 완료 등 운영에 영향을 주는 액션은 절대 수행하지 않는다. 동선 검사는 제출 직전 단계까지만(read-only) 진행한다.
- NG2. Pass/Fail 판정 자체를 AI가 수행하지 않는다. (AI는 후처리 설명 전용)
- NG3. 시각적 회귀 테스트(pixel-diff)는 v1 범위에 포함하지 않는다. (스크린샷 수집까지만)
- NG4. 로그인이 필요한 회원 전용 영역 검사는 v1 범위 외.

---

## 3. 핵심 개념 및 용어

| 용어 | 정의 |
|---|---|
| **Site Profile** | 국가/사이트별 설정 묶음 (base URL, locale, scope 규칙, 셀렉터 오버라이드) |
| **Page Template** | URL path 구조가 같은 페이지 유형. 시맨틱 명칭·검사 시나리오·셀렉터 맵의 바인딩 단위 |
| **Page Instance** | 템플릿의 실제 URL 1개 (정규화된 URL 기준으로 유일) |
| **Identity Param** | URL 정체성을 결정하는 쿼리 파라미터 (예: `vehicleModelNo`) — 값이 다르면 다른 인스턴스 |
| **Noise Param** | 정체성과 무관한 파라미터 (예: `utm_*`, `gclid`) — 정규화 시 제거 |
| **Discovery Job** | 크롤링으로 템플릿 인벤토리를 생성하는 잡 |
| **QA Job** | 페이지 인스턴스 1개에 대해 검사 레벨을 실행하는 잡 |
| **Run** | 한 번의 QA 실행 단위 (QA Job N개의 묶음) |
| **Finding** | 개별 검사 항목의 판정 결과 1건 |

---

## 4. 시스템 아키텍처

```
[웹 대시보드 (React.js)]
        │ REST
        ▼
[API 서버 (NestJS/Fastify)] ──▶ [PostgreSQL]
        │ enqueue
        ▼
[잡 큐 (BullMQ + Redis)]
        │ consume
        ▼
[Playwright 워커 풀 (Docker, 수평 확장)]
        │ 결과/증적 저장
        ▼
[PostgreSQL] + [S3 호환 스토리지 (스크린샷·Trace)]
        │ 실행 완료 후 후처리 (비동기)
        ▼
[AI 요약 레이어 (Anthropic API)] ──▶ 요약·티켓 초안 저장 → 대시보드 노출
```

### 4.1 설계 원칙
- **비동기 잡 기반**: Playwright 실행은 오래 걸리므로 API는 잡 등록만 하고 즉시 반환한다. 진행 상태는 폴링 또는 SSE로 전달.
- **페이지 = 잡 1개**: QA Job을 페이지 단위로 분리해 병렬화·부분 재시도·부분 실패 격리를 확보한다.
- **AI는 실행 경로 밖**: QA 결과 JSON이 저장된 후 후처리로만 동작. AI 장애가 QA 실행에 영향을 주지 않아야 한다.
- **모노레포 구성**: `apps/web`(대시보드), `apps/api`, `apps/worker`, `packages/shared`(타입·정규화 로직 공유). TypeScript 통일.

### 4.2 기술 스택
| 영역 | 선택 | 비고 |
|---|---|---|
| 언어 | TypeScript (Node.js 20+) | Playwright 생태계와 통일 |
| 프론트 | React.js (App Router) | 대시보드 |
| API | NestJS 또는 Fastify | 구현자가 선택, 구조화 우선 |
| 큐 | BullMQ + Redis | 잡 상태·재시도·동시성 제어 |
| DB | PostgreSQL 15+ | JSONB 적극 활용 |
| ORM | Prisma | 스키마 마이그레이션 포함 |
| 브라우저 자동화 | Playwright (Chromium 기본) | Trace/Screenshot 네이티브 사용 |
| 증적 스토리지 | S3 호환 (로컬 개발: MinIO) | presigned URL로 대시보드 노출 |
| AI | Anthropic API (claude-sonnet-4-6) | 요약·티켓 초안 생성 |
| 배포 | Docker Compose (v1) | 워커 replica로 수평 확장 |

---

## 5. 데이터 모델

Prisma 스키마 기준 핵심 엔티티. 필드는 최소 요구이며 구현 시 보강 가능.

```
SiteProfile
  id, name(예: "Kia Italy"), baseUrl, locale
  scopeRules: JSONB      // include/exclude glob 패턴 배열
  paramRules: JSONB      // { identityParams: [...], noiseParams: [...] } path별 오버라이드
  selectorOverrides: JSONB
  createdAt, updatedAt

PageTemplate
  id, siteProfileId(FK)
  pathPattern            // 예: "/it/it/commerce/online-sales/configurator/build-yours"
  semanticName           // 예: "차량 견적 페이지" (사용자 수정 가능)
  identityParams: string[]
  checkScenarios: JSONB  // 이 템플릿에 적용할 L2~L4 검사 정의
  samplingStrategy       // "ALL" | "SAMPLE_N" (+ sampleSize)
  createdAt, updatedAt

PageInstance
  id, templateId(FK)
  normalizedUrl (unique per template)
  identityValues: JSONB  // { vehicleModelNo: "8", localTrimNo: "29" }
  firstSeenAt, lastSeenAt, isActive
  contentFingerprint     // 정규화 DOM 해시 (변경 감지용)

Run
  id, siteProfileId(FK)
  scopeLevel             // QUICK | CORE | EXTENDED | FULL
  status                 // PENDING | DISCOVERING | AWAITING_APPROVAL | RUNNING | COMPLETED | FAILED | CANCELED
  triggeredBy            // MANUAL | SCHEDULED
  approvedTemplateIds: JSONB   // 프리뷰에서 사용자가 승인한 범위
  startedAt, finishedAt
  stats: JSONB           // { total, pass, fail, dataIssue, needsReview }

QAJob
  id, runId(FK), pageInstanceId(FK)
  status                 // QUEUED | RUNNING | DONE | ERROR | SKIPPED_UNCHANGED
  levelsExecuted: string[]     // ["L0","L1","L2"...]
  durationMs, retryCount

Finding
  id, qaJobId(FK)
  level                  // L0 | L1 | L2 | L3 | L4
  checkId                // 예: "header.present", "image.loaded", "price.format"
  verdict                // PASS | FAIL | DATA_ISSUE | NEEDS_REVIEW
  detail: JSONB          // 셀렉터, 기대값/실제값, 에러 메시지 등
  screenshotKey, traceKey (nullable)  // S3 object key

AISummary
  id, runId(FK)
  audience               // BUSINESS | JIRA_DRAFT
  content: JSONB         // 구조화된 요약 (섹션별)
  model, generatedAt

LinkCheck
  id, runId(FK), sourceInstanceId(FK)
  targetUrl, category    // ONEWEB_IN_SCOPE | ONEWEB_OUT_SCOPE | LEGACY | EXTERNAL
  httpStatus, redirectChain: JSONB, reachable: boolean
```

---

## 6. 기능 요구사항

### 6.1 URL 정규화 (packages/shared)
- **FR-1.1** 정규화 규칙: 소문자 host, trailing slash 제거, fragment 제거, noise param 제거, identity param은 키 알파벳순 정렬.
- **FR-1.2** noise param 기본 목록: `utm_*`, `gclid`, `fbclid`, `mc_*`, `_ga` + Site Profile에서 추가/제외 가능.
- **FR-1.3** identity param 자동 추론 휴리스틱: 동일 pathPattern에서 같은 param 키에 서로 다른 값이 2개 이상 관측되면 identity 후보로 등록하고, 프리뷰 화면에서 사용자가 확정/해제할 수 있다.
- **FR-1.4** 정규화 로직은 순수 함수로 작성하고 단위 테스트를 필수로 포함한다.

### 6.2 Discovery (크롤러)
- **FR-2.1** 입력: 시작 URL 1개 이상 + Site Profile + scope 오버라이드(선택).
- **FR-2.2** BFS 방식 탐색. 각 페이지에서 `<a href>` 수집 + SPA 대응: `networkidle` 대기 후 DOM 재스캔, `router-link`·`onclick` 네비게이션 요소는 href 유추 가능한 경우만 수집(실제 클릭 탐색은 v1 범위 외).
- **FR-2.3** `sitemap.xml` 이 존재하면 병합해 시드로 활용한다.
- **FR-2.4** 링크 4분류: ①In-scope OneWeb(재귀 탐색), ②Out-of-scope OneWeb, ③Legacy 도메인, ④External. ②③④는 진입하지 않고 LinkCheck 대상으로만 기록한다.
- **FR-2.5** Safety cap: `maxDepth`(기본 3), `maxPagesTotal`(기본 500), `maxInstancesPerTemplate`(기본 100), 요청 간 지연(기본 500ms), 동시 브라우저 컨텍스트 수(기본 3). 모두 Site Profile에서 조정 가능.
- **FR-2.6** 결과물: 정규화 URL을 pathPattern으로 그룹핑한 **템플릿 인벤토리**. 기존 템플릿과 대조해 신규 템플릿/신규 인스턴스/소실 인스턴스를 표시한다.
- **FR-2.7** robots.txt를 존중하되, Site Profile에 `ignoreRobots` 플래그를 둔다(자사 사이트 검사 목적, 기본 false).

### 6.3 범위 승인 프리뷰 (Approval Gate)
- **FR-3.1** Discovery 완료 시 Run 상태를 `AWAITING_APPROVAL`로 전환하고, 대시보드에 템플릿 트리를 표시한다: 템플릿별 시맨틱 명칭, 인스턴스 수, 신규/소실 배지.
- **FR-3.2** 사용자는 템플릿 단위 체크박스로 포함/제외, 템플릿별 샘플링 전략(전수/N개)을 조정할 수 있다.
- **FR-3.3** "이 설정 저장" 시 Site Profile + PageTemplate에 반영되어 다음 주기 실행에서 재사용된다.
- **FR-3.4** 예약 실행(scheduled run)은 저장된 승인 설정을 그대로 사용하며, **신규 템플릿이 발견된 경우 해당 템플릿은 자동 포함하지 않고 Needs Review로 알림**만 남긴다.

### 6.4 QA 실행 — 검사 레벨 정의
페이지당 아래 레벨을 순차 실행한다. 상위 레벨 실패 시 하위 레벨은 스킵하고 그 사실을 기록한다(예: L0 실패 → L1~L4 스킵).

| 레벨 | 이름 | 검사 항목 (checkId 예시) |
|---|---|---|
| **L0** | 도달성 | HTTP 상태(2xx 기대), 리다이렉트 체인 기록(3회 초과 시 NEEDS_REVIEW), 응답 시간 임계치 |
| **L1** | 렌더링 건전성 | 콘솔 error 수집, 실패 리소스(4xx/5xx JS·CSS·이미지), `load` 이벤트 도달, JS 예외 |
| **L2** | 구조 검사 | Header/GNB/Footer 존재, 템플릿별 필수 컴포넌트 존재(셀렉터 맵 기반: 모델 카드, 가격 영역, CTA 버튼 등) |
| **L3** | 콘텐츠 검사 | 이미지 실제 로딩(naturalWidth>0), 가격 형식·통화 유효성(locale 기반 정규식), placeholder 미노출(`{{`, `undefined`, `null`, `NaN` 텍스트 검출), 빈 필수 텍스트 영역 |
| **L4** | 동선 검사 | 템플릿별 시나리오 스텝 실행(예: model-list → 모델 선택 → build-yours 진입 → 트림 선택 → 요약 화면 도달). **제출/결제/개인정보 입력 스텝은 정의 자체를 금지**(스키마 레벨에서 `action: submit` 타입 미지원) |

- **FR-4.1** 범위 매핑: `QUICK` = L0~L1 + 템플릿당 1개 샘플, `CORE` = L0~L2 + 핵심 템플릿 전수, `EXTENDED` = L0~L3 전수, `FULL` = L0~L4 전수 + LinkCheck 전체.
- **FR-4.2** L2~L4 검사 정의는 PageTemplate.checkScenarios(JSONB)에 선언형으로 저장한다. 예:
```json
{
  "L2": [{ "checkId": "component.priceArea", "selector": "[data-qa='price-summary']", "required": true }],
  "L3": [{ "checkId": "price.format", "selector": ".price-value", "rule": "currency:EUR" }],
  "L4": [{ "scenario": "configurator-flow", "steps": [
    { "action": "click", "selector": "[data-model-card]:first-child" },
    { "action": "waitForUrl", "pattern": "**/build-yours*" },
    { "action": "assertVisible", "selector": "[data-qa='trim-selector']" }
  ]}]
}
```
- **FR-4.3** 각 Finding에 대해 FAIL/NEEDS_REVIEW 시 자동으로 전체 페이지 스크린샷을 저장하고, L4 시나리오는 Playwright Trace(zip)를 저장한다.
- **FR-4.4** LinkCheck: 분류된 외부/Legacy/Out-of-scope 링크에 HEAD(실패 시 GET) 요청으로 도달성만 검사. 동일 URL은 Run 내에서 1회만 검사(캐시).

### 6.5 판정 분류 규칙
- **FR-5.1** 4분류 판정은 규칙 엔진이 수행한다:
  - `FAIL`: 사이트 결함 확정 (필수 컴포넌트 부재, 5xx, 이미지 깨짐 등)
  - `DATA_ISSUE`: 테스트 데이터 문제 패턴 (예: 재고 0 안내 문구 검출, "현재 판매 중인 모델이 없습니다" 등 Site Profile에 등록된 데이터 부족 시그니처 매칭)
  - `NEEDS_REVIEW`: 자동 판정 불가 (신규 템플릿, 과도한 리다이렉트, 규칙 미정의 상황)
  - `PASS`: 이상 없음
- **FR-5.2** DATA_ISSUE 시그니처는 Site Profile에서 텍스트/셀렉터 패턴으로 관리·추가 가능하다.

### 6.6 변경 감지
- **FR-6.1** 콘텐츠 지문: 페이지 주요 영역 DOM에서 동적 값(타임스탬프, 세션 토큰, 광고 슬롯)을 제거·정규화한 뒤 SHA-256 해시 저장.
- **FR-6.2** `skipUnchanged` 옵션 활성 시, 지문이 동일한 인스턴스는 L2~L4를 스킵하고 QAJob 상태를 `SKIPPED_UNCHANGED`로 기록 (L0~L1은 항상 수행).
- **FR-6.3** 결과 diff: Run 완료 시 직전 Run 대비 Finding을 비교해 `NEW_FAIL` / `RESOLVED` / `PERSISTENT` 태그를 부여하고 대시보드 최상단에 변화분 요약을 표시한다.

### 6.7 AI 요약 레이어
- **FR-7.1** 트리거: Run 상태 `COMPLETED` 전환 시 비동기 후처리 잡으로 실행. 실패해도 Run 결과에는 영향 없음(요약 상태만 별도 표시).
- **FR-7.2** 입력: 구조화된 Finding JSON (시맨틱 명칭 포함). 스크린샷은 v1에서 입력하지 않는다.
- **FR-7.3** 산출물 2종:
  - **비즈니스 요약**: 국가·페이지·범위별 요약, 기술 오류의 쉬운 문장 변환, 예상 사용자 영향, 권장 확인 사항·후속 조치, FAIL/DATA_ISSUE/NEEDS_REVIEW 구분 안내
  - **Jira 티켓 초안**: FAIL 항목별 제목/설명/재현 경로/증적 링크 구조의 초안 (실제 Jira 연동은 v2)
- **FR-7.4** AI 출력은 JSON 스키마로 강제하고 파싱 실패 시 1회 재시도 후 원본 규칙 기반 리포트만 노출한다.
- **FR-7.5** AI가 판정(verdict)을 변경하는 것은 금지. 프롬프트에 명시하고, 후처리에서 verdict 필드 변조를 검증한다.

### 6.8 대시보드 UI (화면 목록)
- **FR-8.1** 실행 시작 화면: Site Profile 선택 → 시작 URL 입력 → 범위(Quick~Full) 선택 → Discovery 시작.
- **FR-8.2** 범위 승인 화면: 템플릿 트리(도메인 영역별 범주화), 인스턴스 수, 신규/소실 배지, 샘플링 조정, 시맨틱 명칭 인라인 편집.
- **FR-8.3** 실행 모니터링 화면: Run 진행률(잡 단위), 실시간 상태(SSE 또는 3초 폴링).
- **FR-8.4** 결과 화면: 변화분 요약(NEW_FAIL 우선) → 템플릿별 결과 테이블 → Finding 상세(스크린샷 뷰어, Trace 다운로드 링크) → AI 비즈니스 요약 탭 → Jira 초안 복사 버튼.
- **FR-8.5** 설정 화면: Site Profile CRUD, scope 규칙, param 규칙, DATA_ISSUE 시그니처, 스케줄(cron 표현식) 관리.

---

## 7. API 설계 (요약)

```
POST   /api/site-profiles                  프로필 생성
GET    /api/site-profiles/:id
PATCH  /api/site-profiles/:id

POST   /api/runs                           { siteProfileId, startUrls[], scopeLevel } → Discovery 시작
GET    /api/runs/:id                       상태·진행률·stats
POST   /api/runs/:id/approve               { templateIds[], samplingOverrides } → QA 실행 시작
POST   /api/runs/:id/cancel
GET    /api/runs/:id/events                SSE 진행 스트림

GET    /api/runs/:id/findings              필터: verdict, level, templateId, diffTag
GET    /api/runs/:id/summary               AI 요약 (audience 쿼리)
GET    /api/findings/:id/screenshot        presigned URL 리다이렉트
GET    /api/findings/:id/trace             presigned URL 리다이렉트

GET    /api/templates?siteProfileId=
PATCH  /api/templates/:id                  semanticName, checkScenarios, sampling 수정

POST   /api/schedules                      cron 기반 예약 실행
```

---

## 8. 비기능 요구사항

- **NFR-1 (운영 안전)**: 전 구간에서 실제 고객 액션 미수행 원칙을 코드 레벨로 보장한다 — L4 스텝 스키마에 submit/type-PII 액션 타입을 정의하지 않고, `form submit` 이벤트를 Playwright route 레벨에서 차단하는 세이프가드를 워커에 내장한다.
- **NFR-2 (부하 예절)**: 대상 사이트에 대한 동시 요청 수·요청 간 지연을 Site Profile로 제어. 기본값은 보수적으로 설정.
- **NFR-3 (성능)**: 워커 replica 3대 기준 200페이지 CORE 실행이 15분 이내 완료를 목표로 한다.
- **NFR-4 (신뢰성)**: QA Job 실패 시 최대 2회 재시도. 부분 실패가 Run 전체를 실패시키지 않는다.
- **NFR-5 (증적 보존)**: 스크린샷·Trace는 90일 보존 후 lifecycle 정책으로 삭제.
- **NFR-6 (관측성)**: 잡 처리량·실패율·평균 소요시간 로그. BullMQ 대시보드(bull-board) 포함.
- **NFR-7 (인증)**: v1은 사내 사용 전제로 단순 토큰/기본 인증. SSO는 v2.

---

## 9. 개발 마일스톤

| 단계 | 범위 | 완료 정의 |
|---|---|---|
| **M1: 코어 파이프라인** | 모노레포 셋업, URL 정규화(+단위 테스트), Discovery Job, 템플릿 그룹핑, L0~L1 검사, Run/Job/Finding 저장, 최소 API | CLI 또는 API 호출로 Kia IT 홈 기준 Discovery→L1 결과가 DB에 저장됨 |
| **M2: 검사 심화 + 대시보드** | L2~L3 선언형 검사 엔진, 스크린샷 저장, 승인 프리뷰 UI, 결과 화면, 시맨틱 명칭 편집 | 대시보드에서 실행 시작→승인→결과 열람 전체 플로우 동작 |
| **M3: 동선 + 링크 + 변경 감지** | L4 시나리오 엔진(+세이프가드), Trace 저장, LinkCheck, 콘텐츠 지문, 결과 diff, 스케줄 실행 | configurator 동선 시나리오가 제출 없이 완주되고 diff가 표시됨 |
| **M4: AI 레이어** | AI 요약 후처리 잡, 비즈니스 요약 탭, Jira 초안 생성 | Run 완료 후 2분 내 요약 생성, verdict 변조 검증 통과 |

---

## 10. 수용 기준 (Acceptance Criteria)

- **AC-1**: `https://www.kia.com/it/it` 를 시작 URL로 입력하고 depth 1로 Discovery 시 홈에서 진입 가능한 In-scope 링크가 템플릿으로 그룹핑되어 프리뷰에 표시된다.
- **AC-2**: `.../configurator/model-list` 를 시작 URL로 입력하면 `build-yours` 템플릿이 자동 발견되고, `vehicleModelNo`, `localTrimNo` 가 identity param 후보로 표시되며 인스턴스가 개별 수집된다.
- **AC-3**: QUICK 실행 시 각 템플릿에서 1개 샘플만 검사되고, FULL 실행 시 승인된 전체 인스턴스가 검사된다.
- **AC-4**: 필수 컴포넌트 셀렉터를 의도적으로 틀리게 설정하면 해당 Finding이 FAIL로 판정되고 스크린샷이 첨부된다.
- **AC-5**: DATA_ISSUE 시그니처에 등록된 문구가 검출되면 FAIL이 아닌 DATA_ISSUE로 분류된다.
- **AC-6**: 동일 페이지를 연속 2회 실행하면(변경 없음 + skipUnchanged 활성) 2회차에서 L2 이상이 스킵되고 `SKIPPED_UNCHANGED` 로 기록된다.
- **AC-7**: 직전 Run에서 FAIL이었다가 이번에 PASS인 항목이 `RESOLVED` 태그로 변화분 요약에 표시된다.
- **AC-8**: L4 시나리오 정의에 submit 계열 액션을 넣으면 스키마 검증 단계에서 거부된다.
- **AC-9**: AI 요약에서 원본 Finding의 verdict 개수와 요약의 집계가 일치한다.

---

## 11. 오픈 이슈 (구현 중 결정 필요)

1. pathPattern 그룹핑 시 path segment 내 동적 값(예: `/models/ev6/` vs `/models/sportage/`)을 템플릿으로 병합할지 여부 — v1은 쿼리 파라미터 기반 병합만 지원하고, path 기반 병합은 수동 규칙으로 시작 권장.
2. SPA에서 href 없는 클릭 네비게이션의 실제 클릭 탐색 도입 시점 (v2 후보).
3. Legacy 도메인 목록의 정의 주체 — Site Profile 설정으로 관리 시작.
4. 스케줄 실행 결과의 알림 채널 (이메일/Slack) — v2.
