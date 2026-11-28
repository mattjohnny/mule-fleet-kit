// Mutation testing: break the implementation on purpose, and require the suite
// to notice.
//
// This exists because v0.1.0 shipped 25 passing tests that constrained almost
// nothing — 12 of 18 deliberate breakages survived them, including "always log
// status 500" and "read the error message as well as the stack". A suite that
// has never been mutation-tested is not evidence, and the fleet's verification
// bar now says so in writing (mule-fleet-docs/standards.md).
//
// Each mutation below is a defect that was either found in review or would be a
// real regression. If any SURVIVES, the suite has a hole at exactly that point.
//
//   node scripts/mutation.mjs

import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classifyMutation } from "./mutation-proof.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = (name) => path.join(root, "src", name);

// Anchors below are written with LF. A Windows checkout stores CRLF, so every
// multi-line anchor would silently miss — and a missed anchor reads as a
// surviving mutation, i.e. a false alarm that hides real ones.
const CRLF = String.fromCharCode(13, 10);
const LF = String.fromCharCode(10);

const MUTATIONS = [
  {
    name: "errorSite reads the message as well as the stack (the data leak)",
    file: "errors.ts",
    from: "  const lines = stackBody(error, stack).split(\"\\n\", MAX_STACK_LINES);",
    to: "  const lines = stack.split(\"\\n\", MAX_STACK_LINES);",
  },
  {
    name: "errorSite accepts any line, not just frames (forgeable site)",
    file: "errors.ts",
    from: '    if (!trimmed.startsWith("at ")) continue;',
    to: '    if (false) continue;',
  },
  {
    name: "crash ownership is decided by listener count again (nobody exits)",
    file: "errors.ts",
    from: "  const ownedElsewhere = foreignOwnerExists(signal);",
    to: "  const ownedElsewhere = process.listenerCount(signal) > 1;",
  },
  {
    name: "installProcessErrorHandlers is no longer idempotent",
    file: "errors.ts",
    from: "  if (processHandlersInstalled) return;\n  processHandlersInstalled = true;",
    to: "",
  },
  {
    name: "error status is always 500",
    file: "errors.ts",
    from: "    const status = intendedStatus(error, res);",
    to: "    const status = 500;",
  },
  {
    name: "error level ignores the status (every 4xx is level:error)",
    file: "errors.ts",
    from: '    logEvent(status >= 500 ? "error" : "warn", "unhandled_error", {',
    to: '    logEvent("error", "unhandled_error", {',
  },
  {
    name: "safeErrorName rejects every app error class",
    file: "errors.ts",
    from: "  return looksLikeClassName(candidate) ? candidate : \"Error\";",
    to: "  return \"Error\";",
  },
  {
    name: "errorFields reads a hostile name before its safety boundary",
    file: "errors.ts",
    from: "export function errorFields(error: unknown): Record<string, unknown> {\n  try {\n    return { error_name: safeErrorName(error), error_site: errorSite(error) };",
    to: "export function errorFields(error: unknown): Record<string, unknown> {\n  const name = (error as { name?: unknown } | null)?.name;\n  try {\n    return { error_name: safeErrorName({ name }), error_site: errorSite(error) };",
  },
  {
    name: "the terminal handler puts the error in the response body (the leak)",
    file: "terminal-error.ts",
    from: "    res.status(status).json({ error: houseMessage(status) });",
    to: "    res.status(status).json({ error: houseMessage(status), detail: String(error) });",
  },
  {
    name: "the terminal handler answers 500 for everything",
    file: "terminal-error.ts",
    from: "    const status = intendedStatus(error, res);",
    to: "    const status = 500;",
  },
  {
    name: "the terminal handler answers over a response that already started",
    file: "terminal-error.ts",
    from: "    if (res.headersSent) {\n      res.destroy();\n      return;\n    }\n\n",
    to: "",
  },
  {
    name: "the framework fingerprint is advertised again",
    file: "terminal-error.ts",
    from: '  app.disable("x-powered-by");\n\n',
    to: "",
  },
  {
    name: "the terminal handler derives its own status (answered drifts from logged)",
    file: "terminal-error.ts",
    from: 'import { intendedStatus } from "./errors.js";',
    to:
      "function intendedStatus(_error: unknown, res: Response): number {\n" +
      "  return res.statusCode >= 400 ? res.statusCode : 500;\n" +
      "}",
  },
  {
    name: "logEvent throws on unserializable values",
    file: "telemetry.ts",
    from: "    return JSON.stringify(payload, safeReplacer()) ?? \"{}\";",
    to: "    return JSON.stringify(payload) ?? \"{}\";",
  },
  {
    name: "caller fields can overwrite the envelope",
    file: "telemetry.ts",
    from: "    payload[RESERVED_FIELDS.has(key) ? `field_${key}` : key] = value;",
    to: "    payload[key] = value;",
  },
  {
    name: "warn goes to stdout",
    file: "telemetry.ts",
    from: "  if (level === \"info\") console.log(line);\n  else console.error(line);",
    to: "  if (level === \"error\") console.error(line);\n  else console.log(line);",
  },
  {
    name: "successful health checks are logged again (the 98% noise)",
    file: "telemetry.ts",
    from: "      if (!aborted && quiet.has(req.path) && res.statusCode < 400) return;",
    to: "      if (false) return;",
  },
  {
    name: "a failing health check is silently dropped",
    file: "telemetry.ts",
    from: "      if (!aborted && quiet.has(req.path) && res.statusCode < 400) return;",
    to: "      if (quiet.has(req.path)) return;",
  },
  {
    name: "aborted requests are not logged",
    file: "telemetry.ts",
    from: '    res.once("close", emit);',
    to: "    void emit;",
  },
  {
    name: "aborted requests are not flagged as aborted",
    file: "telemetry.ts",
    from: "        ...(aborted ? { aborted: true } : {}),",
    to: "",
  },
  {
    name: "the request id header is not set",
    file: "telemetry.ts",
    from: '  res.setHeader("X-Request-ID", id);',
    to: "",
  },
  {
    name: "an inbound request id is ignored",
    file: "telemetry.ts",
    from:
      '  const id =\n    requestId(res) || requestHeader(req, "x-request-id") || crypto.randomUUID();',
    to: "  const id = requestId(res) || crypto.randomUUID();",
  },
  {
    name: "request telemetry replaces an earlier probe correlation id",
    file: "telemetry.ts",
    from:
      '  const id =\n    requestId(res) || requestHeader(req, "x-request-id") || crypto.randomUUID();',
    to:
      '  const id =\n    requestHeader(req, "x-request-id") || crypto.randomUUID();',
  },
  {
    name: "one request logs two lines",
    file: "telemetry.ts",
    from: "      if (settled) return;\n      settled = true;",
    to: "      settled = true;",
  },
  {
    name: "the heartbeat is pinged even when the job failed",
    file: "jobs.ts",
    from: "    await pingHeartbeat(options.heartbeatUrl, job);\n    return result;",
    to: "    return result;",
    extra: {
      from: '      duration_ms: Date.now() - started,\n      ...errorFields(error),\n    });\n    throw error;',
      to: '      duration_ms: Date.now() - started,\n      ...errorFields(error),\n    });\n    await pingHeartbeat(options.heartbeatUrl, job);\n    throw error;',
    },
  },
  {
    name: "path secrets are no longer redacted (capability tokens in logs)",
    file: "telemetry.ts",
    from: "        path: redactPath(req.path),",
    to: "        path: req.path,",
  },
  {
    name: "redactPath eats ordinary readable paths",
    file: "telemetry.ts",
    from: "  if (segment.length < 24) return false;",
    to: "  if (segment.length < 4) return false;",
  },
  {
    name: "the heartbeat sends GET instead of POST",
    file: "jobs.ts",
    from: '      method: "POST",',
    to: '      method: "GET",',
  },
  {
    name: "pingHeartbeat can reject",
    file: "jobs.ts",
    from: "  } catch (error) {\n    // The URL carries a heartbeat token, so it is never logged — only the fact.\n    logEvent(\"warn\", \"heartbeat_ping_failed\", { job, ...errorFields(error) });",
    to: "  } catch (error) {\n    throw error;\n    logEvent(\"warn\", \"heartbeat_ping_failed\", { job, ...errorFields(error) });",
  },
  {
    name: "runTrackedJob swallows the job's error instead of re-throwing",
    file: "jobs.ts",
    from: "    throw error;\n  }\n}",
    to: "    return undefined as T;\n  }\n}",
  },
  {
    name: "Render trusts a caller-prepended forwarding hop",
    file: "caller-attribution.ts",
    from: "const RENDER_TRUSTED_PROXY_HOPS = 2;",
    to: "const RENDER_TRUSTED_PROXY_HOPS = 3;",
  },
  {
    name: "caller addresses bypass maintained normalization",
    file: "caller-attribution.ts",
    from:
      '    const selected = ipKeyGenerator(\n      request.ip || request.socket.remoteAddress || "unknown",\n    );',
    to:
      '    const selected = request.ip || request.socket.remoteAddress || "unknown";',
  },
  {
    name: "missing caller addresses split into random buckets",
    file: "caller-attribution.ts",
    from: '      request.ip || request.socket.remoteAddress || "unknown",',
    to: "      request.ip || request.socket.remoteAddress || crypto.randomUUID(),",
  },
  {
    name: "conflicting proxy configuration is accepted",
    file: "caller-attribution.ts",
    from:
      "  if (existingTrust !== false && existingTrust !== RENDER_TRUSTED_PROXY_HOPS) {",
    to: "  if (false) {",
  },
  {
    name: "an exactly empty probe credential crashes startup again (D23)",
    file: "caller-attribution.ts",
    from: '  const configuredProbeKey = options.probeKey === "" ? undefined : options.probeKey;',
    to: "  const configuredProbeKey = options.probeKey;",
  },
  {
    name: "the valid 32-character probe credential boundary is rejected",
    file: "caller-attribution.ts",
    from: "probeKey.length < 32",
    to: "probeKey.length <= 32",
  },
  {
    name: "configured probe credentials no longer trim surrounding whitespace",
    file: "caller-attribution.ts",
    from: "  const probeKey = configuredProbeKey?.trim();",
    to: "  const probeKey = configuredProbeKey;",
  },
  {
    name: "an unsafe probe credential is accepted",
    file: "caller-attribution.ts",
    from:
      "  if (configuredProbeKey !== undefined && (!probeKey || probeKey.length < 32)) {",
    to: "  if (false) {",
  },
  {
    name: "the missing probe credential warning is suppressed",
    file: "caller-attribution.ts",
    from: "  if (!probeKey) {",
    to: "  if (false) {",
  },
  {
    name: "a same-length incorrect probe credential is authorized",
    file: "caller-attribution.ts",
    from: "    crypto.timingSafeEqual(suppliedBytes, expectedBytes)",
    to: "    true",
  },
  {
    name: "authorized probe telemetry leaks the selected caller address",
    file: "caller-attribution.ts",
    from: "    selected_key_ref: opaqueReference(selected),",
    to: "    selected_key_ref: selected,",
  },
  {
    name: "authorized probe telemetry cannot correlate to its request",
    file: "caller-attribution.ts",
    from: "    request_id: requestIdValue,",
    to: "",
  },
  {
    name: "authorized probe telemetry accepts an unbounded forwarding chain",
    file: "caller-attribution.ts",
    from: "    .filter(Boolean)\n    .slice(-8);",
    to: "    .filter(Boolean);",
  },
  {
    name: "installer-only apps cannot produce authorized probe evidence",
    file: "caller-attribution.ts",
    from: '  if (probeKey) {\n    app.use((request, response, next) => {',
    to: '  if (probeKey && Boolean(false)) {\n    app.use((request, response, next) => {',
  },
  {
    name: "probe authorization is revealed by the request-id response header",
    file: "caller-attribution.ts",
    from: "      const requestIdValue = ensureRequestId(request, response);",
    to:
      '      const requestIdValue = probeAuthorized(request, probeKey)\n        ? ensureRequestId(request, response)\n        : "";',
  },
  {
    name: "caller-key consumers collapse every caller into one limiter bucket",
    file: "caller-attribution.ts",
    from: "    return selected;",
    to: '    return "one-caller";',
  },
  {
    name: "the business day turns over at 3 a.m., not 4 a.m.",
    file: "calendar.ts",
    from: "const BOUNDARY_HOUR = 4;",
    to: "const BOUNDARY_HOUR = 3;",
  },
  {
    name: "4 a.m. exactly still counts as the day before",
    file: "calendar.ts",
    from: "  const before = Number(parts.hour) < BOUNDARY_HOUR;",
    to: "  const before = Number(parts.hour) <= BOUNDARY_HOUR;",
  },
  {
    name: "the business day ignores daylight time (fixed EST)",
    file: "calendar.ts",
    from: "  timeZone: ZONE,",
    to: '  timeZone: "Etc/GMT+5",',
  },
  {
    name: "a pre-filled period ends a day late (29 days, overlapping the next)",
    file: "calendar.ts",
    from: "      end: toDay(start + (PERIOD_DAYS - 1) * DAY_MS),",
    to: "      end: toDay(start + PERIOD_DAYS * DAY_MS),",
  },
  {
    name: "a fiscal year can be pre-filled from a day that is not a Tuesday",
    file: "calendar.ts",
    from: "  if (new Date(first).getUTCDay() !== TUESDAY) {",
    to: "  if (false) {",
  },
  {
    name: "a fiscal year is named by the year it starts in",
    file: "calendar.ts",
    from: "  return Number(periods[periods.length - 1].end.slice(0, 4));",
    to: "  return Number(periods[0].start.slice(0, 4));",
  },
  {
    name: "a business day that is not a real date is accepted",
    file: "calendar.ts",
    from: "  if (!Number.isFinite(ms) || toDay(ms) !== day) {",
    to: "  if (!Number.isFinite(ms)) {",
  },
  {
    name: "the 53rd week adds six days, not seven",
    file: "calendar.ts",
    from: "const WEEK_53_DAYS = 7;",
    to: "const WEEK_53_DAYS = 6;",
  },
  {
    name: "the 53rd week moves every period, not only P13's end",
    file: "calendar.ts",
    from: "  return fiscalYearOf([...periods.slice(0, PERIODS - 1), longer]);",
    to:
      "  return fiscalYearOf(periods.map((p) => ({ ...p, start: toDay(parseDay(p.start, \"x\") + WEEK_53_DAYS * DAY_MS), end: toDay(parseDay(p.end, \"x\") + WEEK_53_DAYS * DAY_MS) })));",
  },
  {
    name: "a 53rd week can be added twice",
    file: "calendar.ts",
    from: "  if (p13End - parseDay(p13.start, \"addWeek53\") + DAY_MS > PERIOD_DAYS * DAY_MS) {",
    to: "  if (false) {",
  },
  {
    name: "a period's last Monday belongs to the next period",
    file: "calendar.ts",
    from: "  const period = span.periods.find((candidate) => parseDay(candidate.end, \"periodOf\") >= target)!;",
    to: "  const period = span.periods.find((candidate) => parseDay(candidate.end, \"periodOf\") > target) ?? span.periods[0];",
  },
  {
    name: "a calendar with overlapping fiscal years is accepted",
    file: "calendar.ts",
    from: "    if (index > 0 && span.start <= spans[index - 1].end) {",
    to: "    if (false) {",
  },
  {
    name: "a stored fiscal year with the wrong name is answered as-is",
    file: "calendar.ts",
    from: "  if (fiscalYear !== yearEndingIn(periods as readonly Period[])) {",
    to: "  if (false) {",
  },
  {
    name: "a new fiscal year shares the caller's period objects",
    file: "calendar.ts",
    from: "    periods: Object.freeze(periods.map(({ period, start, end }) => Object.freeze({ period, start, end }))),",
    to: "    periods: Object.freeze(periods),",
  },
  {
    name: "a fiscal year with a gap or overlap between periods is accepted",
    file: "calendar.ts",
    from: "    if (previousEnd !== undefined && start !== previousEnd + DAY_MS) {",
    to: "    if (false) {",
  },
  {
    name: "the audit constructor reads the clock instead of the time it is given",
    file: "audit-event.ts",
    from: "  return build(record, at.toISOString());",
    to: "  return build(record, new Date().toISOString());",
  },
  {
    name: "an audit actor of any kind is accepted",
    file: "audit-event.ts",
    from: "  if (kind !== \"person\" && kind !== \"system\") {",
    to: "  if (false) {",
  },
  {
    name: "an audit action is not checked",
    file: "audit-event.ts",
    from: "  const action = token(record.action, \"action\");",
    to: "  const action = record.action as string;",
  },
  {
    name: "an audit subject location is not checked",
    file: "audit-event.ts",
    from: "    location: location === undefined || location === null ? null : token(location, \"location\"),",
    to: "    location: (location ?? null) as string | null,",
  },
  {
    name: "an audit event that records no figure on either side is accepted",
    file: "audit-event.ts",
    from: "  if (before.kind === \"none\" && after.kind === \"none\") {",
    to: "  if (false) {",
  },
  {
    name: "an audit correlation ID of any text is accepted",
    file: "audit-event.ts",
    from: "  if (!CORRELATION.test(correlationId)) {",
    to: "  if (!correlationId) {",
  },
  {
    name: "audit IDs may carry control characters",
    file: "audit-event.ts",
    from: "  if (!raw.trim() || raw.length > MAX_ID || CONTROL.test(raw)) {",
    to: "  if (!raw.trim() || raw.length > MAX_ID) {",
  },
  {
    name: "an all-space audit ID is accepted",
    file: "audit-event.ts",
    from: "  if (!raw.trim() || raw.length > MAX_ID || CONTROL.test(raw)) {",
    to: "  if (!raw || raw.length > MAX_ID || CONTROL.test(raw)) {",
  },
  {
    name: "an audit value may hold NaN or Infinity",
    file: "audit-event.ts",
    from: "    if (!Number.isFinite(value)) throw new RangeError(`An audit event's ${name} must hold finite numbers`);",
    to: "    if (false) throw new RangeError(`An audit event's ${name} must hold finite numbers`);",
  },
  {
    name: "an audit value may hold a Date or class instance",
    file: "audit-event.ts",
    from: "  if (proto !== Object.prototype && proto !== null) {",
    to: "  if (false) {",
  },
  {
    name: "audit detail may carry a secret-named key",
    file: "audit-event.ts",
    from: "  if (leak) throw new RangeError(",
    to: "  if (false) throw new RangeError(",
  },
  {
    name: "the audit detail leak guard does not look inside nested objects",
    file: "audit-event.ts",
    from: "      const found = leakingKey(item, [...path, key]);",
    to: "      const found = null;",
  },
  {
    name: "an audit input or stored event may carry an unknown field",
    file: "audit-event.ts",
    from: "    if (!allowed.includes(key)) throw new RangeError(",
    to: "    if (false) throw new RangeError(",
  },
  {
    name: "the audit event is not frozen",
    file: "audit-event.ts",
    from: "    Object.freeze(value);\n  }\n  return value;",
    to: "  }\n  return value;",
  },
  {
    name: "the audit event shares the caller's detail object",
    file: "audit-event.ts",
    from: "  return jsonCopy(raw, \"detail\", 0) as { readonly [key: string]: AuditJson };",
    to: "  return raw as { readonly [key: string]: AuditJson };",
  },
  {
    name: "the audit event shares the caller's figure",
    file: "audit-event.ts",
    from: "      return { kind: \"value\", value: jsonCopy(state.value, side, 0) };",
    to: "      return { kind: \"value\", value: state.value as AuditJson };",
  },
  {
    name: "canonical audit JSON keeps keys in insertion order",
    file: "audit-event.ts",
    from: "  const entries = Object.keys(value)\n    .sort()\n",
    to: "  const entries = Object.keys(value)\n",
  },
  {
    name: "auditHash digests plain JSON, so key order changes the hash",
    file: "audit-event.ts",
    from: "  const digest = crypto.createHash(\"sha256\").update(canonicalJson(copy), \"utf8\").digest(\"hex\");",
    to: "  const digest = crypto.createHash(\"sha256\").update(JSON.stringify(copy), \"utf8\").digest(\"hex\");",
  },
  {
    name: "readAuditEvent accepts another shape version",
    file: "audit-event.ts",
    from: "  if (record.shape !== AUDIT_EVENT_SHAPE) {",
    to: "  if (false) {",
  },
  {
    name: "readAuditEvent accepts a non-canonical time",
    file: "audit-event.ts",
    from: "  if (typeof occurredAt !== \"string\" || !isCanonicalInstant(occurredAt)) {",
    to: "  if (typeof occurredAt !== \"string\") {",
  },
  {
    name: "an audit hash digest of any text is accepted",
    file: "audit-event.ts",
    from: "      if (state.algorithm !== \"sha256\" || typeof state.digest !== \"string\" || !DIGEST.test(state.digest)) {",
    to: "      if (state.algorithm !== \"sha256\" || typeof state.digest !== \"string\") {",
  },
  {
    name: "auditCorrelationId invents an ID when the request has none",
    file: "audit-event.ts",
    from: "  if (!id) throw new RangeError(\"No request ID on this response; install request telemetry before the routes\");",
    to: "  if (!id) return crypto.randomUUID();",
  },
  {
    name: "an audit reason of any length is accepted",
    file: "audit-event.ts",
    from: "  if (raw.length > MAX_REASON || REASON_CONTROL.test(raw)) {",
    to: "  if (REASON_CONTROL.test(raw)) {",
  },
  {
    name: "an audit event of any size is accepted",
    file: "audit-event.ts",
    from: "  if (Buffer.byteLength(canonicalAuditJson(event), \"utf8\") > MAX_EVENT_BYTES) {",
    to: "  if (false) {",
  },
  {
    name: "an absent audit reason becomes empty text instead of null",
    file: "audit-event.ts",
    from: "  if (raw === undefined || raw === null) return null;",
    to: "  if (raw === undefined || raw === null) return \"\";",
  },
];

