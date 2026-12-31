import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = path.join(ROOT, "src", "app.js");
const OUT_FILE = path.join(ROOT, "src", "app.bundle.js");

const MULTI_OPS = [
  ">>>=", "===", "!==", ">>>", "<<=", ">>=", "&&=", "||=", "??=", "**=",
  "...", "=>", "?.", "++", "--", "&&", "||", "??", "**", "<<", ">>",
  "<=", ">=", "==", "!=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=",
];
const SINGLE_PUNCT = new Set("{}()[];,.:?+-*/%&|^!<>=~");
const REGEX_PREFIX_KW = new Set([
  "return", "throw", "case", "delete", "void", "typeof",
  "instanceof", "in", "of", "new", "else", "do", "await", "yield",
]);
const STMT_PAREN_KW = new Set(["if", "while", "for", "with"]);
const WORD_CHARS = /[\p{ID_Continue}$]/u;
const START_WORD_CHARS = /[\p{ID_Start}$_]/u;

function isWordLike(tok) {
  return tok && (tok.type === "id" || tok.type === "num");
}

function isRegexAllowed(prevSig, prevPrevSig) {
  if (!prevSig) return true;
  if (prevSig.type === "id") {
    if (prevPrevSig && prevPrevSig.type === "punct" && (prevPrevSig.value === "." || prevPrevSig.value === "?.")) {
      return false;
    }
    return REGEX_PREFIX_KW.has(prevSig.value);
  }
  if (prevSig.type === "punct") {
    if (prevSig.value === ")") return Boolean(prevSig.stmtCondEnd);
    if (prevSig.value === "]" || prevSig.value === "++" || prevSig.value === "--") return false;
    return true;
  }
  return false;
}

