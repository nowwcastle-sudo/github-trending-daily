import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  DEFAULT_TAG_THRESHOLD,
  FIELD_JUDGMENTS,
  FIELD_TAG_IDS,
  FORM_JUDGMENTS,
  FORM_TAG_IDS,
  TAG_RULE_VERSION,
  buildClassificationQuestions,
  buildClassificationState,
  classifyDeterministically,
  hasStrongAiSignal,
  isDocsOrListRepository,
  resolveTags,
} from "../scripts/classification-judgments.mjs";

import {
  classifyRepository,
  resetTypeSafeClient,
  setTypeSafeClient,
} from "../scripts/typesafe-client.mjs";

const clientSource = await readFile(new URL("../scripts/typesafe-client.mjs", import.meta.url), "utf8");
const atomSource = await readFile(new URL("../scripts/generate-atom-feeds.mjs", import.meta.url), "utf8");

test("Node Atom generator imports taxonomy from classification-judgments directly", () => {
  assert.match(
    atomSource,
    /import\s*\{[^}]*FIELD_TAG_IDS[^}]*FORM_TAG_IDS[^}]*TAG_RULE_VERSION[^}]*\}\s*from "\.\/classification-judgments\.mjs"/,
  );
  assert.doesNotMatch(atomSource, /^(?:const|let|var)\s+(?:FIELD_TAGS|FORM_TAGS|TAG_RULE_VERSION)\s*=/m);
});