// Keep evidence outside the package, and never overwrite an earlier campaign.
const evidence = process.env.MULE_MUTATION_PROOF_DIR
  ? path.resolve(process.env.MULE_MUTATION_PROOF_DIR)
  : fs.mkdtempSync(path.join(os.tmpdir(), "fleet-kit-mutations-"));
fs.mkdirSync(evidence, { recursive: true });
assert.equal(fs.readdirSync(evidence).length, 0, "mutation evidence directory must be empty");
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const save = (name, value) => fs.writeFileSync(path.join(evidence, name), JSON.stringify(value, null, 2) + "\n");
const originals = new Map([...new Set(MUTATIONS.map((mutation) => mutation.file))]
  .map((name) => [file(name), fs.readFileSync(file(name))]));
const emitted = new Map(fs.readdirSync(path.join(root, "dist"))
  .map((name) => path.join(root, "dist", name))
  .map((name) => [name, fs.readFileSync(name)]));
function restore(files = originals) {
  for (const [name, bytes] of files) {
    if (!fs.existsSync(name) || !fs.readFileSync(name).equals(bytes)) {
      fs.mkdirSync(path.dirname(name), { recursive: true });
      fs.writeFileSync(name, bytes);
    }
  }
}
let completed = false;
process.on("exit", () => {
  if (!completed) { restore(); restore(emitted); }
});
for (const [signal, status] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    restore();
    restore(emitted);
    save("interrupted.json", { signal, status, restored: true });
    process.exit(status);
  });
}