export function tokenizeJs(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  let prevSig = null;
  let prevPrevSig = null;
  const parenStack = [];
  const tplStack = [];

  const pushSig = tok => {
    prevPrevSig = prevSig;
    prevSig = tok;
    tokens.push(tok);
  };

  const scanTemplateSegment = isHead => {
    const start = i;
    i += 1;
    while (i < n) {
      const ch = src[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        i += 1;
        const type = isHead ? "tpl" : "tplTail";
        const tok = { type, value: src.slice(start, i) };
        pushSig(tok);
        return;
      }
      if (ch === "$" && src[i + 1] === "{") {
        i += 2;
        const type = isHead ? "tplHead" : "tplMid";
        const tok = { type, value: src.slice(start, i) };
        tplStack.push({ braceDepth: 0 });
        pushSig(tok);
        return;
      }
      i += 1;
    }
    throw new Error("Unterminated template literal");
  };

  while (i < n) {
    const ch = src[i];

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      const start = i;
      let hasNewline = false;
      while (i < n && (src[i] === " " || src[i] === "\t" || src[i] === "\r" || src[i] === "\n")) {
        if (src[i] === "\n") hasNewline = true;
        i += 1;
      }
      tokens.push({ type: "ws", value: src.slice(start, i), hasNewline });
      continue;
    }

    if (ch === "/" && src[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      tokens.push({ type: "comment", value: src.slice(start, i), hasNewline: false });
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const start = i;
      i += 2;
      let hasNewline = false;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") hasNewline = true;
        i += 1;
      }
      if (i >= n) throw new Error("Unterminated block comment");
      i += 2;
      tokens.push({ type: "comment", value: src.slice(start, i), hasNewline });
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      pushSig({ type: "str", value: src.slice(start, i) });
      continue;
    }

    if (ch === "`") {
      scanTemplateSegment(true);
      continue;
    }

    if (ch === "}" && tplStack.length > 0 && tplStack[tplStack.length - 1].braceDepth === 0) {
      tplStack.pop();
      scanTemplateSegment(false);
      continue;
    }

    if (ch === "/" && isRegexAllowed(prevSig, prevPrevSig)) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < n) {
        const rc = src[i];
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[" && !inClass) {
          inClass = true;
          i += 1;
          continue;
        }
        if (rc === "]" && inClass) {
          inClass = false;
          i += 1;
          continue;
        }
        if (rc === "/" && !inClass) {
          i += 1;
          break;
        }
        if (rc === "\n") throw new Error("Unterminated regex literal");
        i += 1;
      }
      while (i < n && /[a-zA-Z]/.test(src[i])) i += 1;
      pushSig({ type: "regex", value: src.slice(start, i) });
      continue;
    }

    if ((ch >= "0" && ch <= "9") || (ch === "." && src[i + 1] >= "0" && src[i + 1] <= "9")) {
      const start = i;
      if (ch === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) {
        i += 2;
        while (i < n && /[0-9a-fA-F_]/.test(src[i])) i += 1;
      } else if (ch === "0" && (src[i + 1] === "b" || src[i + 1] === "B")) {
        i += 2;
        while (i < n && /[01_]/.test(src[i])) i += 1;
      } else if (ch === "0" && (src[i + 1] === "o" || src[i + 1] === "O")) {
        i += 2;
        while (i < n && /[0-7_]/.test(src[i])) i += 1;
      } else {
        while (i < n && /[0-9_]/.test(src[i])) i += 1;
        if (src[i] === "." && !(src[i + 1] === ".")) {
          i += 1;
          while (i < n && /[0-9_]/.test(src[i])) i += 1;
        }
        if (src[i] === "e" || src[i] === "E") {
          i += 1;
          if (src[i] === "+" || src[i] === "-") i += 1;
          while (i < n && /[0-9_]/.test(src[i])) i += 1;
        }
      }
      if (src[i] === "n") i += 1;
      pushSig({ type: "num", value: src.slice(start, i) });
      continue;
    }

    if (START_WORD_CHARS.test(ch) || (ch === "#" && START_WORD_CHARS.test(src[i + 1] || ""))) {
      const start = i;
      i += 1;
      while (i < n && WORD_CHARS.test(src[i])) i += 1;
      pushSig({ type: "id", value: src.slice(start, i) });
      continue;
    }

    let matchedMulti = null;
    for (const op of MULTI_OPS) {
      if (src.startsWith(op, i)) {
        if (op === "?." && src[i + 2] >= "0" && src[i + 2] <= "9") continue;
        matchedMulti = op;
        break;
      }
    }
    if (matchedMulti) {
      i += matchedMulti.length;
      pushSig({ type: "punct", value: matchedMulti });
      continue;
    }

    if (SINGLE_PUNCT.has(ch)) {
      i += 1;
      if (ch === "(") {
        const isStmtCond = Boolean(
          prevSig && prevSig.type === "id" && STMT_PAREN_KW.has(prevSig.value)
          && !(prevPrevSig && prevPrevSig.type === "punct" && (prevPrevSig.value === "." || prevPrevSig.value === "?."))
        );
        parenStack.push(isStmtCond);
        pushSig({ type: "punct", value: "(" });
      } else if (ch === ")") {
        const stmtCondEnd = parenStack.length ? parenStack.pop() : false;
        pushSig({ type: "punct", value: ")", stmtCondEnd });
      } else if (ch === "{") {
        if (tplStack.length > 0) tplStack[tplStack.length - 1].braceDepth += 1;
        pushSig({ type: "punct", value: "{" });
      } else if (ch === "}") {
        if (tplStack.length > 0 && tplStack[tplStack.length - 1].braceDepth > 0) {
          tplStack[tplStack.length - 1].braceDepth -= 1;
        }
        pushSig({ type: "punct", value: "}" });
      } else {
        pushSig({ type: "punct", value: ch });
      }
      continue;
    }

    throw new Error(`Unexpected character "${ch}" at index ${i}`);
  }

  return tokens;
}

function needsSpace(a, b) {
  if (!a || !b) return false;
  if (isWordLike(a) && isWordLike(b)) return true;
  if (a.type === "id" && b.type === "regex") return true;
  if (a.type === "regex" && isWordLike(b)) return true;
  if (a.type === "num" && b.type === "punct" && b.value.startsWith(".")) return true;
  if (a.type === "punct" && b.type === "punct") {
    const av = a.value;
    const bv = b.value;
    if ((av === "+" || av === "++") && bv.startsWith("+")) return true;
    if ((av === "-" || av === "--") && bv.startsWith("-")) return true;
    if (av === "/" && (bv.startsWith("*") || bv.startsWith("/"))) return true;
  }
  return false;
}

export function minifyTokens(tokens) {
  let out = "";
  let prevSig = null;
  let pendingSpace = false;
  let pendingNewline = false;

  for (const tok of tokens) {
    if (tok.type === "ws" || tok.type === "comment") {
      if (tok.hasNewline) pendingNewline = true;
      else pendingSpace = true;
      continue;
    }
    if (prevSig) {
      if (pendingNewline) {
        const pv = prevSig.value;
        const canDropNewline = prevSig.type === "punct" && (pv === ";" || pv === "{" || pv === "," || pv === "(" || pv === "[");
        if (!canDropNewline && !out.endsWith("\n")) {
          out += "\n";
        } else if (needsSpace(prevSig, tok)) {
          out += " ";
        }
      } else if (pendingSpace && needsSpace(prevSig, tok)) {
        out += " ";
      }
    }
    out += tok.value;
    prevSig = tok;
    pendingSpace = false;
    pendingNewline = false;
  }
  return out;
}

