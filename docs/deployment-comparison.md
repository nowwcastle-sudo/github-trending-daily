# GitHub Pages vs Cloudflare 무료 서비스 배포·운영 비교 조사 (R5)

**대상 서비스:** `github-trending-daily` (GITHUB INSIGHT) — `https://nowwcastle-sudo.github.io/github-trending-daily/`  
**조사 목적:** 기존 **GitHub Actions + GitHub Pages** 운영 방식과 **Cloudflare 무료 티어(Workers Static Assets, Pages, D1, R2, Cron Triggers, 무료 서브도메인 vs 커스텀 도메인)**를 공식 한도·제약·무인 자동 운영·인증/SEO 연속성 관점에서 비교하고, **유료 결제 없는($0)** 최적 배포 구성을 결정한다.

---

## 1. 요약 결론 (Executive Summary)

1. **주력 운영 환경(Primary Production)은 GitHub Actions + GitHub Pages 유지 ($0):**
   - 데이터 수집(`scripts/update-trending.mjs`)은 매 6시간마다 GitHub Trending 3개 페이지 스크래핑 + 저장소별 GitHub REST API 조회(최대 ~43~75개 × 11 요청) + TypeSafe 분류 + OpenAI 요약 생성을 수행하며 실행 시간이 **1~3분** 소요된다.
   - 이는 **Cloudflare Workers Free 플랜의 호출당 CPU 10 ms · Subrequest 50회 상한**을 크게 초과하므로, 수집·요약 파이프라인 자체는 Cloudflare Cron Trigger + Free Worker 내부로 이관할 수 없다(결국 GitHub Actions가 필요).
   - 현재 공개 배포 아티팩트 총 용량은 **약 3.2 MB**(파일 수 약 90~100개, 상한 250개)로 GitHub Pages 하드 상한(1 GB)의 **0.3%** 수준이며, 공개 저장소용 GitHub Actions 표준 러너는 **무료·무제한**으로 제공된다.
   - 기존 `https://nowwcastle-sudo.github.io/github-trending-daily/` URL을 유지하면 **Firebase Google 로그인(`authorizedDomains`)**, **기존 검색엔진 SEO 평가**, **Atom 피드(`feed.xml`, `changes.xml`) 구독자 연속성**을 도메인 구매(`$0`)나 인증 오류 없이 그대로 보존할 수 있다.
2. **Cloudflare Workers Static Assets 이식 구성 병행 적용 ($0):**
   - Cloudflare 공식 가이드상 신규 정적/SPA 프로젝트는 레거시 Maintenance 성격의 Cloudflare Pages 대신 **Workers Static Assets**가 권장된다.
   - 루트에 `$0` 전용 `wrangler.jsonc` (`workers_dev: true`, `assets.directory: "./dist-pages"`, 유료 바인딩/커스텀 도메인 없음)와 `_headers` 캐시·보안 헤더 규칙을 추가한다.
   - 평시에는 GitHub Pages 단일 경로로 무인 운영 안정성을 확보하고, 필요 시 `vars.CLOUDFLARE_DEPLOY_ENABLED == 'enabled'` 및 CF API 토큰만으로 `*.workers.dev` 무료 미러/이전이 즉시 가능하도록 이식성을 확보한다.

---

## 2. 공식 무료 한도 및 제약 비교표

