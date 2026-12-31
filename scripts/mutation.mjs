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
const file = (name) => path.join(root, name === "package.json" ? "" : "src", name);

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
    from: "    if (res.headersSent) {\n      if (onHeadersSent !== undefined) runHeadersSentHook(onHeadersSent, res);\n      res.destroy();\n      return;\n    }\n\n",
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
  // --- 0.7.0: onHeadersSent (fleet-kit-to-standard ticket 08) ---
  {
    name: "the terminal handler never calls onHeadersSent (drain token leaks)",
    file: "terminal-error.ts",
    from: "      if (onHeadersSent !== undefined) runHeadersSentHook(onHeadersSent, res);\n",
    to: "",
  },
  {
    name: "onHeadersSent runs after the socket is destroyed, not before",
    file: "terminal-error.ts",
    from: "      if (onHeadersSent !== undefined) runHeadersSentHook(onHeadersSent, res);\n      res.destroy();",
    to: "      res.destroy();\n      if (onHeadersSent !== undefined) runHeadersSentHook(onHeadersSent, res);",
  },
  {
    name: "onHeadersSent also runs for a response that can still be answered",
    file: "terminal-error.ts",
    from: "    if (res.headersSent) {\n      if (onHeadersSent !== undefined) runHeadersSentHook(onHeadersSent, res);\n",
    to: "    if (onHeadersSent !== undefined) runHeadersSentHook(onHeadersSent, res);\n    if (res.headersSent) {\n",
  },
  {
    name: "a throwing onHeadersSent escapes the terminal handler",
    file: "terminal-error.ts",
    from: "  try {\n    returned = hook(res);\n  } catch {\n    reportHookFailure(res);\n    return;\n  }",
    to: "  returned = hook(res);",
  },
  {
    name: "a throwing onHeadersSent leaves the socket open",
    file: "terminal-error.ts",
    from: "      if (onHeadersSent !== undefined) runHeadersSentHook(onHeadersSent, res);\n      res.destroy();",
    to: "      if (onHeadersSent !== undefined) {\n        try { onHeadersSent(res); } catch { reportHookFailure(res); return; }\n      }\n      res.destroy();",
  },
  {
    name: "a throwing onHeadersSent is logged with its message (the leak)",
    file: "terminal-error.ts",
    from: "  } catch {\n    reportHookFailure(res);\n    return;\n  }",
    to: "  } catch (hookError) {\n    logEvent(\"error\", \"terminal_error_hook_failed\", { request_id: requestId(res), error_message: String((hookError as Error)?.message) });\n    return;\n  }",
  },
  {
    name: "a throwing onHeadersSent is swallowed without a line",
    file: "terminal-error.ts",
    from: "    logEvent(\"error\", \"terminal_error_hook_failed\", id === undefined ? {} : { request_id: id });",
    to: "    void id;",
  },
  {
    name: "an onHeadersSent that returns a rejected promise is not watched",
    file: "terminal-error.ts",
    from: "        then.call(returned, undefined, () => reportHookFailure(res));",
    to: "        void then;",
  },
  {
    name: "a non-function onHeadersSent is accepted at install",
    file: "terminal-error.ts",
    from: "  if (onHeadersSent !== undefined && typeof onHeadersSent !== \"function\") {",
    to: "  if (false) {",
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
    from: "      if (!aborted && quiet.has(loggedPath) && res.statusCode < 400) return;",
    to: "      if (false) return;",
  },
  {
    name: "a failing health check is silently dropped",
    file: "telemetry.ts",
    from: "      if (!aborted && quiet.has(loggedPath) && res.statusCode < 400) return;",
    to: "      if (quiet.has(loggedPath)) return;",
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
    name: "telemetry adopts a well-formed inbound X-Request-ID instead of minting a server UUID",
    file: "telemetry.ts",
    from: "        : crypto.randomUUID();",
    to: '        : isWellFormedRequestId(_req.get("x-request-id")) ? _req.get("x-request-id")! : crypto.randomUUID();',
  },
  {
    name: "request telemetry replaces an earlier probe correlation id",
    file: "telemetry.ts",
    from: "      : preset !== undefined\n",
    to: "      : preset === \"never-a-preset-id\"\n",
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
    name: "http_request logs the raw caller path instead of the route pattern",
    file: "telemetry.ts",
    from: "        path: loggedPath,",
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
    from: "const torontoParts = new Intl.DateTimeFormat(\"en-CA\", {\n  timeZone: ZONE,",
    to: "const torontoParts = new Intl.DateTimeFormat(\"en-CA\", {\n  timeZone: \"Etc/GMT+5\",",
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
  // --- 0.7.0: businessDayBounds (fleet-kit-to-standard ticket 08) ---
  {
    name: "a business day's end is its start plus 24 hours (ignores DST)",
    file: "calendar.ts",
    from: "  return Object.freeze({ start: new Date(start), end: new Date(end) });",
    to: "  return Object.freeze({ start: new Date(start), end: new Date(start + DAY_MS) });",
  },
  {
    name: "a business day starts at 4 a.m. EST all year (fixed offset, not the wall clock)",
    file: "calendar.ts",
    from: "  const start = torontoWallClock(midnight + BOUNDARY_HOUR * HOUR_MS);",
    to: "  const start = midnight + BOUNDARY_HOUR * HOUR_MS + 5 * HOUR_MS;",
  },
  {
    name: "the bounds solver stops after one correction and does not check it",
    file: "calendar.ts",
    from: "const SOLVE_STEPS = 4;",
    to: "const SOLVE_STEPS = 1;",
    extra: {
      from: "  throw new RangeError(\"businessDayBounds: Toronto has no single 4 a.m. on that date\");",
      to: "  return guess;",
    },
  },
  {
    name: "the bounds solver reads only the hour (whole-hour offsets assumed)",
    file: "calendar.ts",
    from: "  wall.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second), 0);",
    to: "  wall.setUTCHours(Number(parts.hour), 0, 0, 0);",
    extra: {
      from: "    if (read === wall) return guess;",
      to: "    if (read === wall || step === SOLVE_STEPS - 1) return guess;",
    },
  },
  {
    name: "a business day's start is one millisecond late (not inclusive)",
    file: "calendar.ts",
    from: "  return Object.freeze({ start: new Date(start), end: new Date(end) });",
    to: "  return Object.freeze({ start: new Date(start + 1), end: new Date(end) });",
  },
  {
    name: "businessDayBounds accepts days outside 1000-01-01 to 9999-12-30",
    file: "calendar.ts",
    from: "  if (midnight < FIRST_BUSINESS_DAY || midnight > LAST_BOUNDED_DAY) {",
    to: "  if (false) {",
  },
  {
    name: "businessDayBounds shares one cached result between calls",
    file: "calendar.ts",
    from: "export function businessDayBounds(day: BusinessDay): BusinessDayBounds {\n",
    to: "const boundsCache = new Map<string, BusinessDayBounds>();\nexport function businessDayBounds(day: BusinessDay): BusinessDayBounds {\n  const cached = boundsCache.get(day);\n  if (cached) return cached;\n",
    extra: {
      from: "  return Object.freeze({ start: new Date(start), end: new Date(end) });",
      to: "  const result = Object.freeze({ start: new Date(start), end: new Date(end) });\n  boundsCache.set(day, result);\n  return result;",
    },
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
    from: "  return Date.prototype.toISOString.call(new Date(ms));",
    to: "  return new Date().toISOString();",
  },
  {
    name: "the audit time comes from the caller's own getTime",
    file: "audit-event.ts",
    from: "    ms = Date.prototype.getTime.call(at);",
    to: "    ms = (at as Date).getTime();",
  },
  {
    name: "an audit time outside four-digit years is accepted",
    file: "audit-event.ts",
    from: "  if (!(ms >= MIN_TIME && ms <= MAX_TIME)) {",
    to: "  if (!Number.isFinite(ms)) {",
  },
  {
    name: "readAuditEvent accepts a stored time outside four-digit years",
    file: "audit-event.ts",
    from: "  return ms >= MIN_TIME && ms <= MAX_TIME && Date.prototype.toISOString.call(new Date(ms)) === value;",
    to: "  return Date.prototype.toISOString.call(new Date(ms)) === value;",
  },
  {
    name: "readAuditEvent accepts a stored time before 1970 (N6)",
    file: "audit-event.ts",
    from: "  return ms >= MIN_TIME && ms <= MAX_TIME && Date.prototype.toISOString.call(new Date(ms)) === value;",
    to: "  return ms <= MAX_TIME && Date.prototype.toISOString.call(new Date(ms)) === value;",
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
    from: "  const action = token(parts.action, \"action\");",
    to: "  const action = parts.action as string;",
  },
  {
    name: "an audit location may be upper case or carry dots and underscores (M3)",
    file: "audit-event.ts",
    from: "    if (!LOCATION.test(location)) {",
    to: "    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(location)) {",
  },
  {
    name: "an audit action or subject kind may be upper case (M3)",
    file: "audit-event.ts",
    from: "const TOKEN = /^[a-z][a-z0-9_.-]{0,99}$/;",
    to: "const TOKEN = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/;",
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
    from: "  if (!isWellFormedRequestId(correlationId)) {",
    to: "  if (!correlationId) {",
  },
  {
    name: "audit IDs may carry C1, zero-width, bidi or separator characters",
    file: "audit-event.ts",
    from: "  /[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u2800]/u;",
    to: "  /[\\x00-\\x1f\\x7f]/u;",
  },
  {
    name: "audit IDs may carry default-ignorable or blank braille characters",
    file: "audit-event.ts",
    from: "\\p{Default_Ignorable_Code_Point}\\u2800]/u;",
    to: "]/u;",
  },
  {
    name: "audit IDs may start or end with whitespace",
    file: "audit-event.ts",
    from: "  if (!raw || raw.length > MAX_ID || raw !== raw.trim() || ID_FORBIDDEN.test(raw)) {",
    to: "  if (!raw || raw.length > MAX_ID || ID_FORBIDDEN.test(raw)) {",
  },
  {
    name: "audit IDs may be twice as long (M2)",
    file: "audit-event.ts",
    from: "const MAX_ID = 200;",
    to: "const MAX_ID = 400;",
  },
  {
    name: "an audit figure may be a fraction or an unsafe integer",
    file: "audit-event.ts",
    from: "  if (typeof value === \"number\") return Number.isSafeInteger(value) && !Object.is(value, -0);",
    to: "  if (typeof value === \"number\") return Number.isFinite(value);",
  },
  {
    name: "an audit figure string may have leading zeros",
    file: "audit-event.ts",
    from: "const DECIMAL = /^-?[1-9][0-9]*$/;",
    to: "const DECIMAL = /^-?[0-9]+$/;",
  },
  {
    name: "an audit figure string may hold a safe integer (two stored forms)",
    file: "audit-event.ts",
    from: "    return big > MAX_SAFE || big < -MAX_SAFE;",
    to: "    return true;",
  },
  {
    name: "audit JSON may carry -0",
    file: "audit-event.ts",
    from: "    if (!Number.isFinite(value) || Object.is(value, -0)) {",
    to: "    if (!Number.isFinite(value)) {",
  },
  {
    name: "a hash stands in for an audit figure",
    file: "audit-event.ts",
    from: "    case \"none\":\n      onlyKeys(state, [\"kind\"], where);",
    to: "    case \"hash\":\n      return state as unknown as AuditState;\n    case \"none\":\n      onlyKeys(state, [\"kind\"], where);",
  },
  {
    name: "named audit figures are not checked",
    file: "audit-event.ts",
    from: "      if (!isFigureNumber((raw as Record<string, AuditJson>)[name])) {",
    to: "      if (false) {",
  },
  {
    name: "an empty audit figure object is accepted",
    file: "audit-event.ts",
    from: "    if (names.length === 0) throw new RangeError(",
    to: "    if (false) throw new RangeError(",
  },
  {
    name: "an audit figure name is not checked",
    file: "audit-event.ts",
    from: "      if (!FIGURE_NAME.test(name)) {",
    to: "      if (false) {",
  },
  {
    name: "an audit figure name may start upper case (N7)",
    file: "audit-event.ts",
    from: "const FIGURE_NAME = /^[a-z][A-Za-z0-9_]{0,63}$/;",
    to: "const FIGURE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;",
  },
  {
    name: "audit JSON may hold a Date or class instance",
    file: "audit-event.ts",
    from: "  if (proto !== Object.prototype && proto !== null) {\n    throw new TypeError(`${where} must hold only plain objects`);",
    to: "  if (false) {\n    throw new TypeError(`${where} must hold only plain objects`);",
  },
  {
    name: "the audit snapshot reads through getters",
    file: "audit-event.ts",
    from: "  if (!Object.hasOwn(descriptor, \"value\")) throw new TypeError(`${where} must not have an accessor property (${key})`);\n  if (descriptor.enumerable !== true) throw new TypeError(`${where} must not have a hidden property (${key})`);\n  return descriptor.value;",
    to: "  return (record as Record<string, unknown>)[key];",
  },
  {
    name: "the audit snapshot trusts an inherited descriptor value",
    file: "audit-event.ts",
    from: "  if (!Object.hasOwn(descriptor, \"value\")) throw",
    to: "  if (!(\"value\" in descriptor)) throw",
  },
  {
    name: "the audit snapshot reads hidden properties",
    file: "audit-event.ts",
    from: "  if (descriptor.enumerable !== true) throw",
    to: "  if (false) throw",
  },
  {
    name: "the audit snapshot ignores symbol and hidden keys",
    file: "audit-event.ts",
    from: "  const keys = Reflect.ownKeys(value);\n  // Every entry is at least",
    to: "  const keys = Object.keys(value);\n  // Every entry is at least",
  },
  {
    name: "the audit snapshot writes through prototype setters",
    file: "audit-event.ts",
    from: "  Object.defineProperty(target, key, { __proto__: null, value, enumerable: true, writable: true, configurable: true } as PropertyDescriptor);",
    to: "  (target as Record<string, unknown>)[key] = value;",
  },
  {
    name: "the audit snapshot's descriptor inherits a polluted get",
    file: "audit-event.ts",
    from: "{ __proto__: null, value, enumerable: true,",
    to: "{ value, enumerable: true,",
  },
  {
    name: "audit copies inherit Object.prototype",
    file: "audit-event.ts",
    from: "  const copy: Record<string, AuditJson> = Object.create(null);",
    to: "  const copy: Record<string, AuditJson> = {};",
  },
  {
    name: "the audit snapshot accepts a __proto__ key",
    file: "audit-event.ts",
    from: "    if (key === \"__proto__\") throw new RangeError(`${where} must not carry a __proto__ key`);\n    if (UNSTORABLE.test(key))",
    to: "    if (UNSTORABLE.test(key))",
  },
  {
    name: "an audit list may carry named properties",
    file: "audit-event.ts",
    from: "      if (!isIndex(key, length)) throw",
    to: "      if (key === \"never-a-list-key\") throw",
  },
  {
    name: "audit JSON nesting is unbounded",
    file: "audit-event.ts",
    from: "  if (depth > MAX_DEPTH) throw new RangeError(`${where} is nested too deeply`);\n",
    to: "",
  },
  {
    name: "the audit snapshot shares the caller's objects",
    file: "audit-event.ts",
    from: "  return copy;\n}\n\nfunction isIndex",
    to: "  return value as AuditJson;\n}\n\nfunction isIndex",
  },
  {
    name: "an audit input may be a class instance",
    file: "audit-event.ts",
    from: "  if (proto !== Object.prototype && proto !== null) throw new TypeError(`${where} takes a plain event object`);",
    to: "",
  },
  {
    name: "an audit input may carry an unknown field",
    file: "audit-event.ts",
    from: "__proto__ key`);\n    if (!allowed.includes(key)) throw new RangeError(`${where} does not take ${key}`);",
    to: "__proto__ key`);",
  },
  {
    name: "an audit list is read before its size is checked",
    file: "audit-event.ts",
    from: "    if (2 + Math.max(0, 2 * length - 1) > budget.left) throw tooLarge();\n",
    to: "",
  },
  {
    name: "an audit object is read before its size is checked",
    file: "audit-event.ts",
    from: "  if (2 + Math.max(0, 5 * keys.length - 1) > budget.left) throw tooLarge();\n",
    to: "",
  },
  {
    name: "the audit budget counts every number as one byte",
    file: "audit-event.ts",
    from: "    return spend(budget, String(value).length, value);",
    to: "    return spend(budget, 1, value);",
  },
  {
    name: "an audit event of any size is accepted",
    file: "audit-event.ts",
    from: "  if (Buffer.byteLength(canonicalAuditJson(event), \"utf8\") > MAX_EVENT_BYTES) {",
    to: "  if (false) {",
  },
  {
    name: "the constructor refuses an explicit undefined reason or detail",
    file: "audit-event.ts",
    from: "    const absent = !fields.has(key) || (mode === \"create\" && raw === undefined && OPTIONAL_PARTS.has(key));",
    to: "    const absent = !fields.has(key);",
  },
  {
    name: "the reader accepts an undefined reason or detail",
    file: "audit-event.ts",
    from: "    const absent = !fields.has(key) || (mode === \"create\" && raw === undefined && OPTIONAL_PARTS.has(key));",
    to: "    const absent = !fields.has(key) || (raw === undefined && OPTIONAL_PARTS.has(key));",
  },
  {
    name: "the constructor refuses an explicit undefined location",
    file: "audit-event.ts",
    from: "    const optional = mode === \"create\" && key === \"subject\" ? [\"location\"] : [];",
    to: "    const optional: string[] = [];",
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
    from: "      const found = leakingKey(item as AuditJson, [...path, key]);",
    to: "      const found = null;",
  },
  {
    name: "the audit detail guard matches secret words inside other words",
    file: "audit-event.ts",
    from: "    if (!tipCount && (SECRET_WORDS.has(segment) ||",
    to: "    if (!tipCount && ([...SECRET_WORDS].some((word) => segment.includes(word)) ||",
  },
  {
    name: "the audit detail guard refuses tipTokens",
    file: "audit-event.ts",
    from: "    const tipCount = previous === \"tip\" && TIP_COUNTS.has(segment);",
    to: "    const tipCount = false;",
  },
  {
    name: "the audit detail guard ignores plural secret names",
    file: "audit-event.ts",
    from: "  \"token\", \"tokens\", \"secret\", \"secrets\", \"password\", \"passwords\",",
    to: "  \"token\", \"secret\", \"password\",",
  },
  {
    name: "the audit name splitter does not split camelCase",
    file: "audit-event.ts",
    from: "      if (previous === \"lower\" || previous === \"digit\" || (previous === \"upper\" && next === \"lower\" && !pluralS)) {",
    to: "      if (previous === \"upper\" && next === \"lower\" && !pluralS) {",
  },
  {
    name: "the audit name splitter does not split acronyms",
    file: "audit-event.ts",
    from: " || (previous === \"upper\" && next === \"lower\" && !pluralS)) {",
    to: ") {",
  },
  {
    name: "the audit name splitter is the quadratic regex again",
    file: "audit-event.ts",
    from: "  eachNameSegment(key, (segment) => {",
    to: "  key.replace(/([a-z0-9])([A-Z])/g, \"$1 $2\").replace(/([A-Z]+)([A-Z][a-z])/g, \"$1 $2\").split(/[^A-Za-z0-9]+/).filter(Boolean).map((segment) => segment.toLowerCase()).forEach((segment) => {",
  },
  {
    name: "the audit event is not frozen",
    file: "audit-event.ts",
    from: "    Object.freeze(value);\n  }\n  return value;",
    to: "  }\n  return value;",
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
    from: ".update(canonicalJson(copy), \"utf8\")",
    to: ".update(JSON.stringify(copy), \"utf8\")",
  },
  {
    name: "an audit digest is an interface again (TS2322 in detail)",
    file: "audit-event.ts",
    from: "export type AuditDigest = {\n  readonly algorithm: \"sha256\";\n  readonly digest: string;\n};",
    to: "export interface AuditDigest {\n  readonly algorithm: \"sha256\";\n  readonly digest: string;\n}",
  },
  {
    name: "readAuditEvent accepts another shape version",
    file: "audit-event.ts",
    from: "  if (fields.get(\"shape\") !== AUDIT_EVENT_SHAPE) {",
    to: "  if (false) {",
  },
  {
    name: "readAuditEvent fills in a missing part",
    file: "audit-event.ts",
    from: "    if (!fields.has(key)) throw new RangeError(`A stored audit event is missing ${key}`);\n",
    to: "",
  },
  {
    name: "readAuditEvent fills in a missing subject part",
    file: "audit-event.ts",
    from: "      if (!Object.hasOwn(subject, key)) throw new RangeError(",
    to: "      if (false) throw new RangeError(",
  },
  {
    name: "readAuditEvent accepts a non-canonical time",
    file: "audit-event.ts",
    from: "  if (typeof occurredAt !== \"string\" || !isCanonicalInstant(occurredAt)) {",
    to: "  if (typeof occurredAt !== \"string\") {",
  },
  {
    name: "auditCorrelationId invents an ID when the request has none",
    file: "audit-event.ts",
    from: "  if (!id) throw new RangeError(\"No request ID from request telemetry on this response; install request telemetry before the routes\");",
    to: "  if (!id) return crypto.randomUUID();",
  },
  {
    name: "an audit reason of any length is accepted",
    file: "audit-event.ts",
    from: "  if (raw.length > MAX_REASON) throw new RangeError(",
    to: "  if (false) throw new RangeError(",
  },
  {
    name: "the audit reason control check is narrowed (M5)",
    file: "audit-event.ts",
    from: "const REASON_CONTROL = /[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f]|",
    to: "const REASON_CONTROL = /[\\u0000-\\u0008\\u000e-\\u001f]|",
  },
  {
    name: "the audit reason refuses a carriage return even in CRLF",
    file: "audit-event.ts",
    from: "]|\\r(?!\\n)/;",
    to: "]|\\r/;",
  },
  {
    name: "the audit reason accepts a lone carriage return",
    file: "audit-event.ts",
    from: "]|\\r(?!\\n)/;",
    to: "]/;",
  },
  {
    name: "the audit reason accepts bidi controls",
    file: "audit-event.ts",
    from: "  if (REASON_BIDI.test(raw)) {",
    to: "  if (false) {",
  },
  {
    name: "the audit reason accepts other format characters",
    file: "audit-event.ts",
    from: "  if (REASON_FORMAT.test(raw)) {",
    to: "  if (false) {",
  },
  {
    name: "an absent audit reason becomes empty text instead of null",
    file: "audit-event.ts",
    from: "  if (raw === undefined || raw === null) return null;",
    to: "  if (raw === undefined || raw === null) return \"\";",
  },
  {
    name: "telemetry adopts any inbound X-Request-ID header",
    file: "telemetry.ts",
    from: "        : crypto.randomUUID();",
    to: '        : (_req.get("x-request-id") || crypto.randomUUID());',
  },
  {
    name: "telemetry reuses a malformed pre-set request ID",
    file: "telemetry.ts",
    from: "        ? isWellFormedRequestId(preset) ? preset : crypto.randomUUID()",
    to: "        ? (preset as string)",
  },
  {
    name: "the audit name splitter collects segments with push again",
    file: "audit-event.ts",
    from: "      if (start >= 0) visit(key.slice(start, index).toLowerCase());",
    to: "      if (start >= 0) { const parts: string[] = []; parts.push(key.slice(start, index).toLowerCase()); if (parts.length) visit(parts[0]); }",
  },
  {
    name: "telemetry forgets the ID it first chose for a response",
    file: "telemetry.ts",
    from: "      ? kept\n",
    to: "      ? crypto.randomUUID()\n",
  },
  {
    name: "telemetry never retains the ID it chose",
    file: "telemetry.ts",
    from: "  retainedRequestIds.set(res, id);\n",
    to: "",
  },
  {
    name: "requestId(res) reads res.locals over the retained ID",
    file: "telemetry.ts",
    from: "  if (kept !== undefined) return kept;\n",
    to: "",
  },
  {
    name: "auditCorrelationId trusts res.locals instead of the retained ID",
    file: "audit-event.ts",
    from: "  const id = telemetryRequestId(res);",
    to: "  const id = (res as { locals?: { requestId?: string } }).locals?.requestId;",
  },
  {
    name: "auditCorrelationId accepts an ID changed after telemetry",
    file: "audit-event.ts",
    from: "  if (current !== undefined && current !== id) {",
    to: "  if (false) {",
  },
  {
    name: "the audit name splitter splits a plural s off an acronym (JWTs)",
    file: "audit-event.ts",
    from: " && next === \"lower\" && !pluralS)) {",
    to: " && next === \"lower\")) {",
  },
  {
    name: "the audit detail guard forgets bearers",
    file: "audit-event.ts",
    from: "\"bearer\", \"bearers\",",
    to: "\"bearer\",",
  },
  {
    name: "audit strings may hold NUL, lone surrogates or noncharacters",
    file: "audit-event.ts",
    from: "    if (UNSTORABLE.test(value)) throw unstorable(where);\n",
    to: "",
  },
  {
    name: "audit keys may hold NUL, lone surrogates or noncharacters",
    file: "audit-event.ts",
    from: "    if (UNSTORABLE.test(key)) throw unstorable(where);\n",
    to: "",
  },
  {
    name: "an omitted audit detail inherits Object.prototype",
    file: "audit-event.ts",
    from: "  if (raw === undefined && mode === \"create\") return Object.create(null);",
    to: "  if (raw === undefined && mode === \"create\") return {};",
  },
  {
    name: "audit lists may be Array subclasses",
    file: "audit-event.ts",
    from: "    if (Object.getPrototypeOf(value) !== Array.prototype) throw",
    to: "    if (false) throw",
  },
  {
    name: "the optional reason type refuses undefined (exactOptionalPropertyTypes)",
    file: "audit-event.ts",
    from: "  reason?: string | null | undefined;",
    to: "  reason?: string | null;",
  },
  {
    name: "the optional detail type refuses undefined (exactOptionalPropertyTypes)",
    file: "audit-event.ts",
    from: "  detail?: { readonly [key: string]: AuditJson } | undefined;",
    to: "  detail?: { readonly [key: string]: AuditJson };",
  },
  {
    name: "the optional location type refuses undefined (exactOptionalPropertyTypes)",
    file: "audit-event.ts",
    from: "location?: string | null | undefined };",
    to: "location?: string | null };",
  },
  {
    name: "the figure refusal no longer names the decimal-string range",
    file: "audit-event.ts",
    from: ", a decimal string only beyond +/-(2^53-1), null, or an object of named figures",
    to: ", an exact decimal string, null, or an object of named figures",
  },
  {
    name: "ALM is not a direction control in a reason (R3-2)",
    file: "audit-event.ts",
    from: "[\\u061c\\u200e",
    to: "[\\u200e",
  },
  {
    name: "ensureRequestId overwrites an ID changed between installs",
    file: "telemetry.ts",
    from: "  if (kept !== undefined && preset !== undefined && preset !== kept) {",
    to: "  if (false) {",
  },
  {
    name: "caller attribution alone makes a request ID audit-usable",
    file: "telemetry.ts",
    from: "  if (typeof res !== \"object\" || res === null || !telemetryResponses.has(res)) return undefined;",
    to: "  if (typeof res !== \"object\" || res === null) return undefined;",
  },
  {
    name: "request telemetry never marks its responses",
    file: "telemetry.ts",
    from: "    telemetryResponses.add(res);\n",
    to: "",
  },
  {
    name: "the audit detail guard ignores a secret split by case (JwTs)",
    file: "audit-event.ts",
    from: " || SECRET_WORDS.has(previous + segment))) found = true;",
    to: ")) found = true;",
  },
  {
    name: "the audit detail guard ignores a two-word secret written as one (AUTHHEADERS)",
    file: "audit-event.ts",
    from: "    if (!tipCount && (SECRET_WORDS.has(segment) ||",
    to: "    if (!tipCount && (SECRET_SEGMENTS.has(segment) ||",
  },
  {
    name: "the audit detail guard forgets authorizations",
    file: "audit-event.ts",
    from: "\"authorization\", \"authorizations\",",
    to: "\"authorization\",",
  },  // --- 0.8.0: createNoticeClient (Mule Notify notice contract v1 + Amendment 1) ---
  {
    name: "the notice client logs its key (the credential leak)",
    file: "notices.ts",
    from: "      http_status: httpStatus,\n    });",
    to: "      http_status: httpStatus,\n      key,\n    });",
  },
  {
    name: "the notice client logs the notice text (the staff-data leak)",
    file: "notices.ts",
    from: "      http_status: httpStatus,\n    });",
    to: "      http_status: httpStatus,\n      text: notice?.text,\n    });",
  },
  {
    name: "the notice client logs the idempotency key",
    file: "notices.ts",
    from: "      http_status: httpStatus,\n    });",
    to: "      http_status: httpStatus,\n      idempotency_key: notice?.idempotencyKey,\n    });",
  },
  {
    name: "the notice client logs the link",
    file: "notices.ts",
    from: "      http_status: httpStatus,\n    });",
    to: "      http_status: httpStatus,\n      link: notice?.link,\n    });",
  },
  {
    name: "a malformed audience is logged raw",
    file: "notices.ts",
    from: "      audience: wellFormedAudience(notice?.audience) ? notice?.audience : undefined,",
    to: "      audience: notice?.audience,",
  },
  {
    name: "a locally refused notice writes no notice_send line",
    file: "notices.ts",
    from: "      return finish(notice, { ok: false, reason: \"invalid\" });",
    to: "      return { ok: false, reason: \"invalid\" };",
  },
  {
    name: "local notice validation is skipped (a bad notice reaches the server)",
    file: "notices.ts",
    from: "  return wellFormedAudience(notice.audience)\n    && wellFormedKind(notice.kind)",
    to: "  return true || wellFormedAudience(notice.audience)\n    && wellFormedKind(notice.kind)",
  },
  {
    name: "an unknown notice key is dropped instead of refused",
    file: "notices.ts",
    from: "    for (const key of Object.keys(value)) if (!NOTICE_KEYS.has(key)) return undefined;\n",
    to: "",
  },
  {
    name: "notice text may carry control characters",
    file: "notices.ts",
    from: "  if (CONTROL_EXCEPT_NEWLINE.test(trimmed)) return false;\n",
    to: "",
  },
  {
    name: "notice text is checked for control characters before trimming (a trailing CRLF is refused)",
    file: "notices.ts",
    from: "  if (CONTROL_EXCEPT_NEWLINE.test(trimmed)) return false;",
    to: "  if (CONTROL_EXCEPT_NEWLINE.test(value)) return false;",
  },
  {
    name: "notice text is measured before trimming, not after",
    file: "notices.ts",
    from: "  const length = trimmed.length;",
    to: "  const length = value.length;",
  },
  {
    name: "a link label may carry a newline",
    file: "notices.ts",
    from: "    && !CONTROL.test(value);",
    to: "    && !CONTROL_EXCEPT_NEWLINE.test(value);",
  },
  {
    name: "a link label may carry control characters",
    file: "notices.ts",
    from: "    && /\\S/.test(value)\n    && !CONTROL.test(value);",
    to: "    && /\\S/.test(value);",
  },
  {
    name: "a whitespace-only link label is accepted",
    file: "notices.ts",
    from: "    && /\\S/.test(value)\n",
    to: "",
  },
  {
    name: "a link URL may carry whitespace or control characters",
    file: "notices.ts",
    from: "  if (URL_SPACE_OR_CONTROL.test(value)) return false;\n",
    to: "",
  },
  {
    name: "a link URL is checked for ASCII whitespace and controls only",
    file: "notices.ts",
    from: "const URL_SPACE_OR_CONTROL = /[\\s\\u0000-\\u001f\\u007f-\\u009f]/;",
    to: "const URL_SPACE_OR_CONTROL = /[\\u0000- \\u007f]/;",
  },
  {
    name: "an unknown link key is dropped instead of refused",
    file: "notices.ts",
    from: "  for (const key of Object.keys(value)) if (!LINK_KEYS.has(key)) return MALFORMED_LINK;\n",
    to: "",
  },
  {
    name: "link: null is read as no link instead of refused",
    file: "notices.ts",
    from: "  if (value === undefined) return undefined;\n  if (!isRecord(value)) return MALFORMED_LINK;",
    to: "  if (value === undefined || value === null) return undefined;\n  if (!isRecord(value)) return MALFORMED_LINK;",
  },
  {
    name: "inherited properties are read (a polluted prototype adds a link)",
    file: "notices.ts",
    from: "  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;",
    to: "  return value[key];",
  },
  {
    name: "the request body size is not checked locally",
    file: "notices.ts",
    from: "    if (Buffer.byteLength(body, \"utf8\") > MAX_BODY_BYTES) {",
    to: "    if (false) {",
  },
  {
    name: "the request body size is measured in characters, not UTF-8 bytes",
    file: "notices.ts",
    from: "    if (Buffer.byteLength(body, \"utf8\") > MAX_BODY_BYTES) {",
    to: "    if (body.length > MAX_BODY_BYTES) {",
  },
  {
    name: "a request body of exactly 16384 bytes is refused",
    file: "notices.ts",
    from: "    if (Buffer.byteLength(body, \"utf8\") > MAX_BODY_BYTES) {",
    to: "    if (Buffer.byteLength(body, \"utf8\") >= MAX_BODY_BYTES) {",
  },
  {
    name: "a notice link may be http",
    file: "notices.ts",
    from: "    return parsed.protocol === \"https:\" && parsed.hostname !== \"\";",
    to: "    return (parsed.protocol === \"https:\" || parsed.protocol === \"http:\") && parsed.hostname !== \"\";",
  },
  {
    name: "a 409 idempotency conflict is read as a success",
    file: "notices.ts",
    from: "  const failure = FAILURE_STATUSES.get(status);",
    to: "  if (status === 409) return { ok: true, status: \"duplicate\", noticeId: \"\" };\n  const failure = FAILURE_STATUSES.get(status);",
  },
  {
    name: "an error status is mapped without checking its documented error code",
    file: "notices.ts",
    from: "  if (failure === undefined || !isRecord(body) || body.error !== failure.error) {",
    to: "  if (failure === undefined) {",
  },
  {
    name: "a success response's notice ID is not checked",
    file: "notices.ts",
    from: "        && typeof body.noticeId === \"string\" && NOTICE_ID.test(body.noticeId)) {",
    to: "        && typeof body.noticeId === \"string\") {",
  },
  {
    name: "a success status may carry the other success's body (202 duplicate)",
    file: "notices.ts",
    from: "    if (isRecord(body) && body.status === expected",
    to: "    if (isRecord(body) && (body.status === \"queued\" || body.status === \"duplicate\")",
  },
  {
    name: "a 429's Retry-After is dropped",
    file: "notices.ts",
    from: "    if (seconds !== undefined) result.retryAfterSeconds = seconds;\n",
    to: "",
  },
  {
    name: "the response body is read without a size cap",
    file: "notices.ts",
    from: "    if (total > MAX_RESPONSE_BYTES) {",
    to: "    if (false) {",
  },
  {
    name: "send throws on a network failure",
    file: "notices.ts",
    from: "    } catch {\n      clearTimeout(timer);\n      return finish(notice, { ok: false, reason: controller.signal.aborted ? \"timeout\" : \"network\" });",
    to: "    } catch (error) {\n      clearTimeout(timer);\n      if (!controller.signal.aborted) throw error;\n      return finish(notice, { ok: false, reason: \"timeout\" });",
  },
  {
    name: "the notice timeout does not abort the request (no signal passed)",
    file: "notices.ts",
    from: "      signal: controller.signal,\n",
    to: "",
  },
  {
    name: "the notice timeout does not abort the request (abort never called)",
    file: "notices.ts",
    from: "        controller.abort();\n        resolve(TIMED_OUT);",
    to: "        resolve(TIMED_OUT);",
  },
  {
    name: "the request is not raced against the deadline (a fetch that ignores the signal hangs send)",
    file: "notices.ts",
    from: "      const first = await Promise.race([request, deadline]);",
    to: "      const first = await Promise.race([request, new Promise<typeof TIMED_OUT>(() => undefined)]);",
  },
  {
    name: "the body read is not raced against the deadline (a body that ignores the signal hangs send)",
    file: "notices.ts",
    from: "    const next = await Promise.race([reader.read(), deadline]);",
    to: "    const next = await Promise.race([reader.read(), new Promise<typeof TIMED_OUT>(() => undefined)]);",
  },
  {
    name: "a timed-out body is not cancelled (its connection stays open)",
    file: "notices.ts",
    from: "      reader.cancel().catch(() => undefined);\n      return TIMED_OUT;",
    to: "      return TIMED_OUT;",
  },
  {
    name: "a timed-out body's rejected cancel goes unhandled",
    file: "notices.ts",
    from: "      reader.cancel().catch(() => undefined);\n      return TIMED_OUT;",
    to: "      void reader.cancel();\n      return TIMED_OUT;",
  },
  {
    name: "an oversized body is not cancelled (its connection stays open)",
    file: "notices.ts",
    from: "      reader.cancel().catch(() => undefined);\n      return undefined;",
    to: "      return undefined;",
  },
  {
    name: "an answer that arrives after the timeout is not released",
    file: "notices.ts",
    from: "        request.then(discard, () => undefined);\n",
    to: "",
  },
  {
    name: "a late answer's rejected cancel goes unhandled",
    file: "notices.ts",
    from: "    response.body?.cancel().catch(() => undefined);",
    to: "    void response.body?.cancel();",
  },
  {
    name: "the timer is left running after a network failure",
    file: "notices.ts",
    from: "    } catch {\n      clearTimeout(timer);\n      return finish(notice,",
    to: "    } catch {\n      return finish(notice,",
  },
  {
    name: "the timer is left running after a completed send",
    file: "notices.ts",
    from: "    } finally {\n      clearTimeout(timer);\n    }",
    to: "    } finally {\n    }",
  },
  {
    name: "the global fetch is captured at creation, not at each send",
    file: "notices.ts",
    from: "    const fetchImpl = (fetchOption ?? globalThis.fetch) as typeof fetch;",
    to: "    const fetchImpl = (fetchOption ?? createdFetch) as typeof fetch;",
    extra: {
      from: "  const fetchOption: unknown = options.fetch;\n",
      to: "  const fetchOption: unknown = options.fetch;\n  const createdFetch = globalThis.fetch;\n",
    },
  },
  {
    name: "the response is decoded without fatal: true (bad UTF-8 becomes U+FFFD)",
    file: "notices.ts",
    from: "new TextDecoder(\"utf-8\", { fatal: true })",
    to: "new TextDecoder(\"utf-8\")",
  },
  {
    name: "the notice timeout stops at the headers (a stalled body hangs)",
    file: "notices.ts",
    from: "    try {\n      status = response.status;",
    to: "    try {\n      clearTimeout(timer);\n      status = response.status;",
  },
  {
    name: "the default notice timeout is the server's 10 seconds, not 15",
    file: "notices.ts",
    from: "const DEFAULT_TIMEOUT_MS = 15_000;",
    to: "const DEFAULT_TIMEOUT_MS = 10_000;",
  },
  {
    name: "the default notice timeout is longer than 15 seconds",
    file: "notices.ts",
    from: "const DEFAULT_TIMEOUT_MS = 15_000;",
    to: "const DEFAULT_TIMEOUT_MS = 30_000;",
  },
  {
    name: "a redirect is followed, carrying the key and the notice",
    file: "notices.ts",
    from: "      redirect: \"manual\",\n",
    to: "",
  },
  {
    name: "the key is not sent as a bearer token",
    file: "notices.ts",
    from: "      headers: { Authorization: `Bearer ${key}`, \"Content-Type\": \"application/json\" },",
    to: "      headers: { Authorization: `Token ${key}`, \"Content-Type\": \"application/json\" },",
  },
  {
    name: "the notice client allows http to a non-local host",
    file: "notices.ts",
    from: "  const local = LOCAL_HOSTS.has(parsed.hostname);",
    to: "  const local = true;",
  },
  // --- 0.9.0: verified off-site backup and daily scheduler ---
  {
    name: "backup upload permits an extra capability",
    file: "b2-backup.ts",
    from: "caps.length !== REQUIRED.length || ",
    to: "",
  },
  {
    name: "backup upload permits a wider key prefix",
    file: "b2-backup.ts",
    from: "allowed.namePrefix !== prefix ||",
    to: "",
  },
  {
    name: "backup upload ignores bucket privacy",
    file: "b2-backup.ts",
    from: " || bucket.bucketType !== \"allPrivate\"",
    to: "",
  },
  {
    name: "backup upload accepts missing lock policy",
    file: "b2-backup.ts",
    from: "  checkLock(bucket.fileLockConfiguration);",
    to: "",
  },
  {
    name: "backup upload accepts a governance lock",
    file: "b2-backup.ts",
    from: "retention.mode !== \"compliance\" || ",
    to: "",
  },
  {
    name: "backup upload allows arbitrary upload hosts",
    file: "b2-backup.ts",
    from: "      !/^[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:backblazeb2\\.com|backblaze\\.com)$/.test(url.hostname) ||",
    to: "",
  },
  {
    name: "backup upload accepts an unencrypted receipt",
    file: "b2-backup.ts",
    from: "encryption.mode !== \"SSE-B2\" || ",
    to: "",
  },
  {
    name: "backup upload accepts another file name",
    file: "b2-backup.ts",
    from: "receipt.fileName !== key || ",
    to: "",
  },
  {
    name: "backup upload accepts another stored version",
    file: "b2-backup.ts",
    from: "response.headers.get(\"x-bz-file-id\") !== fileId || ",
    to: "",
  },
  {
    name: "backup upload trusts the headers instead of hashing the download",
    file: "b2-backup.ts",
    from: " ||\n        h256.digest(\"hex\") !== sha256 || h1.digest(\"hex\") !== sha1",
    to: "",
  },
  {
    name: "backup upload replays an ambiguous write",
    file: "b2-backup.ts",
    from: "      fail(\"transport_failed_or_timed_out\");",
    to: "      if (upload && attempt === 0) continue;\n      fail(\"transport_failed_or_timed_out\");",
  },
  {
    name: "backup upload forwards credentials on redirect",
    file: "b2-backup.ts",
    from: "redirect: \"error\"",
    to: "redirect: \"follow\"",
  },
  {
    name: "backup upload sends success before verifying the manifest",
    file: "backup-archive.ts",
    from: "  const { fileId, sha256 } = await client.upload(manifest",
    to: "  await pingHeartbeat(heartbeat, \"offsite-backup\");\n  const { fileId, sha256 } = await client.upload(manifest",
  },
  {
    name: "backup upload skips the final manifest in its size cap",
    file: "backup-archive.ts",
    from: " || total + manifest.length > maxBytes",
    to: "",
  },
  {
    name: "backup upload allows a duplicate object",
    file: "backup-archive.ts",
    from: " || seen.has(path)",
    to: "",
  },
  {
    name: "backup upload splits at the wrong byte",
    file: "backup-archive.ts",
    from: "const PART_BYTES = 8 * MIB;",
    to: "const PART_BYTES = 7 * MIB;",
  },
  {
    name: "backup upload accepts a different app folder",
    file: "backup-archive.ts",
    from: "if (prefix !== `${app}/production/`)",
    to: "if (false)",
  },
  {
    name: "backup upload fails to check the receipt's SHA-256 metadata",
    file: "b2-backup.ts",
    from: "info.sha256 !== sha256 || ",
    to: "",
  },
  {
    name: "backup upload ignores missing or changed stored metadata",
    file: "b2-backup.ts",
    from: 'response.headers.get("x-bz-info-sha256") !== sha256 ||',
    to: "",
  },
  {
    name: "daily backup starts immediately during boot",
    file: "backup-schedule.ts",
    from: "arm(owner, 5 * MINUTE);",
    to: "arm(owner, 0);",
  },
  {
    name: "daily backup skips the pre-boundary catch-up",
    file: "backup-schedule.ts",
    from: "const day = new Date(now - offset)",
    to: "const day = new Date(now)",
  },
  {
    name: "daily backup ignores durable completion",
    file: "backup-schedule.ts",
    from: "if (readReceipt(receiptPath) === day)",
    to: "if (false)",
  },
  {
    name: "daily backup records an unsuccessful callback",
    file: "backup-schedule.ts",
    from: "if (verified !== true)",
    to: "if (false)",
  },
  {
    name: "daily backup lets two ticks overlap",
    file: "backup-schedule.ts",
    from: "if (pending) return pending;",
    to: "",
  },
  {
    name: "daily backup skips cancellation on stop",
    file: "backup-schedule.ts",
    from: "owner?.abort();",
    to: "",
  },
  {
    name: "daily backup drain returns while the owner is still running",
    file: "backup-schedule.ts",
    from: "async drain() { await pending; }",
    to: "async drain() {}",
  },
  {
    name: "daily backup discards success on receipt write failure",
    file: "backup-schedule.ts",
    from: "lastDay = day;\n    try {\n      recordReceipt(receiptPath, day);",
    to: "try {\n      recordReceipt(receiptPath, day);\n      lastDay = day;",
  },
  {
    name: "backup upload rejects legacy zero-byte documents in the low-level client",
    file: "b2-backup.ts",
    from: "!Buffer.isBuffer(input) || input.length > MAX_OBJECT",
    to: "!Buffer.isBuffer(input) || !input.length || input.length > MAX_OBJECT",
  },
  {
    name: "backup upload logs a different manifest digest from the verified bytes",
    file: "backup-archive.ts",
    from: "manifest_sha256: sha256",
    to: 'manifest_sha256: "0".repeat(64)',
  },
  // --- 0.11.2: a Backblaze reply that stalls or is cut off ---
  {
    name: "backup upload reads a reply without the limit (lost on Node 22 after a memory clean-up)",
    file: "b2-backup.ts",
    from: "response.body.pipeThrough(new TransformStream(), { signal: deadline })",
    to: "response.body",
  },
  {
    name: "backup upload reads a reply through a stream that does not carry the limit",
    file: "b2-backup.ts",
    from: "new TransformStream(), { signal: deadline }",
    to: "new TransformStream()",
  },
  {
    name: "backup upload lets Node 20 drop a call's own limit",
    file: "b2-backup.ts",
    from: "const release = hold(timeout);",
    to: "const release = () => {};",
  },
  {
    name: "backup upload keeps every finished call's limit until it runs out",
    file: "b2-backup.ts",
    from: "    } finally {\n      release();\n    }",
    to: "    }",
  },
  {
    name: "backup upload lets go of a call's own limit while its reply is still being read",
    file: "b2-backup.ts",
    from: "      if (response.status === 200) {",
    to: "      release();\n      if (response.status === 200) {",
  },
  {
    name: "backup upload lets Node 20 drop the whole copy's limit",
    file: "backup-archive.ts",
    from: "const release = hold(deadline);",
    to: "const release = () => {};",
  },
  {
    name: "backup upload lets Node 20 drop the whole copy's limit once the copy begins",
    file: "backup-archive.ts",
    from: "return await sendArchive(",
    to: "return sendArchive(",
  },
  {
    name: "backup upload keeps a finished copy's limit for the rest of the hour",
    file: "backup-archive.ts",
    from: "    release();",
    to: "",
  },
  {
    name: "backup upload gives up when a refusal it would try again is cut off",
    file: "b2-backup.ts",
    from: "if (!retryable || deferred) throw error;",
    to: "throw error;",
  },
  {
    name: "backup upload changes the error of a cut-off refusal it does not try again",
    file: "b2-backup.ts",
    from: "if (!retryable || deferred) throw error;",
    to: "if (deferred) throw error;",
  },
  {
    name: "backup upload changes the error of a cut-off refusal that asks for a long wait",
    file: "b2-backup.ts",
    from: "if (!retryable || deferred) throw error;",
    to: "if (!retryable) throw error;",
  },
  {
    name: "backup upload tries again although its limit ended while it threw the refusal away",
    file: "b2-backup.ts",
    from: "      deadline.throwIfAborted();\n      if (!retryable)",
    to: "      if (!retryable)",
  },
  {
    name: "backup upload tries a refused call again at once",
    file: "b2-backup.ts",
    from: "let pause = 1000 * 2 ** attempt;",
    to: "let pause = 0;",
  },
  {
    name: "backup upload ignores the wait Backblaze asked for",
    file: "b2-backup.ts",
    from: "if (after !== null) pause = Number(after) * 1000;",
    to: "",
  },
  {
    name: "backup upload calls a final refusal a long wait",
    file: "b2-backup.ts",
    from: `      if (!retryable) fail(upload ? "upload_rejected" : "provider_request_failed");
      if (deferred) fail("provider_retry_deferred");`,
    to: `      if (deferred) fail("provider_retry_deferred");
      if (!retryable) fail(upload ? "upload_rejected" : "provider_request_failed");`,
  },
  {
    name: "backup upload plans another try after its last one",
    file: "b2-backup.ts",
    from: "attempt < 2 &&",
    to: "attempt < 3 &&",
  },
  // --- 0.10.0: public browser calendar ---
  {
    name: "the public calendar subpath is missing",
    file: "package.json",
    from: '"./calendar":',
    to: '"./other":',
  },
  {
    name: "the public calendar points TypeScript at the root declarations",
    file: "package.json",
    from: '"types": "./dist/calendar.d.ts"',
    to: '"types": "./dist/index.d.ts"',
  },
  {
    name: "the browser calendar imports a Node dependency",
    file: "calendar.ts",
    from: 'const ZONE = "America/Toronto";',
    to: 'import "node:fs";\nconst ZONE = "America/Toronto";',
  },
  {
    name: "the package omits the calendar from its shipped files",
    file: "package.json",
    from: '"dist",',
    to: '"dist", "!dist/calendar.js",',
  },
  // --- 0.11.0: pure http-security brick (fleet job 79) ---
  {
    name: "isProductionEnvironment ignores RENDER",
    file: "http-security.ts",
    from: 'return source.NODE_ENV === "production" || Boolean(source.RENDER);',
    to: 'return source.NODE_ENV === "production";',
  },
  {
    name: "isSecureRequest ignores req.secure",
    file: "http-security.ts",
    from: "return Boolean(req.secure) || isProductionEnvironment(env);",
    to: "return isProductionEnvironment(env);",
  },
  {
    name: "sessionCookieName drops __Host- prefix in secure mode",
    file: "http-security.ts",
    from: "return secure ? `__Host-${baseName}` : baseName;",
    to: "return baseName;",
  },
  {
    name: "sessionCookieName accepts an already-prefixed __Host- baseName",
    file: "http-security.ts",
    from: "if (COOKIE_PREFIX_GUARD.test(baseName)) {",
    to: "if (false) {",
  },
  {
    name: "session cookies default to SameSite=Lax instead of Strict",
    file: "http-security.ts",
    from: 'const resolved = sameSite ?? "Strict";',
    to: 'const resolved = sameSite ?? "Lax";',
  },
  {
    name: "session cookies allow SameSite=None",
    file: "http-security.ts",
    from: 'if (resolved !== "Strict" && resolved !== "Lax") {',
    to: "if (false) {",
  },
  {
    name: "serializeSessionCookie drops ; Secure on secure cookies",
    file: "http-security.ts",
    from: '  const secureAttr = secure ? "; Secure" : "";\n  return `${name}=${encodeURIComponent(token)};',
    to: '  const secureAttr = "";\n  return `${name}=${encodeURIComponent(token)};',
  },
  {
    name: "serializeExpiredSessionCookie allows __Host- without Secure",
    file: "http-security.ts",
    from: "if (useHostPrefix === true && !secure) {",
    to: "if (false) {",
  },
  {
    name: "readCookie accepts differing duplicate cookie values",
    file: "http-security.ts",
    from: 'if (rejectDuplicates === "differing" && decoded.some((value) => value !== decoded[0])) {',
    to: "if (false) {",
  },
  {
    name: "readCookie accepts identical duplicates under rejectDuplicates: any",
    file: "http-security.ts",
    from: 'if (rejectDuplicates === "any" && matches.length !== 1) return null;',
    to: "if (false) return null;",
  },
  {
    name: "readSessionCookie falls back to legacy cookie when __Host- is present but invalid or duplicated",
    file: "http-security.ts",
    from: "    if (findRawCookieEntries(header, hostName).length > 0) {\n      return readCookie(header, hostName, { rejectDuplicates });\n    }\n    return readCookie(header, baseName, { rejectDuplicates });",
    to: "    return readCookie(header, hostName, { rejectDuplicates }) ?? readCookie(header, baseName, { rejectDuplicates });",
  },
  {
    name: "normalizeOrigin allows userinfo in URL authority",
    file: "http-security.ts",
    from: 'if (authority.includes("@")) return null;',
    to: "if (false) return null;",
  },
  {
    name: "normalizeOrigin accepts non-http/https schemes",
    file: "http-security.ts",
    from: 'if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;',
    to: "if (false) return null;",
  },
  {
    name: "requestOriginIs parses Origin instead of exact string comparison",
    file: "http-security.ts",
    from: "return Boolean(expected && rawOrigin && rawOrigin === expected);",
    to: "return Boolean(expected && rawOrigin && normalizeOrigin(rawOrigin) === expected);",
  },
  {
    name: "requestCameFrom falls back to Referer when a wrong Origin header is present",
    file: "http-security.ts",
    from: "  if (rawOrigin !== undefined) {\n    return rawOrigin === expected;\n  }",
    to: "  if (rawOrigin === expected) {\n    return true;\n  }",
  },
  {
    name: "requestIsSameOrigin ignores Sec-Fetch-Site: cross-site",
    file: "http-security.ts",
    from: '  if (secFetchSites.includes("cross-site")) {\n    return false;\n  }',
    to: "  if (false) {\n    return false;\n  }",
  },
  {
    name: "requestIsSameOrigin falls back to request Host when appUrls is empty string",
    file: "http-security.ts",
    from: 'const allowRequestHost = own(opts, "allowRequestHost") ?? rawAppUrls === undefined;',
    to: 'const allowRequestHost = own(opts, "allowRequestHost") ?? !rawAppUrls;',
  },
  {
    name: "requestIsSameOrigin accepts malformed Host header with path or userinfo",
    file: "http-security.ts",
    from: '  if (HOST_DISALLOWED_CHARS.test(host)) return null;\n  try {\n    const parsed = new URL(`${protocol}://${host}`);\n    if (parsed.protocol !== `${protocol}:`) return null;\n    if (parsed.username !== "" || parsed.password !== "") return null;\n    if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;\n    if (parsed.hostname === "" || parsed.origin === "null") return null;\n    const loweredHost = host.toLowerCase();\n    const defaultPort = protocol === "https" ? "443" : "80";\n    if (\n      loweredHost !== parsed.host &&\n      loweredHost !== `${parsed.hostname}:${defaultPort}`\n    ) {\n      return null;\n    }\n    return parsed.origin;',
    to: '  try {\n    const parsed = new URL(`${protocol}://${host}`);\n    return parsed.origin;',
  },
  {
    name: "createSameOriginMiddleware allows cross-site unsafe requests",
    file: "http-security.ts",
    from: "if (requestIsSameOrigin(req, originOptions)) {",
    to: "if (true) {",
  },
  {
    name: "createRateLimiter spends globalCount on caller-refused requests (#61 lockout bug)",
    file: "http-security.ts",
    from: '    if (live && live.count >= max) {\n      refuse(req, res, "caller", live.resetAt, currentNow);\n      return;\n    }',
    to: '    if (live && live.count >= max) {\n      globalCount += 1;\n      refuse(req, res, "caller", live.resetAt, currentNow);\n      return;\n    }',
  },
  {
    name: "createRateLimiter increments caller bucket on global-cap rejection",
    file: "http-security.ts",
    from: '    if (effectiveGlobalMax !== null && globalCount >= effectiveGlobalMax) {\n      refuse(req, res, "global", globalResetAt, currentNow);\n      return;\n    }',
    to: '    if (effectiveGlobalMax !== null && globalCount >= effectiveGlobalMax) {\n      if (live) live.count += 1;\n      refuse(req, res, "global", globalResetAt, currentNow);\n      return;\n    }',
  },
  {
    name: "createRateLimiter skips maxKeys capacity refusal",
    file: "http-security.ts",
    from: '      if (attempts.size >= maxKeys) {\n        refuse(req, res, "capacity", globalResetAt, currentNow);\n        return;\n      }',
    to: '      if (false) {\n        refuse(req, res, "capacity", globalResetAt, currentNow);\n        return;\n      }',
  },
  {
    name: "createRateLimiter ignores globalMax: null",
    file: "http-security.ts",
    from: "if (effectiveGlobalMax !== null && globalCount >= effectiveGlobalMax) {",
    to: "if (globalCount >= (effectiveGlobalMax ?? max)) {",
  },
  {
    name: "createRateLimiter lets a throwing onReject hook bypass the 429 response",
    file: "http-security.ts",
    from: "      try {\n        onReject(req, res, { scope, retryAfterSeconds });\n      } catch {\n        // Never let an observer failure bypass the 429 refusal.\n      }",
    to: "      onReject(req, res, { scope, retryAfterSeconds });",
  },
  {
    name: "buildContentSecurityPolicy allows unsafe-inline and unsafe-eval",
    file: "http-security.ts",
    from: "    NO_UNSAFE_DIRECTIVES.has(directiveKey) &&\n    FORBIDDEN_UNSAFE_TOKENS.has(token.toLowerCase())",
    to: "    false",
  },
  {
    name: "buildContentSecurityPolicy allows whitespace and directive smuggling in CSP tokens",
    file: "http-security.ts",
    from: 'if (typeof token !== "string" || token.length === 0 || CSP_TOKEN_FORBIDDEN_CHARS.test(token)) {',
    to: 'if (typeof token !== "string" || token.length === 0) {',
  },
  {
    name: "buildContentSecurityPolicy allows weakening frame-ancestors away from none",
    file: "http-security.ts",
    from: "if (!frameAncestors || frameAncestors.length !== 1 || frameAncestors[0] !== \"'none'\") {",
    to: "if (false) {",
  },
  {
    name: "applySecurityHeaders omits Strict-Transport-Security in production",
    file: "http-security.ts",
    from: "if ((resolved.hsts ?? isProductionEnvironment()) === true) {",
    to: "if (false) {",
  },
  {
    name: "applySecurityHeaders omits X-Content-Type-Options: nosniff",
    file: "http-security.ts",
    from: '  headers.push(["X-Content-Type-Options", "nosniff"]);\n',
    to: "",
  },
  {
    name: "http-security reads inherited options from a polluted Object.prototype",
    file: "http-security.ts",
    from: "return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;",
    to: "return obj[key];",
  },
  // --- 0.11.1: businessDayOf (fleet job 71) ---
  {
    name: "businessDayOf drops a negative fraction onto the cutoff",
    file: "calendar.ts",
    from: "Math.floor(instant)",
    to: "Math.trunc(instant)",
  },
  {
    name: "businessDayOf rounds a positive fraction onto the cutoff",
    file: "calendar.ts",
    from: "Math.floor(instant)",
    to: "instant > 0 ? -Math.round(-instant) : Math.floor(instant)",
  },
  {
    name: "businessDayOf trusts an overridden getTime instead of the stored instant",
    file: "calendar.ts",
    from: "Date.prototype.getTime.call(instant)",
    to: "instant.getTime()",
  },
  {
    name: "businessDayOf aliases BCE and short years to supported years",
    file: "calendar.ts",
    from: "if (ms < FIRST_BUSINESS_DAY)",
    to: "if (false)",
  },
  {
    name: "businessDayOf returns the day before the first supported cutoff",
    file: "calendar.ts",
    from: "day < FIRST_BUSINESS_DAY || day > LAST_BUSINESS_DAY",
    to: "day > LAST_BUSINESS_DAY",
  },
  {
    name: "businessDayOf returns a truncated date after the last supported day",
    file: "calendar.ts",
    from: "day < FIRST_BUSINESS_DAY || day > LAST_BUSINESS_DAY",
    to: "day < FIRST_BUSINESS_DAY",
  },
  {
    name: "businessDayOf rejects the last business day at local midnight",
    file: "calendar.ts",
    from: "day > LAST_BUSINESS_DAY",
    to: "torontoDate > LAST_BUSINESS_DAY",
  },
  // --- 0.12.0: SEC-04 request telemetry (ticket #1596) ---
  {
    name: "SEC-04 http_request falls back to redactPath(req.path) instead of loggedRequestPath",
    file: "telemetry.ts",
    from: "        path: loggedPath,",
    to: "        path: redactPath(req.path),",
  },
  {
    name: "SEC-04 unhandled_error logs raw req.path instead of loggedRequestPath",
    file: "errors.ts",
    from: "      path: loggedRequestPath(req, res),",
    to: "      path: req.path,",
  },
  {
    name: "SEC-04 unhandled_error falls back to redactPath(req.path) instead of loggedRequestPath",
    file: "errors.ts",
    from: "      path: loggedRequestPath(req, res),",
    to: "      path: redactPath(req.path),",
    extra: {
      from: 'import { logEvent, loggedRequestPath, requestId } from "./telemetry.js";',
      to: 'import { logEvent, loggedRequestPath, redactPath, requestId } from "./telemetry.js";',
    },
  },
  {
    name: "SEC-04 CF-Ray logs malformed string values without shape validation",
    file: "telemetry.ts",
    from: '  return typeof raw === "string" && CF_RAY.test(raw) ? raw : undefined;',
    to: '  return typeof raw === "string" ? raw : undefined;',
  },
  {
    name: "SEC-04 CF-Ray accepts uppercase hex digits",
    file: "telemetry.ts",
    from: "const CF_RAY = /^[0-9a-f]{16}-[A-Z]{3,4}$/;",
    to: "const CF_RAY = /^[0-9a-fA-F]{16}-[A-Z]{3,4}$/;",
  },
  {
    name: "SEC-04 CF-Ray accepts multi-header array values",
    file: "telemetry.ts",
    from: '  return typeof raw === "string" && CF_RAY.test(raw) ? raw : undefined;',
    to: '  return (Array.isArray(raw) ? raw[0] : typeof raw === "string" && CF_RAY.test(raw) ? raw : undefined);',
  },
  {
    name: "SEC-04 CF-Ray reads inherited Object.prototype['cf-ray']",
    file: "telemetry.ts",
    from: '    headers && Object.hasOwn(headers, "cf-ray") ? headers["cf-ray"] : undefined;',
    to: '    headers ? headers["cf-ray"] : undefined;',
  },
  {
    name: "SEC-04 recordRouterBase logs raw req.baseUrl instead of static mountPattern",
    file: "telemetry.ts",
    from: "      pattern: normalizedMount,",
    to: '      pattern: typeof req.baseUrl === "string" && req.baseUrl ? req.baseUrl : normalizedMount,',
  },
  {
    name: "SEC-04 recordRouterBase fails to pop on next('router') (err === null) or falsy next()",
    file: "telemetry.ts",
    from: '      if (!err || err === "router" || err === "route") {',
    to: '      if (err === undefined || err === "router" || err === "route") {',
  },
  {
    name: "SEC-04 recordRouterBase orphans nested child frames on parent clean exit",
    file: "telemetry.ts",
    from: "        if (index >= 0) state.bases.splice(index);",
    to: "        if (index >= 0) state.bases.splice(index, 1);",
  },
  {
    name: "SEC-04 recordRouterBase keeps stale req.route after clean router exit",
    file: "telemetry.ts",
    from: "        if (routeAfter !== undefined && routeAfter !== routeBefore) {\n          state.ignoredRoutes.add(routeAfter);\n        }",
    to: "        void routeAfter; void routeBefore;",
  },
  {
    name: "SEC-04 recordRouterBase pops router base even on error unwind",
    file: "telemetry.ts",
    from: '      if (!err || err === "router" || err === "route") {',
    to: "      if (true) {",
  },
  {
    name: "SEC-04 recordRouterBase drops root-mount '/' identity normalization",
    file: "telemetry.ts",
    from: '    .filter((pattern) => pattern !== "/");\n  const normalizedRoute',
    to: '    .filter(() => true);\n  const normalizedRoute',
  },
  {
    name: "SEC-04 joinRoutePattern omits slash before mounted wildcard",
    file: "telemetry.ts",
    from: "    : `${prefix}/${normalizedRoute}`;",
    to: "    : `${prefix}${normalizedRoute}`;",
  },
  {
    name: "SEC-04 setRequestLogPattern is ignored by loggedRequestPath",
    file: "telemetry.ts",
    from: "  if (state?.gatePattern !== undefined) {\n    return state.gatePattern;\n  }",
    to: "",
  },
  {
    name: "SEC-04 setRequestLogPattern overrides a matched concrete route",
    file: "telemetry.ts",
    from: '  if (activeRoute !== undefined) {\n    const routePath = activeRoute.path;\n    if (typeof routePath === "string") {',
    to: '  if (state?.gatePattern !== undefined) return state.gatePattern;\n  if (activeRoute !== undefined) {\n    const routePath = activeRoute.path;\n    if (typeof routePath === "string") {',
  },
  {
    name: "SEC-04 outer route before recordRouterBase gets double-prefixed by child base",
    file: "telemetry.ts",
    from: "    const outerCutoff = allBases.findIndex((frame) => frame.routeBefore === activeRoute);",
    to: "    const outerCutoff = -1;",
  },
  {
    name: "SEC-04 rawRequestPath ignores RFC 9112 absolute-form HTTP/1.1 URI origin",
    file: "telemetry.ts",
    from: '  const stripped = candidate.replace(ABSOLUTE_URI_ORIGIN, "");',
    to: "  const stripped = candidate;",
  },
  {
    name: "SEC-04 resolveArrayRoutePath skips stripping router rawBaseUrl",
    file: "telemetry.ts",
    from: "  const relNorm = normalizePathSlashes(relativeRawPath(req, bases));",
    to: '  const relNorm = normalizePathSlashes(rawRequestPath(req) || "/");',
  },
  {
    name: "SEC-04 resolveArrayRoutePath skips simple :param segment matching",
    file: "telemetry.ts",
    from: "    if (paramMatches.length === 1) {\n      return joinRoutePattern(bases, paramMatches[0]!);\n    }",
    to: "",
  },
  {
    name: "SEC-04 resolveArrayRoutePath mislabels mixed complex+simple array routes",
    file: "telemetry.ts",
    from: "  if (!hasRegExp && complexStrings.length === 0) {",
    to: "  if (true) {",
  },
  {
    name: "SEC-04 RegExp route logs raw caller path instead of /(regexp)",
    file: "telemetry.ts",
    from: "      return formatRegExpRoute(basesForRoute);",
    to: "      return rawRequestPath(req);",
  },
  {
    name: "SEC-04 installRequestTelemetry drops unroutedMode per response (unhandled_error disagrees in api mode)",
    file: "telemetry.ts",
    from: "    state.unroutedMode = unroutedMode;",
    to: "",
  },
  {
    name: "SEC-04 unroutedLabel drops case-insensitive /api prefix check",
    file: "telemetry.ts",
    from: '  if (lower === "/api" || lower.startsWith("/api/")) return "/api/(unrouted)";',
    to: '  if (normalized === "/api" || normalized.startsWith("/api/")) return "/api/(unrouted)";',
  },
  {
    name: "SEC-04 unroutedLabel classifies non-GET/HEAD dot paths as /(asset)",
    file: "telemetry.ts",
    from: '  if (isRead) {\n    if (\n      lower.startsWith("/assets/") ||',
    to: '  if (true) {\n    if (\n      lower.startsWith("/assets/") ||',
  },
  {
    name: "SEC-04 unroutedLabel ignores HEAD method on read paths",
    file: "telemetry.ts",
    from: '  const isRead = method === "GET" || method === "HEAD";',
    to: '  const isRead = method === "GET";',
  },
  {
    name: "SEC-04 aborted request on a quiet path is silently dropped",
    file: "telemetry.ts",
    from: "      if (!aborted && quiet.has(loggedPath) && res.statusCode < 400) return;",
    to: "      if (quiet.has(loggedPath) && res.statusCode < 400) return;",
  },
  {
    name: "SEC-04 installRequestTelemetry accepts an unknown unroutedMode",
    file: "telemetry.ts",
    from: '  if (unroutedMode !== "web" && unroutedMode !== "api") {',
    to: "  if (false) {",
  },
  {
    name: "SEC-04 normalizeStaticPattern accepts query strings or fragments",
    file: "telemetry.ts",
    from: '  if (pattern.includes("?") || pattern.includes("#")) {',
    to: "  if (false) {",
  },
  {
    name: "SEC-04 ignoreSuccessfulPaths skips trailing-slash normalization",
    file: "telemetry.ts",
    from: '    const normalized = normalizeStaticPattern(\n      entry,\n      "installRequestTelemetry ignoreSuccessfulPaths entry",\n      false,\n    );',
    to: "    const normalized = entry as string;",
  },
  // --- 0.13.0: pure location-key canonicalization & exact grant-set helper (ticket #1720) ---
  {
    name: "location: canonicalLocationKey coerces non-strings (including boxed String) instead of failing closed",
    file: "location.ts",
    from: '  if (typeof value !== "string") return "";\n\n  let words = value',
    to: '  if (value == null) return "";\n\n  let words = String(value)',
  },
  {
    name: "location: canonicalLocationKey skips NFKD normalization (accents drop letters)",
    file: "location.ts",
    from: '    .normalize("NFKD")\n',
    to: "",
  },
  {
    name: "location: canonicalLocationKey skips combining-mark stripping (accented brand prefix breaks)",
    file: "location.ts",
    from: '    .replace(COMBINING_MARKS, "")\n',
    to: "",
  },
  {
    name: "location: canonicalLocationKey strips only the first combining mark (missing /g flag)",
    file: "location.ts",
    from: "const COMBINING_MARKS = /\\p{M}/gu;",
    to: "const COMBINING_MARKS = /\\p{M}/u;",
  },
  {
    name: "location: canonicalLocationKey drops trailing space from BRAND_PREFIX (word boundary broken)",
    file: "location.ts",
    from: 'const BRAND_PREFIX = "the mule ";',
    to: 'const BRAND_PREFIX = "the mule";',
  },
  {
    name: "location: canonicalLocationKey skips lowercase folding",
    file: "location.ts",
    from: "    .toLowerCase()\n",
    to: "",
  },
  {
    name: "location: canonicalLocationKey drops spaces between words instead of normalizing separators",
    file: "location.ts",
    from: '    .replace(NON_ALNUM, " ")\n',
    to: '    .replace(NON_ALNUM, "")\n',
  },
  {
    name: "location: canonicalLocationKey skips trim before brand prefix check",
    file: "location.ts",
    from: "    .trim();",
    to: "    ;",
  },
  {
    name: "location: canonicalLocationKey keeps leading 'the mule ' prefix instead of stripping it",
    file: "location.ts",
    from: "  if (words.startsWith(BRAND_PREFIX)) {\n    words = words.slice(BRAND_PREFIX.length);\n  }",
    to: "  if (false) {\n    words = words.slice(BRAND_PREFIX.length);\n  }",
  },
  {
    name: "location: canonicalLocationKey strips repeated 'the mule ' prefixes instead of one",
    file: "location.ts",
    from: "  if (words.startsWith(BRAND_PREFIX)) {",
    to: "  while (words.startsWith(BRAND_PREFIX)) {",
  },
  {
    name: "location: canonicalLocationKey introduces an alias for stcath",
    file: "location.ts",
    from: "  return token;\n}",
    to: '  return token === "stcath" ? "stcatharines" : token;\n}',
  },
  {
    name: "location: canonicalLocationKey accepts brand-only 'themule'",
    file: "location.ts",
    from: '  if (!token || token === "themule" || token === "mule") return "";',
    to: '  if (!token || token === "mule") return "";',
  },
  {
    name: "location: canonicalLocationKey accepts brand-only 'mule'",
    file: "location.ts",
    from: '  if (!token || token === "themule" || token === "mule") return "";',
    to: '  if (!token || token === "themule") return "";',
  },
  {
    name: "location: canonicalLocationKey fails to collapse interior whitespace",
    file: "location.ts",
    from: '  const token = words.replace(WHITESPACE, "");',
    to: "  const token = words;",
  },
  {
    name: "location: locationsMatch lets empty canonical forms match each other",
    file: "location.ts",
    from: "  if (!left) return false;",
    to: "  if (false) return false;",
  },
  {
    name: "location: locationsMatch uses substring containment instead of exact equality (hamilton/milton over-grant)",
    file: "location.ts",
    from: "  return left === canonicalLocationKey(b);",
    to: "  const right = canonicalLocationKey(b);\n  return Boolean(right) && (left === right || left.includes(right) || right.includes(left));",
  },
  {
    name: "location: extractGrantKey accepts inherited prototype key property",
    file: "location.ts",
    from: '    Object.hasOwn(entry, "key")',
    to: '    "key" in entry',
  },
  {
    name: "location: extractGrantKey accepts array with expando key property",
    file: "location.ts",
    from: "    !Array.isArray(entry) &&",
    to: "    true &&",
  },
  {
    name: "location: findLocationGrant authorizes blank/brand-only keys under 'all'",
    file: "location.ts",
    from: '  const target = canonicalLocationKey(requested);\n  if (!target) return null;\n\n  if (grants === "all") return "all";',
    to: '  if (grants === "all") return "all";\n  const target = canonicalLocationKey(requested);\n  if (!target) return null;',
  },
  {
    name: "location: findLocationGrant treats ['all'] inside grant array as fleet-wide access",
    file: "location.ts",
    from: "  if (!Array.isArray(grants)) return null;",
    to: '  if (!Array.isArray(grants)) return null;\n  if (grants.includes("all" as T)) return "all" as T;',
  },
  {
    name: "location: findLocationGrant accepts array-like or single-char string grants instead of requiring Array",
    file: "location.ts",
    from: "  if (!Array.isArray(grants)) return null;\n\n  let matched",
    to: "  if (!grants) return null;\n\n  let matched",
  },
  {
    name: "location: findLocationGrant returns first match instead of failing closed on ambiguous/duplicate grants",
    file: "location.ts",
    from: "    if (hasMatch) return null;",
    to: "    return grant;",
  },
  {
    name: "location: hasLocationAccess treats null as authorized",
    file: "location.ts",
    from: "  return findLocationGrant(grants, requested) !== null;",
    to: "  return findLocationGrant(grants, requested) !== undefined;",
  },
  {
    name: "location: buildGrantIndex indexes blank/brand-only grants instead of ignoring them",
    file: "location.ts",
    from: "    if (!key) continue;",
    to: "    if (false) continue;",
  },
  {
    name: "location: buildGrantIndex overwrites colliding grants instead of poisoning them as ambiguous",
    file: "location.ts",
    from: "    if (index.has(key)) {\n      index.set(key, AMBIGUOUS);\n    } else {",
    to: "    if (false) {\n      index.set(key, AMBIGUOUS);\n    } else {",
  },
  {
    name: "location: buildGrantIndex deletes on collision instead of sticky AMBIGUOUS (3rd duplicate over-grants)",
    file: "location.ts",
    from: "      index.set(key, AMBIGUOUS);",
    to: "      index.delete(key);",
  },
  {
    name: "location: buildGrantIndex uses plain object instead of Map (prototype collision on constructor)",
    file: "location.ts",
    from: "function buildGrantIndex(grants: readonly unknown[]): Map<string, true | typeof AMBIGUOUS> {\n  const index = new Map<string, true | typeof AMBIGUOUS>();\n  for (let i = 0; i < grants.length; i += 1) {\n    const key = extractGrantKey(grants[i]);\n    if (!key) continue;\n    if (index.has(key)) {\n      index.set(key, AMBIGUOUS);\n    } else {\n      index.set(key, true);\n    }\n  }\n  return index;\n}",
    to: "function buildGrantIndex(grants: readonly unknown[]): Map<string, true | typeof AMBIGUOUS> {\n  const raw: Record<string, true | typeof AMBIGUOUS> = {};\n  for (let i = 0; i < grants.length; i += 1) {\n    const key = extractGrantKey(grants[i]);\n    if (!key) continue;\n    if (key in raw) {\n      raw[key] = AMBIGUOUS;\n    } else {\n      raw[key] = true;\n    }\n  }\n  return { get: (k: string) => raw[k] } as unknown as Map<string, true | typeof AMBIGUOUS>;\n}",
  },
  {
    name: "location: filterGrantedLocations keeps blank/brand-only items under 'all'",
    file: "location.ts",
    from: '    if (index === null ? key !== "" : index.get(key) === true) {',
    to: "    if (index === null ? true : index.get(key) === true) {",
  },
  {
    name: "location: filterGrantedLocations scans grants per item (O(N*G)) instead of indexing once",
    file: "location.ts",
    from: '  const index = grants === "all" ? null : buildGrantIndex(grants);\n  const kept: T[] = [];\n  for (let i = 0; i < items.length; i += 1) {\n    const item = items[i];\n    const key = getKey !== undefined ? canonicalLocationKey(getKey(item)) : extractGrantKey(item);\n    if (index === null ? key !== "" : index.get(key) === true) {\n      kept.push(item);\n    }\n  }',
    to: '  const kept: T[] = [];\n  for (let i = 0; i < items.length; i += 1) {\n    const item = items[i];\n    const raw = getKey !== undefined ? getKey(item) : extractGrantKey(item);\n    if (hasLocationAccess(grants, raw)) {\n      kept.push(item);\n    }\n  }',
  },
  {
    name: "location: filterGrantedLocations accepts array-like or single-char string grants instead of requiring Array",
    file: "location.ts",
    from: '  if (grants !== "all" && !Array.isArray(grants)) return [];',
    to: '  if (grants !== "all" && !grants) return [];',
  },
  {
    name: "location: filterGrantedLocations accepts array-like or single-char string items instead of requiring Array",
    file: "location.ts",
    from: "  if (!Array.isArray(items)) return [];",
    to: "  if (!items) return [];",
  },
  {
    name: "location: filterGrantedLocations reverses input order instead of preserving it",
    file: "location.ts",
    from: "      kept.push(item);",
    to: "      kept.unshift(item);",
  },
  {
    name: "location: filterGrantedLocations accepts non-function getKey instead of failing closed",
    file: "location.ts",
    from: '  if (getKey !== undefined && typeof getKey !== "function") return [];',
    to: "  if (false) return [];",
  },
  {
    name: "location: the public location subpath is missing",
    file: "package.json",
    from: '"./location":',
    to: '"./other-location":',
  },
  {
    name: "location: the public location points TypeScript at the root declarations",
    file: "package.json",
    from: '"types": "./dist/location.d.ts"',
    to: '"types": "./dist/index.d.ts"',
  },
  {
    name: "location: package.json omits sideEffects: false",
    file: "package.json",
    from: '"sideEffects": false,',
    to: '"sideEffects": true,',
  },
  {
    name: "location: the browser location module imports a Node dependency",
    file: "location.ts",
    from: "const COMBINING_MARKS = /\\p{M}/gu;",
    to: 'import "node:fs";\nconst COMBINING_MARKS = /\\p{M}/gu;',
  },
  {
    name: "location: the package omits dist/location.js from its shipped files",
    file: "package.json",
    from: '"dist",',
    to: '"dist", "!dist/location.js",',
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
// MULE_MUTATION_ONLY re-runs a sample, for a checker: comma-separated 1-based
// mutant numbers (as in the evidence names, mutation-07) or name substrings.
// The baseline, restoration and summary checks are the same; success then
// means every SELECTED mutant was killed, and the summary says it was a sample.
const only = (process.env.MULE_MUTATION_ONLY ?? "").split(",").map((term) => term.trim()).filter(Boolean);
const SELECTED = [...MUTATIONS.entries()].filter(([index, mutation]) => only.length === 0
  || only.some((term) => (/^\d+$/.test(term) ? Number(term) === index + 1 : mutation.name.includes(term))));
assert.ok(SELECTED.length > 0, "MULE_MUTATION_ONLY selected no mutants");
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
    "test/terminal-error.test.js", "test/calendar.test.js", "test/calendar-package.test.js",
    "test/audit-event.test.js", "test/audit-event-types.test.js",
    "test/notices.test.js", "test/backup-archive.test.js", "test/backup-schedule.test.js",
    "test/backup-limits.test.js", "test/http-security.test.js", "test/request-telemetry.test.js",
    "test/location.test.js", "test/location-package.test.js",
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
  for (const [index, mutation] of SELECTED) {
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
      const diff = run(`${name}-diff`, "git", ["-c", `safe.directory=${root.replaceAll("\\", "/")}`, "diff", "--", path.relative(root, target)]);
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
  && results.length === SELECTED.length && killed === SELECTED.length;
save("summary.json", { success, total: SELECTED.length, of: MUTATIONS.length, sample: only.length > 0 ? only : null, killed, baseline, restoredBuild, fatalError, results });
console.log(`\n${killed}/${SELECTED.length} assertion-backed kills${only.length > 0 ? ` (sample of ${MUTATIONS.length})` : ""}. Evidence: ${evidence}`);
if (!success) {
  for (const result of results.filter((result) => result.outcome !== "killed")) {
    console.error(`${result.outcome}: ${result.name}: ${result.reason}`);
  }
  process.exitCode = 1;
}
