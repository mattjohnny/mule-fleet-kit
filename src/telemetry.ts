// Structured request and runtime logging.
//
// One JSON object per line — `info` on stdout, `warn` and `error` on stderr,
// both of which Render's log drain ships to Better Stack. Field names are
// snake_case because that is what the fleet's log source already indexes.
//
// WHAT IS DELIBERATELY NOT LOGGED, and why — see also the log-hygiene rule in
// mule-fleet-docs/standards.md (SEC-04):
//
//   caller paths       route patterns or fixed unrouted labels only, never the
//                      raw URL path or query string. Paths and query strings
//                      can carry e-mails, names, location keys, or capability
//                      tokens, and a log line is copied far more widely than a
//                      URL bar.
//   caller request IDs inbound `X-Request-ID` is never adopted, echoed, logged,
//                      or stored in audit events; every request gets a
//                      server-issued ID.
//   headers, cookies   no allow-list is worth the risk here; the session cookie
//                      and the Portal's tokens both travel in them.
//   the request body   same reason, plus it is where staff names and wages live.
//
// `cf_ray` is the one header exception: Cloudflare's opaque ray ID carries no
// personal data and joins a log line to Cloudflare's view of the request, so it
// is logged only when it is a single own header string shaped like a real
// Cloudflare ray ID (`16 lowercase hex - 3..4 uppercase ASCII letters`).

import crypto from "node:crypto";
import {
  monitorEventLoopDelay,
  performance,
  type EventLoopUtilization,
} from "node:perf_hooks";
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";

const NS_PER_MS = 1_000_000;
const EVENT_LOOP_SAMPLE_MS = 60_000;

/** A request took at least this long → the line is emitted at `warn`. */
const SLOW_REQUEST_MS = 1_000;

/** Event-loop stall at least this long in a sample window → `warn`. */
const EVENT_LOOP_STALL_MS = 500;

/** Cloudflare ray ID: 16 lowercase hex characters, hyphen, 3–4 uppercase IATA/colo letters. */
const CF_RAY = /^[0-9a-f]{16}-[A-Z]{3,4}$/;

/** 1 to 200 visible ASCII characters (no whitespace, control chars, or non-ASCII). */
const VISIBLE_ASCII_1_TO_200 = /^[\x21-\x7e]{1,200}$/;

export type LogLevel = "info" | "warn" | "error";

export type UnroutedPathMode = "web" | "api";

function validCfRay(req: Request): string | undefined {
  const headers = req.headers;
  const raw =
    headers && Object.hasOwn(headers, "cf-ray") ? headers["cf-ray"] : undefined;
  return typeof raw === "string" && CF_RAY.test(raw) ? raw : undefined;
}

/** The deployed commit, short — the same value every app reports as `build` on /health. */
export function buildSha(): string {
  return (process.env.RENDER_GIT_COMMIT || "dev").slice(0, 7);
}

/** Envelope keys a caller must not be able to overwrite. */
const RESERVED_FIELDS = new Set([
  "timestamp",
  "level",
  "event",
  "build",
  "service_id",
  "instance_id",
]);

/**
 * A JSON replacer that cannot throw on the values apps actually pass.
 *
 * `JSON.stringify` throws on a BigInt and on a circular reference, and
 * `logEvent` is called from places where a throw is catastrophic rather than
 * annoying: inside a `res.once("finish")` listener (Express cannot catch it —
 * the response is already sent — so it becomes an uncaughtException and kills
 * the server) and inside `runTrackedJob` before the work starts (the job then
 * silently never runs, and the only evidence is a heartbeat expiring hours
 * later). Both were reproduced.
 */
function safeReplacer(): (key: string, value: unknown) => unknown {
  const seen = new WeakSet<object>();
  return function replacer(this: unknown, _key: string, value: unknown): unknown {
    if (typeof value === "bigint") return `${value}n`;
    if (typeof value === "object" && value !== null) {
      if (seen.has(value as object)) return "[circular]";
      seen.add(value as object);
    }
    return value;
  };
}