function nextSig(tokens, idx) {
  let j = idx;
  while (j < tokens.length && (tokens[j].type === "ws" || tokens[j].type === "comment")) j += 1;
  return j < tokens.length ? j : -1;
}

function unquote(strTok) {
  return strTok.value.slice(1, -1);
}

function parseImportClause(clauseTokens) {
  const sig = clauseTokens.filter(t => t.type !== "ws" && t.type !== "comment");
  const spec = { defaultLocal: null, namespaceLocal: null, named: [] };
  if (!sig.length) return spec;
  let i = 0;
  if (sig[i].type === "id") {
    spec.defaultLocal = sig[i].value;
    i += 1;
    if (i < sig.length && sig[i].type === "punct" && sig[i].value === ",") i += 1;
  }
  if (i < sig.length && sig[i].type === "punct" && sig[i].value === "*") {
    if (sig[i + 1]?.type === "id" && sig[i + 1].value === "as" && sig[i + 2]?.type === "id") {
      spec.namespaceLocal = sig[i + 2].value;
    }
    return spec;
  }
  if (i < sig.length && sig[i].type === "punct" && sig[i].value === "{") {
    i += 1;
    while (i < sig.length && !(sig[i].type === "punct" && sig[i].value === "}")) {
      if (sig[i].type === "id") {
        const imported = sig[i].value;
        let local = imported;
        if (sig[i + 1]?.type === "id" && sig[i + 1].value === "as" && sig[i + 2]?.type === "id") {
          local = sig[i + 2].value;
          i += 3;
        } else {
          i += 1;
        }
        spec.named.push({ imported, local });
      } else {
        i += 1;
      }
    }
  }
  return spec;
}

function importToConst(spec, modVar) {
  const parts = [];
  if (spec.defaultLocal) parts.push(`${spec.defaultLocal}=${modVar}.default`);
  if (spec.namespaceLocal) parts.push(`${spec.namespaceLocal}=${modVar}`);
  if (spec.named.length) {
    const props = spec.named.map(({ imported, local }) => (imported === local ? local : `${imported}:${local}`));
    parts.push(`{${props.join(",")}}=${modVar}`);
  }
  return parts.length ? `const ${parts.join(",")};` : "";
}