| 서비스 / 항목 | 무료 티어 공식 한도 (Free Plan) | 주요 제약·과금 경계 | `github-trending-daily` 적합성 |
| :--- | :--- | :--- | :--- |
| **GitHub Pages** (Public Repo) | • 게시 사이트 크기: **1 GB** (하드 상한)<br>• 소스 저장소 권장: **1 GB**<br>• 월 대역폭: **100 GB/월** (소프트 한도)<br>• 빌드: **10회/시간** (소프트 한도, **커스텀 GitHub Actions 배포 시 미적용**)<br>• 배포 타임아웃: **10분**<br>• HTTPS/TLS: `*.github.io` 기본 무료 제공 | • GitHub Free 계정에서는 **Public 저장소** 전용<br>• 커스텀 HTTP 응답 헤더(`Cache-Control` 세밀 제어 등) 직접 설정 불가 | **최적(주력)**: 현재 공개 산출물 ~3.2 MB(한도의 0.3%), 6시간마다 1회(일 4회) Actions OIDC 배포로 모든 한도 내 여유롭게 동작 |
| **GitHub Actions** (Public Repo) | • 표준 GitHub-hosted 러너(`ubuntu-latest`): **무료·무제한** (계정 월 무료 2,000분 풀 차감 없음)<br>• OIDC(`id-token: write`) Pages 배포 지원 | • Larger runners·비공개 저장소 전환 시 유료/분 차감<br>• 동시성/스케줄 지연 가능성(`concurrency` 및 6h cron으로 대응) | **필수(컴퓨팅 코어)**: 스크래핑 + REST 프로비넌스 + OpenAI 요약(1~3분)을 `$0`로 안정 실행 가능 |
| **Cloudflare Workers (Static Assets)** | • **정적 에셋 요청: 무료·무제한** (Worker 일일 호출 한도 미차감)<br>• 파일 수: **20,000개/버전** (Paid 100,000개)<br>• 개별 파일 크기: **25 MiB**<br>• Worker 동적 호출: **100,000건/일** (00:00 UTC 리셋)<br>• CPU 시간: **10 ms/호출**, 메모리 **128 MB**<br>• Subrequest: **50회/요청**<br>• 서브도메인: `*.workers.dev` 무료 | • 10 ms CPU / 50 subrequest 한도 초과 시 Worker 동적 로직 실패<br>• 루트(`"."`)를 에셋 폴더로 지정하면 `scripts/`, `tests/`, `data/enrichment-cache.json` 등 내부 파일 노출 위험 | **정적 호스팅/미러 적합**: `./dist-pages` 스테이징 + `_headers` 조합 시 무제한 정적 요청·엣지 캐싱·무료 `*.workers.dev` 배포 가능 |
| **Cloudflare Pages** | • 빌드 횟수: **500회/월** (동시 빌드 1, 타임아웃 20분)<br>• 정적 대역폭·요청: **무료·무제한**<br>• 파일 수: **20,000개**, 개별 파일 **25 MiB**<br>• Pages Functions: Workers Free(100k/일, 10 ms CPU) 공유<br>• 서브도메인: `*.pages.dev` 무료 | • Cloudflare 공식 문서상 **레거시(유지보수) 트랙**이며 신규 프로젝트는 **Workers Static Assets** 사용이 권장됨<br>• Git 자동 연동 시 빌드당 1회 소비(일 4회=월 ~120회) | **비권장(Workers Static Assets로 대체)**: 신규 구성에서는 공식 권장 트랙인 Workers Static Assets 선택 |
| **Cloudflare D1** | • 저장 용량: **5 GB** (계정 합산)<br>• 행 읽기(Rows Read): **5,000,000행/일**<br>• 행 쓰기(Rows Written): **100,000행/일**<br>• DB 수: 계정당 **10개** (00:00 UTC 리셋) | • 일일 읽기/쓰기 한도 초과 시 쿼리 즉시 실패(Free 플랜)<br>• 본 프로젝트는 정적 JSON(`catalog.json` ~47 KB, `summaries/*.json`) + 클라이언트 필터링으로 DB 쿼리 자체가 불필요 | **불필요**: 정적 JSON 스냅샷 구조가 더 빠르고 무료이며 장애 지점이 없음 |
| **Cloudflare R2** | • 표준 스토리지: **10 GB-월/월**<br>• Class A 작업(쓰기/목록): **1,000,000건/월**<br>• Class B 작업(읽기): **10,000,000건/월**<br>• 이그레스(Egress): **$0 (무료)** | • **활성화 시 결제 수단(신용카드 등) 등록 필수**(KYC/악용 방지 및 초과분 종량제 과금 구조)<br>• 무료 한도 내에서는 $0 청구되나 카드 미등록/유료 결제 배제 원칙과 충돌 | **제외(R5 원칙)**: 결제 수단 등록이 필요하고 3.2 MB 규모 정적 파일에는 과도한 복잡성 |
| **Cloudflare Cron Triggers** | • Free 플랜: **계정당 최대 5개 Cron Trigger**<br>• 최소 주기: 1분(`* * * * *`), 추가 과금 없음 | • **Workers Free 실행 한도(10 ms CPU, 50 subrequest, 100k/일) 그대로 적용**<br>• 43~75개 저장소 스크래핑·REST·OpenAI 호출은 단일 Cron Worker에서 실행 불가 | **파이프라인 불가**: GitHub Actions 스케줄러 대체 불가능 |

