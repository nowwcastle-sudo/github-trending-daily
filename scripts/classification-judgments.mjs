export const TAG_RULE_VERSION = 2;

export const FIELD_JUDGMENTS = [
  {
    id: "ai-ml",
    instructions: "Decide whether artificial intelligence or machine learning is the subject of this repository — what it is built to do — rather than an implementation detail, a dependency, or a listed topic.",
    criteria: {
      true: "The repository's own purpose is AI or ML: models, training, inference, fine-tuning, agents, LLM tooling, embeddings, RAG/context engines, computer vision, NLP, generative UI/media, prompt or jailbreak collections, MCP servers/clients/runtimes built for AI agents, AI coding-agent plugins/skills/configurations (such as Claude Code, Codex, Cursor, OpenCode, or Antigravity skills), or vibe-coding design/workflow collections intended to steer coding agents. A tool whose reason to exist is to build, run, configure, evaluate, or orchestrate AI counts.",
      false: "AI or ML is incidental and the software's primary purpose is completely independent of AI or agents — for example general OS utilities, UEFI/GPU drivers, VPN clients, CSS transition libraries, or non-LLM hardware daemons that merely mention AI or optional agent usage in passing inside a README.",
    },
  },
  {
    id: "web-app",
    instructions: "Decide whether this repository is for building or running web or mobile client applications.",
    criteria: {
      true: "Its subject is web or mobile application development: browser front-ends, UI frameworks and component libraries, web or mobile apps, or browser extensions.",
      false: "It is backend, infrastructure, or general-purpose software that merely happens to be written in a web language or to expose an HTTP interface.",
    },
  },
  {
    id: "dev-tools",
    instructions: "Decide whether this repository is tooling whose users are software developers working on code.",
    criteria: {
      true: "It exists to support the act of building software: editors, compilers, linters, debuggers, SDKs, code review and code generation tools, build tooling, or developer CLIs.",
      false: "Its users are not developers acting as developers, or it is an end-user product, a runtime service, or a learning resource that happens to be about programming.",
    },
  },
  {
    id: "data",
    instructions: "Decide whether storing, querying, moving, or analysing data is the subject of this repository.",
    criteria: {
      true: "Its subject is data itself: databases and storage engines, query engines, data pipelines and warehouses, analytics, or object and file storage systems.",
      false: "It merely persists its own state, reads a config file, or depends on a database to do something else.",
    },
  },
  {
    id: "devops",
    instructions: "Decide whether this repository is about operating, deploying, or observing software in production.",
    criteria: {
      true: "Its subject is infrastructure and operations: containers and orchestration, CI/CD, provisioning, cloud platform tooling, monitoring, logging, or observability.",
      false: "It ships a Dockerfile or a CI config for its own development, which every project does, and is otherwise about something else.",
    },
  },
  {
    id: "security",
    instructions: "Decide whether security or privacy is the subject of this repository.",
    criteria: {
      true: "Its subject is protecting systems or people: vulnerability discovery, penetration testing, auditing, cryptography, secret management, authentication and authorization systems, or privacy-preserving tooling.",
      false: "It states that it is secure, handles credentials as part of ordinary operation, or lists a `privacy` topic, while its purpose lies elsewhere.",
    },
  },
  {
    id: "productivity",
    instructions: "Decide whether this repository is an application that helps people get personal or professional work done.",
    criteria: {
      true: "It is an end-user product for knowledge or personal work: note-taking, knowledge management, task and project management, communication, finance, media, or desktop productivity applications.",
      false: "Its users are developers acting as developers, or it is a library, an infrastructure component, or a learning resource.",
    },
  },
  {
    id: "systems",
    instructions: "Decide whether this repository concerns low-level systems, operating systems, or physical hardware.",
    criteria: {
      true: "Its subject is operating systems and kernels, drivers, embedded or firmware development, robotics, hardware, or on-device and smart-home systems.",
      false: "It is written in a systems language such as Rust, C, or Go but is an ordinary application, service, or library.",
    },
  },
  {
    id: "learning",
    instructions: "Decide whether this repository exists mainly to teach a subject or to collect resources for learning it, rather than to be run as working software.",
    criteria: {
      true: "Its value to a reader is educational: tutorials, courses, books, curricula, interview or study preparation, `awesome`-style curated resource lists, or software whose stated purpose is helping people learn and memorise.",
      false: "It is working software that happens to have good documentation or an examples directory.",
    },
  },
];