function extractBindingNames(tokens, startIdx) {
  const names = [];
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let expectingName = true;
  let inPattern = false;
  let patternBrace = 0;
  let patternBracket = 0;
  let i = startIdx;

  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === "ws" || t.type === "comment") {
      if (t.hasNewline && brace === 0 && paren === 0 && bracket === 0) {
        const nIdx = nextSig(tokens, i + 1);
        if (nIdx !== -1 && !expectingName) {
          const nt = tokens[nIdx];
          if (!(nt.type === "punct" && (nt.value === "=" || nt.value === "," || nt.value === ";" || nt.value === "." || nt.value === "?."))) {
            let p = i - 1;
            while (p >= startIdx && (tokens[p].type === "ws" || tokens[p].type === "comment")) p -= 1;
            const pt = p >= startIdx ? tokens[p] : null;
            if (!pt || !(pt.type === "punct" && (pt.value === "," || pt.value === "=" || pt.value === "+" || pt.value === "-" || pt.value === "?" || pt.value === ":"))) {
              break;
            }
          }
        }
      }
      i += 1;
      continue;
    }

    if (brace === 0 && paren === 0 && bracket === 0 && t.type === "punct" && t.value === ";") {
      i += 1;
      break;
    }

    if (expectingName) {
      if (t.type === "id") {
        names.push(t.value);
        expectingName = false;
        i += 1;
        continue;
      }
      if (t.type === "punct" && (t.value === "{" || t.value === "[")) {
        inPattern = true;
        if (t.value === "{") patternBrace += 1;
        else patternBracket += 1;
        expectingName = false;
        i += 1;
        continue;
      }
    }

    if (inPattern) {
      if (t.type === "punct" && t.value === "=") {
        let pd = 0;
        let pb = 0;
        let pk = 0;
        i += 1;
        while (i < tokens.length) {
          const dt = tokens[i];
          if (dt.type === "punct") {
            if (dt.value === "(") pd += 1;
            else if (dt.value === ")") pd = Math.max(0, pd - 1);
            else if (dt.value === "{") pb += 1;
            else if (dt.value === "}") {
              if (pd === 0 && pb === 0 && pk === 0) break;
              pb = Math.max(0, pb - 1);
            } else if (dt.value === "[") pk += 1;
            else if (dt.value === "]") {
              if (pd === 0 && pb === 0 && pk === 0) break;
              pk = Math.max(0, pk - 1);
            } else if (dt.value === "," && pd === 0 && pb === 0 && pk === 0) break;
          }
          i += 1;
        }
        continue;
      }
      if (t.type === "punct" && t.value === "{") patternBrace += 1;
      else if (t.type === "punct" && t.value === "}") {
        patternBrace -= 1;
        if (patternBrace === 0 && patternBracket === 0) inPattern = false;
      } else if (t.type === "punct" && t.value === "[") patternBracket += 1;
      else if (t.type === "punct" && t.value === "]") {
        patternBracket -= 1;
        if (patternBrace === 0 && patternBracket === 0) inPattern = false;
      } else if (t.type === "id") {
        const nIdx = nextSig(tokens, i + 1);
        const nt = nIdx !== -1 ? tokens[nIdx] : null;
        if (!(nt && nt.type === "punct" && nt.value === ":")) {
          names.push(t.value);
        }
      }
      i += 1;
      continue;
    }

    if (t.type === "punct") {
      if (t.value === "{") brace += 1;
      else if (t.value === "}") brace = Math.max(0, brace - 1);
      else if (t.value === "(") paren += 1;
      else if (t.value === ")") paren = Math.max(0, paren - 1);
      else if (t.value === "[") bracket += 1;
      else if (t.value === "]") bracket = Math.max(0, bracket - 1);
      else if (t.value === "," && brace === 0 && paren === 0 && bracket === 0) {
        expectingName = true;
      }
    }
    i += 1;
  }
  return { names, endIdx: i };
}

