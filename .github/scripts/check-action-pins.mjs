// Supply-chain ratchet: every GitHub Actions `uses:` is pinned to a full commit SHA and names
// its release, every `services.*.image` is pinned to a `@sha256:` digest (never `-alpine`
// PostgreSQL), and every `npm ci` in workflows/actions, `render.yaml`, or `Dockerfile` passes
// `--ignore-scripts`. Fleet rule: mule-fleet-docs jobs.md items 58 & 77. Keep this file
// byte-identical across the fleet; change it in every repo or none.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PREFIX = "check-action-pins:";
const USES = /^\s*(?:-\s+)?uses:\s*(['"]?)([^'"\s#]+)\1\s*(#.*)?$/;
const ACTION_PIN = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const VERSION_TAG = /^#\s+v\d+(?:\.\d+\.\d+)?\b/;
const DOCKER_ACTION = /^docker:\/\/\S+@sha256:[0-9a-f]{64}$/;
const IMAGE_PREFIX = "(?:[A-Za-z0-9][\\w.-]*(?::\\d+)?\\/)?";
const IMAGE_PATH = "[A-Za-z0-9][\\w.-]*(?:\\/[A-Za-z0-9][\\w.-]*)*(?::[\\w][\\w.-]*)?";
const IMAGE_DIGEST = new RegExp(`^${IMAGE_PREFIX}${IMAGE_PATH}@sha256:[0-9a-f]{64}$`);
const BLOCK_SCALAR = /^([|>])(?:[+-][1-9]?|[1-9][+-]?)?\s*(?:#.*)?$/;
const QUOTED_KEY = "\"((?:[^\"\\\\]|\\\\.)+)\"|'((?:[^']|'')+)'";
const PLAIN_KEY = "([^\\s\"'#:{\\[\\],!&*|>@`](?:[^\\s\"':]|:(?!\\s|$|['\"{\\[]))*)";
const KEY_LINE = new RegExp(`^(?:${QUOTED_KEY}|${PLAIN_KEY})\\s*:(?:\\s+(.*)|(['"{[].*)|\\s*)$`);
const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "do", "!", "{", "}"]);
const SHELL_WRAPPERS = new Set(["command", "exec", "time", "nohup"]);
const ENV_VALUE_FLAGS = new Set(["-u", "-C", "-S"]);
const SUDO_VALUE_FLAGS = new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-T"]);
const NPM_CI_SUBCOMMANDS = new Set(["ci", "clean-install", "install-clean", "ic"]);
const NPM_VALUE_FLAGS = new Set([
  "--prefix",
  "-C",
  "--cache",
  "--loglevel",
  "-L",
  "--registry",
  "--userconfig",
  "--globalconfig",
  "--workspace",
  "-w",
  "--omit",
  "--include",
  "--audit-level",
  "--tag",
  "--scope",
]);
const WORKFLOW_RUN_KEYS = new Set(["run"]);
const RENDER_KEYS = new Set(["buildCommand", "preDeployCommand", "startCommand", "dockerCommand"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

function collectWorkflowFiles(rootDir) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const fullPath = join(dir, name);
      if (statSync(fullPath).isDirectory()) walk(fullPath);
      else if (/\.ya?ml$/.test(name)) files.push(fullPath);
    }
  };
  for (const sub of [".github/workflows", ".github/actions"]) {
    const dir = join(rootDir, sub);
    if (existsSync(dir)) walk(dir);
  }
  return files.sort();
}

function isValidActionRef(ref, comment) {
  if (ref.startsWith("./")) return true;
  if (ref.startsWith("docker://")) return DOCKER_ACTION.test(ref);
  return ACTION_PIN.test(ref) && VERSION_TAG.test(comment);
}

function parseImageValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    const quote = trimmed[0];
    const end = trimmed.indexOf(quote, 1);
    if (end === -1) return null;
    const after = trimmed.slice(end + 1);
    if (after && !/^\s+(?:#.*)?$/.test(after)) return null;
    return trimmed.slice(1, end);
  }
  const match = /^([^\s#'"]+)(?:\s+#.*)?$/.exec(trimmed);
  return match ? match[1] : null;
}

function isAlpinePostgres(ref) {
  if (!ref) return false;
  const withoutDigest = ref.split("@")[0];
  const slash = withoutDigest.lastIndexOf("/");
  const nameAndTag = slash === -1 ? withoutDigest : withoutDigest.slice(slash + 1);
  const colon = nameAndTag.indexOf(":");
  if (colon === -1) return false;
  const repoName = nameAndTag.slice(0, colon);
  const tag = nameAndTag.slice(colon + 1);
  return /^postgres(?:ql)?$/i.test(repoName) && /(?:^|[-_])alpine/i.test(tag);
}

function isServiceImageContext(stack, key) {
  if (key !== "image" || stack.length !== 4) return false;
  return stack[0].key === "jobs" && stack[2].key === "services";
}

function isJobOrServiceHeader(stack, key) {
  if (stack.length === 0) return key === "jobs";
  if (stack.length === 1) return stack[0].key === "jobs";
  if (stack.length === 2) return stack[0].key === "jobs" && key === "services";
  return stack.length === 3 && stack[0].key === "jobs" && stack[2].key === "services";
}

function isStepRunContext(stack, key) {
  if (key !== "run") return false;
  if (stack.length === 4) {
    return stack[0].key === "jobs" && stack[2].key === "steps" && stack[3].key === null;
  }
  if (stack.length === 3) {
    return stack[0].key === "runs" && stack[1].key === "steps" && stack[2].key === null;
  }
  return false;
}

function isStepsHeader(stack, key) {
  if (key !== "steps") return false;
  if (stack.length === 2) return stack[0].key === "jobs";
  return stack.length === 1 && stack[0].key === "runs";
}

function isInsideSteps(stack) {
  return stack.some((entry) => entry.key === "steps");
}

function hasInlineBody(rest) {
  const cleaned = rest.replace(/(?:^|\s)#.*$/, "").trim();
  if (!cleaned || /^\{\s*\}$/.test(cleaned)) return false;
  return cleaned !== "null" && cleaned !== "~";
}

function popSequenceScope(stack, indent) {
  while (stack.length > 0) {
    const top = stack.at(-1);
    if (top.indent > indent || (top.indent === indent && top.key === null)) stack.pop();
    else break;
  }
}

function appendViolations(messages, items, description) {
  if (items.length === 0) return;
  messages.push(`${PREFIX} ${items.length} ${description}`);
  for (const item of items) messages.push(`  ${item}`);
}

function stripYamlPlainComment(text) {
  const idx = text.search(/(?:^|\s)#/);
  return (idx === -1 ? text : text.slice(0, idx)).trimEnd();
}

function scanSingleQuoted(raw, startIndex) {
  let text = "";
  for (let i = startIndex; i < raw.length; i += 1) {
    if (raw[i] === "'") {
      if (raw[i + 1] === "'") {
        text += "'";
        i += 1;
      } else {
        return { text, closed: true, end: i + 1 };
      }
    } else {
      text += raw[i];
    }
  }
  return { text, closed: false, end: raw.length };
}

function scanDoubleQuoted(raw, startIndex) {
  let text = "";
  let escapedEol = false;
  for (let i = startIndex; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"') return { text, closed: true, end: i + 1, escapedEol: false };
    if (ch === "\\") {
      if (i + 1 >= raw.length) {
        escapedEol = true;
        break;
      }
      const next = raw[i + 1];
      i += 1;
      if (next === "n") text += "\n";
      else if (next === "r") text += "\r";
      else if (next === "t") text += "\t";
      else text += next;
    } else {
      text += ch;
    }
  }
  return { text, closed: false, end: raw.length, escapedEol };
}

function extractFlowCommands(text, allowedKeys, lineNumber, file, rawLines, state) {
  let i = 0;
  const n = text.length;
  const skipWs = () => {
    while (i < n && (text[i] === " " || text[i] === "\t")) i += 1;
  };
  while (i < n) {
    skipWs();
    if (i >= n || text[i] === "#") break;
    if ("{[,}]".includes(text[i])) {
      i += 1;
      continue;
    }
    let key = null;
    if (text[i] === "'") {
      const q = scanSingleQuoted(text, i + 1);
      key = q.text;
      i = q.end;
    } else if (text[i] === '"') {
      const q = scanDoubleQuoted(text, i + 1);
      key = q.text;
      i = q.end;
    } else {
      const start = i;
      while (i < n && !/[:,\]{}[]/.test(text[i])) i += 1;
      key = text.slice(start, i).trim();
    }
    skipWs();
    if (i >= n || text[i] !== ":") continue;
    i += 1;
    skipWs();
    if (i >= n) break;
    if (text[i] === "{" || text[i] === "[") continue;

    let val = "";
    if (text[i] === "'") {
      const q = scanSingleQuoted(text, i + 1);
      val = q.text;
      i = q.end;
    } else if (text[i] === '"') {
      const q = scanDoubleQuoted(text, i + 1);
      val = q.text;
      i = q.end;
    } else {
      const start = i;
      while (i < n && text[i] !== "," && text[i] !== "}" && text[i] !== "]") {
        if (text[i] === "#" && (i === start || /\s/.test(text[i - 1]))) break;
        i += 1;
      }
      val = text.slice(start, i).trim();
    }
    if (key && allowedKeys.has(key) && val) {
      inspectShellChunks([{ line: lineNumber, text: val }], file, rawLines, state);
    }
  }
}

function buildSource(chunks) {
  let src = "";
  const lineAt = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const { line, text, sep } = chunks[i];
    if (i > 0 && sep) {
      src += sep;
      lineAt.push(chunks[i - 1].line);
    }
    for (let j = 0; j < text.length; j += 1) {
      src += text[j];
      lineAt.push(line);
    }
  }
  return { src, lineAt };
}

function consumeCommandSub(src, start) {
  let i = start + 2;
  let depth = 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
    } else if (ch === "'") {
      i += 1;
      while (i < src.length && src[i] !== "'") i += 1;
      if (i < src.length) i += 1;
    } else if (ch === '"') {
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") i += 2;
        else if (src[i] === "$" && src[i + 1] === "(") i = consumeCommandSub(src, i);
        else i += 1;
      }
      if (i < src.length) i += 1;
    } else if (ch === "(") {
      depth += 1;
      i += 1;
    } else if (ch === ")") {
      depth -= 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  return i;
}

function readRedirectOp(src, i) {
  if (src.startsWith("&>>", i) || src.startsWith("<<-", i)) return { len: 3, self: false };
  if (src.startsWith("&>", i) || src.startsWith(">>", i) || src.startsWith("<<", i)) {
    return { len: 2, self: false };
  }
  if (src.startsWith("<>", i)) return { len: 2, self: false };
  if (src.startsWith(">&", i) || src.startsWith("<&", i)) {
    let end = i + 2;
    while (end < src.length && /[0-9-]/.test(src[end])) end += 1;
    return { len: end - i, self: end > i + 2 };
  }
  if (src[i] === ">" || src[i] === "<") return { len: 1, self: false };
  return null;
}

function tokenizeShell(src, lineAt) {
  const commands = [];
  const nested = [];
  let current = [];
  const flush = () => {
    if (current.length > 0) {
      commands.push(current);
      current = [];
    }
  };
  const pushNested = (from, to) => {
    if (to > from) {
      nested.push({ src: src.slice(from, to), lineAt: lineAt.slice(from, to) });
    }
  };

  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    const redir = readRedirectOp(src, i);
    if (redir) {
      current.push({
        value: src.slice(i, i + redir.len),
        line: lineAt[i],
        isRedirect: true,
        redirectHasTarget: redir.self,
      });
      i += redir.len;
      continue;
    }
    if (src.startsWith("&&", i) || src.startsWith("||", i) || src.startsWith("|&", i)) {
      flush();
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      flush();
      i += 1;
      continue;
    }

    const tokenLine = lineAt[i];
    let value = "";
    let quoted = false;
    while (i < n) {
      const c = src[i];
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === ";" ||
        c === "|" ||
        c === "&" ||
        c === "(" ||
        c === ")"
      ) {
        break;
      }
      if (c === ">" || c === "<") {
        if (!quoted && /^\d+$/.test(value)) {
          const fdRedir = readRedirectOp(src, i);
          if (fdRedir) {
            current.push({
              value: value + src.slice(i, i + fdRedir.len),
              line: tokenLine,
              isRedirect: true,
              redirectHasTarget: fdRedir.self,
            });
            i += fdRedir.len;
            value = "";
            quoted = false;
            break;
          }
        }
        break;
      }
      if (c === "'") {
        quoted = true;
        i += 1;
        while (i < n && src[i] !== "'") {
          value += src[i];
          i += 1;
        }
        if (i < n) i += 1;
      } else if (c === '"') {
        quoted = true;
        i += 1;
        while (i < n && src[i] !== '"') {
          if (src[i] === "\\" && src[i + 1] === "\n") {
            i += 2;
          } else if (src[i] === "\\" && /["\\$`]/.test(src[i + 1] ?? "")) {
            value += src[i + 1];
            i += 2;
          } else if (src[i] === "$" && src[i + 1] === "(") {
            const end = consumeCommandSub(src, i);
            const innerEnd = src[end - 1] === ")" ? end - 1 : end;
            pushNested(i + 2, innerEnd);
            value += src.slice(i, end);
            i = end;
          } else if (src[i] === "`") {
            const subStart = i + 1;
            i += 1;
            while (i < n && src[i] !== "`") {
              if (src[i] === "\\") i += 2;
              else i += 1;
            }
            pushNested(subStart, i);
            if (i < n) i += 1;
          } else {
            value += src[i];
            i += 1;
          }
        }
        if (i < n) i += 1;
      } else if (c === "\\") {
        if (src[i + 1] === "\n") {
          i += 2;
        } else if (i + 1 < n) {
          quoted = true;
          value += src[i + 1];
          i += 2;
        } else {
          value += "\\";
          i += 1;
        }
      } else if (c === "$" && src[i + 1] === "(") {
        const end = consumeCommandSub(src, i);
        const innerEnd = src[end - 1] === ")" ? end - 1 : end;
        pushNested(i + 2, innerEnd);
        value += src.slice(i, end);
        i = end;
      } else if (c === "`") {
        const subStart = i + 1;
        i += 1;
        while (i < n && src[i] !== "`") {
          if (src[i] === "\\") i += 2;
          else i += 1;
        }
        pushNested(subStart, i);
        value += "`";
        if (i < n) i += 1;
      } else {
        value += c;
        i += 1;
      }
    }
    if (value !== "" || quoted) {
      current.push({ value, line: tokenLine });
    }
  }
  flush();
  return { commands, nested };
}

function commandBasename(cmd) {
  const slash = Math.max(cmd.lastIndexOf("/"), cmd.lastIndexOf("\\"));
  return slash === -1 ? cmd : cmd.slice(slash + 1);
}

function inspectArgv(tokens, onNpmCi, inspectSubshell) {
  const words = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.isRedirect) {
      if (!tok.redirectHasTarget) i += 1;
      continue;
    }
    words.push(tok);
  }

  let idx = 0;
  while (idx < words.length) {
    const w = words[idx].value;
    if (SHELL_KEYWORDS.has(w) || ENV_ASSIGN.test(w)) {
      idx += 1;
      continue;
    }
    if (SHELL_WRAPPERS.has(w)) {
      idx += 1;
      while (idx < words.length && words[idx].value.startsWith("-")) {
        const flag = words[idx].value;
        idx += 1;
        if (flag === "--") break;
      }
      continue;
    }
    if (w === "sudo") {
      idx += 1;
      while (idx < words.length && words[idx].value.startsWith("-")) {
        const flag = words[idx].value;
        idx += 1;
        if (flag === "--") break;
        if (SUDO_VALUE_FLAGS.has(flag) && idx < words.length) idx += 1;
      }
      continue;
    }
    if (w === "env") {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx].value;
        if (arg === "--") {
          idx += 1;
          break;
        }
        if (ENV_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-") || ENV_ASSIGN.test(arg)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }

  if (idx >= words.length) return;
  const cmdTok = words[idx];
  const base = commandBasename(cmdTok.value);

  if (/^(?:ba|da|a|z)?sh(?:\.exe)?$/i.test(base)) {
    for (let j = idx + 1; j < words.length; j += 1) {
      const arg = words[j].value;
      if (arg === "--") break;
      if (!arg.startsWith("-") && !arg.startsWith("+")) break;
      if (/^[-+][A-Za-z]*o$/.test(arg)) {
        j += 1;
        continue;
      }
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg) && j + 1 < words.length) {
        inspectSubshell(words[j + 1].value, words[j + 1].line);
        return;
      }
    }
    return;
  }

  if (!/^npm(?:\.cmd|\.exe)?$/i.test(base)) return;

  let subcommand = null;
  let ignoreScripts = false;
  let afterDoubleDash = false;
  for (let j = idx + 1; j < words.length; j += 1) {
    const arg = words[j].value;
    if (afterDoubleDash) continue;
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "--ignore-scripts" || arg === "--ignore-scripts=true") {
      ignoreScripts = true;
      continue;
    }
    if (arg === "--no-ignore-scripts" || arg === "--ignore-scripts=false") {
      ignoreScripts = false;
      continue;
    }
    if (arg.startsWith("-")) {
      if (NPM_VALUE_FLAGS.has(arg) && j + 1 < words.length) j += 1;
      continue;
    }
    if (subcommand === null) subcommand = arg;
  }

  if (subcommand !== null && NPM_CI_SUBCOMMANDS.has(subcommand)) {
    onNpmCi({ line: cmdTok.line, hasIgnoreScripts: ignoreScripts });
  }
}