---

## 3. 자동 수집·요약 파이프라인 실행 적합성 분석

현재 `scripts/update-trending.mjs` 파이프라인의 실제 작업량은 다음과 같다:

1. **GitHub Trending HTML 파싱:** Daily / Weekly / Monthly 3개 페이지 fetch 및 파싱
2. **GitHub REST API 프로비넌스 및 README 조회:** 저장소당 최대 `11`회 요청(메타데이터, 릴리즈, 기여자, 트리, README 변형 등) × 최대 75개 저장소 → 동시성 6으로 수백 건 HTTP Subrequest 발생
3. **분류 및 LLM 요약:** TypeSafe API + OpenAI `gpt-4.1-mini` 배치 호출(동시성 4)
4. **후속 산출물 생성:** `derive-star-anchors.mjs`, `star-ticks.mjs`, `generate-atom-feeds.mjs`, `generate-seo-assets.mjs`, `build-pages-artifact.mjs`, `probe-production.mjs`

| 평가 항목 | GitHub Actions (`ubuntu-latest`) | Cloudflare Cron + Free Worker |
| :--- | :--- | :--- |
| **Subrequest 수 (수백 회)** | 제한 없음 (GitHub API rate limit 내 처리) | **50회/요청 상한 초과** (즉시 실패) |
| **실행 시간 / CPU** | 최대 6시간(워크플로우 `timeout-minutes: 30`), 실제 1~3분 | **CPU 10 ms/요청 상한 초과** |
| **상태 저장(Git 커밋)** | 저장소 직접 커밋(`catalog.json`, `star-ticks-rolling.json`, `enrichment-cache.json`) | Worker에서 GitHub 커밋하려면 추가 Git API/토큰·직렬화 로직 필요 |
| **시크릿 보안 경계** | `GITHUB_TOKEN` + OIDC (`upload-pages-artifact`/`deploy-pages`) | 외부 `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` 추가 관리 필요 |

따라서 **컴퓨팅/스케줄 계층은 GitHub Actions를 유지하는 것이 유일한 `$0` 완전 무인 해법**이다.

---

## 4. 도메인 옵션, Firebase Auth 및 SEO 연속성 검토

### 4.1 무료 도메인 vs 커스텀 도메인 비용·제약

| 도메인 옵션 | 비용 | TLS/HTTPS | 비고 |
| :--- | :--- | :--- | :--- |
| `nowwcastle-sudo.github.io/github-trending-daily/` | **$0** | 자동 무료 | **현재 정본(Canonical) URL**. 기존 백링크·북마크·Atom 피드 주소 유지 |
| `<worker>.<subdomain>.workers.dev` | **$0** | 자동 무료 | Cloudflare Workers Static Assets 무료 기본 서브도메인 |
| `<project>.pages.dev` | **$0** | 자동 무료 | Cloudflare Pages 무료 기본 서브도메인 |
| 커스텀 도메인(신규 구매 후 CF DNS 연결) | **~$10+/년 (유료)** | 무료(CF Universal SSL) | 이미 보유한 도메인을 CF DNS에 연결하는 것은 무료이나, 신규 구매는 유료 결제이므로 R5 원칙상 **제외** |

### 4.2 도메인 이전 시 부작용 (Firebase Auth & SEO)

1. **Firebase Google Auth (`authorizedDomains` 제약):**
   - `firebase-config.json`의 프로젝트(`github-trending-nowwcastle`)는 브라우저 OAuth 팝업/리다이렉트 시 Firebase Console의 **Authorized domains** 목록을 검증한다.
   - 주 서비스 호스트를 `*.workers.dev`나 `*.pages.dev`로 바꾸고 Firebase Console에 해당 도메인을 추가 등록하지 않으면 로그인 시 `auth/unauthorized-domain` 오류가 발생한다.
2. **SEO 자산 및 피드 구독자 연속성:**
   - 기존 `https://nowwcastle-sudo.github.io/github-trending-daily/`의 `<link rel="canonical">`, `sitemap.xml`, `robots.txt`, `llms.txt`, `feed.xml`, `changes.xml`이 모두 현재 GitHub Pages URL을 가리키고 있다.
   - 무료 서브도메인(`*.workers.dev`)으로 주소를 옮기면 기존 검색 색인·인용 링크 자산이 분산되고, 두 호스트를 동시에 노출할 경우 중복 콘텐츠 방지를 위해 Canonical/noindex 정리가 필수적이다.

