// Slack notices through Mule Notify.
//
// An app never talks to Slack. It hands a short notice to Mule Notify, which
// owns the Slack token, maps a named audience (`directors`) to a channel, keeps
// an outbox and posts it. This is the calling side of that contract (Mule
// Notify notice contract v1, shared with mule-notify; both sides implement the
// same rules).
//
//   const notices = createNoticeClient({
//     url: process.env.MULE_NOTIFY_URL,
//     key: process.env.MULE_NOTIFY_KEY,
//   });
//   const result = await notices.send({
//     audience: "directors",
//     kind: "operations.signoff-waiting",
//     text: "Burlington's close for Dec 11 is waiting for sign-off.",
//     link: { label: "Open the close", url: "https://close.example/burlington" },
//     idempotencyKey: "signoff-waiting:burlington:2026-12-11",
//   });
//
// WHAT IT PROMISES, and why:
//
//   it never throws from send   A notice is a side effect of real work. A Slack
//                               outage must not fail the close it was telling
//                               people about. Every remote, network and timeout
//                               failure comes back as `{ ok: false, reason }`.
//   it never retries            The caller's job retries, with the SAME
//                               idempotency key, so a retry after a lost
//                               response is answered `duplicate` rather than
//                               posted twice. A retry hidden in here would
//                               multiply with the job's own.
//   it checks locally first     A notice the server would refuse with 400 is
//                               refused here, with no request, so a bad notice
//                               is a fast, local `invalid`.
//   it logs one line, without   One `notice_send` line per send: audience, kind,
//   the notice                  outcome and HTTP status. Never the text, the
//                               link, the key or the idempotency key (standard
//                               #17). Text and links name staff and stores; the
//                               key is a credential; an idempotency key is
//                               built by the caller and may carry either.
//
// The response is read with a size cap and parsed defensively: a body that is
// too large, not JSON, or not the documented shape is `unexpected`, never a
// success. Redirects are not followed, so the key and the notice go only to
// the configured host.

import { logEvent } from "./telemetry.js";

const DEFAULT_TIMEOUT_MS = 10_000;
/** setTimeout's own ceiling; a longer delay fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Every documented response is well under 200 bytes. */
const MAX_RESPONSE_BYTES = 8 * 1024;

const AUDIENCE = /^[a-z][a-z0-9-]{0,39}$/;
const KIND = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/;
const KIND_MAX = 100;
const TEXT_MAX = 3000;
/** Unicode Cc (C0, DEL and C1), except the newline the contract allows. */
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const LABEL_MAX = 80;
const LINK_URL_MAX = 2000;
/** ASCII whitespace and control characters, which a URL parser silently strips. */
const URL_SPACE_OR_CONTROL = /[\u0000- \u007f]/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9:._-]{1,200}$/;
const NOTICE_ID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
/** Visible ASCII only: anything else cannot travel in an Authorization header. */
const KEY_SHAPE = /^[\x21-\x7e]+$/;
const RETRY_AFTER_SECONDS = /^[0-9]{1,9}$/;
/** `URL.hostname` keeps the brackets on an IPv6 literal. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const NOTICE_KEYS = new Set(["audience", "kind", "text", "link", "idempotencyKey"]);
const LINK_KEYS = new Set(["label", "url"]);

export interface NoticeClientOptions {
  /**
   * Mule Notify's base URL (`MULE_NOTIFY_URL`); notices go to `<url>/v1/notices`.
   * `https:` only, or `http:` for `localhost`, `127.0.0.1` or `::1`.
   */
  url: string;
  /** This app's Mule Notify key. Read it from the environment; never log it. */
  key: string;
  /** Whole request, headers and body, in milliseconds. Default 10000. */
  timeoutMs?: number;
  /** Defaults to the global `fetch` at the time of each send. */
  fetch?: typeof fetch;
}

export interface NoticeLink {
  /** 1 to 80 characters. */
  label: string;
  /** An `https:` URL of at most 2000 characters. */
  url: string;
}

export interface Notice {
  /** A named audience Mule Notify maps to a channel: `^[a-z][a-z0-9-]{0,39}$`. */
  audience: string;
  /** Dotted, at most 100 characters: `operations.signoff-waiting`. */
  kind: string;
  /** 1 to 3000 characters after trimming; no control characters but `\n`. */
  text: string;
  link?: NoticeLink | undefined;
  /** `^[A-Za-z0-9:._-]{1,200}$`, scoped to the calling app. Reuse it on retry. */
  idempotencyKey: string;
}

export type NoticeFailureReason =
  | "invalid"
  | "unauthorized"
  | "forbidden"
  | "conflict"
  | "too_large"
  | "rate_limited"
  | "unavailable"
  | "timeout"
  | "network"
  | "unexpected";