function makeShellCallbacks(file, rawLines, state) {
  const onNpmCi = ({ line, hasIgnoreScripts }) => {
    state.npmCiSeen += 1;
    if (!hasIgnoreScripts) {
      const excerpt = (rawLines[line - 1] ?? "").trim();
      state.unsafeNpmCi.push(`${file}:${line}: ${excerpt}`);
    }
  };
  const inspectSubshell = (scriptText, line) => {
    const subLines = scriptText.split(/\r?\n/);
    const chunks = subLines.map((text) => ({ line, text, sep: "\n" }));
    const built = buildSource(chunks);
    inspectShellSource(built.src, built.lineAt, file, rawLines, state);
  };
  return { onNpmCi, inspectSubshell };
}

function inspectShellSource(src, lineAt, file, rawLines, state) {
  const { commands, nested } = tokenizeShell(src, lineAt);
  const { onNpmCi, inspectSubshell } = makeShellCallbacks(file, rawLines, state);
  for (const tokens of commands) inspectArgv(tokens, onNpmCi, inspectSubshell);
  for (const sub of nested) inspectShellSource(sub.src, sub.lineAt, file, rawLines, state);
}

function inspectShellChunks(chunks, file, rawLines, state) {
  if (chunks.length === 0) return;
  const { src, lineAt } = buildSource(chunks);
  inspectShellSource(src, lineAt, file, rawLines, state);
}