export const FORM_JUDGMENTS = [
  {
    id: "agent",
    instructions: "Decide whether this repository is, or exists to build and run, an autonomous or semi-autonomous AI agent that plans and takes actions across multiple steps.",
    criteria: {
      true: "It is an agent, an agent harness, or an agent framework: something that decides on and executes a sequence of actions toward a goal.",
      false: "It is a single-turn AI feature, a model wrapper, or a tool an agent can call. Being designed for use *by* an agent does not make a repository an agent.",
    },
  },
  {
    id: "mcp",
    instructions: "Decide whether this repository implements the Model Context Protocol — an MCP server, an MCP client, or MCP-specific tooling.",
    criteria: {
      true: "MCP is part of what it ships: it serves, consumes, proxies, or provides tooling for the protocol.",
      false: "MCP appears only as a listed topic, a roadmap item, or a passing mention, and nothing in the repository implements it.",
    },
  },
  {
    id: "plugin-skill",
    instructions: "Decide whether this repository is distributed as a plugin, extension, or skill that loads into a host application rather than running on its own.",
    criteria: {
      true: "It is packaged to extend a host: an agent skill, an editor or browser extension, or a plugin for another product. It needs that host to do anything.",
      false: "It is a standalone program, service, or library, even if it happens to support a plugin system of its own.",
    },
  },
  {
    id: "ide",
    instructions: "Decide whether this repository is an integrated development environment, a code editor, or a full coding workspace.",
    criteria: {
      true: "It provides the environment a developer writes code in: an editor, an IDE, or a hosted or containerised development workspace.",
      false: "It is a plugin or extension *for* an editor, or a command-line tool used alongside one.",
    },
  },
  {
    id: "library",
    instructions: "Decide whether this repository is distributed primarily as a library, SDK, or package that other software imports.",
    criteria: {
      true: "Its intended use is being depended on in someone else's codebase and called from their code.",
      false: "Its intended use is being run — as an application, a service, or a command-line tool — even when it also publishes a package.",
    },
  },
  {
    id: "framework",
    instructions: "Decide whether this repository is a framework: it defines the structure of the application built with it and calls the user's code.",
    criteria: {
      true: "Users build inside it, following its lifecycle, conventions, and extension points.",
      false: "Users call it from code they structure themselves, which makes it a library rather than a framework.",
    },
  },
  {
    id: "cli",
    instructions: "Decide whether this repository's primary interface is a command-line program the user runs in a terminal.",
    criteria: {
      true: "The command line is how it is mainly used, including terminal user interfaces.",
      false: "Its primary interface is a graphical or web UI, a library API, or a long-running service, even when a helper command exists for setup or administration.",
    },
  },
];

export const FIELD_TAG_IDS = FIELD_JUDGMENTS.map(judgment => judgment.id);
export const FORM_TAG_IDS = FORM_JUDGMENTS.map(judgment => judgment.id);

const README_EXCERPT_LIMIT = 4000;
const DOCS_TOPICS = new Set([
  "awesome",
  "awesome-list",
  "cheatsheet",
  "roadmap",
  "curated-list",
  "resources",
]);
const SOFTWARE_FORM_TAGS = new Set(["cli", "library", "framework", "ide", "mcp"]);

export function buildClassificationState({ slug, description, primary_language, topics, readme } = {}) {
  if (typeof slug !== "string" || !slug) throw new Error("classification state requires a slug");
  if (!Array.isArray(topics)) throw new Error("classification state requires a topics array");
  return {
    repository: {
      slug,
      description: typeof description === "string" && description ? description : null,
      primary_language: typeof primary_language === "string" && primary_language ? primary_language : null,
      topics: [...topics],
      readme_excerpt: typeof readme === "string" && readme ? readme.slice(0, README_EXCERPT_LIMIT) : null,
    },
  };
}

export function buildClassificationQuestions() {
  return [...FIELD_JUDGMENTS, ...FORM_JUDGMENTS].map(judgment => ({
    id: judgment.id,
    type: "noul",
    instructions: judgment.instructions,
    criteria: judgment.criteria,
  }));
}