/** Serialize, degrading rather than throwing if a value is still hostile. */
function stringifyOrDegrade(payload: Record<string, unknown>): string {
  try {
    return JSON.stringify(payload, safeReplacer()) ?? "{}";
  } catch {
    // Something exotic survived the replacer — a throwing toJSON, most likely.
    // Keep the envelope and drop only the offending values, so the line still
    // says what happened and where.
    const safe: Record<string, unknown> = {};
    let dropped = 0;
    for (const [key, value] of Object.entries(payload)) {
      try {
        JSON.stringify(value, safeReplacer());
        safe[key] = value;
      } catch {
        dropped += 1;
      }
    }
    if (dropped > 0) safe.unserializable_fields = dropped;
    try {
      return JSON.stringify(safe) ?? "{}";
    } catch {
      return `{"level":"error","event":"log_event_failed"}`;
    }
  }
}

/**
 * Emit one structured line.
 *
 * STREAMS: `info` goes to stdout; `warn` and `error` both go to stderr, because
 * Node's `console.warn` is an alias for `console.error`. An earlier version of
 * this comment claimed warn went to stdout, and the test asserted that claim by
 * defining the mapping it then checked — so the docs, the test and the code all
 * agreed with each other and none of them agreed with Node.
 *
 * Callers own the contents of `fields`. Do not pass request bodies, headers,
 * cookies, query strings, e-mail addresses, or anything derived from a
 * credential — read the header comment before adding a field. Envelope keys are
 * protected: a caller field named `level` or `event` is prefixed rather than
 * applied, so a log line can never contradict the stream it was written to.
 */
export function logEvent(
  level: LogLevel,
  event: string,
  fields: Record<string, unknown> = {}
): void {
  const payload: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    event,
    build: buildSha(),
    service_id: process.env.RENDER_SERVICE_ID,
    instance_id: process.env.RENDER_INSTANCE_ID,
  };
  for (const [key, value] of Object.entries(fields)) {
    payload[RESERVED_FIELDS.has(key) ? `field_${key}` : key] = value;
  }

  const line = stringifyOrDegrade(payload);
  if (level === "info") console.log(line);
  else console.error(line);
}

/**
 * The request id for a request, once installRequestTelemetry has run.
 *
 * Use it when logging anything about the request in progress, so an error line
 * can be joined to its `http_request` line.
 */
export function requestId(res: Response): string | undefined {
  if (typeof res !== "object" || res === null) return undefined;
  const kept = retainedRequestId(res);
  if (kept !== undefined) return kept;
  const value = res.locals?.requestId;
  return typeof value === "string" ? value : undefined;
}

// The ID ensureRequestId first chose for each response. Middleware may later
// replace `res.locals` or change `res.locals.requestId`; the log line and the
// header keep this one, and audit events are refused if the two disagree.
const retainedRequestIds = new WeakMap<object, string>();
// Responses whose ID request telemetry chose or confirmed. Only these may
// record an audit event, so every event has an `http_request` line.
const telemetryResponses = new WeakSet<object>();

/** The ID chosen for this response by caller attribution or request telemetry. */
export function retainedRequestId(res: unknown): string | undefined {
  return typeof res === "object" && res !== null ? retainedRequestIds.get(res) : undefined;
}

/** The ID request telemetry itself chose or confirmed for this response, if it has run. */
export function telemetryRequestId(res: unknown): string | undefined {
  if (typeof res !== "object" || res === null || !telemetryResponses.has(res)) return undefined;
  return retainedRequestIds.get(res);
}

/**
 * A request ID the fleet accepts: 1 to 200 visible ASCII characters. Audit
 * events record it as their correlation ID, so it may not carry whitespace,
 * control characters or non-ASCII text into a log line or an export.
 */
export function isWellFormedRequestId(value: unknown): value is string {
  return typeof value === "string" && VISIBLE_ASCII_1_TO_200.test(value);
}

/**
 * Ensure request-scoped middleware shares one server-issued response-local
 * correlation id (SEC-04).
 *
 * An inbound `X-Request-ID` header is NEVER adopted, echoed, logged, or stored
 * in an audit event. When server middleware registered before caller
 * attribution and request telemetry has already set a well-formed
 * `res.locals.requestId`, that server-issued ID is kept; otherwise a fresh
 * `crypto.randomUUID()` is minted.
 *
 * The first ID chosen for a response is kept for that response. A second call
 * (caller attribution, then request telemetry, or telemetry installed twice)
 * returns it again, or throws if `res.locals.requestId` has since been changed
 * to a different ID, so a misordered middleware is caught rather than silently
 * overwritten.
 */