function flushYamlBlock(block, file, rawLines, state) {
  if (!block || !block.scanShell) return;
  const chunks = [];
  let prevBlank = false;
  let prevMore = false;
  for (const entry of block.lines) {
    if (entry.blank) {
      prevBlank = true;
      continue;
    }
    const more = block.baseIndent !== null && entry.indent > block.baseIndent;
    if (chunks.length === 0) {
      chunks.push({ line: entry.line, text: entry.text });
    } else {
      const sep = block.style === "|" || prevBlank || prevMore || more ? "\n" : " ";
      chunks.push({ line: entry.line, text: entry.text, sep });
    }
    prevBlank = false;
    prevMore = more;
  }
  inspectShellChunks(chunks, file, rawLines, state);
}

function startYamlCommandScalar(rest, keyIndent, lineNumber, file, rawLines, state) {
  const blockMatch = BLOCK_SCALAR.exec(rest);
  if (blockMatch) {
    return {
      block: {
        indent: keyIndent,
        style: blockMatch[1],
        scanShell: true,
        baseIndent: null,
        lines: [],
      },
      pending: null,
    };
  }
  const trimmed = rest.trimStart();
  if (!trimmed) {
    return {
      block: null,
      pending: { kind: "plain", indent: keyIndent, chunks: [], sawBlank: false, noSpace: false },
    };
  }
  if (trimmed.startsWith("#")) return { block: null, pending: null };
  if (trimmed[0] === "'") {
    const q = scanSingleQuoted(trimmed, 1);
    if (q.closed) {
      if (q.text) inspectShellChunks([{ line: lineNumber, text: q.text }], file, rawLines, state);
      return { block: null, pending: null };
    }
    return {
      block: null,
      pending: {
        kind: "single",
        indent: keyIndent,
        chunks: [{ line: lineNumber, text: q.text }],
        sawBlank: false,
        noSpace: false,
      },
    };
  }
  if (trimmed[0] === '"') {
    const q = scanDoubleQuoted(trimmed, 1);
    if (q.closed) {
      if (q.text) inspectShellChunks([{ line: lineNumber, text: q.text }], file, rawLines, state);
      return { block: null, pending: null };
    }
    return {
      block: null,
      pending: {
        kind: "double",
        indent: keyIndent,
        chunks: [{ line: lineNumber, text: q.text }],
        sawBlank: false,
        noSpace: q.escapedEol,
      },
    };
  }
  const hasComment = /(?:^|\s)#/.test(trimmed);
  const text = stripYamlPlainComment(trimmed);
  if (hasComment) {
    if (text) inspectShellChunks([{ line: lineNumber, text }], file, rawLines, state);
    return { block: null, pending: null };
  }
  return {
    block: null,
    pending: {
      kind: "plain",
      indent: keyIndent,
      chunks: text ? [{ line: lineNumber, text }] : [],
      sawBlank: false,
      noSpace: false,
    },
  };
}

