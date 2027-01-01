# GITHUB INSIGHT

[한국어](README.ko.md) · [Open the dashboard](https://nowwcastle-sudo.github.io/github-trending-daily/) · [English](README.en.md)

A static dashboard for exploring GitHub Trending through README-based summaries, repository activity, and star history. Browsing needs no account. Optional Google sign-in synchronizes favorites.

## Explore repositories

Choose daily, weekly, monthly, or combined Trending. Search and combine programming language, field, form, technology, favorites, AI exclusion, and new-repository filters. Choices within a group use OR; different groups use AND.

| View | Membership and Trending order | Period metrics |
| --- | --- | --- |
| Daily, weekly, monthly | Valid membership in the selected period; sorted by its rank | Selected-period gain, HOT, sparkline |
| Combined | Union of the three lists; original source order | Total stars and separately labeled daily gain; no combined-period gain, HOT, or sparkline |

A missing gain remains missing; a reported zero remains zero. HOT means a reported gain of at least 1,000 in the selected period. Combined is not a separate GitHub ranking. Other sorting options cover period gain, total stars, latest push, and latest release. GitHub's open-issue count includes pull requests.

## Summaries and upstream README

Hover or focus a desktop card, or tap a mobile card, to open its summary. The header selects the UI and summary language: English, Korean, Simplified Chinese, Spanish, or Japanese.

| Field | Content |
| --- | --- |
| `goal` | What the repository does |
| `usage` | Source-backed installation and usage |
| `pros` | Source-backed strengths |
| `cons` | Limits, with inference qualified |
| `fit` | Suitable users and use cases |

**README variants from upstream only.** **View README** displays the canonical source and only language variants that actually exist upstream. README path, default-branch head, blob SHA, and content SHA-256 bind the source. The project does not generate or store full README translations.

Summaries are AI-generated and automatically checked, not human-reviewed recommendations. Verify upstream instructions and security requirements before installing a featured project.

## Summary admission

Repository and README collection precede generation. All five languages form one atomic bundle. Fields keep distinct roles; installation and execution commands belong in `usage`. English allows 100–280 words. Other locales need not match English phrasing, sentence count, or information order.

Only one or two central commands appearing in the README may be quoted. Commands and other immutable tokens must remain source-backed and in the corresponding field across locales. Generic “see the README” deferrals are invalid. Up to three corrections follow the initial attempt.

The semantic quality judge currently checks English. Other locales receive schema, phrase, and cross-locale invariant checks; that does not amount to semantic review of all five languages.

| Status | Meaning |
| --- | --- |
| `verified` | Generated and accepted in the current run |
| `retained` | An existing bundle passed current reuse checks |
| `held` | Collected metrics remain; a localized verification notice replaces the summary |

Held repositories are reconsidered on later refreshes. Classification failure also holds a repository's summary. One held repository does not alone fail the refresh. **More than 50% held, or no verified/retained summary, rejects the complete candidate.** Collection, provenance, and artifact failures can also stop publication.

## Stars and history

| Metric | Source and interpretation |
| --- | --- |
| Total stars | Direct GitHub repository API observations |
| Daily, weekly, monthly gain | GitHub Trending's reported period counts |
| Solid history line | This site's recorded observations |
| Dashed line with hollow markers | Approximate anchors back-calculated from Trending gains where observations are missing |

Published repositories are recorded during each 6-hour refresh (`03:07`, `09:07`, `15:07`, `21:07` UTC) directly from the collected GitHub repository facts without an extra observation pass. Runs can be delayed or blocked by another run. Two successful observations no more than 36 hours apart can form a solid line; longer gaps stay disconnected. A fixed time until a full-day curve is not guaranteed.

GH Archive / OSS Insight event-derived historical estimates were discontinued on 2026-09-02 after the upstream source disclosed severe degradation.

Membership history distinguishes baseline presence, first appearance after baseline, and re-entry after absence. The “new since your last visit” signal compares with this browser's previous visit and is separate from shared membership history.

## Navigation, workbench controls, favorites, and export

| Control / Group | Capabilities |
| --- | --- |
| Resizable split-pane | Drag the vertical divider (or use `ArrowLeft`/`ArrowRight`) between list and inspector (`30%–68%`, double-click to reset) |
| Sync (`Login` / `a`) | Google sign-in and favorites synchronization |
| Filters & Presets (`Explore` / `e`) | Search clear button, saved filter presets, field/form facets, compact list mode toggle |
| Hidden & Exits (`History` / `h`) | Hidden-repository recovery and recent exits ledger |
| Export (`Export` / `x`) | Current-view CSV/JSON and shareable discovery URL |

Desktop renders the Blueprint Workbench split-pane with `Goal`, `Fit`, `Cons & Risks`, and `Install CLI` lenses plus side-by-side comparison of up to 3 pinned repositories. Mobile presents a single-column list with a slide-up inspector sheet. Light/dark themes, compact list mode, reduced motion, and reduced transparency are supported.

Favorites work locally when signed out. **Hide** (**Not interested**) hides a repository in this browser, supports undo/recovery, and does not remove its favorite. Up to 20 named, saved filter presets are stored locally.

| Shortcut | Action |
| --- | --- |
| `/`, `?`, `Escape` | Search, shortcut help, close |
| `j` / `↓`, `k` / `↑` | Next / previous repository |
| `p`, `f`, `r`, `c` | Pin for compare, favorite, README tab, copy repository slug |
| `a`, `e`, `h`, `x` | Legacy panel aliases (Login, Explore, History, Export) |
| `Delete` | Hide the currently selected repository |

`?` opens a keyboard-shortcut dialog that can disable single-letter shortcuts. Public discovery URLs omit private favorites and hidden lists. CSV/JSON exports contain the current view's public fields. CSV includes a UTF-8 BOM, quotes special characters, and prefixes formula-like values with an apostrophe.

Atom feeds cover [current repositories](https://nowwcastle-sudo.github.io/github-trending-daily/feed.xml) and [new/re-entered repositories](https://nowwcastle-sudo.github.io/github-trending-daily/changes.xml). For search engines and AI answer engines, the build also publishes [robots.txt](robots.txt), [sitemap.xml](sitemap.xml), [llms.txt](llms.txt), [llms-full.txt](llms-full.txt), [og-image.png](og-image.png), and `WebSite` + `Dataset` + `SoftwareSourceCode` JSON-LD.

## Full refresh, OpenAI enrichment, and deployment

Full refresh slots are **00:07, 06:07, 12:07, 18:07 Asia/Seoul**, corresponding respectively to **15:07, 21:07, 03:07, 09:07 UTC**. GitHub Actions scheduling is best effort and runs fully unattended on `ubuntu-latest`.

The pipeline freezes repository/README facts, classifies field/form tags via TypeSafe Jev with deterministic AI-signal boundaries, generates or reuses five-locale summaries via the **OpenAI API** (`OPENAI_API_KEY`, default `gpt-4.1-mini`, with systemic billing/auth circuit breaking), records rolling star observations, prunes orphan READMEs and stale cache entries, generates Atom feeds and SEO/GEO assets (`scripts/generate-seo-assets.mjs`), builds a bound artifact (`scripts/build-pages-artifact.mjs`), probes it (`scripts/probe-production.mjs`), commits, and deploys. On failure, the workflow opens or updates a single deduplicated `[Ops] Daily refresh failed` issue and closes it automatically on the next successful run.

**Hosting architecture ($0 free tier):** Primary production remains **GitHub Actions + GitHub Pages** (`https://nowwcastle-sudo.github.io/github-trending-daily/`), preserving Firebase Auth domain authorization, search equity, and Atom subscribers at zero cost. A portable **$0 Cloudflare Workers Static Assets** target (`wrangler.jsonc` serving `./dist-pages` with `_headers` cache/security rules and optional gated `deploy-cloudflare` workflow job) is included alongside the [GitHub Pages vs Cloudflare comparison](docs/deployment-comparison.md).

A rejected pre-publication candidate does not replace the live page. Rolling star observations are recorded and derived atomically inside each 6-hour refresh run before deployment.

## Local development and verification

Use Node.js 24, matching CI (zero runtime dependencies). Run from the repository root:

```powershell
npm test
```

`npm test` runs the full Node test suite. Some tests are platform-specific or require Firestore Emulator Suite; read skip reasons before comparing totals.

For Firestore rules, install `devDependencies` (`npm ci`) and a Java runtime supported by Firebase Emulator Suite:

```powershell
npm run test:rules
```

`npm run test:all` combines both checks. To serve the static UI, run any static HTTP server from the repository root on port 8000 (for example `npx serve -l 8000`):

Open [localhost:8000](http://localhost:8000/). Optional Google authentication needs the project's Firebase configuration and an authorized host. Local file serving alone does not verify account synchronization.

Build-time credentials stay in GitHub Actions and the runner user's existing storage. Never put them in frontend files. The browser reads public data/README sources; optional account features contact Firebase/Google.

## Project layout

| Path | Responsibility |
| --- | --- |
| `index.html`, `styles.css`, `src/` | Blueprint Workbench UI, resizable split-pane, filters, summaries, README viewer, favorites, history, export |
| `scripts/` | Collection, OpenAI enrichment, recording, derivation, SEO/GEO generation, validation, production probes |
| `robots.txt`, `sitemap.xml`, `llms*.txt`, `og-image.png` | Search crawler & AI answer engine (GEO) discovery artifacts and Open Graph preview card |
| `wrangler.jsonc`, `_headers`, `docs/deployment-comparison.md` | $0 Cloudflare Workers Static Assets portable configuration, cache/security headers, and R5 comparison |
| `data/latest.json`, `data/catalog.json` | Current snapshot identity, timestamp, and public repository catalog |
| `data/` | Bounded summary cache, provenance, membership ledger, observation ledgers, pruned README caches |
| `.github/workflows/` | Tests, CodeQL, 6-hour unattended refresh, optional Cloudflare deploy, ops issue self-healing |

These screenshots illustrate the UI; they do not prove the current production snapshot.

![Desktop interface](docs/screenshots/desktop-1440.png)

<img src="docs/screenshots/mobile-sidebar-390.png" width="390" alt="Mobile sidebar example">

## 🗺️ Planned features

Open issues track proposals and known limitations. A listed request does not promise implementation.

## 📝 Requesting a feature

Use the [structured feature request](https://github.com/nowwcastle-sudo/github-trending-daily/issues/new/choose). Existing issues record known limitations; this README does not imply every open issue is resolved.

## License

Project code, workflows, and generated pages use the [MIT Non-Commercial License (`MIT-NC`)](LICENSE). Commercial use, paid hosting, or commercial redistribution requires prior written permission. Upstream repositories and GitHub retain their respective rights.