function run(name, command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root, encoding: "utf8", stdio: "pipe", timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024, ...options,
  });
  const record = {
    command, args, status: result.status, signal: result.signal,
    errorCode: result.error?.code ?? null, error: result.error?.stack ?? null,
  };
  const output = `$ ${command} ${args.join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}\n${JSON.stringify(record)}\n`;
  fs.writeFileSync(path.join(evidence, `${name}.log`), output);
  save(`${name}.json`, record);
  // CI retains diagnostics even when its temporary filesystem disappears.
  process.stdout.write(output);
  return record;
}
function build(name) {
  return run(name, "npm", ["run", "build"], { shell: process.platform === "win32" });
}
function suite(name) {
  const buildRecord = build(`${name}-build`);
  if (buildRecord.status !== 0 || buildRecord.signal || buildRecord.error) {
    return classifyMutation(buildRecord, null, []);
  }
  const eventPath = path.join(evidence, `${name}-events.jsonl`);
  const testRecord = run(`${name}-tests`, process.execPath, [
    "--test", "--test-reporter=tap",
    `--test-reporter=${pathToFileURL(path.join(root, "scripts/mutation-events.mjs")).href}`,
    "--test-reporter-destination=stdout", `--test-reporter-destination=${eventPath}`,
    "test/express.test.js", "test/fatal.test.js", "test/hygiene.test.js",
    "test/jobs.test.js", "test/streams.test.js", "test/caller-attribution.test.js",
    "test/terminal-error.test.js", "test/calendar.test.js",
    "test/audit-event.test.js",
  ]);
  let events;
  try {
    const raw = fs.readFileSync(eventPath, "utf8");
    process.stdout.write(raw);
    events = raw.trim().split("\n").map((line) => JSON.parse(line));
  } catch (error) {
    fs.writeFileSync(path.join(evidence, `${name}-event-error.log`), String(error.stack));
    return { outcome: "invalid", reason: "test event stream could not be read or parsed" };
  }
  return classifyMutation(buildRecord, testRecord, events);
}

