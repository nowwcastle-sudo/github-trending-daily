import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

const workflowPath = ".github/workflows/daily-refresh.yml";

async function workflowText() {
  return (await readFile(workflowPath, "utf8")).replace(/\r\n/g, "\n");
}

function assertInOrder(value, fragments) {
  let cursor = 0;
  for (const fragment of fragments) {
    const next = value.indexOf(fragment, cursor);
    assert.ok(next >= 0, `missing or out-of-order fragment: ${fragment}`);
    cursor = next + fragment.length;
  }
}

function assertClockAnchorsFirstExecutableStep(workflow) {
  const prepareJob = workflow.indexOf("  prepare:");
  const prepareSteps = workflow.indexOf("    steps:\n", prepareJob);
  const clockStep = workflow.indexOf("- name: Anchor immutable refresh clock and gates", prepareSteps);
  const checkoutStep = workflow.indexOf("- uses: actions/checkout@", prepareSteps);
  assert.ok(prepareJob > 0 && prepareSteps > prepareJob && clockStep > prepareSteps && clockStep < checkoutStep);
  assert.doesNotMatch(workflow.slice(prepareSteps, clockStep), /^\s+(?:run:|uses:)/m);
}

test("schedule is held before checkout and the approved manual bootstrap keeps its fail-closed guard", async () => {
  const workflow = await workflowText();
  assert.match(workflow, /^on:\n  schedule:\n    - cron: "7 3,9,15,21 \* \* \*"\n  workflow_dispatch:\n    inputs:\n      bootstrap-source-sha:\n        description: [^\n]+\n        required: false\n        type: string$/m);
  assert.match(workflow, /if: \$\{\{ \(github\.event_name == 'schedule' && vars\.GH_TRENDING_REFRESH_SCHEDULE == 'enabled'\) \|\| github\.event_name == 'workflow_dispatch' \}\}/);
  assert.match(workflow, /MANUAL_BOOTSTRAP_GATE: bootstrap_v0_approved/);
  assert.match(workflow, /GITHUB_EVENT_NAME.*workflow_dispatch[\s\S]*MANUAL_BOOTSTRAP_GATE.*bootstrap_v0_pending_approval[\s\S]*exit 1/);
  assert.match(workflow, /REQUESTED_BOOTSTRAP_SOURCE_SHA: \$\{\{ inputs\['bootstrap-source-sha'\] \|\| '' \}\}/);
  assert.match(workflow, /REQUESTED_BOOTSTRAP_SOURCE_SHA[\s\S]*\^\[a-f0-9\]\{40\}\$/);
  assert.match(workflow, /PRODUCTION_MANIFEST_STATUS.*verified_404[\s\S]*REQUESTED_BOOTSTRAP_SOURCE_SHA.*HYDRATION_SOURCE_SHA/);
  assert.match(workflow, /PRODUCTION_MANIFEST_STATUS.*verified_v0[\s\S]*-z "\$REQUESTED_BOOTSTRAP_SOURCE_SHA"/);
  assert.match(workflow, /PRODUCTION_VERSION.*1[\s\S]*-z "\$REQUESTED_BOOTSTRAP_SOURCE_SHA"/);
  assertClockAnchorsFirstExecutableStep(workflow);
  const mutation = workflow.replace(
    "      - name: Anchor immutable refresh clock and gates",
    "      - name: Premature checkout\n        uses: actions/checkout@0000000000000000000000000000000000000000\n      - name: Anchor immutable refresh clock and gates",
  );
  assert.throws(() => assertClockAnchorsFirstExecutableStep(mutation));
});