function transformModule(filePath, tokens, resolveImportVar, isEntry) {
  const dir = path.dirname(filePath);
  const outTokens = [];
  const exportsList = [];
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let i = 0;

  while (i < tokens.length) {
    const t = tokens[i];
    const atTop = brace === 0 && paren === 0 && bracket === 0;

    if (atTop && t.type === "id" && t.value === "import") {
      const n1 = nextSig(tokens, i + 1);
      if (n1 !== -1 && !(tokens[n1].type === "punct" && (tokens[n1].value === "(" || tokens[n1].value === "."))) {
        if (tokens[n1].type === "str") {
          const specPath = unquote(tokens[n1]);
          let end = n1 + 1;
          const semi = nextSig(tokens, end);
          if (semi !== -1 && tokens[semi].type === "punct" && tokens[semi].value === ";") end = semi + 1;
          if (specPath.startsWith("./") || specPath.startsWith("../")) {
            resolveImportVar(path.resolve(dir, specPath));
            i = end;
            continue;
          }
        } else {
          let j = n1;
          let fromIdx = -1;
          while (j < tokens.length) {
            if (tokens[j].type === "id" && tokens[j].value === "from") {
              fromIdx = j;
              break;
            }
            if (tokens[j].type === "punct" && tokens[j].value === ";") break;
            j += 1;
          }
          if (fromIdx !== -1) {
            const strIdx = nextSig(tokens, fromIdx + 1);
            if (strIdx !== -1 && tokens[strIdx].type === "str") {
              const specPath = unquote(tokens[strIdx]);
              let end = strIdx + 1;
              const semi = nextSig(tokens, end);
              if (semi !== -1 && tokens[semi].type === "punct" && tokens[semi].value === ";") end = semi + 1;
              if (specPath.startsWith("./") || specPath.startsWith("../")) {
                const modVar = resolveImportVar(path.resolve(dir, specPath));
                const spec = parseImportClause(tokens.slice(n1, fromIdx));
                const replacement = importToConst(spec, modVar);
                if (replacement) outTokens.push(...tokenizeJs(replacement), { type: "ws", value: "\n", hasNewline: true });
                i = end;
                continue;
              }
            }
          }
        }
      }
    }

    if (!isEntry && atTop && t.type === "id" && t.value === "export") {
      const n1 = nextSig(tokens, i + 1);
      if (n1 !== -1) {
        const nt = tokens[n1];
        if (nt.type === "id" && nt.value === "default") {
          const n2 = nextSig(tokens, n1 + 1);
          if (n2 !== -1 && tokens[n2].type === "id" && (tokens[n2].value === "function" || tokens[n2].value === "class" || tokens[n2].value === "async")) {
            let nameIdx = nextSig(tokens, n2 + 1);
            if (tokens[n2].value === "async" && nameIdx !== -1 && tokens[nameIdx].value === "function") {
              nameIdx = nextSig(tokens, nameIdx + 1);
            }
            if (nameIdx !== -1 && tokens[nameIdx].type === "id") {
              exportsList.push({ local: tokens[nameIdx].value, exported: "default" });
              i = n2;
              continue;
            }
          }
          outTokens.push(...tokenizeJs("const __default="));
          exportsList.push({ local: "__default", exported: "default" });
          i = n1 + 1;
          continue;
        }
        if (nt.type === "punct" && nt.value === "{") {
          let j = n1 + 1;
          while (j < tokens.length && !(tokens[j].type === "punct" && tokens[j].value === "}")) j += 1;
          const afterBrace = nextSig(tokens, j + 1);
          const spec = parseImportClause(tokens.slice(n1, j + 1));
          if (afterBrace !== -1 && tokens[afterBrace].type === "id" && tokens[afterBrace].value === "from") {
            const strIdx = nextSig(tokens, afterBrace + 1);
            if (strIdx !== -1 && tokens[strIdx].type === "str") {
              const specPath = unquote(tokens[strIdx]);
              let end = strIdx + 1;
              const semi = nextSig(tokens, end);
              if (semi !== -1 && tokens[semi].type === "punct" && tokens[semi].value === ";") end = semi + 1;
              if (specPath.startsWith("./") || specPath.startsWith("../")) {
                const modVar = resolveImportVar(path.resolve(dir, specPath));
                for (const item of spec.named) {
                  const localAlias = `__re_${item.local}`;
                  outTokens.push(...tokenizeJs(`const ${localAlias}=${modVar}.${item.imported};`));
                  exportsList.push({ local: localAlias, exported: item.local });
                }
                i = end;
                continue;
              }
            }
          } else {
            let end = j + 1;
            const semi = nextSig(tokens, end);
            if (semi !== -1 && tokens[semi].type === "punct" && tokens[semi].value === ";") end = semi + 1;
            for (const item of spec.named) {
              exportsList.push({ local: item.imported, exported: item.local });
            }
            i = end;
            continue;
          }
        }
        if (nt.type === "id" && (nt.value === "function" || nt.value === "class" || nt.value === "async")) {
          let nameIdx = nextSig(tokens, n1 + 1);
          if (nt.value === "async" && nameIdx !== -1 && tokens[nameIdx].value === "function") {
            nameIdx = nextSig(tokens, nameIdx + 1);
          }
          if (nameIdx !== -1 && tokens[nameIdx].type === "id") {
            exportsList.push({ local: tokens[nameIdx].value, exported: tokens[nameIdx].value });
            i = n1;
            continue;
          }
        }
        if (nt.type === "id" && (nt.value === "const" || nt.value === "let" || nt.value === "var")) {
          const { names } = extractBindingNames(tokens, n1 + 1);
          for (const name of names) exportsList.push({ local: name, exported: name });
          i = n1;
          continue;
        }
      }
    }

    if (t.type === "punct") {
      if (t.value === "{") brace += 1;
      else if (t.value === "}") brace = Math.max(0, brace - 1);
      else if (t.value === "(") paren += 1;
      else if (t.value === ")") paren = Math.max(0, paren - 1);
      else if (t.value === "[") bracket += 1;
      else if (t.value === "]") bracket = Math.max(0, bracket - 1);
    }

    outTokens.push(t);
    i += 1;
  }

  return { tokens: outTokens, exportsList };
}