export function ensureRequestId(_req: Request, res: Response): string {
  const kept = retainedRequestIds.get(res);
  const preset: unknown = res.locals?.requestId;
  if (kept !== undefined && preset !== undefined && preset !== kept) {
    // Something between two installs put a different ID on the response.
    // Refuse so the misordering is caught instead of silently overwritten.
    throw new Error(
      "res.locals.requestId was changed after the request ID was chosen; register the middleware that " +
        "sets it before installRenderCallerAttribution and installRequestTelemetry",
    );
  }
  const id: string =
    kept !== undefined
      ? kept
      : preset !== undefined
        ? isWellFormedRequestId(preset) ? preset : crypto.randomUUID()
        : crypto.randomUUID();
  retainedRequestIds.set(res, id);
  res.setHeader("X-Request-ID", id);
  if (res.locals && typeof res.locals === "object") {
    res.locals.requestId = id;
  }
  return id;
}

// --- Route-pattern logging (SEC-04) ------------------------------------------

interface RouterBaseFrame {
  rawBaseUrl: string;
  pattern: string;
  routeBefore: unknown;
}

interface ResponseTelemetryState {
  bases: RouterBaseFrame[];
  ignoredRoutes: Set<unknown>;
  gatePattern?: string;
  unroutedMode?: UnroutedPathMode;
  quietReadLiterals?: Map<string, string>;
}

const responseStates = new WeakMap<object, ResponseTelemetryState>();

function getResponseState(res: object): ResponseTelemetryState {
  let state = responseStates.get(res);
  if (!state) {
    state = { bases: [], ignoredRoutes: new Set<unknown>() };
    responseStates.set(res, state);
  }
  return state;
}

function readResponseState(res: unknown): ResponseTelemetryState | undefined {
  return typeof res === "object" && res !== null ? responseStates.get(res) : undefined;
}