function advanceYamlPending(pending, raw, indent, lineNumber, file, rawLines, state) {
  const trimmed = raw.slice(indent);
  const docEnd = /^(?:---|\.\.\.)(?:\s|$)/.test(trimmed);
  if (pending.kind === "plain") {
    if (raw[indent] === "#" || indent <= pending.indent || docEnd) {
      inspectShellChunks(pending.chunks, file, rawLines, state);
      return { consumed: false, pending: null };
    }
    const hasComment = /(?:^|\s)#/.test(trimmed);
    const text = stripYamlPlainComment(trimmed);
    const sep = pending.sawBlank ? "\n" : " ";
    pending.sawBlank = false;
    if (text) pending.chunks.push({ line: lineNumber, text, sep });
    if (hasComment) {
      inspectShellChunks(pending.chunks, file, rawLines, state);
      return { consumed: true, pending: null };
    }
    return { consumed: true, pending };
  }

  if (indent <= pending.indent && docEnd) {
    inspectShellChunks(pending.chunks, file, rawLines, state);
    return { consumed: false, pending: null };
  }
  const scan = pending.kind === "single" ? scanSingleQuoted : scanDoubleQuoted;
  const q = scan(trimmed, 0);
  const sep = pending.noSpace ? "" : pending.sawBlank ? "\n" : " ";
  pending.sawBlank = false;
  pending.noSpace = Boolean(q.escapedEol);
  pending.chunks.push({ line: lineNumber, text: q.text, sep });
  if (q.closed) {
    inspectShellChunks(pending.chunks, file, rawLines, state);
    return { consumed: true, pending: null };
  }
  return { consumed: true, pending };
}