test("one immutable 120-minute clock governs events enrichment and teardown", async () => {
  const workflow = await workflowText();
  assert.match(workflow, /timeout-minutes: 120/);
  assert.match(workflow, /REFRESH_ORIGIN_EPOCH_MS=/);
  assert.match(workflow, /REFRESH_HARD_DEADLINE_EPOCH_MS=.*6900000/);
  assert.match(workflow, /REFRESH_EVENT_DEADLINE_EPOCH_MS=.*900000/);
  assert.match(workflow, /REFRESH_TEARDOWN_CUSHION_MS=300000/);
  assert.match(workflow, /REFRESH_ENRICHMENT_DEADLINE_EPOCH_MS/);
  assert.doesNotMatch(workflow, /ENRICHMENT_DEADLINE_EPOCH_MS=.*4200000|timeout-minutes: 90/);
  assert.equal((workflow.match(/^\s*REFRESH_ORIGIN_EPOCH_MS="/gm) ?? []).length, 1);
});

test("frozen facts events and enrichment precede core recording and publication", async () => {
  const workflow = await workflowText();
  assertInOrder(workflow, [
    "Collect frozen repository facts",
    "Collect complete repository events",
    "Generate bound enrichment",
    "Record core repository snapshot",
    "Derive and render public artifacts",
    "Finalize repository derivatives",
    "Validate whole candidate",
    "Build and probe validated candidate",
    "Promote and scan staged candidate",
    "Publish generated child commit",
    "Build and locally probe committed Pages artifact",
  ]);
  assert.match(workflow, /update-trending\.mjs --facts-out/);
  assert.match(workflow, /FROZEN_SOURCE_SET_SHA256=\$\{value\.sourceSetSha256\}[\s\S]*FROZEN_RUN_CONTEXT_SHA256=\$\{value\.runContextSha256\}/);
  assert.match(workflow, /derive_repository_artifacts\.py export-parent-inputs[\s\S]*--production-source-sha "\$HYDRATION_SOURCE_SHA"/);
  assertInOrder(workflow, [
    "derive_repository_artifacts.py export-parent-inputs",
    "derive_repository_artifacts.py verify-parent-inputs",
    "Collect frozen repository facts",
  ]);
  assert.match(workflow, /collect-repository-events\.mjs --facts[\s\S]*--prior-heads[\s\S]*--parent-evidence[\s\S]*--parent-database/);
  assert.match(workflow, /generate-summary-bundles\.mjs --facts[\s\S]*--events[\s\S]*--enrichment-index-out[\s\S]*--source-root \$candidate[\s\S]*--output-root \$candidate[\s\S]*--prior-heads[\s\S]*--parent-evidence[\s\S]*--parent-database/);
  assert.match(workflow, /validate-enrichment-coverage\.mjs --root "\$CANDIDATE" --facts "\$\{RUNNER_TEMP\}\/repository-facts\.json" --json-counts/);
  assert.match(workflow, /ENRICHMENT_BUDGET_MODE=normal[\s\S]*VERIFIED_RECOVERY_VERSION=1[\s\S]*VERIFIED_BOOTSTRAP_SOURCE_SHA=\$HYDRATION_SOURCE_SHA/);
  assert.match(workflow, /PRODUCTION_MANIFEST_STATUS=\$\{value\.manifestStatus\}[\s\S]*PRODUCTION_MANIFEST_SHA256=\$\{value\.manifestSha256 \?\? ""\}/);
  assert.match(workflow, /update-trending\.mjs --render-facts[\s\S]*--snapshot-out/);
  assert.match(workflow, /record_repository_observations\.py[\s\S]*--parent-database[\s\S]*--candidate-database[\s\S]*--snapshot[\s\S]*--events[\s\S]*--enrichment-index[\s\S]*--readme-state/);
  assert.doesNotMatch(workflow, /record_star_observations\.py|record_trending_membership\.py/);
});

test("one create-new parent database capture is resolved through the store and reused across every frozen boundary", async () => {
  const workflow = await workflowText();
  assert.match(workflow, /set -o noclobber[\s\S]*observation-db-store\.mjs resolve --source-sha "\$HYDRATION_SOURCE_SHA" --expect-snapshot-id "\$PARENT_SNAPSHOT_ID" --out "\$PARENT_DATABASE"/);
  assert.doesNotMatch(workflow, /git (?:show|cat-file) (?:blob )?"?\$HYDRATION_SOURCE_SHA:data\/repository-observations\.sqlite/);
  assert.doesNotMatch(workflow, /rm -f "\$PARENT_DATABASE"/);
  assert.equal((workflow.match(/PARENT_DATABASE="\$PARENT_CAPTURE_DIR\/repository-observations\.sqlite"/g) ?? []).length, 1);
  assert.match(workflow, /pointer\.database\.sha256/);
  assert.match(workflow, /collect-repository-events\.mjs[^\n]*--parent-database "\$PARENT_DATABASE"/);
  assert.match(workflow, /generate-summary-bundles\.mjs[^\n]*--parent-database \$parentDatabase/);
  assert.match(workflow, /frozen-parent-input\/repository-observations\.sqlite/);
  assert.match(workflow, /record_repository_observations\.py[^\n]*--parent-database "\$PARENT_DATABASE"/);
});

test("production state checks and the recovery build resolve the database through the pointer", async () => {
  const workflow = await workflowText();
  assert.equal((workflow.match(/observation-db-store\.mjs resolve --source-sha "\$HYDRATION_SOURCE_SHA" --check/g) ?? []).length, 2);
  // The v1 branch's check is annotated like the star-ticks one: the bare command already stops the
  // job under set -e, but only the ::error:: names the fault in the run summary.
  assert.match(workflow, /node scripts\/observation-db-store\.mjs resolve --source-sha "\$HYDRATION_SOURCE_SHA" --check \|\| \{ echo "::error::verified production source does not carry a pointer-backed observation database"; exit 1; \}/);
  // The v0 bootstrap gate branches on the exit status, never on plain success/failure: exit 0 means
  // a v0 production is carrying the canonical database, exit 3 is the only status that clears a
  // bootstrap, and every other status is a real fault that stops the refresh.
  assert.doesNotMatch(workflow, /if node scripts\/observation-db-store\.mjs resolve[^\n]*--check; then/);
  assert.match(workflow, /set \+e\n\s+node scripts\/observation-db-store\.mjs resolve --source-sha "\$HYDRATION_SOURCE_SHA" --check\n\s+CHECK_STATUS=\$\?\n\s+set -e\n\s+case "\$CHECK_STATUS" in/);
  assert.match(workflow, /case "\$CHECK_STATUS" in\n\s+0\)\n\s+echo "::error::v0 production cannot carry the canonical repository database"\n\s+exit 1\n\s+;;\n\s+3\) ;;\n\s+\*\)\n\s+echo "::error::observation database check failed \(exit \$CHECK_STATUS\)"\n\s+exit 1\n\s+;;\n\s+esac/);
  const buildStart = workflow.indexOf("- name: Build verified recovery artifact");
  const buildEnd = workflow.indexOf("- name: Prepare isolated refresh candidate", buildStart);
  assertInOrder(workflow.slice(buildStart, buildEnd), [
    'git archive --format=tar "$HYDRATION_SOURCE_SHA"',
    'rm -f "$RECOVERY_SOURCE/data/repository-observations.sqlite"',
    'observation-db-store.mjs resolve --source-sha "$HYDRATION_SOURCE_SHA" --expect-snapshot-id "$PARENT_SNAPSHOT_ID" --out "$RECOVERY_SOURCE/data/repository-observations.sqlite"',
    "derive_repository_artifacts.py export-contract",
    'node "$RECOVERY_SOURCE/scripts/build-pages-artifact.mjs" --source "$RECOVERY_SOURCE" --out "${RUNNER_TEMP}/recovery-artifact" --source-sha "$HYDRATION_SOURCE_SHA" --snapshot-id "$PARENT_SNAPSHOT_ID" --artifact-contract "$RECOVERY_CONTRACT"',
  ]);
  // The version-1 recovery build never runs this checkout's builder against the production tree:
  // the two disagree on the shipped-file list after any release that adds or removes a file.
  assert.doesNotMatch(workflow.slice(buildStart, buildEnd), /node scripts\/build-pages-artifact\.mjs --source "\$RECOVERY_SOURCE"[^\n]*--artifact-contract/);
});

test("failed enrichment uploads bounded defect diagnostics without a partial candidate", async () => {
  const workflow = await workflowText();
  assert.match(workflow, /generate-summary-bundles\.mjs[^\n]*--failure-diagnostics-out \(Join-Path \$root "enrichment-failure\.json"\)/);
  assertInOrder(workflow, [
    "Generate bound enrichment",
    "Upload bounded enrichment failure diagnostics",
    "Upload bounded enrichment output",
  ]);
  assert.match(workflow, /- name: Upload bounded enrichment failure diagnostics\n\s+if: always\(\)\n\s+uses: actions\/upload-artifact@[0-9a-f]{40}[\s\S]*name: refresh-enrichment-failure-\$\{\{ github\.run_id \}\}[\s\S]*path: \$\{\{ runner\.temp \}\}\/refresh-input\/enrichment-failure\.json[\s\S]*if-no-files-found: ignore/);
  const failureUpload = workflow.slice(
    workflow.indexOf("Upload bounded enrichment failure diagnostics"),
    workflow.indexOf("Upload bounded enrichment output"),
  );
  assert.doesNotMatch(failureUpload, /refresh-enriched|repo-summaries|translation-sources|enrichment-index/);
});

test("approved v0 bootstrap seeds only the frozen candidate before Claude enrichment", async () => {
  const workflow = await workflowText();
  const enrichStart = workflow.indexOf("  enrich:");
  const publishStart = workflow.indexOf("  publish:");
  const enrich = workflow.slice(enrichStart, publishStart);
  assertInOrder(enrich, [
    "Download frozen enrichment input",
    "Seed approved v0 summary cache",
    "Generate bound enrichment",
  ]);
  assert.match(enrich, /- name: Seed approved v0 summary cache\n\s+if: \$\{\{ needs\.prepare\.outputs\.recovery_version == '0' \}\}/);
  assert.match(enrich, /\$seed = Join-Path \$env:GITHUB_WORKSPACE "data\/bootstrap-summary-seed\.json"/);
  assert.match(enrich, /\$target = Join-Path \$env:RUNNER_TEMP "refresh-input\/candidate\/data\/repo-summaries\.json"/);
  assert.match(enrich, /Copy-Item -LiteralPath \$seed -Destination \$target/);
  assert.doesNotMatch(workflow.slice(publishStart), /bootstrap-summary-seed\.json/);
  await access("data/bootstrap-summary-seed.json");
});

test("parent capture directory is sealed before verification and every possible first fetch", async () => {
  const workflow = await workflowText();
  const freezeStart = workflow.indexOf("- name: Freeze one run context and parent evidence");
  const factsStart = workflow.indexOf("- name: Collect frozen repository facts");
  const freeze = workflow.slice(freezeStart, factsStart);
  assert.match(freeze, /PARENT_CAPTURE_DIR="\$\{RUNNER_TEMP\}\/frozen-parent-input"/);
  assert.match(freeze, /mkdir "\$PARENT_CAPTURE_DIR"/);
  assert.match(freeze, /PARENT_DATABASE="\$PARENT_CAPTURE_DIR\/repository-observations\.sqlite"/);
  assert.match(freeze, /chmod 0444 "\$PARENT_DATABASE"/);
  const seal = freeze.indexOf('chmod 0555 "$PARENT_CAPTURE_DIR"');
  const exportInputs = freeze.indexOf("derive_repository_artifacts.py export-parent-inputs");
  const verifyInputs = freeze.indexOf("derive_repository_artifacts.py verify-parent-inputs");
  assert.ok(seal > -1 && seal < exportInputs && seal < verifyInputs,
    "an existing or absent parent path must be sealed before it is measured");
  assert.doesNotMatch(workflow.slice(freezeStart), /chmod [^\n]*[+w7][^\n]*\$PARENT_CAPTURE_DIR/);
});

test("promotion scans the candidate database, publishes the asset after every local check, and never stages the database", async () => {
  const workflow = await workflowText();
  const finalization = workflow.indexOf("Finalize repository derivatives");
  const validation = workflow.indexOf("Validate whole candidate");
  const promotionStart = workflow.indexOf("Promote and scan staged candidate");
  assert.ok(finalization >= 0 && finalization < validation && validation < promotionStart);
  const promotion = workflow.slice(promotionStart, workflow.indexOf("Publish generated child commit"));
  assertInOrder(promotion, [
    'scan_repository_observations.py --database "$CANDIDATE/data/repository-observations.sqlite" --expect-snapshot "$SNAPSHOT_ID" > "${RUNNER_TEMP}/scan-receipt.json"',
    'cp "$CANDIDATE/index.html" index.html',
    "git fetch origin main",
    "origin/main advanced during refresh",
    'observation-db-store.mjs publish --database "$CANDIDATE/data/repository-observations.sqlite" --snapshot-id "$SNAPSHOT_ID" --target-sha "$ORIGINAL_SHA" --latest "$CANDIDATE/data/latest.json" --scan-receipt "${RUNNER_TEMP}/scan-receipt.json" --pointer-out data/observation-db.pointer.json',
    'case "$changed_path" in',
    "git add --",
    "git grep --cached -qE",
    "git diff --cached --check",
    'git commit -m "chore: refresh trending snapshot"',
    "git push origin HEAD:main",
  ]);
  assert.doesNotMatch(promotion, /cp "\$CANDIDATE\/data\/repository-observations\.sqlite"/);
  assert.doesNotMatch(promotion, /git show :data\/repository-observations\.sqlite/);
  // The transition step that dropped the tracked database is gone (2026-09-06 follow-up); the
  // database is never a generated output of a refresh commit again.
  assert.doesNotMatch(promotion, /git rm --cached/);
  // changed_paths reads the index as well as the worktree, so a staged change never escapes the
  // allow-list scan.
  assert.match(promotion, /git diff --name-only && git diff --cached --name-only && git ls-files --others/);
  assert.match(promotion, /case "\$changed_path" in\n\s+index\.html\|data\/repo-summaries\.json\|data\/observation-db\.pointer\.json\|data\/readme-state\.json[^\n]*\|translations\/\*\.json\) ;;/);
  assert.doesNotMatch(promotion, /translations\/\*\.json\|data\/repository-observations\.sqlite\)/);
  assert.match(promotion, /git add -- index\.html data\/repo-summaries\.json data\/observation-db\.pointer\.json data\/readme-state\.json/);
  assert.match(promotion, /git grep --cached -qE[^\n]*-- index\.html data\/repo-summaries\.json data\/observation-db\.pointer\.json/);
  assert.match(promotion, /data\/readme-state\.json/);
  assert.doesNotMatch(promotion, /data\/star-observations\.sqlite|data\/trending-membership\.sqlite|data\/legacy-public-star-history\.json|data\/legacy-observation-baseline\.json/);
  assert.match(promotion.slice(0, promotion.indexOf("run:")), /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.equal((workflow.match(/GH_TOKEN:/g) ?? []).length, 1);
  assert.match(promotion, /git diff --quiet --[\s\S]*git diff --cached --quiet --/);
  assert.match(promotion, /\[ "\$ORIGINAL_SHA" = "\$\(git rev-parse HEAD\)" \]/);
  assert.match(workflow, /if git diff --cached --quiet; then[\s\S]*exit 1/);
  assert.doesNotMatch(workflow, /git add (?:\.|-A|--all)(?:\s|$)/);
  // the throwaway release-tag override belongs to the dispatch-only pre-flight workflow alone.
  assert.doesNotMatch(workflow, /OBSERVATION_DB_RELEASE_TAG_OVERRIDE/);
});

