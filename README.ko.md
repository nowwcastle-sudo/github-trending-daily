# GITHUB INSIGHT

[English](README.md) · [대시보드 열기](https://nowwcastle-sudo.github.io/github-trending-daily/)

GitHub Trending 저장소의 용도, 사용법, 활동과 스타 이력을 확인하는 정적 대시보드입니다. 저장소 README를 근거로 생성한 요약을 함께 보여줍니다. 조회에는 계정이 필요하지 않습니다. Google 로그인은 즐겨찾기를 동기화할 때 선택합니다.

## 저장소 탐색

일간·주간·월간·전체 보기를 선택합니다. 검색어와 프로그래밍 언어, 분야, 형태, 기술, 즐겨찾기, AI 제외, 신규 저장소 조건을 조합합니다. 같은 그룹 안은 OR, 서로 다른 그룹 사이는 AND로 적용합니다.

| 보기 | 포함 기준과 Trending 정렬 | 기간 지표 |
| --- | --- | --- |
| 일간·주간·월간 | 해당 기간의 유효한 멤버십이 있는 저장소. 그 기간의 순위 사용 | 선택 기간 증가량·HOT·스파크라인 |
| 전체 | 세 기간 목록의 합집합. 수집 원본 순서 유지 | 총 스타와 별도로 표시한 일간 증가량. 전체 기간 증가량·HOT·스파크라인은 없음 |

증가량이 없으면 없는 값으로 유지합니다. 출처가 실제로 0을 보고하면 0을 유지합니다. HOT은 선택 기간의 보고 증가량이 1,000 이상이라는 뜻입니다. 전체 보기는 GitHub가 발표한 별도 순위가 아닙니다. 기간 증가량, 총 스타, 최근 push, 최근 release로도 정렬할 수 있습니다. 열린 이슈 수에는 GitHub API가 함께 집계하는 PR이 포함됩니다.

## 요약과 상류 README

데스크톱에서는 카드에 포인터를 올리거나 초점을 둡니다. 모바일에서는 카드를 탭합니다. 헤더에서 영어·한국어·중국어 간체·스페인어·일본어 중 UI와 요약 언어를 선택합니다.

| 필드 | 내용 |
| --- | --- |
| `goal` | 저장소가 하는 일 |
| `usage` | 출처에 근거한 설치·사용 방법 |
| `pros` | 출처로 뒷받침한 장점 |
| `cons` | 제약. 추론에는 추론임을 표시 |
| `fit` | 맞는 사용자와 사용 상황 |

**상류 저장소 README 언어판만 표시합니다.** **View README**는 정본과 상류 저장소에 실제 존재하는 언어판만 엽니다. 경로, 기본 브랜치 head, blob SHA, 내용 SHA-256으로 출처를 연결합니다. README 전체 번역본을 생성하거나 저장하지 않습니다.

요약은 AI가 생성하고 자동 검사합니다. 사람이 검토한 추천을 뜻하지 않습니다. 설치 전에는 상류 문서와 보안 요구사항을 확인해야 합니다.

## 요약 게시 기준

저장소·README 수집과 출처 검증을 마친 뒤 생성합니다. 다섯 언어를 하나의 원자적 묶음으로 처리합니다. 필드는 서로 다른 역할을 지키며 설치·실행 방법은 `usage`에 둡니다. 영어 묶음은 100~280단어입니다. 다른 언어의 표현·문장 수·정보 순서는 영어와 같을 필요가 없습니다.

README에 실제 있는 핵심 명령을 1~2개만 인용합니다. 명령 등 원문 유지 대상은 언어별 대응 필드에서 출처와 일치해야 합니다. 일반적인 “README를 참고하라” 식의 요약은 허용하지 않습니다. 첫 생성 후 교정은 최대 세 번입니다.

현재 의미 품질 판정 모델은 영어를 검사합니다. 나머지 언어에는 스키마·문구·언어 간 불변값 검사도 적용합니다. 다섯 언어 전체를 의미 검토한다는 뜻은 아닙니다.

| 상태 | 의미 |
| --- | --- |
| `verified` | 이번 실행에서 생성하고 검사한 요약 |
| `retained` | 현재 재사용 조건을 통과한 기존 요약 |
| `held` | 수집 지표는 유지하고 요약 대신 지역화된 검증 안내 표시 |

보류 저장소는 이후 갱신에서 다시 검토합니다. 분류 실패도 해당 요약을 보류합니다. 저장소 하나가 보류됐다는 이유만으로 전체 갱신을 실패시키지는 않습니다. **전체의 50%를 초과해 보류되거나 검증·재사용 가능한 요약이 하나도 없으면 후보 전체를 거절합니다.** 수집·출처·산출물 검사 실패도 게시를 중단할 수 있습니다.

## 스타와 이력

| 지표 | 출처와 의미 |
| --- | --- |
| 총 스타 | GitHub 저장소 API 직접 관측 |
| 일간·주간·월간 증가량 | GitHub Trending의 기간 집계 |
| 그래프 실선 | 이 사이트가 기록한 직접 관측 |
| 빈 마커가 있는 점선 | 직접 관측이 없는 구간을 Trending 증가량으로 역산한 근사 앵커 |

게시 중인 저장소는 6시간 주기 전체 갱신(`UTC 03:07·09:07·15:07·21:07`)마다 수집한 GitHub 저장소 사실에서 추가 API 호출 없이 바로 기록합니다. 실제 실행은 지연되거나 다른 실행 때문에 대기할 수 있습니다. 성공한 관측 두 점의 간격이 36시간 이내이면 실선을 그릴 수 있습니다. 더 긴 공백은 연결하지 않습니다. 하루치 곡선이 쌓이는 고정 시간을 보장하지 않습니다.

GH Archive·OSS Insight의 이벤트 기반 과거 추정치는 상류의 심각한 품질 저하 공지에 따라 2026-09-02에 중단했습니다.

멤버십 이력은 기준선에 이미 있던 저장소, 기준선 이후 처음 등장한 저장소, 목록에서 빠졌다가 재진입한 저장소를 구분합니다. “지난 방문 이후 새로 올라온 저장소”는 이 브라우저의 이전 방문과 비교하는 별도 신호입니다.

## 패널·워크벤치 조작·즐겨찾기·내보내기

| 제어 / 그룹 | 기능 |
| --- | --- |
| 분할선 조절 | 목록과 인스펙터 사이의 세로 분할선을 드래그하거나 `ArrowLeft`/`ArrowRight`로 너비 조절(`30%–68%`, 더블클릭 초기화) |
| Sync (`Login` / `a`) | Google 로그인, 즐겨찾기 동기화 |
| 필터·프리셋 (`Explore` / `e`) | 검색어 지우기 버튼, 저장한 필터 프리셋, 분야·형태 필터, 간단히 보기 전환 |
| 숨김·이탈 (`History` / `h`) | 숨긴 저장소 복구, 최근 이탈 목록 |
| 내보내기 (`Export` / `x`) | 현재 보기 CSV·JSON, 공유 탐색 URL |

데스크톱은 Blueprint Workbench 분할 레이아웃에서 `Goal`, `Fit`, `Cons & Risks`, `Install CLI` 렌즈와 최대 3개 고정 저장소 비교 매트릭스를 제공합니다. 모바일은 단일 열 목록과 하단 시트 인스펙터를 제공합니다. 라이트·다크 테마, 간단히 보기, 동작 줄이기, 투명도 줄이기도 지원합니다.

로그아웃 상태에서도 즐겨찾기를 로컬에 저장합니다. **관심 없음**은 이 브라우저에서 숨기며 되돌리기·복구를 지원합니다. 숨겨도 즐겨찾기는 삭제하지 않습니다. 저장한 필터 프리셋은 브라우저에서 이름으로 다시 적용합니다. 최대 20개를 저장합니다.

| 단축키 | 동작 |
| --- | --- |
| `/`, `?`, `Escape` | 검색, 단축키 도움말, 닫기 |
| `j` / `↓`, `k` / `↑` | 다음 / 이전 저장소 선택 |
| `p`, `f`, `r`, `c` | 비교 고정, 즐겨찾기, README 탭, 저장소 슬러그 복사 |
| `a`, `e`, `h`, `x` | 로그인, 탐색, 이력, 내보내기 (레거시 단축키 별칭) |
| `Delete` | 현재 선택한 저장소 숨기기 |

`?` 키로 단축키 도움말을 열어 한 글자 단축키를 끌 수 있습니다. 공개 탐색 URL에는 개인 즐겨찾기·숨김 목록을 넣지 않습니다. CSV·JSON은 현재 보기의 공개 필드만 담습니다. CSV에는 UTF-8 BOM을 넣고 특수문자를 인용 처리합니다. 수식으로 실행될 수 있는 값 앞에는 작은따옴표를 붙입니다.

Atom으로 [현재 저장소](https://nowwcastle-sudo.github.io/github-trending-daily/feed.xml)와 [신규·재진입 저장소](https://nowwcastle-sudo.github.io/github-trending-daily/changes.xml)를 구독할 수 있습니다. 검색엔진과 생성형 AI 답변 엔진을 위해 [robots.txt](robots.txt), [sitemap.xml](sitemap.xml), [llms.txt](llms.txt), [llms-full.txt](llms-full.txt), [og-image.png](og-image.png) 및 `WebSite` + `Dataset` + `SoftwareSourceCode` JSON-LD를 함께 제공합니다.

## 전체 갱신·OpenAI 요약·배포 구성

전체 갱신 예약 시각은 **한국 00:07·06:07·12:07·18:07**입니다. 각각 **UTC 15:07·21:07·03:07·09:07**입니다. GitHub Actions 예약은 `ubuntu-latest` 환경에서 완전 무인으로 실행됩니다.

파이프라인은 저장소·README 사실 동결, AI 신호 경계가 보강된 TypeSafe Jev 분류, **OpenAI API**(`OPENAI_API_KEY`, 기본 `gpt-4.1-mini`, 인증/과금 서킷 브레이커 포함) 기반 5개 언어 요약 생성·재사용, 스냅샷 기록, 고아 README·캐시 정리, 피드·SEO/GEO 자산 생성(`scripts/generate-seo-assets.mjs`), 산출물 빌드(`scripts/build-pages-artifact.mjs`) 및 검증(`scripts/probe-production.mjs`)을 수행한 뒤 커밋·배포합니다. 실행 실패 시 중복 없는 `[Ops] Daily refresh failed` 이슈를 생성·갱신하고 다음 성공 시 자동으로 닫습니다.

**무료 티어($0) 호스팅 구조:** 주력 운영은 **GitHub Actions + GitHub Pages**(`https://nowwcastle-sudo.github.io/github-trending-daily/`)를 유지해 Firebase Auth 도메인 인가·검색 색인·Atom 구독자 연속성을 추가 비용 없이 보존합니다. 아울러 `./dist-pages`를 배포하는 **$0 Cloudflare Workers Static Assets** 이식 구성(`wrangler.jsonc`, `_headers`, 선택적 `deploy-cloudflare` 잡)과 [GitHub Pages vs Cloudflare 비교 문서](docs/deployment-comparison.md)를 제공합니다.

게시 전 후보가 실패하면 기존 페이지를 교체하지 않습니다. 롤링 별점 관측은 각 6시간 전체 갱신 파이프라인 안에서 원자적으로 기록·파생한 뒤 배포와 함께 반영합니다.

## 로컬 실행과 검증

CI와 같은 Node.js 24 단일 런타임을 사용합니다(런타임 의존성 없음). PowerShell에서 저장소 루트로 이동한 뒤 실행합니다.

```powershell
npm test
```

`npm test`는 전체 Node 테스트 스위트를 실행합니다. 운영체제 전용 테스트와 Firestore 에뮬레이터가 필요한 테스트가 있으므로 건수와 생략 사유를 함께 확인합니다.

Firestore 규칙 검사는 `devDependencies`(`npm ci`)와 Firebase Emulator Suite가 지원하는 Java 런타임을 설치한 뒤 실행합니다.

```powershell
npm run test:rules
```

`npm run test:all`은 두 검증을 함께 실행합니다. 정적 UI는 저장소 루트에서 포트 8000의 정적 HTTP 서버(예: `npx serve -l 8000`)로 엽니다.

[localhost:8000](http://localhost:8000/)을 엽니다. Google 인증에는 프로젝트 Firebase 설정과 허용된 호스트가 필요합니다. 로컬 파일 제공만으로 계정 동기화를 검증할 수는 없습니다.

수집·요약 생성 자격 증명은 GitHub Actions와 러너 사용자 저장소에서 관리합니다. 프런트엔드 파일에 넣지 않습니다. 브라우저는 공개 데이터·README 출처를 읽으며 선택적 계정 기능은 Firebase·Google에 접속합니다.

## 파일 구조

| 경로 | 역할 |
| --- | --- |
| `index.html`, `styles.css`, `src/` | Blueprint Workbench UI, 분할선 조절, 필터, 요약, README 뷰어, 즐겨찾기, 이력, 내보내기 |
| `scripts/` | 수집, OpenAI 요약 생성, 기록, 파생, SEO/GEO 생성, 산출물 검증, 운영 검사 |
| `robots.txt`, `sitemap.xml`, `llms*.txt`, `og-image.png` | 검색 크롤러·AI 답변 엔진(GEO)용 색인 파일 및 Open Graph 프리뷰 이미지 |
| `wrangler.jsonc`, `_headers`, `docs/deployment-comparison.md` | $0 Cloudflare Workers Static Assets 이식 설정, 캐시·보안 헤더 및 R5 비교 문서 |
| `data/latest.json`, `data/catalog.json` | 현재 스냅샷 식별자·시각·공개 저장소 카탈로그 |
| `data/` | 상한 관리되는 요약 캐시, 출처, 멤버십, 관측 원장, 고아 정리된 README 캐시 |
| `.github/workflows/` | 테스트, CodeQL, 6시간 무인 갱신, 선택적 Cloudflare 배포, 운영 이슈 자동 관리 |

아래 이미지는 UI 예시입니다. 현재 운영 스냅샷의 완료 근거는 아닙니다.

![데스크톱 UI 예시](docs/screenshots/desktop-1440.png)

<img src="docs/screenshots/mobile-sidebar-390.png" width="390" alt="모바일 사이드바 예시">

## 🗺️ 예정된 기능

열린 이슈에 제안과 알려진 한계를 기록합니다. 요청이 등록됐다는 사실은 구현 약속을 뜻하지 않습니다.

## 📝 기능 요청

[구조화된 기능 요청 양식](https://github.com/nowwcastle-sudo/github-trending-daily/issues/new/choose)을 사용합니다. 기존 이슈에는 알려진 한계도 기록합니다. 이 README가 모든 열린 이슈의 해결을 뜻하지는 않습니다.

## 라이선스

코드·워크플로·생성 페이지는 [MIT 비상업 라이선스(`MIT-NC`)](LICENSE)를 따릅니다(상업적 이용·유료 호스팅·유상 재배포는 사전 서면 허가 필요). 상류 저장소와 GitHub의 권리는 각 권리자에게 있습니다.