export type NoticeResult =
  | { ok: true; status: "queued" | "duplicate"; noticeId: string }
  | {
      ok: false;
      reason: NoticeFailureReason;
      httpStatus?: number;
      retryAfterSeconds?: number;
    };

export interface NoticeClient {
  /** Never rejects. Local refusals make no request. */
  send(notice: Notice): Promise<NoticeResult>;
}

type Failure = Extract<NoticeResult, { ok: false }>;

const SUCCESS_STATUSES: ReadonlyMap<number, "queued" | "duplicate"> = new Map([
  [202, "queued"],
  [200, "duplicate"],
]);

const FAILURE_STATUSES: ReadonlyMap<number, { error: string; reason: NoticeFailureReason }> = new Map([
  [400, { error: "invalid_notice", reason: "invalid" }],
  [401, { error: "unauthorized", reason: "unauthorized" }],
  [403, { error: "audience_not_allowed", reason: "forbidden" }],
  [409, { error: "idempotency_conflict", reason: "conflict" }],
  [413, { error: "too_large", reason: "too_large" }],
  [429, { error: "rate_limited", reason: "rate_limited" }],
  [503, { error: "unavailable", reason: "unavailable" }],
]);

/** Marks a `link` that is present but not a `{ label, url }` object. */
const MALFORMED_LINK = Symbol("malformed link");

/** The notice, each property read exactly once. */
interface NoticeSnapshot {
  audience: unknown;
  kind: unknown;
  text: unknown;
  link: { label: unknown; url: unknown } | typeof MALFORMED_LINK | undefined;
  idempotencyKey: unknown;
}

interface ValidNotice {
  audience: string;
  kind: string;
  text: string;
  link: NoticeLink | undefined;
  idempotencyKey: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snapshotLink(value: unknown): NoticeSnapshot["link"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return MALFORMED_LINK;
  for (const key of Object.keys(value)) if (!LINK_KEYS.has(key)) return MALFORMED_LINK;
  return { label: value.label, url: value.url };
}

/**
 * Copy the notice once, so a getter cannot pass validation with one value and
 * send another. Unknown keys are refused, as the server refuses them.
 */
function snapshotNotice(value: unknown): NoticeSnapshot | undefined {
  try {
    // Inside the try: Array.isArray throws on a revoked proxy.
    if (!isRecord(value)) return undefined;
    for (const key of Object.keys(value)) if (!NOTICE_KEYS.has(key)) return undefined;
    return {
      audience: value.audience,
      kind: value.kind,
      text: value.text,
      link: snapshotLink(value.link),
      idempotencyKey: value.idempotencyKey,
    };
  } catch {
    // A throwing getter, proxy trap or revoked proxy: not a notice we can send.
    return undefined;
  }
}

function wellFormedAudience(value: unknown): value is string {
  return typeof value === "string" && AUDIENCE.test(value);
}

function wellFormedKind(value: unknown): value is string {
  return typeof value === "string" && value.length <= KIND_MAX && KIND.test(value);
}

function wellFormedText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (CONTROL_EXCEPT_NEWLINE.test(value)) return false;
  const length = value.trim().length;
  return length >= 1 && length <= TEXT_MAX;
}

function wellFormedLinkUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > LINK_URL_MAX) return false;
  if (URL_SPACE_OR_CONTROL.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname !== "";
  } catch {
    return false;
  }
}

function wellFormedLink(value: NoticeSnapshot["link"]): value is NoticeLink | undefined {
  if (value === undefined) return true;
  if (value === MALFORMED_LINK) return false;
  return typeof value.label === "string"
    && value.label.length >= 1 && value.label.length <= LABEL_MAX
    && wellFormedLinkUrl(value.url);
}

function wellFormedIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && IDEMPOTENCY_KEY.test(value);
}

function isValidNotice(notice: NoticeSnapshot): notice is NoticeSnapshot & ValidNotice {
  return wellFormedAudience(notice.audience)
    && wellFormedKind(notice.kind)
    && wellFormedText(notice.text)
    && wellFormedLink(notice.link)
    && wellFormedIdempotencyKey(notice.idempotencyKey);
}

/** The exact JSON body: the contract's keys, in its order, and nothing else. */
function requestBody(notice: ValidNotice): string {
  return JSON.stringify({
    audience: notice.audience,
    kind: notice.kind,
    text: notice.text,
    ...(notice.link === undefined ? {} : { link: { label: notice.link.label, url: notice.link.url } }),
    idempotencyKey: notice.idempotencyKey,
  });
}

