// Supply-chain ratchet: every GitHub Actions `uses:` is pinned to a full commit SHA and names
// its release, and every `services.*.image` is pinned to a `@sha256:` digest (never `-alpine`
// PostgreSQL). Fleet rule: mule-fleet-docs jobs.md items 58 & 77. Keep this file byte-identical
// across the fleet; change it in every repo or none.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PREFIX = "check-action-pins:";
const USES = /^\s*(?:-\s+)?uses:\s*(['"]?)([^'"\s#]+)\1\s*(#.*)?$/;
const PINNED = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const NAMED = /^#\s+v\d+(?:\.\d+\.\d+)?\b/;
const DOCKER_ACTION = /^docker:\/\/\S+@sha256:[0-9a-f]{64}$/;
const IMAGE_PREFIX = "(?:[A-Za-z0-9][\\w.-]*(?::\\d+)?\\/)?";
const IMAGE_PATH = "[A-Za-z0-9][\\w.-]*(?:\\/[A-Za-z0-9][\\w.-]*)*(?::[\\w][\\w.-]*)?";
const IMAGE_DIGEST = new RegExp(`^${IMAGE_PREFIX}${IMAGE_PATH}@sha256:[0-9a-f]{64}$`);
const BLOCK_SCALAR = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?\s*(?:#.*)?$/;
const KEY_LINE = /^(?:(['"])([^'"]+)\1|([^\s:#]+))\s*:(?:\s+(.*)|(['"{[].*)|\s*)$/;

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
  return PINNED.test(ref) && NAMED.test(comment);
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
  if (key !== "image") return false;
  if (stack.length === 4) return stack[0].key === "jobs" && stack[2].key === "services";
  return stack.length === 2 && stack[0].key === "services";
}

function isServiceMapHeader(stack, key) {
  if (key === "services") {
    return (stack.length === 2 && stack[0].key === "jobs") || stack.length === 0;
  }
  if (stack.length === 3) return stack[0].key === "jobs" && stack[2].key === "services";
  return stack.length === 1 && stack[0].key === "services";
}

function hasInlineBody(rest) {
  const cleaned = rest.replace(/\s+#.*$/, "").trim();
  if (!cleaned || cleaned.startsWith("#")) return false;
  return cleaned !== "{}";
}

function popSequenceScope(stack, indent) {
  while (stack.length > 0) {
    const top = stack.at(-1);
    if (top.indent > indent || (top.indent === indent && top.key === "-")) stack.pop();
    else break;
  }
}

function appendViolations(messages, items, description) {
  if (items.length === 0) return;
  messages.push(`${PREFIX} ${items.length} ${description}`);
  for (const item of items) messages.push(`  ${item}`);
}

export function checkActionPins(rootDir = ".") {
  const files = collectWorkflowFiles(rootDir);
  let usesSeen = 0;
  let imagesSeen = 0;
  const unpinnedUses = [];
  const unpinnedImages = [];
  const alpinePostgres = [];

  for (const fullPath of files) {
    const file = relative(rootDir, fullPath).replaceAll("\\", "/");
    const lines = readFileSync(fullPath, "utf8").split(/\r?\n/);
    let blockIndent = null;
    const stack = [];

    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index];
      if (/^\s*$/.test(raw)) continue;
      const indent = raw.search(/\S/);
      if (blockIndent !== null) {
        if (indent > blockIndent) continue;
        blockIndent = null;
      }
      if (raw[indent] === "#") continue;
      const trimmed = raw.slice(indent);
      if (/^(?:---|\.\.\.)(?:\s|$)/.test(trimmed)) {
        stack.length = 0;
        continue;
      }

      let keyPart = trimmed;
      let keyIndent = indent;
      const isSeqItem = trimmed === "-" || /^-\s+/.test(trimmed);
      if (isSeqItem) {
        popSequenceScope(stack, indent);
        stack.push({ indent, key: "-" });
        const afterDash = trimmed.slice(1);
        keyPart = afterDash.trimStart();
        keyIndent = indent + 1 + (afterDash.length - keyPart.length);
      }

      const keyMatch = KEY_LINE.exec(keyPart);
      if (!keyMatch) {
        if (isSeqItem && BLOCK_SCALAR.test(keyPart)) blockIndent = indent;
        continue;
      }

      const key = keyMatch[2] ?? keyMatch[3];
      const rest = keyMatch[4] ?? keyMatch[5] ?? "";
      while (stack.length > 0 && stack.at(-1).indent >= keyIndent) stack.pop();

      const loc = `${file}:${index + 1}: ${trimmed}`;
      if (key === "uses") {
        usesSeen += 1;
        const match = USES.exec(raw);
        const ref = match?.[2] ?? "";
        const comment = (match?.[3] ?? "").trim();
        if (!isValidActionRef(ref, comment)) unpinnedUses.push(loc);
      } else if (isServiceImageContext(stack, key)) {
        imagesSeen += 1;
        const ref = parseImageValue(rest);
        if (!ref || !IMAGE_DIGEST.test(ref)) unpinnedImages.push(loc);
        if (ref && isAlpinePostgres(ref)) alpinePostgres.push(loc);
      } else if (isServiceMapHeader(stack, key) && hasInlineBody(rest)) {
        imagesSeen += 1;
        unpinnedImages.push(loc);
      }

      if (BLOCK_SCALAR.test(rest)) blockIndent = keyIndent;
      stack.push({ indent: keyIndent, key });
    }
  }

  const messages = [];
  if (usesSeen === 0) {
    messages.push(`${PREFIX} found no \`uses:\` lines under .github/; run it from the repo root.`);
  }
  const usesDesc = 'action reference(s) not pinned to a full commit SHA with a "# vX.Y.Z" comment:';
  const imgDesc = 'service image(s) not pinned to a "@sha256:<64-hex>" digest:';
  const alpineDesc = "PostgreSQL service image(s) use -alpine (use Debian postgres:17@sha256:...):";
  appendViolations(messages, unpinnedUses, usesDesc);
  appendViolations(messages, unpinnedImages, imgDesc);
  appendViolations(messages, alpinePostgres, alpineDesc);

  const counts = `${usesSeen} action references and ${imagesSeen} service images`;
  return {
    ok: messages.length === 0,
    usesSeen,
    imagesSeen,
    unpinnedUses,
    unpinnedImages,
    alpinePostgres,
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