export const DEFAULT_TAG_THRESHOLD = 0.5;

export function resolveTags(answers, { threshold = DEFAULT_TAG_THRESHOLD } = {}) {
  if (!answers || typeof answers !== "object") throw new Error("answers must be an object keyed by question id");
  if (!(threshold > 0 && threshold < 1)) throw new Error("threshold must be between 0 and 1");
  const held = ids => ids.filter(id => {
    const probability = answers[id];
    if (typeof probability !== "number" || !Number.isFinite(probability) || probability < 0 || probability > 1) {
      throw new Error(`missing or invalid probability for ${id}`);
    }
    return probability >= threshold;
  });
  const field_tags = held(FIELD_TAG_IDS);
  return {
    tag_rule_version: TAG_RULE_VERSION,
    field_tags: field_tags.length ? field_tags : ["unclassified"],
    form_tags: held(FORM_TAG_IDS),
  };
}

export function isDocsOrListRepository({
  slug = "",
  description = "",
  desc = "",
  topics = [],
  field_tags = [],
  form_tags = [],
  is_docs_list,
} = {}) {
  if (is_docs_list === true) return true;
  const fields = Array.isArray(field_tags) ? field_tags : [];
  const forms = Array.isArray(form_tags) ? form_tags : [];
  if (fields.includes("learning") && forms.length === 0) return true;
  const text = `${slug} ${description || desc || ""}`;
  const topicList = Array.isArray(topics) ? topics.map(topic => String(topic).toLowerCase()) : [];
  const looksLikeList = /\bawesome[-_\s]/i.test(text) || topicList.some(topic => DOCS_TOPICS.has(topic));
  return looksLikeList && !forms.some(form => SOFTWARE_FORM_TAGS.has(form));
}

const METADATA_AI_RE = /\b(?:llm|llms|ai|ml|machine[- ]learning|deep[- ]learning|neural|diffusion|transformer|rag|embedding|ai[- ]agents?|coding[- ]agents?|computer[- ]use[- ]agents?|autonomous[- ]agents?|multi[- ]agent|agentic|langchain|langgraph|ollama|vllm|inference|openai|anthropic|gemini|claude|claude[- ]code|claude[- ]skills?|codex|cursor[- ]?(?:plugins?|skills?|ai|ide|agent)|opencode|antigravity|mcp|model[- ]context[- ]protocol|vibe[- ]?coding|vibecoding|vibe[- ]design|agent[- ]skills?|skill[- ]md|aigc|generative[- ](?:ai|ui)|comfyui|deepseek|qwen|gemma|llama|gguf|mlx|fine[- ]tuning|tts[- ]model|voice[- ]cloning|deepfake|jailbreaks?|prompt[- ]engineering|dify|coze|openclaw|hermes[- ]agent)\b/i;

const README_AI_RE = /\b(?:large[- ]language[- ]models?|local[- ]llms?|llm[- ](?:agents?|gateway|proxy|router|framework|engine|server|client|sdk|cli|tooling|evals?|orchestrat\w*|providers?|apps?|applications?)|claude[- ]code|openai|anthropic|langchain|langgraph|model[- ]context[- ]protocol|mcp[- ]server|vibe[- ]?coding|coding[- ]agents?|ai[- ]agents?|agentic[- ](?:ai|workflow|coding|skills)|retrieval[- ]augmented|fine[- ]tuning|ollama|vllm|gguf)\b/i;