function stepYamlScalar(scalar, raw, lineNumber, file, lines, state) {
  if (/^\s*$/.test(raw)) {
    if (scalar.block && scalar.block.scanShell) {
      scalar.block.lines.push({ line: lineNumber, blank: true, indent: 0, text: "" });
    } else if (scalar.pending) {
      scalar.pending.sawBlank = true;
    }
    return { skip: true, indent: 0 };
  }
  const indent = raw.search(/\S/);
  if (scalar.block !== null) {
    if (indent > scalar.block.indent) {
      if (scalar.block.scanShell) {
        if (scalar.block.baseIndent === null) scalar.block.baseIndent = indent;
        const sliceAt = Math.min(indent, scalar.block.baseIndent);
        scalar.block.lines.push({
          line: lineNumber,
          blank: false,
          indent,
          text: raw.slice(sliceAt),
        });
      }
      return { skip: true, indent };
    }
    flushYamlBlock(scalar.block, file, lines, state);
    scalar.block = null;
  }
  if (scalar.pending !== null) {
    const next = advanceYamlPending(scalar.pending, raw, indent, lineNumber, file, lines, state);
    scalar.pending = next.pending;
    if (next.consumed) return { skip: true, indent };
  }
  return { skip: false, indent };
}

function flushYamlScalar(scalar, file, lines, state) {
  flushYamlBlock(scalar.block, file, lines, state);
  if (scalar.pending !== null) inspectShellChunks(scalar.pending.chunks, file, lines, state);
}

function checkRenderYaml(rootDir, state) {
  const fullPath = join(rootDir, "render.yaml");
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) return;
  const file = "render.yaml";
  const lines = readFileSync(fullPath, "utf8").split(/\r?\n/);
  const scalar = { block: null, pending: null };

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const lineNumber = index + 1;
    const step = stepYamlScalar(scalar, raw, lineNumber, file, lines, state);
    if (step.skip) continue;
    const { indent } = step;
    if (raw[indent] === "#") continue;
    const trimmed = raw.slice(indent);
    if (/^(?:---|\.\.\.)(?:\s|$)/.test(trimmed)) continue;

    let keyPart = trimmed;
    let keyIndent = indent;
    const isSeqItem = trimmed === "-" || /^-\s+/.test(trimmed);
    if (isSeqItem) {
      const afterDash = trimmed.slice(1);
      keyPart = afterDash.trimStart();
      keyIndent = indent + 1 + (afterDash.length - keyPart.length);
    }

    const keyMatch = KEY_LINE.exec(keyPart);
    if (!keyMatch) {
      const bareBlock = isSeqItem ? BLOCK_SCALAR.exec(keyPart) : null;
      if (bareBlock) {
        scalar.block = {
          indent,
          style: bareBlock[1],
          scanShell: false,
          baseIndent: null,
          lines: [],
        };
      } else if (keyPart.includes("{")) {
        extractFlowCommands(keyPart, RENDER_KEYS, lineNumber, file, lines, state);
      }
      continue;
    }

    const key = keyMatch[1] ?? keyMatch[2] ?? keyMatch[3];
    const rest = keyMatch[4] ?? keyMatch[5] ?? "";
    if (RENDER_KEYS.has(key)) {
      const started = startYamlCommandScalar(rest, keyIndent, lineNumber, file, lines, state);
      scalar.block = started.block;
      scalar.pending = started.pending;
      continue;
    }

    const blockMatch = BLOCK_SCALAR.exec(rest);
    if (blockMatch) {
      scalar.block = {
        indent: keyIndent,
        style: blockMatch[1],
        scanShell: false,
        baseIndent: null,
        lines: [],
      };
    } else if (rest.includes("{")) {
      extractFlowCommands(rest, RENDER_KEYS, lineNumber, file, lines, state);
    }
  }
  flushYamlScalar(scalar, file, lines, state);
}

function stripDockerContinuation(line) {
  const t = line.replace(/[ \t]+$/, "");
  let slashes = 0;
  while (slashes < t.length && t[t.length - 1 - slashes] === "\\") slashes += 1;
  if (slashes % 2 === 1) return { continued: true, text: t.slice(0, -1) };
  return { continued: false, text: line };
}