const UNROUTED_LABEL = "(unrouted)";
const PARAM_SEGMENT = /^:[A-Za-z_][A-Za-z0-9_]*$/;
const PATTERN_SYNTAX = /[:*{}(?+\\]/;
const ASCII_ALNUM = /^[A-Za-z0-9]+$/;
// RFC 9112 absolute-form HTTP/1.1 request-target prefix (`http://host/path`).
const ABSOLUTE_URI_ORIGIN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/;

function normalizeStaticPattern(
  pattern: unknown,
  label: string,
  allowUnrouted: boolean,
): string {
  if (typeof pattern !== "string") {
    throw new TypeError(`${label} must be a string`);
  }
  if (!VISIBLE_ASCII_1_TO_200.test(pattern)) {
    throw new RangeError(`${label} must be 1 to 200 visible ASCII characters`);
  }
  if (pattern.includes("?") || pattern.includes("#")) {
    throw new RangeError(`${label} must not contain a query string or fragment`);
  }
  if (allowUnrouted && pattern === UNROUTED_LABEL) {
    return UNROUTED_LABEL;
  }
  if (!pattern.startsWith("/") || pattern.includes("//")) {
    throw new RangeError(`${label} must start with "/" and contain no empty segments`);
  }
  return pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
}

function normalizePathSlashes(raw: string): string {
  if (raw.length <= 1) return raw;
  return raw.replace(/\/+$/, "") || "/";
}

function joinRoutePattern(bases: readonly RouterBaseFrame[], routePath: string): string {
  const activeBases = bases
    .map((frame) => frame.pattern)
    .filter((pattern) => pattern !== "/");
  const normalizedRoute = normalizePathSlashes(routePath);
  if (activeBases.length === 0) {
    return normalizedRoute === "" ? "/" : normalizedRoute;
  }
  const prefix = activeBases.join("");
  if (normalizedRoute === "" || normalizedRoute === "/") {
    return prefix;
  }
  return normalizedRoute.startsWith("/")
    ? `${prefix}${normalizedRoute}`
    : `${prefix}/${normalizedRoute}`;
}

function formatRegExpRoute(bases: readonly RouterBaseFrame[]): string {
  return joinRoutePattern(bases, "/(regexp)");
}

function rawRequestPath(req: Request): string {
  const raw = req as { originalUrl?: unknown; url?: unknown; path?: unknown } | null | undefined;
  const candidate =
    typeof raw?.originalUrl === "string"
      ? raw.originalUrl
      : typeof raw?.url === "string"
        ? raw.url
        : typeof raw?.path === "string"
          ? raw.path
          : "";
  const stripped = candidate.replace(ABSOLUTE_URI_ORIGIN, "");
  const pathname = stripped.split(/[?#]/, 1)[0] ?? "";
  if (pathname === "" && stripped !== candidate) return "/";
  return pathname;
}

function isBasePrefixOf(prefix: string, target: string): boolean {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  if (cleanPrefix.length === 0) return true;
  if (target.length < cleanPrefix.length) return false;
  if (target.slice(0, cleanPrefix.length).toLowerCase() !== cleanPrefix.toLowerCase()) {
    return false;
  }
  return target.length === cleanPrefix.length || target[cleanPrefix.length] === "/";
}

function activeBasesForRequest(
  req: Request,
  bases: readonly RouterBaseFrame[],
): readonly RouterBaseFrame[] {
  if (bases.length === 0) return bases;
  const currentBase =
    typeof (req as { baseUrl?: unknown } | null | undefined)?.baseUrl === "string"
      ? (req as { baseUrl: string }).baseUrl
      : "";
  if (currentBase === "") return bases;
  // When executing inside a mounted router (e.g. after an inner router error
  // was recovered by an outer router's error middleware), drop any deeper
  // frames whose rawBaseUrl is no longer a prefix of req.baseUrl.
  return bases.filter((frame) => isBasePrefixOf(frame.rawBaseUrl, currentBase));
}

function relativeRawPath(req: Request, bases: readonly RouterBaseFrame[]): string {
  const full = rawRequestPath(req);
  const rawBase =
    bases.length > 0
      ? bases[bases.length - 1]!.rawBaseUrl
      : typeof (req as { baseUrl?: unknown } | null | undefined)?.baseUrl === "string"
        ? (req as { baseUrl: string }).baseUrl
        : "";
  const cleanBase = rawBase.replace(/\/+$/, "");
  if (cleanBase.length > 0 && isBasePrefixOf(cleanBase, full)) {
    return full.slice(cleanBase.length) || "/";
  }
  return full || "/";
}

function pathSegments(normalized: string): string[] {
  if (normalized === "" || normalized === "/") return [];
  return normalized.replace(/^\/+/, "").split("/");
}

function isSimpleParamPattern(pattern: string): boolean {
  if (!PATTERN_SYNTAX.test(pattern)) return false;
  const segments = pathSegments(normalizePathSlashes(pattern));
  return segments.every((seg) => !PATTERN_SYNTAX.test(seg) || PARAM_SEGMENT.test(seg));
}

function matchesSimpleParamPattern(pattern: string, relSegments: readonly string[]): boolean {
  const patternSegments = pathSegments(normalizePathSlashes(pattern));
  if (patternSegments.length !== relSegments.length) return false;
  for (let i = 0; i < patternSegments.length; i += 1) {
    const pSeg = patternSegments[i]!;
    const rSeg = relSegments[i]!;
    if (PARAM_SEGMENT.test(pSeg)) {
      if (rSeg.length === 0) return false;
    } else if (pSeg.toLowerCase() !== rSeg.toLowerCase()) {
      return false;
    }
  }
  return true;
}

function dedupJoin(patterns: readonly string[]): string {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of patterns) {
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return unique.join("|");
}

function resolveArrayRoutePath(
  elements: readonly unknown[],
  bases: readonly RouterBaseFrame[],
  req: Request,
  gatePattern: string | undefined,
): string | undefined {
  const stringElements: string[] = [];
  let hasRegExp = false;
  for (const el of elements) {
    if (typeof el === "string") stringElements.push(el);
    else if (el instanceof RegExp) hasRegExp = true;
  }
  if (stringElements.length === 0) return undefined;

  const relNorm = normalizePathSlashes(relativeRawPath(req, bases));
  const relLower = relNorm.toLowerCase();
  const relSegments = pathSegments(relNorm);

  // Pass 1: exact case-insensitive match against a developer-authored literal element.
  for (const el of stringElements) {
    if (!PATTERN_SYNTAX.test(el)) {
      const elNorm = normalizePathSlashes(el || "/");
      if (elNorm.toLowerCase() === relLower) {
        return joinRoutePattern(bases, el);
      }
    }
  }

  const complexStrings = stringElements.filter(
    (el) => PATTERN_SYNTAX.test(el) && !isSimpleParamPattern(el),
  );

  // Pass 2: segment-by-segment match against simple `:param` patterns (no decoding).
  // Only unambiguous when no complex/suffixed/RegExp element could have matched instead.
  if (!hasRegExp && complexStrings.length === 0) {
    const paramMatches: string[] = [];
    for (const el of stringElements) {
      if (isSimpleParamPattern(el) && matchesSimpleParamPattern(el, relSegments)) {
        paramMatches.push(el);
      }
    }
    if (paramMatches.length === 1) {
      return joinRoutePattern(bases, paramMatches[0]!);
    }
    if (paramMatches.length > 1) {
      return dedupJoin(paramMatches.map((el) => joinRoutePattern(bases, el)));
    }
  }

  // Pass 3: single remaining wildcard/complex string element (e.g. `["/api", "/api/*splat"]`),
  // when no simple-param or RegExp elements compete with it.
  const hasSimpleParam = stringElements.some(isSimpleParamPattern);
  if (!hasRegExp && !hasSimpleParam && complexStrings.length === 1) {
    return joinRoutePattern(bases, complexStrings[0]!);
  }

  // If a RegExp element is present and no concrete string matched in Passes 1–3,
  // allow an explicit `setRequestLogPattern` label to name the route cleanly.
  if (hasRegExp && gatePattern !== undefined) {
    return gatePattern;
  }

  // Pass 4: deterministic deduplicated "|" join of all formatted elements.
  const formatted: string[] = [];
  for (const el of elements) {
    if (typeof el === "string") formatted.push(joinRoutePattern(bases, el));
    else if (el instanceof RegExp) formatted.push(formatRegExpRoute(bases));
  }
  return dedupJoin(formatted);
}

function hasFileExtension(normalized: string): boolean {
  const slash = normalized.lastIndexOf("/");
  const segment = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const dot = segment.lastIndexOf(".");
  if (dot < 0) return false;
  const ext = segment.slice(dot + 1);
  return ext.length >= 1 && ext.length <= 10 && ASCII_ALNUM.test(ext);
}

function unroutedLabel(req: Request, state: ResponseTelemetryState | undefined): string {
  const normalized = normalizePathSlashes(rawRequestPath(req));
  const lower = normalized.toLowerCase();
  const method =
    typeof (req as { method?: unknown } | null | undefined)?.method === "string"
      ? req.method.toUpperCase()
      : "";
  const isRead = method === "GET" || method === "HEAD";
  const mode: UnroutedPathMode = state?.unroutedMode ?? "web";

  if (isRead && state?.quietReadLiterals?.has(lower)) {
    return state.quietReadLiterals.get(lower)!;
  }

  if (mode === "api") {
    if (isRead && lower === "/health") return "/health";
    return UNROUTED_LABEL;
  }

  if (isRead && lower === "/api/health") return "/api/health";
  if (lower === "/api" || lower.startsWith("/api/")) return "/api/(unrouted)";
  if (lower === "/auth" || lower.startsWith("/auth/")) return "/auth/(unrouted)";
  if (isRead && lower === "/") return "/";
  if (isRead && lower === "/health") return "/health";
  if (isRead) {
    if (
      lower.startsWith("/assets/") ||
      lower.startsWith("/fonts/") ||
      hasFileExtension(normalized)
    ) {
      return "/(asset)";
    }
    return "/(page)";
  }
  return UNROUTED_LABEL;
}

/**
 * Wrap a mounted Express sub-router so its static mount pattern is recorded on
 * entry, kept across sync/async error unwinds (for app-local error middleware
 * and `installErrorTelemetry`), and popped on clean router exit (`next()`,
 * `next("router")`, `next("route")`). Never emits raw `req.baseUrl`, so
 * parameterized mounts like `/locations/:locationKey` and case-variant paths
 * like `/API/health` never leak caller text.
 *
 * Mount directly at the `use()` site:
 *
 *   app.use("/api", requireAuth, recordRouterBase("/api", api));
 *   api.use("/locations/:locationKey", requireLocation, recordRouterBase("/locations/:locationKey", scoped));
 */
export function recordRouterBase(
  mountPattern: string,
  router: RequestHandler,
): RequestHandler {
  const normalizedMount = normalizeStaticPattern(
    mountPattern,
    "recordRouterBase mountPattern",
    false,
  );
  if (typeof router !== "function") {
    throw new TypeError("recordRouterBase router must be a function");
  }

  return (req, res, next) => {
    const state = getResponseState(res);
    const routeBefore = (req as { route?: unknown }).route;
    const frame: RouterBaseFrame = {
      rawBaseUrl: typeof req.baseUrl === "string" ? req.baseUrl : "",
      pattern: normalizedMount,
      routeBefore,
    };
    state.bases.push(frame);

    let doneCalled = false;
    const done: NextFunction = (err?: unknown) => {
      if (doneCalled) return;
      doneCalled = true;
      if (!err || err === "router" || err === "route") {
        const index = state.bases.lastIndexOf(frame);
        if (index >= 0) state.bases.splice(index);
        const routeAfter = (req as { route?: unknown }).route;
        if (routeAfter !== undefined && routeAfter !== routeBefore) {
          state.ignoredRoutes.add(routeAfter);
        }
      }
      if (!err) next();
      else next(err);
    };

    const returned: unknown = router(req, res, done);
    if (
      returned !== null &&
      (typeof returned === "object" || typeof returned === "function") &&
      typeof (returned as { then?: unknown }).then === "function"
    ) {
      (returned as PromiseLike<unknown>).then(undefined, (error: unknown) => {
        if (!doneCalled) {
          doneCalled = true;
          next(error);
        }
      });
    }
  };
}

/**
 * Mark a static route pattern for a pre-route gate (a middleware that answers
 * before any route matches) or for a `RegExp` catch-all route handler. A later
 * matched concrete Express route overrides a pre-route gate pattern.
 */
export function setRequestLogPattern(res: Response, pattern: string): void {
  if (typeof res !== "object" || res === null) {
    throw new TypeError("setRequestLogPattern requires a response object");
  }
  const normalized = normalizeStaticPattern(pattern, "setRequestLogPattern pattern", true);
  getResponseState(res).gatePattern = normalized;
}

/**
 * Compute the safe logged path for a request (SEC-04): never a raw caller path
 * or query string, and never mutates `req.path`.
 *
 * Priority:
 *   1. Matched concrete Express route (`string` or `Array` with strings),
 *      prefixed with any active `recordRouterBase` mount patterns.
 *   2. Explicit pattern marked via `setRequestLogPattern(res, pattern)`.
 *   3. Matched `RegExp` route (`${base}/(regexp)` or `"/(regexp)"`).
 *   4. Fixed unrouted label according to `unroutedMode` (`"web"` or `"api"`).
 */
export function loggedRequestPath(req: Request, res: Response): string {
  const state = readResponseState(res);
  const allBases = activeBasesForRequest(req, state?.bases ?? []);
  const route = (req as { route?: { path?: unknown } } | null | undefined)?.route;
  const activeRoute =
    route !== undefined &&
    route !== null &&
    !(state?.ignoredRoutes.has(route) ?? false)
      ? route
      : undefined;

  // If `activeRoute` was already matched BEFORE entering a child router (e.g.
  // an outer `app.all("/api/*splat", mw)` calling `next()` into a wrapped
  // router), never prefix it with frames pushed after it matched, and let a
  // `setRequestLogPattern` set inside the child router take precedence.
  let basesForRoute = allBases;
  let routeMatchedBeforeChildRouter = false;
  if (activeRoute !== undefined) {
    const outerCutoff = allBases.findIndex((frame) => frame.routeBefore === activeRoute);
    if (outerCutoff >= 0) {
      basesForRoute = allBases.slice(0, outerCutoff);
      routeMatchedBeforeChildRouter = true;
    }
  }

  if (routeMatchedBeforeChildRouter && state?.gatePattern !== undefined) {
    return state.gatePattern;
  }

  if (activeRoute !== undefined) {
    const routePath = activeRoute.path;
    if (typeof routePath === "string") {
      return joinRoutePattern(basesForRoute, routePath);
    }
    if (Array.isArray(routePath)) {
      const resolved = resolveArrayRoutePath(
        routePath,
        basesForRoute,
        req,
        state?.gatePattern,
      );
      if (resolved !== undefined) return resolved;
    }
  }

  if (state?.gatePattern !== undefined) {
    return state.gatePattern;
  }

  if (activeRoute !== undefined) {
    const routePath = activeRoute.path;
    if (
      routePath instanceof RegExp ||
      (Array.isArray(routePath) && routePath.some((el) => el instanceof RegExp))
    ) {
      return formatRegExpRoute(basesForRoute);
    }
  }

  return unroutedLabel(req, state);
}

/**
 * Does this path segment look like a secret rather than a name?
 *
 * Retained alongside `redactPath` for backward compatibility. Since v0.12.0,
 * `http_request` and `unhandled_error` emit route patterns or fixed unrouted
 * labels via `loggedRequestPath` rather than redacting raw caller paths.
 */
const HEX_TOKEN = /^[A-Fa-f0-9]{16,}$/;
const UUID = /^[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}$/;

function looksLikeSecret(segment: string): boolean {
  if (segment.length < 16 || segment.length > 512) return false;
  if (UUID.test(segment)) return true;
  if (HEX_TOKEN.test(segment)) return true;
  // High-entropy opaque tokens: long, and mixing cases with digits. An ordinary
  // slug like "seasonal-autumn-tasting" is lower-case words and stays readable.
  if (segment.length < 24) return false;
  let hasUpper = false;
  let hasDigit = false;
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    if (code >= 65 && code <= 90) hasUpper = true;
    else if (code >= 48 && code <= 57) hasDigit = true;
    else if (!((code >= 97 && code <= 122) || code === 95 || code === 45)) return false;
  }
  return hasUpper && hasDigit;
}

/** Replace secret-looking path segments with `:id`. Kept for backward compatibility. */
export function redactPath(path: string): string {
  if (!path || path.length > 2048) return path;
  if (path.indexOf("/") === -1) return looksLikeSecret(path) ? ":id" : path;
  return path
    .split("/")
    .map((segment) => (looksLikeSecret(segment) ? ":id" : segment))
    .join("/");
}

export interface RequestTelemetryOptions {
  /**
   * Route patterns or exact health paths whose SUCCESSFUL responses produce no
   * `http_request` line. Failures (`>= 400`) and mid-response aborts are always
   * logged. Defaults to `["/health"]`.
   */
  ignoreSuccessfulPaths?: string[];
  /**
   * Fixed unrouted label mode for requests no route answered and no pre-route
   * gate marked. `"web"` (default) distinguishes `/`, `/health`, `/api/health`,
   * `/api/(unrouted)`, `/auth/(unrouted)`, `/(asset)`, `/(page)`, and
   * `(unrouted)`. `"api"` (for API-only services such as Mule Notify) emits
   * `/health` (and any configured literal `ignoreSuccessfulPaths` on GET/HEAD)
   * and `(unrouted)` for everything else.
   */
  unroutedMode?: UnroutedPathMode;
}

/**
 * One `http_request` line per response — finished OR aborted — with a
 * server-issued `X-Request-ID`, route-pattern `path`, and validated `cf_ray`
 * (SEC-04).
 *
 * Install this BEFORE the routes, and before the body parsers: Express runs
 * middleware in registration order, so a request rejected for an oversized
 * payload never reaches anything registered later, and that 413 is exactly the
 * one worth seeing.
 *
 * Inbound `X-Request-ID` is never adopted: a fresh UUID is minted unless
 * server middleware registered before caller attribution and telemetry already
 * put a well-formed ID on `res.locals.requestId`.
 */
export function installRequestTelemetry(
  app: Express,
  options: RequestTelemetryOptions = {}
): void {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("installRequestTelemetry options must be an object");
  }
  const unroutedMode: UnroutedPathMode = options.unroutedMode ?? "web";
  if (unroutedMode !== "web" && unroutedMode !== "api") {
    throw new RangeError('installRequestTelemetry unroutedMode must be "web" or "api"');
  }

  const rawQuiet = options.ignoreSuccessfulPaths ?? ["/health"];
  if (!Array.isArray(rawQuiet)) {
    throw new TypeError("installRequestTelemetry ignoreSuccessfulPaths must be an array of strings");
  }
  const quiet = new Set<string>();
  const quietReadLiterals = new Map<string, string>();
  for (const entry of rawQuiet) {
    const normalized = normalizeStaticPattern(
      entry,
      "installRequestTelemetry ignoreSuccessfulPaths entry",
      false,
    );
    quiet.add(normalized);
    if (!PATTERN_SYNTAX.test(normalized)) {
      quietReadLiterals.set(normalized.toLowerCase(), normalized);
    }
  }

  app.use((req, res, next) => {
    const state = getResponseState(res);
    state.unroutedMode = unroutedMode;
    state.quietReadLiterals = quietReadLiterals;

    const started = performance.now();
    const id = ensureRequestId(req, res);
    const cfRay = validCfRay(req);
    telemetryResponses.add(res);

    // `finish` fires when a response completes; `close` fires when the socket
    // closes, completed or not. Listening only for `finish` meant a client that
    // disconnected mid-response logged NOTHING AT ALL — client timeouts,
    // Cloudflare 524s and load-balancer drops, i.e. precisely the failures most
    // likely to be invisible, stayed invisible. Whichever fires first wins;
    // `settled` stops the other producing a duplicate.
    let settled = false;
    const emit = (): void => {
      if (settled) return;
      settled = true;

      const aborted = !res.writableFinished;
      const durationMs = Number((performance.now() - started).toFixed(1));
      const loggedPath = loggedRequestPath(req, res);
      if (!aborted && quiet.has(loggedPath) && res.statusCode < 400) return;

      const slow = durationMs >= SLOW_REQUEST_MS;
      const level: LogLevel = aborted || slow || res.statusCode >= 500 ? "warn" : "info";
      logEvent(level, "http_request", {
        request_id: id,
        ...(cfRay !== undefined ? { cf_ray: cfRay } : {}),
        method: req.method,
        path: loggedPath,
        // On an abort the status is what we intended to send, not what arrived.
        status: res.statusCode,
        duration_ms: durationMs,
        ...(aborted ? { aborted: true } : {}),
      });
    };

    res.once("finish", emit);
    res.once("close", emit);

    next();
  });
}

/**
 * A `node_runtime` sample every minute: event-loop delay, utilization, memory.
 *
 * The timer is unref'd, so it never holds the process open on shutdown.
 */
export function startRuntimeTelemetry(): () => void {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let previousUtilization: EventLoopUtilization = performance.eventLoopUtilization();

  const timer = setInterval(() => {
    const utilization = performance.eventLoopUtilization(previousUtilization);
    previousUtilization = performance.eventLoopUtilization();
    const maxMs = delay.max / NS_PER_MS;
    const memory = process.memoryUsage();

    logEvent(maxMs >= EVENT_LOOP_STALL_MS ? "warn" : "info", "node_runtime", {
      event_loop_p50_ms: Number((delay.percentile(50) / NS_PER_MS).toFixed(1)),
      event_loop_p95_ms: Number((delay.percentile(95) / NS_PER_MS).toFixed(1)),
      event_loop_max_ms: Number(maxMs.toFixed(1)),
      event_loop_utilization: Number(utilization.utilization.toFixed(4)),
      rss_mb: Number((memory.rss / 1024 / 1024).toFixed(1)),
      heap_used_mb: Number((memory.heapUsed / 1024 / 1024).toFixed(1)),
    });
    delay.reset();
  }, EVENT_LOOP_SAMPLE_MS);

  timer.unref();
  return () => {
    clearInterval(timer);
    delay.disable();
  };
}