export function hasStrongAiSignal({ slug = "", description = "", desc = "", topics = [], readme = "" } = {}) {
  const topicList = Array.isArray(topics) ? topics.map(topic => String(topic)) : [];
  const metadataCorpus = [slug, description || desc || "", topicList.join(" ")].join(" ");
  if (METADATA_AI_RE.test(metadataCorpus)) return true;
  if (/(?:^|\s)\.agents\b/i.test(metadataCorpus)) return true;
  if (topicList.some(topic => /^(?:agents?|cursor)$/i.test(topic)) || /^cursor\//i.test(String(slug))) return true;
  if (typeof readme === "string" && README_AI_RE.test(readme.slice(0, 2000))) return true;
  return false;
}

const FIELD_PATTERNS = [
  ["web-app", /\b(?:react|vue|svelte|nextjs|next\.js|frontend|browser|extension|flutter|android|ios|mobile[- ]app|ui[- ]framework|tailwind|html|css|web[- ]app)\b/i],
  ["dev-tools", /\b(?:sdk|compiler|linter|debugger|code[- ]review|developer|devtool|ide|cli|tui|terminal|testing|build[- ]tool|code[- ]generation|sandbox)\b/i],
  ["data", /\b(?:database|sql|sqlite|postgres|warehouse|etl|pipeline|analytics|storage|filesystem|file[- ]system|parquet|vector[- ]db)\b/i],
  ["devops", /\b(?:docker|kubernetes|k8s|terraform|helm|ci\/cd|observability|monitoring|prometheus|grafana|deploy|infrastructure|self[- ]hosted|gateway)\b/i],
  ["security", /\b(?:security|pentest|penetration|vulnerability|exploit|ctf|red[- ]team|audit|auth|oauth|encryption|cryptography|vpn|firewall|privacy)\b/i],
  ["productivity", /\b(?:note|notes|notetaking|calendar|task[- ]manager|workflow|automation|news[- ]radar|briefing|chat|workspace|knowledge)\b/i],
  ["systems", /\b(?:kernel|os|driver|firmware|embedded|robotics|hardware|esphome|smart[- ]home|rtos|hypervisor|emulator)\b/i],
  ["learning", /\b(?:awesome|awesome[- ]list|tutorial|course|curriculum|roadmap|cheatsheet|book|study|interview|learning|handbook|guide)\b/i],
];

const FORM_AGENT_RE = /\b(?:ai[- ]agents?|coding[- ]agents?|computer[- ]use[- ]agents?|autonomous[- ](?:ai[- ]?)?agents?|multi[- ]agent|agentic|agent[- ]harness|agent[- ]framework)\b/i;
const FORM_MCP_METADATA_RE = /\b(?:mcp|model[- ]context[- ]protocol)\b/i;
const FORM_MCP_README_RE = /\b(?:model[- ]context[- ]protocol|mcp[- ]server|mcp[- ]client|mcp[- ]tools?)\b/i;

const FORM_PATTERNS = [
  ["plugin-skill", /\b(?:plugin|plugins|extension|skill|skills|claude[- ]skill|agent[- ]skill|add-on)\b/i],
  ["ide", /\b(?:ide|code[- ]editor|coding[- ]workspace|editor)\b/i],
  ["library", /\b(?:library|sdk|crate|package|module|toolkit)\b/i],
  ["framework", /\b(?:framework|boilerplate|scaffold)\b/i],
  ["cli", /\b(?:cli|command[- ]line|tui|terminal[- ]ui)\b/i],
];

export function classifyDeterministically({ slug = "", description = "", desc = "", primary_language = "", topics = [], readme = "" } = {}) {
  const topicList = Array.isArray(topics) ? topics.map(topic => String(topic)) : [];
  const topicText = topicList.join(" ");
  const metadataCorpus = [slug, description || desc || "", primary_language ?? "", topicText].join(" ");
  const readmeExcerpt = typeof readme === "string" ? readme.slice(0, 2000) : "";
  const corpus = [metadataCorpus, readmeExcerpt].join(" ");

  const fieldSet = new Set(FIELD_PATTERNS.filter(([, re]) => re.test(corpus)).map(([id]) => id));
  if (hasStrongAiSignal({ slug, description, desc, topics: topicList, readme })) {
    fieldSet.add("ai-ml");
  }
  const field_tags = FIELD_TAG_IDS.filter(id => fieldSet.has(id));

  const formSet = new Set(FORM_PATTERNS.filter(([, re]) => re.test(corpus)).map(([id]) => id));
  if (topicList.some(topic => /^agents?$/i.test(topic)) || FORM_AGENT_RE.test(corpus)) {
    formSet.add("agent");
  }
  if (FORM_MCP_METADATA_RE.test(metadataCorpus) || FORM_MCP_README_RE.test(readmeExcerpt)) {
    formSet.add("mcp");
  }
  const form_tags = FORM_TAG_IDS.filter(id => formSet.has(id));

  return {
    tag_rule_version: TAG_RULE_VERSION,
    field_tags: field_tags.length ? field_tags : ["unclassified"],
    form_tags,
  };
}
