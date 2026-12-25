import type { Express, Request, RequestHandler, Response } from "express";
export type LogLevel = "info" | "warn" | "error";
export type UnroutedPathMode = "web" | "api";
/** The deployed commit, short — the same value every app reports as `build` on /health. */
export declare function buildSha(): string;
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
export declare function logEvent(level: LogLevel, event: string, fields?: Record<string, unknown>): void;
/**
 * The request id for a request, once installRequestTelemetry has run.
 *
 * Use it when logging anything about the request in progress, so an error line
 * can be joined to its `http_request` line.
 */
export declare function requestId(res: Response): string | undefined;
/** The ID chosen for this response by caller attribution or request telemetry. */
export declare function retainedRequestId(res: unknown): string | undefined;
/** The ID request telemetry itself chose or confirmed for this response, if it has run. */
export declare function telemetryRequestId(res: unknown): string | undefined;
/**
 * A request ID the fleet accepts: 1 to 200 visible ASCII characters. Audit
 * events record it as their correlation ID, so it may not carry whitespace,
 * control characters or non-ASCII text into a log line or an export.
 */
export declare function isWellFormedRequestId(value: unknown): value is string;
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
export declare function ensureRequestId(_req: Request, res: Response): string;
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
export declare function recordRouterBase(mountPattern: string, router: RequestHandler): RequestHandler;
/**
 * Mark a static route pattern for a pre-route gate (a middleware that answers
 * before any route matches) or for a `RegExp` catch-all route handler. A later
 * matched concrete Express route overrides a pre-route gate pattern.
 */
export declare function setRequestLogPattern(res: Response, pattern: string): void;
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
export declare function loggedRequestPath(req: Request, res: Response): string;
/** Replace secret-looking path segments with `:id`. Kept for backward compatibility. */
export declare function redactPath(path: string): string;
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
export declare function installRequestTelemetry(app: Express, options?: RequestTelemetryOptions): void;
/**
 * A `node_runtime` sample every minute: event-loop delay, utilization, memory.
 *
 * The timer is unref'd, so it never holds the process open on shutdown.
 */
export declare function startRuntimeTelemetry(): () => void;