test("the committed artifact probe, the verify job and the second copy resolve the published database", async () => {
  const workflow = await workflowText();
  const committed = workflow.slice(workflow.indexOf("- name: Build and locally probe committed Pages artifact"), workflow.indexOf("- name: Upload published observation database copy"));
  assertInOrder(committed, [
    'git archive --format=tar "$SOURCE_SHA"',
    'rm -f "$PAGES_SOURCE/data/repository-observations.sqlite"',
    'observation-db-store.mjs resolve --source-sha "$SOURCE_SHA" --expect-snapshot-id "$SNAPSHOT_ID" --out "$PAGES_SOURCE/data/repository-observations.sqlite"',
    'cmp "$PAGES_SOURCE/data/repository-observations.sqlite" "${RUNNER_TEMP}/candidate/data/repository-observations.sqlite"',
    "derive_repository_artifacts.py export-contract",
  ]);
  assert.match(workflow, /- name: Upload published observation database copy\n\s+uses: actions\/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a[^\n]*\n\s+with:\n\s+name: observation-db-\$\{\{ github\.run_id \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/candidate\/data\/repository-observations\.sqlite\n\s+if-no-files-found: error\n\s+retention-days: 30\n/);
  const verify = workflow.slice(workflow.indexOf("  verify:"), workflow.indexOf("  recovery:"));
  assertInOrder(verify, [
    "- name: Resolve observation database",
    'rm -f "${RUNNER_TEMP}/repository-observations.sqlite"',
    'observation-db-store.mjs resolve --source-sha "$(git rev-parse HEAD)" --expect-snapshot-id "${{ needs.publish.outputs.snapshot_id }}" --out "${RUNNER_TEMP}/repository-observations.sqlite"',
    "- name: Probe production candidate",
    'export-contract --database "${RUNNER_TEMP}/repository-observations.sqlite"',
  ]);
  assert.doesNotMatch(verify, /export-contract --database data\/repository-observations\.sqlite/);
});

test("v1 publication is one nonempty generated child and refresh chain is rechecked", async () => {
  const workflow = await workflowText();
  assert.match(workflow, /git fetch origin main/);
  assert.match(workflow, /origin\/main advanced during refresh/);
  assert.match(workflow, /git commit -m "chore: refresh trending snapshot"/);
  assert.match(workflow, /SOURCE_SHA="\$\(git rev-parse HEAD\)"/);
  assert.match(workflow, /\[ "\$SOURCE_SHA" != "\$ORIGINAL_SHA" \]/);
  assert.doesNotMatch(workflow, /(?:^|\n)\s+SOURCE_SHA="\$ORIGINAL_SHA"/);
  assert.match(workflow, /verify-refresh-chain\.mjs|probe-production\.mjs/);
});

test("Pages jobs retain pinned least privilege and recovery", async () => {
  const workflow = await workflowText();
  assert.match(workflow, /prepare:\n(?:[\s\S]*?)    permissions:\n      contents: read/);
  assert.match(workflow, /enrich:\n(?:[\s\S]*?)    permissions:\n      contents: read/);
  assert.match(workflow, /publish:\n(?:[\s\S]*?)    permissions:\n      contents: write/);
  assert.equal((workflow.match(/^      contents: write$/gm) ?? []).length, 1);
  assert.match(workflow, /deploy:\n(?:[\s\S]*?)    permissions:\n      pages: write\n      id-token: write/);
  for (const match of workflow.matchAll(/uses:\s+([^\s#]+)@([^\s#]+)/g)) {
    assert.match(match[2], /^[0-9a-f]{40}$/, `${match[1]} must be pinned by commit`);
  }
  assert.match(workflow, /actions\/upload-pages-artifact@fc324d3547104276b827a68afc52ff2a11cc49c9/);
  assert.match(workflow, /actions\/deploy-pages@cd2ce8fcbc39b97be8ca5fce6e763baed58fa128/);
  assert.match(workflow, /actions\/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a/);
  assert.match(workflow, /actions\/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c/);
  assert.match(workflow, /needs\.verify\.result == 'failure'/);
});

test("Claude enrichment is tool-free on the dedicated Windows runner and cannot publish", async () => {
  const workflow = await workflowText();
  const enrichStart = workflow.indexOf("  enrich:");
  const publishStart = workflow.indexOf("  publish:");
  const enrich = workflow.slice(enrichStart, publishStart);
  assert.match(enrich, /runs-on: \[self-hosted, Windows, X64, gh-trending-claude\]/);
  assert.match(enrich, /Generate bound enrichment/);
  assert.match(enrich, /GetEnvironmentVariable\("CLAUDE_CODE_OAUTH_TOKEN", "User"\)/);
  assert.doesNotMatch(enrich, /Claude OAuth token is unavailable for the runner user/);
  assert.match(enrich, /Write-Host "::add-mask::\$oauthToken"/);
  assert.match(enrich, /\$env:CLAUDE_CODE_OAUTH_TOKEN = \$null/);
  assert.match(enrich, /\}\s*finally\s*\{\s*\n\s*\$env:CLAUDE_CODE_OAUTH_TOKEN = \$null/);
  assert.doesNotMatch(enrich, /Write-(?:Output|Host)[^\n]*CLAUDE_CODE_OAUTH_TOKEN|echo[^\n]*CLAUDE_CODE_OAUTH_TOKEN/i);
  assert.match(enrich, /generate-summary-bundles\.mjs/);
  assert.match(enrich, /claude-cli-oauth[\s\S]*claude-p[\s\S]*oauth_token[\s\S]*claude\.ai[\s\S]*firstParty[\s\S]*claude-sonnet-5/);
  assert.match(enrich, /cli_version/);
  assert.match(enrich, /git status --porcelain/);
  assert.doesNotMatch(enrich, /contents: write|git push|git commit|deploy-pages|upload-pages-artifact|ANTHROPIC_API_KEY/);
  assert.doesNotMatch(workflow, /ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL/);
  assert.match(workflow, /refresh-input-\$\{\{ github\.run_id \}\}/);
  assert.match(workflow, /refresh-enriched-\$\{\{ github\.run_id \}\}/);
  assert.match(workflow, /data\/repo-summaries\.json[\s\S]*data\/translation-sources\.json[\s\S]*enrichment-index\.json[\s\S]*enrichment-usage\.json/);
  assert.match(enrich, /Test-Path -LiteralPath \$residue/);
  assert.match(enrich, /New-Item -ItemType Directory -Path \(Join-Path \$result "data"\) -Force/);
  assert.doesNotMatch(workflow, /JSON\.stringify\(value\)\.match\(\/cost\/i\)/);
});

test("GitHub-hosted publication reconstructs its candidate and distrusts self-hosted residue", async () => {
  const workflow = await workflowText();
  const publishStart = workflow.indexOf("  publish:");
  const deployStart = workflow.indexOf("  deploy:");
  const publish = workflow.slice(publishStart, deployStart);
  assert.match(publish, /EXPECTED_FILES=\$'data\/repo-summaries\.json\\ndata\/translation-sources\.json\\nenrichment-index\.json\\nenrichment-usage\.json'/);
  assert.match(publish, /find "\$ENRICHED_ROOT" -type f/);
  assert.match(publish, /find "\$ENRICHED_ROOT" -type l/);
  assert.match(publish, /prepare-refresh-candidate\.mjs --checkout "\$GITHUB_WORKSPACE"/);
  assert.match(publish, /candidate-baseline/);
  assertInOrder(publish, [
    "Rebuild and install bounded enrichment candidate",
    "Record core repository snapshot",
    "Validate whole candidate",
    "Promote and scan staged candidate",
  ]);
  assert.doesNotMatch(publish, /cp -a "\$\{RUNNER_TEMP\}\/refresh-input\/candidate"/);
});

test("recovery preserves the verified production manifest version and identity", async () => {
  const workflow = await workflowText();
  assert.match(workflow, /recovery_snapshot_id: \$\{\{ steps\.state\.outputs\.parent_snapshot_id \}\}/);
  assert.match(workflow, /recovery_version=\$\{value\.version\}/);
  assert.doesNotMatch(workflow, /recovery_version=0/);

  const buildStart = workflow.indexOf("- name: Build verified recovery artifact");
  const buildEnd = workflow.indexOf("- name: Prepare isolated refresh candidate", buildStart);
  const recoveryBuild = workflow.slice(buildStart, buildEnd);
  assert.match(recoveryBuild, /if \[ "\$PRODUCTION_VERSION" = "0" \]; then/);
  assert.match(recoveryBuild, /observation-db-store\.mjs resolve/);
  assert.match(recoveryBuild, /--mode legacy[\s\S]*--legacy-recovery-sha/);
  assert.match(recoveryBuild, /else[\s\S]*derive_repository_artifacts\.py export-contract[\s\S]*--snapshot-id "\$PARENT_SNAPSHOT_ID"/);
  assert.match(recoveryBuild, /build-pages-artifact\.mjs" --source[\s\S]*--snapshot-id "\$PARENT_SNAPSHOT_ID"[\s\S]*--artifact-contract "\$RECOVERY_CONTRACT"/);
  assert.match(recoveryBuild, /probe-production\.mjs --artifact-dir[\s\S]*--source-sha "\$HYDRATION_SOURCE_SHA"[\s\S]*--snapshot-id "\$PARENT_SNAPSHOT_ID"[\s\S]*--artifact-contract "\$RECOVERY_CONTRACT"/);

  const verifyStart = workflow.indexOf("- name: Verify recovered production");
  const recoveryVerify = workflow.slice(verifyStart);
  assert.match(recoveryVerify, /if \[ "\$RECOVERY_VERSION" = "0" \]; then/);
  assert.match(recoveryVerify, /--legacy-recovery-sha "\$RECOVERY_SOURCE_SHA"/);
  assert.match(recoveryVerify, /else[\s\S]*--source-sha "\$RECOVERY_SOURCE_SHA"[\s\S]*--snapshot-id "\$RECOVERY_SNAPSHOT_ID"/);
});

test("production preflight distinguishes strict v0 v1 and verified 404", async () => {
  const workflow = await workflowText();
  const stateStart = workflow.indexOf("- name: Resolve verified production state");
  const stateEnd = workflow.indexOf("- name: Build verified recovery artifact", stateStart);
  const state = workflow.slice(stateStart, stateEnd);
  assert.match(state, /FALLBACK_SOURCE_SHA="\$ORIGINAL_SHA"[\s\S]*?"\$HTTP_STATUS" = "404"[\s\S]*?FALLBACK_SOURCE_SHA="\$REQUESTED_BOOTSTRAP_SOURCE_SHA"[\s\S]*?build-pages-artifact\.mjs --inspect-manifest "\$MANIFEST_FILE" --http-status "\$HTTP_STATUS" --fallback-source-sha "\$FALLBACK_SOURCE_SHA"/);
  assert.match(state, /PRODUCTION_MANIFEST_STATUS/);
  assert.match(state, /verified_404[\s\S]*--bootstrap-preflight-sha/);
  assert.match(state, /verified_v0[\s\S]*--legacy-recovery-sha/);
  assert.doesNotMatch(state, /\[ "\$HTTP_STATUS" = "200" \] \|\|/);
});

test("the separate legacy writer workflow is removed", async () => {
  await assert.rejects(access(".github/workflows/update-star-history.yml"), /ENOENT/);
});

test("W1 derives star anchors from frozen facts and no longer generates star-history.json", async () => {
  const workflow = await workflowText();
  assert.match(workflow, /derive-star-anchors\.mjs --facts "\$\{RUNNER_TEMP\}\/repository-facts\.json" --out "\$CANDIDATE\/data\/star-anchors\.json"/);
  assert.doesNotMatch(workflow, /update-star-history\.mjs|--star-history-out|derived-star-history/);
  assert.match(workflow, /cp "\$CANDIDATE\/data\/star-anchors\.json" data\/star-anchors\.json/);
  // W1 re-derives the overlay offline from the tracked ledgers so a publish never ships a stale star history.
  assert.match(workflow, /derive-star-anchors\.mjs[^\n]*\n\s+node scripts\/star-ticks\.mjs derive --published "\$CANDIDATE\/data\/latest\.json" --ticks-dir data\/star-ticks --daily data\/star-daily\.jsonl --anchors "\$CANDIDATE\/data\/star-anchors\.json" --out "\$CANDIDATE\/star-history\.json"/);
  assert.match(workflow, /cp "\$CANDIDATE\/star-history\.json" star-history\.json/);
  assert.match(workflow, /case "\$changed_path" in\n\s+index\.html\|[^\n]*\|data\/star-anchors\.json\|star-history\.json\|translations\/\*\.json\) ;;/);
  assert.match(workflow, /git add -- [^\n]*data\/star-anchors\.json star-history\.json translations\//);
  await assert.rejects(access("scripts/update-star-history.mjs"), /ENOENT/);
});

test("the Claude usage receipt carries the held count and the enrich job fails when the receipt validator fails", async () => {
  const workflow = await workflowText();
  const receiptChecks = workflow.match(/const keys=\["repositories","pending","held","runtime","usage"\];/g) ?? [];
  assert.equal(receiptChecks.length, 2);
  assert.equal((workflow.match(/!Number\.isSafeInteger\(value\.held\)\|\|value\.held<0\|\|value\.held>value\.pending/g) ?? []).length, 2);
  assert.match(workflow, /const usage=value\?\.usage;[^\n]*enrichment-usage\.json"\)\n\s+if \(\$LASTEXITCODE -ne 0\) \{ throw "Claude usage receipt is invalid" \}/);
});

test("the deploy and recovery jobs serialize on the Pages concurrency group like the tick and redeploy workflows", async () => {
  const workflow = await workflowText();
  for (const job of ["  deploy:", "  recovery:"]) {
    const start = workflow.indexOf(job + "\n");
    assert.ok(start >= 0, job);
    const body = workflow.slice(start, workflow.indexOf("\n  ", start + job.length + 1) + 1);
    const jobEnd = workflow.indexOf("\n\n", start);
    assert.match(workflow.slice(start, jobEnd), /\n    concurrency:\n      group: pages\n      cancel-in-progress: false\n/);
  }
});

test("the recovery job installs Python before its probe step, like prepare and verify do", async () => {
  const workflow = await workflowText();
  const recoveryStart = workflow.indexOf("  recovery:");
  assert.ok(recoveryStart >= 0);
  const setupPythonStart = workflow.indexOf("- uses: actions/setup-python@5fda3b95a4ea91299a34e894583c3862153e4b97 # v7.0.0", recoveryStart);
  const probeStep = workflow.indexOf("- name: Verify recovered production", recoveryStart);
  assert.ok(setupPythonStart > recoveryStart && setupPythonStart < probeStep, "recovery job must install Python before its probe step");
  assert.match(
    workflow.slice(setupPythonStart, probeStep),
    /actions\/setup-python@5fda3b95a4ea91299a34e894583c3862153e4b97 # v7\.0\.0\n\s+with:\n\s+python-version: "3\.13"/,
  );
  // recovery installs Python exactly once, right after actions/setup-node, matching prepare and verify.
  const setupNodeStart = workflow.lastIndexOf("- uses: actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7.0.0", setupPythonStart);
  assert.ok(setupNodeStart > recoveryStart && setupNodeStart < setupPythonStart);
});

test("the candidate Pages artifact keeps a week of retention for a fast rollback via a re-run deploy", async () => {
  const workflow = await workflowText();
  const uploadStart = workflow.indexOf("- name: Upload candidate Pages artifact");
  const nextJob = workflow.indexOf("\n  deploy:", uploadStart);
  const upload = workflow.slice(uploadStart, nextJob);
  assert.match(upload, /name: github-pages-candidate-\$\{\{ github\.run_id \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/pages-artifact\n\s+retention-days: 7\n/);
  // the recovery and defect-diagnostics uploads keep their own, unrelated retention values.
  assert.match(workflow, /name: github-pages-recovery-\$\{\{ github\.run_id \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/recovery-artifact\n\s+retention-days: 2\n/);
});

// The snapshot lives in a release asset now, so a stray working-tree database must never be
// committed back into the tree the pointer replaced.
test("the working-tree observation database file stays untracked", async () => {
  const ignored = (await readFile(".gitignore", "utf8")).replace(/\r\n/g, "\n").split("\n");
  assert.ok(ignored.includes("data/repository-observations.sqlite"), ".gitignore must ignore data/repository-observations.sqlite");
});

// A refresh whose enrichment job never reaches the one self-hosted runner used to hold the
// `daily-refresh` concurrency group for as long as the runner stayed away - 5h57m on 2026-09-16,
// 18h52m on 2026-09-15 - and then failed anyway, because every summary request was already past
// the deadline the run anchored. Every half-hourly star tick queued behind it was cancelled by
// the next one meanwhile. The guard ends that wait at the deadline the run itself set.
test("a queued enrichment job cannot outlive the deadline its own run anchored", async () => {
  const workflow = await workflowText();
  const guardStart = workflow.indexOf("  queue-guard:");
  const enrichStart = workflow.indexOf("\n  enrich:");
  assert.ok(guardStart > 0 && guardStart < enrichStart);
  const guard = workflow.slice(guardStart, enrichStart);
  // The guard runs beside enrichment on a GitHub-hosted runner, so an absent self-hosted runner
  // can never keep the guard itself from starting.
  assert.match(guard, /\n    needs: prepare\n/);
  assert.match(guard, /\n    runs-on: ubuntu-latest\n/);
  assert.match(guard, /\n    permissions:\n      actions: write\n/);
  assert.match(guard, /ENRICHMENT_DEADLINE_EPOCH_MS: \$\{\{ needs\.prepare\.outputs\.enrichment_deadline_epoch_ms \}\}/);
  assert.match(guard, /ENRICH_JOB_NAME: Generate source-bound summaries/);
  assertInOrder(guard, [
    'case "$ENRICHMENT_DEADLINE_EPOCH_MS" in',
    "gh api",
    '[ "$NOW_MS" -lt "$ENRICHMENT_DEADLINE_EPOCH_MS" ] || break',
    "sleep 60",
    'if [ "$listed" -eq 0 ]; then',
    'if [ "$seen" -eq 0 ]; then',
    "the guard is stale and must be fixed before it can cancel anything",
    "for attempt in 1 2 3 4 5; do",
    'gh run cancel "${GITHUB_RUN_ID}" --repo "$GITHUB_REPOSITORY"',
  ]);
  // queue-guard has no checkout, so gh cannot read a base repository from a git remote and exits
  // "failed to determine base repo" - during the outage the guard exists for. GITHUB_REPOSITORY is
  // not consulted for that; only --repo (or GH_REPO) is.
  assert.doesNotMatch(guard, /gh run cancel "\$\{GITHUB_RUN_ID\}"\s*$/m);
  // One transient API or network fault must not be the reason the only guard stops watching, so an
  // unreadable poll falls through to the next minute and the deadline alone ends the loop.
  assert.match(guard, /if gh api "repos\/\$\{GITHUB_REPOSITORY\}\/actions\/runs\/\$\{GITHUB_RUN_ID\}\/jobs\?per_page=100" > "\$jobs_file"; then/);
  assert.match(guard, /status=unreadable\n/);
  assert.match(guard, /unreadable\) echo "::notice::the job list was unreadable this minute; retrying while the deadline allows" ;;/);
  // Cancelling on no evidence would be worse than the stall it replaces: never having read a job
  // list is reported apart from having read one that never carried this job.
  assert.match(guard, /the job list of run \$\{GITHUB_RUN_ID\} was never read; cancelling on no evidence is not safe/);
  // Acquiring a runner is the only exit that leaves the run alone; a renamed enrichment job stops
  // the guard instead of letting it cancel every refresh.
  // Only a state that proves execution began stands the guard down. `queued` is not the only
  // nonterminal state a workflow job can report - `waiting`, `requested` and `pending` are in
  // the schema too - so a wildcard on "not queued" would read a job still waiting as a job
  // under way and retire the guard while the stall is still ahead of it.
  assert.match(guard, /\n\s+in_progress\|completed\)\n\s+seen=1\n\s+echo "::notice::enrichment reached \$\{status\}[^"]*"\n\s+exit 0\n\s+;;/);
  assert.doesNotMatch(guard, /"\$status" != "queued"/);
  // The cancellation is this job's whole payload: one transient fault on it would leave the run
  // holding the group exactly as before, so it is retried, and a run that finished on its own
  // is read rather than retried at.
  assert.match(guard, /for attempt in 1 2 3 4 5; do\n\s+if gh run cancel/);
  assert.match(guard, /if \[ "\$run_status" = "completed" \]; then/);
  assert.match(guard, /is still uncancelled after 5 attempts/);
  // The guard never publishes, so it holds no push token: the promotion step keeps the only one.
  assert.doesNotMatch(guard, /GH_TOKEN:/);
  // The enrichment job itself stays on the dedicated runner and is not made to wait differently.
  assert.match(workflow.slice(enrichStart), /\n    runs-on: \[self-hosted, Windows, X64, gh-trending-claude\]\n/);
});

test("the enrichment runner reads the TypeSafe key from its own user environment", async () => {
  // The key is never handed to this job by GitHub: it is set on the runner's own
  // account, like the Claude token, so it does not travel out of the machine that
  // needs it. A missing key stops the run rather than silently dropping the
  // judgment on every repository, and it is masked and cleared like the token.
  const workflow = await workflowText();
  const enrich = workflow.slice(workflow.indexOf("  enrich:"), workflow.indexOf("  publish:"));
  assert.match(enrich, /GetEnvironmentVariable\("TYPESAFE_API_KEY", "User"\)/);
  assert.match(enrich, /throw "TypeSafe API key is unavailable for the runner user"/);
  assert.match(enrich, /Write-Host "::add-mask::\$typeSafeKey"/);
  assert.match(enrich, /\$env:TYPESAFE_API_KEY = \$null/);
  assert.doesNotMatch(enrich, /secrets\.TYPESAFE_API_KEY/);
  assert.doesNotMatch(enrich, /Write-(?:Output|Host)[^\n]*\$typeSafeKey(?!")|echo[^\n]*typeSafeKey/i);
});