function consumeHeredoc(lines, startIndex, stripTabs, delimiter) {
  const chunks = [];
  let index = startIndex;
  while (index < lines.length) {
    const raw = lines[index];
    const compare = stripTabs ? raw.replace(/^\t+/, "") : raw;
    if (compare === delimiter) return { nextIndex: index, chunks };
    chunks.push({ line: index + 1, text: raw, sep: "\n" });
    index += 1;
  }
  return { nextIndex: lines.length - 1, chunks };
}

function checkDockerfile(rootDir, state) {
  const fullPath = join(rootDir, "Dockerfile");
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) return;
  const file = "Dockerfile";
  const lines = readFileSync(fullPath, "utf8").split(/\r?\n/);
  const heredocStart = /^<<(-)?(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2(?:\s|$)/;
  const anyHeredoc = /<<(-)?(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2(?:\s|$)/;

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (/^\s*$/.test(raw) || /^\s*#/.test(raw)) continue;

    const instLines = [];
    let current = stripDockerContinuation(raw);
    instLines.push({ line: index + 1, text: current.text });
    while (current.continued && index + 1 < lines.length) {
      index += 1;
      while (index < lines.length && (/^\s*$/.test(lines[index]) || /^\s*#/.test(lines[index]))) {
        index += 1;
      }
      if (index >= lines.length) break;
      current = stripDockerContinuation(lines[index]);
      instLines.push({ line: index + 1, text: current.text });
    }

    const first = instLines[0].text;
    const runMatch = /^\s*RUN(?=\s|$)/i.exec(first);
    if (!runMatch) {
      const joined = instLines.map((item) => item.text).join("");
      const docMatch = anyHeredoc.exec(joined);
      if (docMatch) {
        const res = consumeHeredoc(lines, index + 1, Boolean(docMatch[1]), docMatch[3]);
        index = res.nextIndex;
      }
      continue;
    }

    instLines[0] = { line: instLines[0].line, text: first.slice(runMatch[0].length) };
    const { src, lineAt } = buildSource(instLines);
    let pos = 0;
    while (pos < src.length && (src[pos] === " " || src[pos] === "\t")) pos += 1;
    while (src.startsWith("--", pos)) {
      while (pos < src.length && src[pos] !== " " && src[pos] !== "\t") pos += 1;
      while (pos < src.length && (src[pos] === " " || src[pos] === "\t")) pos += 1;
    }

    const body = src.slice(pos);
    const bodyLineAt = lineAt.slice(pos);
    const docMatch = heredocStart.exec(body);
    if (docMatch) {
      const res = consumeHeredoc(lines, index + 1, Boolean(docMatch[1]), docMatch[3]);
      index = res.nextIndex;
      inspectShellChunks(res.chunks, file, lines, state);
      continue;
    }

    if (body.startsWith("[")) {
      let parsed = null;
      try {
        const candidate = JSON.parse(body);
        if (Array.isArray(candidate) && candidate.every((item) => typeof item === "string")) {
          parsed = candidate;
        }
      } catch {
        parsed = null;
      }
      if (parsed !== null) {
        const line = bodyLineAt[0] ?? instLines[0].line;
        const tokens = parsed.map((value) => ({ value, line }));
        const { onNpmCi, inspectSubshell } = makeShellCallbacks(file, lines, state);
        inspectArgv(tokens, onNpmCi, inspectSubshell);
        continue;
      }
    }

    inspectShellSource(body, bodyLineAt, file, lines, state);
  }
}

export function checkActionPins(rootDir = ".") {
  const files = collectWorkflowFiles(rootDir);
  const state = {
    usesSeen: 0,
    imagesSeen: 0,
    npmCiSeen: 0,
    unpinnedUses: [],
    unpinnedImages: [],
    alpinePostgres: [],
    unsafeNpmCi: [],
  };

  for (const fullPath of files) {
    const file = relative(rootDir, fullPath).replaceAll("\\", "/");
    const lines = readFileSync(fullPath, "utf8").split(/\r?\n/);
    const scalar = { block: null, pending: null };
    const stack = [];

    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index];
      const lineNumber = index + 1;
      const step = stepYamlScalar(scalar, raw, lineNumber, file, lines, state);
      if (step.skip) continue;
      const { indent } = step;
      if (raw[indent] === "#") continue;
      const trimmed = raw.slice(indent);
      if (/^(?:---|\.\.\.)(?:\s|$)/.test(trimmed)) {
        stack.length = 0;
        continue;
      }

      const loc = `${file}:${lineNumber}: ${raw.trim()}`;
      if (/^(?:-\s+)?uses:/.test(trimmed)) {
        state.usesSeen += 1;
        const match = USES.exec(raw);
        const ref = match?.[2] ?? "";
        const comment = (match?.[3] ?? "").trim();
        if (!isValidActionRef(ref, comment)) state.unpinnedUses.push(loc);
      }

      let keyPart = trimmed;
      let keyIndent = indent;
      const isSeqItem = trimmed === "-" || /^-\s+/.test(trimmed);
      if (isSeqItem) {
        popSequenceScope(stack, indent);
        stack.push({ indent, key: null });
        const afterDash = trimmed.slice(1);
        keyPart = afterDash.trimStart();
        keyIndent = indent + 1 + (afterDash.length - keyPart.length);
      }

      const keyMatch = KEY_LINE.exec(keyPart);
      if (!keyMatch) {
        const bareBlock = isSeqItem ? BLOCK_SCALAR.exec(keyPart) : null;
        if (bareBlock) {
          scalar.block = {
            indent,
            style: bareBlock[1],
            scanShell: false,
            baseIndent: null,
            lines: [],
          };
        } else if (isInsideSteps(stack) && keyPart.includes("{")) {
          extractFlowCommands(keyPart, WORKFLOW_RUN_KEYS, lineNumber, file, lines, state);
        }
        continue;
      }

      const key = keyMatch[1] ?? keyMatch[2] ?? keyMatch[3];
      const noSpaceRest = keyMatch[5];
      const rest = keyMatch[4] ?? noSpaceRest ?? "";
      while (stack.length > 0 && stack.at(-1).indent >= keyIndent) stack.pop();

      if (isServiceImageContext(stack, key)) {
        state.imagesSeen += 1;
        if (noSpaceRest !== undefined) {
          state.unpinnedImages.push(loc);
        } else {
          const ref = parseImageValue(rest);
          if (!ref || !IMAGE_DIGEST.test(ref)) state.unpinnedImages.push(loc);
          if (ref && isAlpinePostgres(ref)) state.alpinePostgres.push(loc);
        }
      } else if (isJobOrServiceHeader(stack, key) && hasInlineBody(rest)) {
        state.imagesSeen += 1;
        state.unpinnedImages.push(loc);
      } else if (isStepRunContext(stack, key)) {
        const started = startYamlCommandScalar(rest, keyIndent, lineNumber, file, lines, state);
        scalar.block = started.block;
        scalar.pending = started.pending;
        stack.push({ indent: keyIndent, key });
        continue;
      } else if (isStepsHeader(stack, key) && hasInlineBody(rest)) {
        extractFlowCommands(rest, WORKFLOW_RUN_KEYS, lineNumber, file, lines, state);
      }

      const blockMatch = BLOCK_SCALAR.exec(rest);
      if (blockMatch) {
        scalar.block = {
          indent: keyIndent,
          style: blockMatch[1],
          scanShell: false,
          baseIndent: null,
          lines: [],
        };
      }
      stack.push({ indent: keyIndent, key });
    }
    flushYamlScalar(scalar, file, lines, state);
  }

  checkRenderYaml(rootDir, state);
  checkDockerfile(rootDir, state);

  const messages = [];
  if (state.usesSeen === 0) {
    messages.push(`${PREFIX} found no \`uses:\` lines under .github/; run it from the repo root.`);
  }
  const usesDesc = 'action reference(s) not pinned to a full commit SHA with a "# vX.Y.Z" comment:';
  const imgDesc = 'service image(s) not pinned to a "@sha256:<64-hex>" digest:';
  const alpineDesc = "PostgreSQL service image(s) use -alpine (use Debian postgres:17@sha256:...):";
  const npmCiDesc = 'npm ci command(s) missing "--ignore-scripts":';
  appendViolations(messages, state.unpinnedUses, usesDesc);
  appendViolations(messages, state.unpinnedImages, imgDesc);
  appendViolations(messages, state.alpinePostgres, alpineDesc);
  appendViolations(messages, state.unsafeNpmCi, npmCiDesc);

  const counts = `${state.usesSeen} action references and ${state.imagesSeen} service images`;
  return {
    ok: messages.length === 0,
    usesSeen: state.usesSeen,
    imagesSeen: state.imagesSeen,
    npmCiSeen: state.npmCiSeen,
    unpinnedUses: state.unpinnedUses,
    unpinnedImages: state.unpinnedImages,
    alpinePostgres: state.alpinePostgres,
    unsafeNpmCi: state.unsafeNpmCi,
    summary: `${PREFIX} all ${counts} are pinned.`,
    messages,
  };
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const result = checkActionPins(".");
  if (!result.ok) {
    for (const line of result.messages) console.error(line);
    process.exit(1);
  }
  console.log(result.summary);
}