---

## 5. 최종 선택 아키텍처 및 Cloudflare 이식 구성 (`wrangler.jsonc` + `_headers`)

### 5.1 아키텍처 결정

- **Primary Origin (무인 자동 운영 정본):** `GitHub Actions` → `scripts/build-pages-artifact.mjs` → `scripts/probe-production.mjs` → `actions/upload-pages-artifact` + `actions/deploy-pages` → `https://nowwcastle-sudo.github.io/github-trending-daily/` (`$0`, 추가 시크릿 불필요)
- **Portable Edge Target (Cloudflare Workers Static Assets, `$0` 대기/미러 구성):**
  - `wrangler.jsonc`:
    - `"name": "github-trending-daily"`
    - `"compatibility_date": "2026-12-01"`
    - `"workers_dev": true`
    - `"assets": { "directory": "./dist-pages", "not_found_handling": "none", "html_handling": "auto-trailing-slash" }`
    - **안전 경계:** `"directory"`는 절대 `"."`로 두지 않고, `build-pages-artifact.mjs`가 공개 allowlist만 복사한 `./dist-pages`(Git 무시 대상)로 제한하여 `data/enrichment-cache.json`, `scripts/`, `tests/` 노출을 차단한다.
    - **유료 결제 차단:** `r2_buckets`, `d1_databases`, `kv_namespaces`, `durable_objects`, `routes`, `custom_domain` 등 유료·결제수단·도메인 의존 바인딩을 일체 포함하지 않는다.
  - `_headers`:
    - HTML(`/`, `/index.html`): `Cache-Control: public, max-age=0, must-revalidate` (스냅샷 갱신 즉시 반영)
    - 데이터·피드·AI 컨텍스트(`/data/*`, `/*.xml`, `/llms*.txt`): `Cache-Control: public, max-age=300, stale-while-revalidate=60`
    - 정적 코드·스타일·이미지(`/src/*`, `/styles.css`, `/og-image.png`): `Cache-Control: public, max-age=3600`
    - 전 경로 공통 보안 헤더: `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`
    - **주의:** `_headers`는 Cloudflare Workers Static Assets 제어 파일이므로 `STATIC_PUBLIC_PATHS`에 넣지 않고, Cloudflare 배포 스테이징(`./dist-pages/_headers`) 시에만 복사한다.

---

## 6. 향후 Cloudflare 무료 미러/이전 활성화 체크리스트 (선택 사항)

사용자가 원할 경우 `$0` 범위에서 아래 절차만으로 `*.workers.dev` 배포를 즉시 활성화할 수 있다:

1. **스테이징 빌드 및 로컬 검증 (결제·계정 불필요):**
   ```bash
   SOURCE_SHA="$(git rev-parse HEAD)"
   SNAPSHOT_ID="$(node --input-type=module -e 'import { readFileSync } from "node:fs"; process.stdout.write(JSON.parse(readFileSync("data/catalog.json", "utf8")).snapshotId);')"
   node scripts/build-pages-artifact.mjs --source . --out ./dist-pages --source-sha "$SOURCE_SHA" --snapshot-id "$SNAPSHOT_ID"
   node scripts/probe-production.mjs --artifact-dir ./dist-pages --source-sha "$SOURCE_SHA" --snapshot-id "$SNAPSHOT_ID"
   cp _headers ./dist-pages/_headers
   ```
2. **Cloudflare 계정 연동 (무료 플랜, 카드 미등록 가능):**
   - Cloudflare 대시보드에서 최소 권한 API Token(`Workers Scripts: Edit`, `Account Settings: Read`) 발급
   - GitHub Repository Secrets에 `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` 등록
   - GitHub Repository Variable `CLOUDFLARE_DEPLOY_ENABLED=enabled` 설정
3. **Firebase 로그인 및 SEO 정리 (미러/이전 시):**
   - `*.workers.dev`에서 로그인을 허용하려면 Firebase Console → Authentication → Settings → Authorized domains에 `<worker>.<subdomain>.workers.dev` 추가
   - 보조 미러로만 쓸 경우, 검색엔진 중복 색인을 막기 위해 미러 응답에 `X-Robots-Tag: noindex` 헤더를 추가하거나 GitHub Pages Canonical을 유지한다.