function noticeEndpoint(url: unknown): string {
  if (typeof url !== "string") throw new TypeError("createNoticeClient: url must be a string");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError("createNoticeClient: url must be an absolute URL");
  }
  const local = LOCAL_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw new TypeError("createNoticeClient: url must be https: (http: only for localhost, 127.0.0.1 or ::1)");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    throw new TypeError("createNoticeClient: url must be a base URL, with no credentials, query or fragment");
  }
  let path = parsed.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  return `${parsed.origin}${path}/v1/notices`;
}

/** Read at most MAX_RESPONSE_BYTES; `undefined` when the body is larger. */
async function readBounded(response: Response): Promise<Uint8Array | undefined> {
  const stream = response.body;
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      // Stop reading and release the connection; the rest is never buffered.
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** The parsed JSON body, or `undefined` for anything that is not UTF-8 JSON. */
function parseBody(bytes: Uint8Array | undefined): unknown {
  if (bytes === undefined) return undefined;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

function retryAfterSeconds(header: string | null): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  return RETRY_AFTER_SECONDS.test(value) ? Number(value) : undefined;
}

/**
 * Map a response to a result. The status AND the documented body must agree:
 * a success without a well-formed notice ID, or an error status without its
 * documented error code (a proxy's HTML page, another service), is `unexpected`.
 */
function classify(status: number, body: unknown, retryAfter: string | null): NoticeResult {
  const expected = SUCCESS_STATUSES.get(status);
  if (expected !== undefined) {
    if (isRecord(body) && body.status === expected
        && typeof body.noticeId === "string" && NOTICE_ID.test(body.noticeId)) {
      return { ok: true, status: expected, noticeId: body.noticeId };
    }
    return { ok: false, reason: "unexpected", httpStatus: status };
  }
  const failure = FAILURE_STATUSES.get(status);
  if (failure === undefined || !isRecord(body) || body.error !== failure.error) {
    return { ok: false, reason: "unexpected", httpStatus: status };
  }
  const result: Failure = { ok: false, reason: failure.reason, httpStatus: status };
  if (failure.reason === "rate_limited") {
    const seconds = retryAfterSeconds(retryAfter);
    if (seconds !== undefined) result.retryAfterSeconds = seconds;
  }
  return result;
}

/**
 * A client for Mule Notify. Throws `TypeError` on bad options, at startup,
 * where a misconfigured app should fail; `send` itself never throws.
 */
export function createNoticeClient(options: NoticeClientOptions): NoticeClient {
  if (!isRecord(options)) throw new TypeError("createNoticeClient: options must be an object");
  const endpoint = noticeEndpoint(options.url);
  const key: unknown = options.key;
  if (typeof key !== "string" || !KEY_SHAPE.test(key)) {
    throw new TypeError("createNoticeClient: key must be a non-empty string of visible ASCII characters");
  }
  const timeoutMs: unknown = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError("createNoticeClient: timeoutMs must be a whole number of milliseconds, 1 to 2147483647");
  }
  const fetchOption: unknown = options.fetch;
  if (fetchOption !== undefined && typeof fetchOption !== "function") {
    throw new TypeError("createNoticeClient: fetch must be a function");
  }

  // One line per send. Audience and kind are logged only when well formed, so
  // a caller who put a name in the wrong field does not put it in the log.
  const finish = (notice: NoticeSnapshot | undefined, result: NoticeResult, httpStatus?: number): NoticeResult => {
    logEvent(result.ok ? "info" : "warn", "notice_send", {
      audience: wellFormedAudience(notice?.audience) ? notice?.audience : undefined,
      kind: wellFormedKind(notice?.kind) ? notice?.kind : undefined,
      outcome: result.ok ? result.status : result.reason,
      http_status: httpStatus,
    });
    return result;
  };

  const send = async (input: Notice): Promise<NoticeResult> => {
    const notice = snapshotNotice(input);
    if (notice === undefined || !isValidNotice(notice)) {
      return finish(notice, { ok: false, reason: "invalid" });
    }
    const body = requestBody(notice);
    const fetchImpl = (fetchOption ?? globalThis.fetch) as typeof fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body,
        // A redirect must not carry the key and the notice somewhere else.
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      return finish(notice, { ok: false, reason: controller.signal.aborted ? "timeout" : "network" });
    }

    let status: number | undefined;
    try {
      status = response.status;
      const retryAfter = response.headers.get("retry-after");
      // The timer still runs: a server that sends headers and then stalls
      // times out like one that never answers.
      const bytes = await readBounded(response);
      const result = classify(status, parseBody(bytes), retryAfter);
      return finish(notice, result, status);
    } catch {
      const reason = controller.signal.aborted ? "timeout" : "network";
      return finish(notice, status === undefined ? { ok: false, reason } : { ok: false, reason, httpStatus: status }, status);
    } finally {
      clearTimeout(timer);
    }
  };

  return { send };
}