const results = [];
let baseline;
let restoredBuild;
let fatalError;
console.log(`Mutation evidence: ${evidence}`);
save("runtime.json", { node: process.version, platform: process.platform, versions: process.versions });
save("original-hashes.json", Object.fromEntries([...originals].map(([name, bytes]) => [path.relative(root, name), sha256(bytes)])));
try {
  baseline = suite("baseline");
  assert.equal(baseline.outcome, "survived", `baseline must pass: ${baseline.reason}`);
  for (const [index, mutation] of MUTATIONS.entries()) {
    restore();
    const name = `mutation-${String(index + 1).padStart(2, "0")}`;
    const target = file(mutation.file);
    let text = originals.get(target).toString("utf8").split(CRLF).join(LF);
    try {
      for (const replacement of [mutation, ...(mutation.extra ? [mutation.extra] : [])]) {
        assert.equal(text.split(replacement.from).length, 2, "mutation anchor must occur exactly once");
        text = text.replace(replacement.from, replacement.to);
      }
      assert.notEqual(sha256(text), sha256(originals.get(target)), "mutation must change source");
      fs.writeFileSync(target, text);
      fs.writeFileSync(path.join(evidence, `${name}-${mutation.file}`), text);
      const diff = run(`${name}-diff`, "git", ["-c", `safe.directory=${root.replaceAll("\\", "/")}`, "diff", "--", "src"]);
      assert.equal(diff.status, 0, "applied diff must be recorded");
      assert.equal(diff.error, null);
      assert.equal(diff.signal, null);
      results.push({ name: mutation.name, evidence: name, mutatedHash: sha256(text), ...suite(name) });
    } catch (error) {
      fs.writeFileSync(path.join(evidence, `${name}-runner-error.log`), String(error.stack));
      results.push({ name: mutation.name, evidence: name, outcome: "invalid", reason: String(error) });
    } finally {
      restore();
      results.at(-1).restoredHash = sha256(fs.readFileSync(target));
      assert.deepEqual(fs.readFileSync(target), originals.get(target), "source must be restored");
      save("results.json", results);
    }
    console.log(`${results.at(-1).outcome}: ${mutation.name} (${results.at(-1).reason})`);
  }
} catch (error) {
  fatalError = String(error.stack);
  console.error(fatalError);
} finally {
  restore();
  restoredBuild = build("restored-build");
  const restoration = [...originals].map(([name, bytes]) => ({
    path: path.relative(root, name), originalHash: sha256(bytes),
    restoredHash: sha256(fs.readFileSync(name)), identical: fs.readFileSync(name).equals(bytes),
  }));
  const emittedRestoration = [...emitted].map(([name, bytes]) => ({
    path: path.relative(root, name), originalHash: sha256(bytes),
    restoredHash: fs.existsSync(name) ? sha256(fs.readFileSync(name)) : null,
    identical: fs.existsSync(name) && fs.readFileSync(name).equals(bytes),
  }));
  save("restoration.json", { sources: restoration, emitted: emittedRestoration, build: restoredBuild });
  assert.ok(restoration.every((entry) => entry.identical), "all source bytes must be restored");
  completed = restoredBuild.status === 0 && !restoredBuild.signal && !restoredBuild.error
    && emittedRestoration.every((entry) => entry.identical);
  if (!completed) console.error("Restored build or emitted-byte restoration failed; see restoration.json");
}
const killed = results.filter((result) => result.outcome === "killed").length;
const success = !fatalError && baseline?.outcome === "survived" && completed
  && results.length === MUTATIONS.length && killed === MUTATIONS.length;
save("summary.json", { success, total: MUTATIONS.length, killed, baseline, restoredBuild, fatalError, results });
console.log(`\n${killed}/${MUTATIONS.length} assertion-backed kills. Evidence: ${evidence}`);
if (!success) {
  for (const result of results.filter((result) => result.outcome !== "killed")) {
    console.error(`${result.outcome}: ${result.name}: ${result.reason}`);
  }
  process.exitCode = 1;
}
