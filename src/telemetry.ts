// Structured request and runtime logging.
//
// One JSON object per line — `info` on stdout, `warn` and `error` on stderr,
// both of which Render's log drain ships to Better Stack. Field names are
// snake_case because that is what the fleet's log source already indexes.
//
// WHAT IS DELIBERATELY NOT LOGGED, and why — see also the log-hygiene rule in
// mule-fleet-docs/standards.md:
//
//   the query string   `req.path`, never `req.originalUrl`. Query strings in this
//                      fleet carry e-mail addresses (`?email=`), and a log line is
//                      a far more copied artifact than a URL bar.
//   headers, cookies   no allow-list is worth the risk here; the session cookie
//                      and the Portal's tokens both travel in them.
//   the request body    same reason, plus it is where staff names and wages live.
//
// `cf_ray` is the exception: it is Cloudflare's own opaque request id, holds no
// personal data, and is the only way to line a log line up with Cloudflare's view
// of the same request.

import crypto from "node:crypto";
import {
  monitorEventLoopDelay,
  performance,
  type EventLoopUtilization,
} from "node:perf_hooks";
import type { Express, Request, Response } from "express";

const NS_PER_MS = 1_000_000;
const EVENT_LOOP_SAMPLE_MS = 60_000;

/** A request took at least this long → the line is emitted at `warn`. */
const SLOW_REQUEST_MS = 1_000;

/** Event-loop stall at least this long in a sample window → `warn`. */
const EVENT_LOOP_STALL_MS = 500;

export type LogLevel = "info" | "warn" | "error";

function requestHeader(req: Request, name: string): string | undefined {
  const value = req.get(name);
  return value ? value.slice(0, 200) : undefined;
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
const WELL_FORMED_REQUEST_ID = /^[\x21-\x7e]{1,200}$/;

export function isWellFormedRequestId(value: unknown): value is string {
  return typeof value === "string" && WELL_FORMED_REQUEST_ID.test(value);
}

/**
 * Ensure request-scoped middleware shares one response-local correlation id.
 *
 * An inbound `X-Request-ID` is kept only when it is well formed; anything else
 * (a space, an accent, more than 200 characters) is replaced by a minted UUID,
 * so the log line, the response header and any audit event always carry the
 * same ID (Matt, "Keep valid", mule-workspace#880, 2026-11-28). Until 0.6.0 a
 * malformed header was kept, cut to 200 characters.
 *
 * An ID already on `res.locals.requestId` wins over the header, because a
 * server put it there (Period Report's `installTrustedRequestId` issues one, so
 * a caller cannot choose the ID its money writes are recorded under). It is
 * held to the same rule: a malformed pre-set ID is replaced by a minted UUID.
 *
 * The first ID chosen for a response is kept for that response. A second call
 * (caller attribution, then request telemetry, or telemetry installed twice)
 * returns it again, or throws if `res.locals.requestId` has since been changed
 * to a different ID, so a misordered trusted-ID middleware is caught rather
 * than overwritten.
 */
export function ensureRequestId(req: Request, res: Response): string {
  const kept = retainedRequestIds.get(res);
  const preset: unknown = res.locals?.requestId;
  if (kept !== undefined && preset !== undefined && preset !== kept) {
    // Something between two installs (a trusted-ID middleware registered after
    // caller attribution) put a different ID on the response. Overwriting it
    // would silently record events under the earlier, possibly caller-chosen,
    // ID; refuse so the misordering is fixed.
    throw new Error(
      "res.locals.requestId was changed after the request ID was chosen; register the middleware that " +
        "sets it before installRenderCallerAttribution and installRequestTelemetry",
    );
  }
  const inbound = req.get("x-request-id");
  const id: string =
    kept !== undefined
      ? kept
      : preset !== undefined
        ? isWellFormedRequestId(preset) ? preset : crypto.randomUUID()
        : isWellFormedRequestId(inbound) ? inbound : crypto.randomUUID();
  retainedRequestIds.set(res, id);
  res.setHeader("X-Request-ID", id);
  res.locals.requestId = id;
  return id;
}

/**
 * Does this path segment look like a secret rather than a name?
 *
 * The header of this file reasons carefully about keeping the QUERY string out
 * of logs, and never considered that a secret might be in the path itself. It
 * can be: `mule-quarterly` routes reports at `/reports/<64-hex HMAC>`, which its
 * own docs call "keyed pseudonyms" — so every bookmark, refresh and direct link
 * wrote a capability token into the log source, where read access is a far wider
 * group than database access and the keys do not rotate.
 *
 * Redacting by shape rather than by configuration is deliberate: the app that
 * has this problem is the one least likely to remember to opt in.
 *
 * The tests are anchored, character-class only and length-bounded — no
 * backtracking, after what the error-site regex cost.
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

/** Replace secret-looking path segments with `:id`. */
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
   * Paths whose SUCCESSFUL responses produce no line. Failures on these paths
   * are always logged. Defaults to the health endpoint.
   *
   * This is not tidiness. On the one app that ran this telemetry in production,
   * `/health` produced 14,701 lines in 24 hours against 206 for `/api/*` — 98.3%
   * of the volume, on a platform that bills by volume, burying every line that
   * mattered. `mule-labour-live` had already reached that conclusion
   * independently and excluded `/health` in its own logger; adopting this
   * package would have silently reverted that decision.
   *
   * Successful health checks are the definition of uninteresting: the uptime
   * monitor already records them, once per app rather than once per probe. A
   * FAILING health check is very interesting, so it still gets logged.
   */
  ignoreSuccessfulPaths?: string[];
}

/**
 * One `http_request` line per response — finished OR aborted — and an
 * `X-Request-ID` header.
 *
 * Install this BEFORE the routes, and before the body parsers: Express runs
 * middleware in registration order, so a request rejected for an oversized
 * payload never reaches anything registered later, and that 413 is exactly the
 * one worth seeing.
 *
 * An inbound `X-Request-ID` is honoured so a chain of calls shares one id, but
 * only when it is 1 to 200 visible ASCII characters (`isWellFormedRequestId`);
 * otherwise a UUID is minted. A well-formed inbound id is still chosen by the
 * caller and proves nothing, and an audit event records it permanently: an app
 * that writes money should set a server-issued id on `res.locals.requestId`
 * before this middleware, which then keeps it.
 *
 * Logged paths are passed through `redactPath`, so a capability token sitting in
 * a path segment does not reach the log source.
 */
export function installRequestTelemetry(
  app: Express,
  options: RequestTelemetryOptions = {}
): void {
  const quiet = new Set(options.ignoreSuccessfulPaths ?? ["/health"]);

  app.use((req, res, next) => {
    const started = performance.now();
    const id = ensureRequestId(req, res);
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
      if (!aborted && quiet.has(req.path) && res.statusCode < 400) return;

      const slow = durationMs >= SLOW_REQUEST_MS;
      const level: LogLevel = aborted || slow || res.statusCode >= 500 ? "warn" : "info";
      logEvent(level, "http_request", {
        request_id: id,
        cf_ray: requestHeader(req, "cf-ray"),
        method: req.method,
        path: redactPath(req.path),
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