function checkSyntax(filePath) {
  try {
    execFileSync(process.execPath, ["--check", filePath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const detail = err?.stderr?.trim() || err?.message || "syntax check failed";
    throw new Error(`Bundle syntax check failed for ${filePath}: ${detail}`);
  }
}

export async function bundle({ entry = ENTRY, outFile = OUT_FILE, check = false } = {}) {
  const resolvedEntry = path.resolve(entry);
  const resolvedOutFile = path.resolve(outFile);
  const modules = new Map();
  const order = [];
  let modSeq = 0;

  async function processModule(absPath, isEntry = false) {
    if (modules.has(absPath)) return { varName: modules.get(absPath).varName, minified: "" };
    const varName = isEntry ? null : `__mod_${++modSeq}`;
    if (!isEntry) modules.set(absPath, { varName, code: "" });

    const raw = await readFile(absPath, "utf8");
    const tokens = tokenizeJs(raw);
    const deps = [];
    const depMap = new Map();

    const registerDep = depAbs => {
      if (!depMap.has(depAbs)) {
        const idx = `__pending_mod_${deps.length}__`;
        deps.push(depAbs);
        depMap.set(depAbs, idx);
      }
      return depMap.get(depAbs);
    };

    const { tokens: rewritten, exportsList } = transformModule(absPath, tokens, registerDep, isEntry);
    const resolvedVars = new Map();
    for (const depAbs of deps) {
      const depRes = await processModule(depAbs, false);
      resolvedVars.set(depMap.get(depAbs), depRes.varName);
    }

    for (const tok of rewritten) {
      if (tok.type === "id" && resolvedVars.has(tok.value)) {
        tok.value = resolvedVars.get(tok.value);
      }
    }
    const minified = minifyTokens(rewritten);

    if (!isEntry) {
      const getters = exportsList.map(({ local, exported }) => `get ${exported}(){return ${local}}`).join(",");
      const wrapped = `const ${varName}=(()=>{${minified}\nreturn{${getters}};})();`;
      modules.set(absPath, { varName, code: wrapped });
      order.push(absPath);
    }
    return { varName, minified };
  }

  const entryRes = await processModule(resolvedEntry, true);
  const parts = order.map(p => modules.get(p).code);
  parts.push(entryRes.minified);
  const bundleCode = `${parts.join("\n")}\n`;

  let existing = null;
  let readErr = null;
  try {
    existing = await readFile(resolvedOutFile, "utf8");
  } catch (err) {
    readErr = err;
  }

  if (check) {
    if (existing === null) {
      const reason = readErr?.code || readErr?.message || "unreadable";
      throw new Error(`Bundle missing or unreadable: ${resolvedOutFile} (${reason})`);
    }
    if (existing !== bundleCode) {
      throw new Error(`Bundle out of sync with source: ${resolvedOutFile}`);
    }
    checkSyntax(resolvedOutFile);
    return { bundleCode, changed: false, outFile: resolvedOutFile };
  }

  const changed = existing !== bundleCode;
  await mkdir(path.dirname(resolvedOutFile), { recursive: true });
  await writeFile(resolvedOutFile, bundleCode, "utf8");
  checkSyntax(resolvedOutFile);

  return { bundleCode, changed, outFile: resolvedOutFile };
}

function parseCliArgs(argv) {
  if (argv.length === 0) return { check: false };
  if (argv.length === 1 && argv[0] === "--check") return { check: true };
  throw new Error("Usage: node scripts/build-ui-bundle.mjs [--check]");
}

async function main() {
  const { check } = parseCliArgs(process.argv.slice(2));
  const result = await bundle({ check });
  if (check) {
    console.log(`Bundle check passed: ${path.relative(ROOT, result.outFile).replace(/\\/g, "/")} (${result.bundleCode.length} B)`);
    return;
  }

  const criticalFiles = [
    path.join(ROOT, "index.html"),
    path.join(ROOT, "styles.css"),
    path.join(ROOT, "src", "theme-init.js"),
    result.outFile,
  ];
  let totalRaw = 0;
  let totalGzip = 0;
  console.log("Critical-path asset sizes:");
  for (const file of criticalFiles) {
    try {
      const buf = await readFile(file);
      const gz = gzipSync(buf, { level: 9 });
      totalRaw += buf.length;
      totalGzip += gz.length;
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      console.log(`  ${rel.padEnd(22)} raw=${String(buf.length).padStart(7)} B   gzip=${String(gz.length).padStart(6)} B`);
    } catch {
      const info = await stat(file).catch(() => null);
      console.log(`  ${path.relative(ROOT, file)} missing (${info ? "exists" : "not found"})`);
    }
  }
  console.log(`  TOTAL                  raw=${String(totalRaw).padStart(7)} B   gzip=${String(totalGzip).padStart(6)} B (${(totalGzip / 1024).toFixed(2)} KB)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(err => {
    process.stderr.write(`${err?.message || "UI bundle failed"}\n`);
    process.exitCode = 1;
  });
}