test("pipeline modules import the taxonomy from classification-judgments", async () => {
  const trending = await readFile(new URL("../scripts/update-trending.mjs", import.meta.url), "utf8");
  const artifact = await readFile(new URL("../scripts/build-pages-artifact.mjs", import.meta.url), "utf8");
  const latest = await readFile(new URL("../scripts/update-latest-feed.mjs", import.meta.url), "utf8");
  for (const [name, source] of [
    ["update-trending.mjs", trending],
    ["build-pages-artifact.mjs", artifact],
    ["update-latest-feed.mjs", latest],
  ]) {
    assert.doesNotMatch(source, /const (?:FIELD|FORM)_(?:RULES|TAG_IDS) = \[/,
      `${name} must import the taxonomy, not restate it`);
    assert.doesNotMatch(source, /^const TAG_RULE_VERSION = \d+;/m,
      `${name} must import the tag rule version, not restate it`);
    assert.match(source, /from "\.\/classification-judgments\.mjs"/,
      `${name} must import from classification-judgments.mjs`);
  }
});

test("every judgment states its meaning without relying on its question id", () => {
  for (const judgment of [...FIELD_JUDGMENTS, ...FORM_JUDGMENTS]) {
    assert.ok(judgment.instructions.length > 40, `${judgment.id} needs instructions that carry the judgment`);
    assert.ok(judgment.criteria.true.length > 40, `${judgment.id} needs a yes criterion`);
    assert.ok(judgment.criteria.false.length > 40, `${judgment.id} needs a no criterion`);
  }
});

test("questions are emitted as one Noul per tag", () => {
  const questions = buildClassificationQuestions();
  assert.equal(questions.length, FIELD_TAG_IDS.length + FORM_TAG_IDS.length);
  assert.ok(questions.every(question => question.type === "noul"));
  assert.equal(new Set(questions.map(question => question.id)).size, questions.length);
});

test("state carries repository text and normalizes absent fields", () => {
  const state = buildClassificationState({
    slug: "ankitects/anki",
    description: "Anki is a smart spaced repetition flashcard program",
    primary_language: "Rust",
    topics: [],
    readme: "x".repeat(9000),
  });
  assert.equal(state.repository.slug, "ankitects/anki");
  assert.deepEqual(state.repository.topics, []);
  assert.equal(state.repository.readme_excerpt.length, 4000);

  const absent = buildClassificationState({ slug: "owner/name", topics: ["go"] });
  assert.equal(absent.repository.description, null);
  assert.equal(absent.repository.primary_language, null);
  assert.equal(absent.repository.readme_excerpt, null);

  assert.throws(() => buildClassificationState({ topics: [] }), /requires a slug/);
  assert.throws(() => buildClassificationState({ slug: "owner/name" }), /requires a topics array/);
});

test("resolved tags keep canonical order, threshold, and unclassified fallback", () => {
  const answers = Object.fromEntries([...FIELD_TAG_IDS, ...FORM_TAG_IDS].map(id => [id, 0]));
  answers["dev-tools"] = 0.91;
  answers["ai-ml"] = 0.74;
  answers["cli"] = 0.88;
  answers.agent = 0.62;
  const resolved = resolveTags(answers);
  assert.equal(resolved.tag_rule_version, TAG_RULE_VERSION);
  assert.deepEqual(resolved.field_tags, ["ai-ml", "dev-tools"]);
  assert.deepEqual(resolved.form_tags, ["agent", "cli"]);

  const none = Object.fromEntries([...FIELD_TAG_IDS, ...FORM_TAG_IDS].map(id => [id, 0.2]));
  assert.deepEqual(resolveTags(none).field_tags, ["unclassified"]);
  assert.deepEqual(resolveTags(none).form_tags, []);

  const sec = Object.fromEntries([...FIELD_TAG_IDS, ...FORM_TAG_IDS].map(id => [id, 0]));
  sec.security = DEFAULT_TAG_THRESHOLD;
  assert.deepEqual(resolveTags(sec).field_tags, ["security"]);
  assert.deepEqual(resolveTags(sec, { threshold: 0.75 }).field_tags, ["unclassified"]);
  assert.throws(() => resolveTags(sec, { threshold: 0 }), /threshold/);
  assert.throws(() => resolveTags(sec, { threshold: 1 }), /threshold/);
});

test("a missing or malformed probability fails loudly", () => {
  const answers = Object.fromEntries([...FIELD_TAG_IDS, ...FORM_TAG_IDS].map(id => [id, 0.1]));
  delete answers.systems;
  assert.throws(() => resolveTags(answers), /systems/);
  assert.throws(() => resolveTags({ ...answers, systems: 1.4 }), /systems/);
  assert.throws(() => resolveTags({ ...answers, systems: Number.NaN }), /systems/);
});

test("isDocsOrListRepository detects curated lists and excludes software tools", () => {
  assert.equal(isDocsOrListRepository({
    slug: "VoltAgent/awesome-design-md",
    description: "A collection of DESIGN.md files",
    topics: ["awesome-list"],
    field_tags: ["learning"],
    form_tags: [],
  }), true);
  assert.equal(isDocsOrListRepository({
    slug: "org/awesome-cli",
    description: "Awesome CLI tool",
    topics: ["awesome"],
    field_tags: ["dev-tools"],
    form_tags: ["cli"],
  }), false);
});

test("deterministic classifier returns canonical tags without live API", () => {
  const tags = classifyDeterministically({
    slug: "acme/agent-cli",
    description: "Autonomous AI coding agent CLI",
    primary_language: "Python",
    topics: ["llm", "cli"],
  });
  assert.equal(tags.tag_rule_version, TAG_RULE_VERSION);
  assert.ok(tags.field_tags.includes("ai-ml"));
  assert.ok(tags.form_tags.includes("agent"));
  assert.ok(tags.form_tags.includes("cli"));
});

test("classifyRepository falls back cleanly to deterministic classification on TypeSafe outage", async () => {
  setTypeSafeClient({
    async systemOne() {
      throw new Error("simulated 503 outage");
    },
  });
  try {
    const result = await classifyRepository({
      slug: "acme/agent-cli",
      description: "Autonomous AI coding agent CLI",
      primary_language: "Python",
      topics: ["llm", "cli"],
    });
    assert.equal(result.status, "verified");
    assert.ok(result.tags.field_tags.includes("ai-ml"));
    assert.ok(result.tags.form_tags.includes("agent"));
    assert.match(result.fallbackReason, /503/);
  } finally {
    resetTypeSafeClient();
  }
});

test("the SDK is never reachable from the classification client module graph", () => {
  assert.doesNotMatch(clientSource, /^import\s[^\n]*@typesafe-ai\/sdk/m);
  assert.doesNotMatch(clientSource, /\bimport\s*\(\s*["']@typesafe-ai\/sdk["']/);
  assert.doesNotMatch(clientSource, /\brequire\s*\(\s*["']@typesafe-ai\/sdk["']/);
});

const TRUE_AI_FIXTURES = [
  {
    slug: "yushui2022/Moltskin-Browser",
    description: "Open-source anti-detect fingerprint browser built on patched Chromium — isolated profiles, proxies & local runtime for AI agents (Claude, GPT/Codex, Antigravity & MCP).",
    primary_language: "Python",
    topics: ["ai-agent", "anti-detect-browser", "browser-automation", "claude-code", "fingerprint-browser", "mcp", "mcp-server", "multi-profile"],
  },
  {
    slug: "Leonxlnx/cinetic",
    description: "Cinematic launch films and motion design from code, directed by your coding agent.",
    primary_language: "TypeScript",
    topics: ["agent-skills", "claude-code", "claude-skills", "launch-video", "motion-design", "remotion"],
  },
  {
    slug: "VoltAgent/awesome-design-md",
    description: "A collection of DESIGN.md files analysis by popular brand design systems. Drop one into your project and let coding agents generate a matching UI.",
    primary_language: "",
    topics: ["awesome-list", "design-md", "design-system", "design-tokens", "figma", "landing-page", "vibe-coding", "vibe-design", "vibecoding"],
  },
  {
    slug: "cursor/plugins",
    description: "Cursor plugin specification and official plugins",
    primary_language: "TypeScript",
    topics: [],
  },
  {
    slug: "mattpocock/skills",
    description: "Skills for Real Engineers. Straight from my .agents directory.",
    primary_language: "Shell",
    topics: [],
  },
  {
    slug: "mksglu/context-mode",
    description: "Free, local plugin that keeps tool output out of your coding agent's context window. Sandbox and SQLite FTS5 search, 99% fewer bytes in context. Works with Claude Code, Codex, Pi, OMP, OpenCode, Gemini CLI, Copilot CLI and 4 more agents. Zero telemetry.",
    primary_language: "JavaScript",
    topics: ["antigravity", "claude", "claude-code", "claude-code-hooks", "claude-code-plugins", "claude-code-skill", "codex", "codex-cli", "context-mode", "copilot", "cursor-plugin", "kiro", "mcp", "mcp-server", "mcp-tools", "openclaw", "opencode", "pi-agent", "skills", "zed-extension"],
  },
  {
    slug: "BitterSecurity/Decepticon",
    description: "Autonomous Hacking Agent for Red Team",
    primary_language: "Python",
    topics: ["agent", "ai", "ai-penetration-testing", "aof", "autonomous-exploit-testing", "cybersecurity", "generative-ai", "hacking", "langchain", "langgraph", "llm", "pentest", "pentesting"],
  },
  {
    slug: "infiniflow/ragflow",
    description: "RAGFlow is an agent-native database: a Retrieval-Augmented Generation (RAG) engine that grew into context infrastructure.",
    primary_language: "Go",
    topics: ["agent-harness", "agent-native-database", "agentic-ai", "agentic-retrieval", "agentic-search", "ai", "ai-agents", "context-engine", "context-engineering", "context-management", "harness-engineering", "knowledge-compilation", "rag", "retrieval-augmented-generation", "retrieval-harness", "search-harness"],
  },
  {
    slug: "togg53192-cmd/jailbreaks",
    description: "LIST OF ALL MY JAILBREAKS",
    primary_language: "",
    topics: [],
  },
  {
    slug: "alibaba/open-code-review",
    description: "AI-powered code review CLI tool that sends Git diffs to a configurable LLM agent.",
    primary_language: "TypeScript",
    topics: ["code-review", "llm", "ai-agent"],
  },
  {
    slug: "pydantic/monty",
    description: "Secure Python sandbox written in Rust for running code generated by AI/LLMs.",
    primary_language: "Rust",
    topics: ["python", "rust", "sandbox", "llm"],
  },
  {
    slug: "berriai/litellm",
    description: "Unified AI Gateway and Python SDK to call 100+ LLM providers using the OpenAI format.",
    primary_language: "Python",
    topics: ["llm", "openai", "anthropic", "ai-gateway"],
  },
  {
    slug: "0x4m4/hexstrike-ai",
    description: "AI-powered penetration testing MCP framework combining security tools with autonomous AI agents.",
    primary_language: "Python",
    topics: ["mcp", "penetration-testing", "cybersecurity", "ai-agents"],
  },
];

const NON_AI_FIXTURES = [
  {
    slug: "physicsdolphin/nv-uefi-unlocker",
    description: "UEFI pre-driver NVIDIA GPU unlocker ( SS+rebar+GPC/TPC etc.) for Windows Linux Hackintosh and all EFI-bootable system (Rust): SEC2 scrubber -> FWSEC/WPR2 -> signed Booter -> general-purpose arbitrary-PLM-attack falcgen-payload. Verified on most RTX 20 30 40 & GTX 16 Series.",
    primary_language: "Rust",
    topics: ["ad10x", "ada", "ampere", "ga10x", "gpc", "gpu-unlock", "linux", "nv-uefi-unlocker", "nvidia-gpu", "rebar", "tensor", "tpc", "tu10x", "tu11x", "turing", "uefi", "uefi-boot", "windows"],
    readme: "# nv-uefi-unlocker\n\n**你的 GeForce 正以半速跑 AI——这个工具在驱动加载前把它修复。**\n\n实测 FP16 / BF16 / TF32 张量吞吐最高约 2.6× · DirectML 推理算子最高 +94% · LLM 推理 prefill 最高 +19%（decode +5%）· 无 VBIOS 刷写，断电即复原。",
  },
  {
    slug: "Gamer92000/echo-dot-assist",
    description: "Turn Amazon Echos (Echo Dot 3, Echo Dot 2, Echo 2) into local Home Assistant voice satellites. Keeps Amazon's mic processing and wake word engine, replaces Alexa with a small C daemon speaking ESPHome or Wyoming. Multiroom music via Music Assistant, Bluetooth speaker and proxy, no cloud.",
    primary_language: "C",
    topics: ["assist", "echo-dot", "esphome-api", "home-assistant", "music-assistant", "sendspin", "voice-assistant"],
    readme: "Local ESPHome voice satellite daemon with Whisper detection sensor for your conversation agent.",
  },
  {
    slug: "armanlife/arman-vpn-client",
    description: "Unofficial cross-platform free VPN client routing traffic via HTTP/1.1, HTTP/2, and HTTP/3 tunnels.",
    primary_language: "Go",
    topics: ["vpn", "proxy", "tunnel", "privacy"],
    readme: "Free open-source VPN client with split tunneling and encrypted DNS over HTTPS.",
  },
  {
    slug: "ray-lea/argus",
    description: "Fast, modern, information-rich Windows task manager built in Rust with native GPUI Kit components.",
    primary_language: "Rust",
    topics: ["windows", "rust", "task-manager", "system-monitor"],
    readme: "Native Windows task manager with 30-day resource history, port detection, and optional read-only diagnostic export.",
  },
  {
    slug: "anomalyco/rune",
    description: "Native, GPU-rendered Rust UI framework for desktop, mobile, and web.",
    primary_language: "Rust",
    topics: ["rust", "ui", "gpu", "cross-platform"],
    readme: "Every app can run headless, letting an agent render to PNG, dump the element tree, and drive it with scripted input.",
  },
  {
    slug: "jakubantalik/transitions.dev",
    description: "Interactive collection of reusable, copy-ready CSS transitions.",
    primary_language: "CSS",
    topics: ["css", "transitions", "animation", "ui"],
    readme: "66 portable CSS transitions with prefers-reduced-motion support and semantic custom properties.",
  },
];

test("hasStrongAiSignal and classifyDeterministically separate True-AI fixtures from Non-AI fixtures", () => {
  for (const repo of TRUE_AI_FIXTURES) {
    assert.equal(hasStrongAiSignal(repo), true, `${repo.slug} must trigger hasStrongAiSignal`);
    const det = classifyDeterministically(repo);
    assert.ok(det.field_tags.includes("ai-ml"), `${repo.slug} must receive ai-ml in deterministic classification`);
  }
  for (const repo of NON_AI_FIXTURES) {
    assert.equal(hasStrongAiSignal(repo), false, `${repo.slug} must NOT trigger hasStrongAiSignal`);
    const det = classifyDeterministically(repo);
    assert.equal(det.field_tags.includes("ai-ml"), false, `${repo.slug} must NOT receive ai-ml`);
    assert.equal(det.form_tags.includes("agent"), false, `${repo.slug} must NOT receive agent form tag`);
    assert.equal(det.form_tags.includes("mcp"), false, `${repo.slug} must NOT receive mcp form tag`);
  }
});

test("classifyRepository enforces ai-ml when TypeSafe misses strong AI signals or tags agent/mcp forms, without overriding non-AI repos", async () => {
  const zeroProbs = Object.fromEntries([...FIELD_TAG_IDS, ...FORM_TAG_IDS].map(id => [id, 0.1]));
  let nextAnswers = {};
  setTypeSafeClient({
    async systemOne() {
      return {
        answers: Object.fromEntries(
          Object.entries({ ...zeroProbs, ...nextAnswers }).map(([id, noul]) => [id, { noul }]),
        ),
      };
    },
  });
  try {
    nextAnswers = { security: 0.85, productivity: 0.72, mcp: 0.9 };
    const moltskin = await classifyRepository(TRUE_AI_FIXTURES[0]);
    assert.deepEqual(moltskin.tags.field_tags, ["ai-ml", "security", "productivity"]);
    assert.deepEqual(moltskin.tags.form_tags, ["mcp"]);

    nextAnswers = { "dev-tools": 0.9, "plugin-skill": 0.88 };
    const cinetic = await classifyRepository(TRUE_AI_FIXTURES[1]);
    assert.deepEqual(cinetic.tags.field_tags, ["ai-ml", "dev-tools"]);

    nextAnswers = { "web-app": 0.82, "dev-tools": 0.71, learning: 0.89 };
    const designMd = await classifyRepository(TRUE_AI_FIXTURES[2]);
    assert.deepEqual(designMd.tags.field_tags, ["ai-ml", "web-app", "dev-tools", "learning"]);

    nextAnswers = { agent: 0.91 };
    const agentOnly = await classifyRepository({
      slug: "thisnick/agent-wechat",
      description: "Paused. Updates: thisnick.me/updates",
      topics: [],
    });
    assert.deepEqual(agentOnly.tags.field_tags, ["ai-ml"]);
    assert.equal(agentOnly.tags.field_tags.includes("unclassified"), false);

    nextAnswers = { systems: 0.94, cli: 0.8 };
    const unlocker = await classifyRepository(NON_AI_FIXTURES[0]);
    assert.deepEqual(unlocker.tags.field_tags, ["systems"]);

    nextAnswers = { "web-app": 0.88, library: 0.9 };
    const rune = await classifyRepository(NON_AI_FIXTURES[4]);
    assert.deepEqual(rune.tags.field_tags, ["web-app"]);
  } finally {
    resetTypeSafeClient();
  }
});
