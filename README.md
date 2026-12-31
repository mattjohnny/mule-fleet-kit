# @mule/fleet-kit

Shared infrastructure for The Mule's app fleet. Use the kit's Render caller
attribution, HTTP security helpers, structured logging, error telemetry,
terminal error handler, tracked jobs and heartbeats, business calendar,
location-key canonicalization and exact grant-set helpers, and
audit-event shape across apps. Post Slack notices through Mule Notify and
verify off-site backup uploads. Each app owns
its routes, thresholds, roles, and responses.

## Install

```bash
npm install github:mattjohnny/mule-fleet-kit#v0.13.0
```

**v0.13.0** adds the pure, zero-alias, browser-safe
[location-key matching](#location-keys-and-grant-sets) module
(`@mule/fleet-kit/location` and root re-export): `canonicalLocationKey`,
`locationsMatch`, `findLocationGrant`, `hasLocationAccess`, and
`filterGrantedLocations`, plus `"sideEffects": false` for bundler tree-shaking.
Zero new runtime dependencies.
**v0.12.0** builds SEC-04 request telemetry directly into the kit: every
request gets a server-issued UUID (inbound `X-Request-ID` is never adopted,
echoed, logged, or stored in audit events), `http_request` and `unhandled_error`
log route patterns or fixed unrouted labels via
[`loggedRequestPath`](#request-telemetry-sec-04) (with
`recordRouterBase(mountPattern, router)` for mounted/nested sub-routers and
`setRequestLogPattern(res, pattern)` for pre-route gates), and `cf_ray` is
logged only when it is a single valid Cloudflare ray ID. Zero new runtime
dependencies.
**v0.11.2** fixes two faults in the
[off-site backup](#verified-off-site-backups) uploader: a Backblaze reply that
stalls no longer outlives its time limits, and a refusal that arrives cut off
is tried again like a whole one.
**v0.11.1** fixes fractional instants and year limits in the
[business calendar](#business-calendar) on both server and browser.
**v0.11.0** adds the pure [HTTP security](#http-security) brick (`__Host-`
session cookie helpers, strict `Origin`/same-origin verification, `#61`-safe
`createRateLimiter`, and security headers / CSP builder matching Smallwares
byte-for-byte by default). Zero new runtime dependencies; session storage
remains app-owned.
**v0.10.0** exposes the [business calendar](#business-calendar) to browser
bundlers through `@mule/fleet-kit/calendar`. The package root is unchanged.
**v0.9.0** added [verified off-site backups](#verified-off-site-backups) and
a daily scheduler.
**v0.8.0** added one export:
[`createNoticeClient`](#slack-notices-through-mule-notify), the calling side
of the Mule Notify notice contract, so an app can post a Slack notice without
holding a Slack token. Its `send` never throws and never retries.
**v0.7.0**, released 2026-12-06, added two exports and changed none: an
[`onHeadersSent` hook](#releasing-per-request-work-onheaderssent) on the
terminal error handler, so an app can release its drain token before a broken
response's socket is destroyed, and
[`businessDayBounds(day)`](#business-calendar), the instants a business day
covers. `installTerminalErrorHandler(app)` with no options behaves exactly as
in v0.6.0.
**v0.6.0**, released 2026-11-28, added the [audit-event shape](#audit-events)
and keeps only well-formed request IDs. **Every app moved to v0.6.0**,
whether or not it adopts the audit shape (Matt, 2026-11-28). Every kit
release now goes to every app within a week (fleet-docs
[`standards.md`](https://github.com/mattjohnny/mule-fleet-docs/blob/main/standards.md) #18,
Matt, 2026-12-05). The floor is fleet-docs
[`roster.md`](https://github.com/mattjohnny/mule-fleet-docs/blob/main/roster.md#shared-libraries--version-matrix).
**v0.5.0**, released 2026-11-07, added
the [business calendar](#business-calendar). See the
[changelog](CHANGELOG.md).

**Do not use `v0.1.0.`** Review found a quadratic regex reachable from any route
that puts request text in an error message (12.8 seconds of blocked event loop
from one request), error messages reaching the log through multi-line stacks,
every 4xx logged as a 500, and `logEvent` able to throw from inside a `finish`
listener. All fixed in `v0.2.0`; the details are in the source comments, because
the reasoning matters more than the diff.

Pin the tag, the way apps pin `@mule/portal-auth`. Never track `main` — a shared
dependency that moves on its own turns one bad commit into fourteen incidents.

## Render caller attribution

Every Render-hosted Mule app installs caller attribution once, before registering
an IP-keyed limiter:

```ts
import { installRenderCallerAttribution } from "@mule/fleet-kit";

const callerKey = installRenderCallerAttribution(app, {
  probeKey: process.env.RATE_LIMIT_PROBE_KEY,
});
```

That call installs the fleet's verified Render proxy trust and returns the one
normalized caller-key function used by both limiter shapes:

```ts
// Fleet-style custom limiter
const key = callerKey(req);

// Direct express-rate-limit use
app.use("/sign-in", rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  keyGenerator: callerKey,
}));
```

Apps still own routes, windows, thresholds, stores, responses, and non-IP abuse
controls. Do not add another `app.set("trust proxy", <hop count>)`: the installer
refuses a conflicting configuration instead of overwriting it. A request with no
usable address shares the stable `unknown` bucket, so it remains serviceable but
does not bypass accounting.

Each service has its own retained probe credential. Store it only in Render and
declare it as externally managed in `render.yaml`:

```yaml
envVars:
  - key: RATE_LIMIT_PROBE_KEY
    sync: false
```

Pass the value to the installer as shown above; never put it in source, docs,
logs, chat, or a shared fleet secret. A missing or exactly empty (`""`) credential
leaves attribution active and emits one `caller_attribution_probe_disabled`
warning, but the app remains unverified until configuration is corrected.
Nonempty credentials with fewer than 32 characters after trimming, including
whitespace-only values, still fail startup.

An authorized request carrying `x-rate-limit-probe` causes the installed
middleware to emit `caller_attribution_probe`, including in an app that does not
yet use the returned key. The event contains only per-process opaque references
and a bounded hop count—never raw caller addresses or the credential. Missing or
incorrect authorization emits no probe telemetry.

### New-app adoption contract

Before a new Render-hosted app reaches production:

1. Install caller attribution once, even if the app has no IP limiter yet.
2. Maintain an app-owned request-control map, linked from its `AGENTS.md`, that
   classifies every externally reachable route group as IP-limited, protected by
   another abuse control, or intentionally exempt with a rationale.
3. Prove through the app's request boundary that every declared IP limiter uses
   `callerKey`, and keep a ratchet rejecting app-local proxy-hop literals.
4. Provision the unique externally managed probe credential before an
   auto-deploying merge.

This is an attribution contract, not a fleet-wide rate-limit policy.

## HTTP security

Pure, stateless HTTP security helpers with zero database or session-store
dependencies (`src/http-security.ts`, re-exported from `@mule/fleet-kit`).
Each app keeps its own session store, routes, thresholds, and auth roles.

### Environment & session cookies

```ts
import {
  DEFAULT_SESSION_TTL_MS,
  isProductionEnvironment,
  isSecureRequest,
  readCookie,
  readSessionCookie,
  serializeExpiredSessionCookie,
  serializeExpiredSessionCookies,
  serializeSessionCookie,
  sessionCookieName,
  sessionCookieOptions,
} from "@mule/fleet-kit";

const secure = isSecureRequest(req);
res.setHeader(
  "Set-Cookie",
  serializeSessionCookie({ baseName: "mule_app_session", token, secure }),
);
```

- **`__Host-` and `Secure` stay locked together:** `sessionCookieName(baseName, secure)`
  validates an RFC 6265 cookie-name token, refuses a `baseName` already prefixed
  with `__Host-` or `__Secure-`, and applies `__Host-` whenever `secure` is true.
  `sessionCookieOptions` always sets `httpOnly: true`, `path: "/"`, never sets
  `domain`, and defaults `sameSite` to `"Strict"` (opt-in `"Lax"` only; `"None"`
  throws `RangeError`).
- **Dual-clear logout:** `serializeExpiredSessionCookies({ baseName, secure, sameSite })`
  clears the legacy cookie name and, when `secure` is true, the `__Host-` name too.
- **Fail-closed duplicate cookie reading:** `readCookie` refuses differing
  duplicates by default (`rejectDuplicates: "differing"`) or any duplicate
  (`rejectDuplicates: "any"`), and returns `null` if any matched entry is empty
  or fails `decodeURIComponent`. With `allowLegacyFallback: true`,
  `readSessionCookie` inspects `__Host-${baseName}` first and fails closed as
  `null` if *any* `__Host-` entry is present and invalid or duplicated — it
  never falls back to the legacy cookie.

### Origin & same-origin verification

```ts
import {
  createSameOriginMiddleware,
  requestCameFrom,
  requestIsSameOrigin,
  requestOriginIs,
} from "@mule/fleet-kit";

app.use(createSameOriginMiddleware({ appUrls: [process.env.APP_URL!] }));
```

- **`Origin` is matched by exact string equality** (rejecting path, trailing
  slash, or userinfo decorations). `normalizeOrigin` rejects leading/trailing
  whitespace, control characters, `"null"`, non-`http:`/`https:` schemes, and
  credentials in authority.
- **No fallback on a wrong `Origin`:** `requestCameFrom` and `requestIsSameOrigin`
  never fall back to `Referer` or `Sec-Fetch-Site` when an `Origin` header is
  present (even empty or `"null"`).
- **`Sec-Fetch-Site: cross-site` always refuses immediately.** When `appUrls` is
  supplied (including empty `""` or `[]`), `allowRequestHost` defaults to `false`
  so unconfigured app URLs fail closed instead of trusting `Host`.

### `#61`-safe rate limiter

```ts
import { createRateLimiter, installRenderCallerAttribution } from "@mule/fleet-kit";

const callerKey = installRenderCallerAttribution(app, {
  probeKey: process.env.RATE_LIMIT_PROBE_KEY,
});
app.use("/sso", createRateLimiter({ windowMs: 60_000, max: 20, keyGenerator: callerKey }));
```

- Checks per-caller `max` **and** `globalMax` (default `max * 100`, or `null`
  to disable) **before** incrementing either counter, so one noisy caller cannot
  burn the shared cap and lock other callers out (fleet job #61), and a
  globally refused request does not spend the caller's own bucket.
- Bounds in-memory keys with `maxKeys` (default `10_000`), sweeping expired
  entries before failing closed with `scope: "capacity"`.
- Always sends `Retry-After` (`>= 1`) and `429` JSON even if an `onReject`
  observer throws.

### Security headers & CSP

```ts
import {
  applySecurityHeaders,
  buildContentSecurityPolicy,
  createCspNonce,
  createSecurityHeadersMiddleware,
} from "@mule/fleet-kit";

app.use(createSecurityHeadersMiddleware());
```

- Default `applySecurityHeaders(res)` and `buildContentSecurityPolicy({ preset: "browser" })`
  match `mule-smallwares` byte-for-byte, adding `Strict-Transport-Security`
  (`max-age=31536000; includeSubDomains`) in production / Render environments.
- `buildContentSecurityPolicy` supports `"browser"` and `"api"` presets,
  `extend` (appends unique tokens), and `directives` overrides, while refusing
  `'unsafe-inline'`, `'unsafe-eval'`, whitespace/control/separator injection in
  tokens, unknown directives, and any attempt to remove or weaken
  `frame-ancestors 'none'`.
- `createSecurityHeadersMiddleware` validates static options once at startup and
  also accepts a per-request callback `(req, res) => SecurityHeadersOptions` for
  per-request nonces via `createCspNonce()`.

## Wiring an app

Five calls. **Order matters for three of them**, because Express runs middleware
in registration order.

```ts
import {
  installProcessErrorHandlers,
  installRequestTelemetry,
  installErrorTelemetry,
  installTerminalErrorHandler,
  startRuntimeTelemetry,
} from "@mule/fleet-kit";

installProcessErrorHandlers();   // once, as early as possible
startRuntimeTelemetry();         // once, any time after

const app = express();
installRequestTelemetry(app);    // BEFORE the routes

// ... routes ...

installErrorTelemetry(app);      // AFTER the routes, BEFORE any error handler

// ... your own error handlers, if you have any ...

installTerminalErrorHandler(app); // LAST — it answers the caller
```

`installRequestTelemetry` after the routes sees nothing — a response that finishes
in an earlier handler never reaches a later one. `installErrorTelemetry` after
your own error handler also sees nothing, for the same reason: whichever handler
sends the response ends the chain.

### Request telemetry (SEC-04)

`installRequestTelemetry(app, options)` guarantees that external callers can
never inject arbitrary request IDs, URL path segments, query strings, or forged
`CF-Ray` values into structured logs or audit correlation IDs:

- **Server-issued request IDs:** inbound `X-Request-ID` is never adopted. If
  server middleware registered before caller attribution and request telemetry
  sets a well-formed `res.locals.requestId`, that server ID is kept; otherwise
  a fresh `crypto.randomUUID()` is minted per request.
- **Validated `CF-Ray`:** `cf_ray` is emitted only when `req.headers["cf-ray"]`
  is a single string matching `/^[0-9a-f]{16}-[A-Z]{3,4}$/`. Missing, malformed,
  duplicate-joined, or array values are omitted without mutating `req.headers`.
- **Route patterns, never raw caller paths:** `http_request` and
  `unhandled_error` call `loggedRequestPath(req, res)` directly without
  shadowing `req.path`. App-local error middleware (such as a SQLite conflict
  handler) can import `loggedRequestPath(req, res)` directly. `redactPath` stays
  exported for backward compatibility.
- **Mounted & nested routers:** wrap mounted routers at the `use()` site with
  `recordRouterBase(mountPattern, router)`:

```ts
app.use("/api", requireAuth, recordRouterBase("/api", api));
api.use(
  "/locations/:locationKey",
  requireLocationAccess,
  recordRouterBase("/locations/:locationKey", scopedLocation),
);
```

  `recordRouterBase` records the static `mountPattern` (never raw `req.baseUrl`,
  so `:locationKey` values and `/API` casing never leak), keeps nested bases
  across sync/async error unwinds (including error handlers before
  `installErrorTelemetry`), and pops the frame and ignores stale `req.route`
  entries on clean router exits (`next()`, `next("router")`, `next("route")`).
- **Pre-route gates & `RegExp` catch-alls:** call
  `setRequestLogPattern(res, "/api/setup/:location")` from middleware that
  answers before route matching (or inside a `RegExp` route handler). A later
  matched concrete route overrides a pre-route gate pattern; an unlabelled
  `RegExp` route logs `"/(regexp)"` (or `"${base}/(regexp)"`).
- **Unrouted labels & `unroutedMode`:** default `"web"` emits `/`, `/health`,
  `/api/health`, `/api/(unrouted)`, `/auth/(unrouted)`, `/(asset)` (`GET`/`HEAD`
  under `/assets/`, `/fonts/`, or dot-extension), `/(page)` (other `GET`/`HEAD`),
  or `(unrouted)`. API-only services (such as Mule Notify) pass
  `installRequestTelemetry(app, { unroutedMode: "api" })` so unrouted requests
  log `(unrouted)` consistently across `http_request` and `unhandled_error`
  (preserving `/health` and configured literal `ignoreSuccessfulPaths` on
  `GET`/`HEAD`). `ignoreSuccessfulPaths` (default `["/health"]`, trailing
  slashes normalized) checks the resolved `loggedPath`.

### The terminal error handler

`installTerminalErrorHandler(app)` is the last middleware an app registers, and
it replaced seven per-app copies that had drifted apart. It answers a failed
request with one of three fixed sentences and **nothing else**:

| status | body |
| --- | --- |
| 413 | `{"error":"That upload is too large."}` |
| other 4xx | `{"error":"That request couldn't be read."}` |
| 5xx | `{"error":"Something went wrong on our side — it's been logged."}` |

The status is the same one `installErrorTelemetry` logged, from the same
function — so the line in the log source and the answer the caller received can
never describe different incidents.

**It never logs the error.** `installErrorTelemetry` logged this error one
middleware ago, hygienically; a second line here could only add the part that
must not be emitted. (Its one line, `terminal_error_hook_failed`, is about the
app's own hook, below, and carries nothing from either error.)

**It never emits `error.message` or `error.stack` — not even for a 4xx.** A 4xx
feels safe to explain, and that is the trap: `express.json()` rejects a malformed
body with a message quoting the payload, so being helpful reflects the caller's
own data — staff names and wages, in this fleet — back out in the response.

**If the response has already started, it destroys the connection.** There is no
status line left to change, `res.json()` there throws `ERR_HTTP_HEADERS_SENT`,
and handing the error on to Express's default handler makes it print a raw stack
to stderr, straight past everything this package guarantees. A truncated response
is the honest answer: the client can tell the body is incomplete, because it is.

**It also disables `x-powered-by`**, the header advertising the framework to
anyone scanning the fleet for a version with a known advisory. It lives here
because this is the call every app is adding anyway
([`mule-fleet-docs`](https://github.com/mattjohnny/mule-fleet-docs) job 26,
cluster 4) rather than a fourteenth line to add to fourteen bootstraps.

An app that wants to keep its own terminal handler simply does not call this;
everything above it in the order is unaffected.

#### Releasing per-request work: `onHeadersSent`

An app that counts in-flight requests for graceful shutdown (standard #21)
must release a request's drain token when its handler chain settles. On the
headers-sent path the handler destroys the socket, so the app passes a hook
the handler calls first:

```ts
installTerminalErrorHandler(app, {
  onHeadersSent: (res) => completeTrackedRequestWork(res),
});
```

- It runs **only** when the headers were already sent, **immediately before**
  `res.destroy()`, once per failed request. A response that can still be
  answered gets the house JSON and never calls the hook.
- It is given the response, not the error.
- **Nothing it does escapes the handler.** If it throws, or returns a promise
  or thenable that rejects, the handler writes one `terminal_error_hook_failed`
  line (level `error`, with `request_id` and nothing read from the failure) and
  still destroys the socket.
- A hook that is not a function is refused with a `TypeError` when the
  handler is installed.
- Why the kit calls back into the app here:
  [fleet-docs ADR 0003](https://github.com/mattjohnny/mule-fleet-docs/blob/main/docs/adr/0003-terminal-handler-calls-back-on-headers-sent.md).

### Background jobs

```ts
import { runTrackedJob } from "@mule/fleet-kit";

await runTrackedJob("nightly-roster", () => captureRoster(), {
  heartbeatUrl: process.env.ROSTER_HEARTBEAT_URL,
});
```

Emits `job_started`, then `job_finished` or `job_failed`, and pings the heartbeat
**only on success**. With no `heartbeatUrl` it still logs and just skips the ping,
so an app runs unconfigured and locally.

> ⚠ **The job must actually reject when it fails.** This is the sharpest edge
> here and it drew blood on first use: `mule-workback`'s backup already caught
> its own failures internally and resolved anyway, so wrapping it produced
> `job_finished` and a **green heartbeat for backups that never happened** — a
> monitoring system reporting health for the exact failure it was installed to
> catch. Read the function before wrapping it. If it swallows, make it re-throw
> or return a result the caller checks. If you can't, pass no `heartbeatUrl`: the
> log lines are still worth having, and an absent heartbeat is honest where a
> green one is not.

Create the heartbeat in Better Stack, set its period to the job's schedule plus
slack, and put its URL in the app's environment. **Leave it paused until the ping
is deployed** — an unpaused heartbeat with nothing pinging it raises an incident
as soon as its period elapses.

## Verified off-site backups

`uploadBackupArchive` sends a **fresh, already sanitized** snapshot to
Backblaze B2. The app selects the content and proves that its inventory is
complete. Stream only immutable files with fixed logical names. Do not pass
an upload name supplied by a user. The kit never opens the database or
chooses which files belong to a snapshot.

```ts
import { createReadStream } from "node:fs";
import { backupFileParts, uploadBackupArchive } from "@mule/fleet-kit";

async function* parts(snapshot: string, signal: AbortSignal) {
  yield* backupFileParts("database.db", createReadStream(snapshot, { signal }));
  // If this app also stores documents, include each checked file here.
}

const result = await uploadBackupArchive({
  app: "example",
  envPrefix: "EXAMPLE",
  files: parts(snapshot, signal),
  signal,
});
```

Use the app's own settings prefix in place of `EXAMPLE`. Provision keys
externally. Keep the credentials and the heartbeat URL out of source and logs.

| Setting | Required value |
|---|---|
| `EXAMPLE_B2_ENABLED` | `true` to run. Unset, empty or `false` returns `{ status: "disabled" }` without consuming the iterator. |
| `EXAMPLE_B2_ACCOUNT_ID`, `EXAMPLE_B2_BUCKET_ID` | Expected account and private fleet bucket. |
| `EXAMPLE_B2_KEY_ID`, `EXAMPLE_B2_APPLICATION_KEY` | One key restricted to this bucket and prefix with exactly `listBuckets`, `readFiles` and `writeFiles`. |
| `EXAMPLE_B2_PREFIX` | Exactly `example/production/` for `app: "example"`. |
| `EXAMPLE_B2_MAX_BYTES` | Optional positive decimal integer. The entire run including its manifest defaults to 1 GiB, maximum 4 GiB. |
| `EXAMPLE_OFFSITE_HEARTBEAT_URL` | Dedicated HTTPS heartbeat. Required when enabled. |

`backupFileParts` yields numbered objects (`database.db.part-000001`,
`database.db.part-000002`, …) of 8 MiB except the final part. Empty streams
fail. Direct `{ path, bytes }` objects can hold up to 16 MiB. Use at most
10,000 distinct paths per run, each at most 240 ASCII characters including
the suffix. Each slash-separated segment starts with a letter, digit or
underscore and may then contain hyphens and periods too. Keep filenames
opaque and independent of user data. Stop the iterator by throwing if a
source changes or is missing. Ending it normally means the inventory is
complete.

Every run gets a UTC timestamp and a random suffix. The kit uploads each
object under `<prefix><runId>/`. It checks the SSE-B2 receipt and downloads
that exact version by ID, matching the name, ID, length, SHA-1, SHA-256 and
the stored SHA-256 metadata. An ambiguous write is never replayed. An explicit
408, 429 or 503 on upload can be retried twice with a fresh upload URL, even
when that refusal arrives cut off. Each try of a call has its own time limit,
and an archive's calls share one hour. Those limits and the caller's `signal`
also end a Backblaze reply that starts and never finishes. (On Node 20 a caller
that combines a timer of its own into `signal` must keep a listener on that
timer, or a memory clean-up can drop it. Node 22 and later keep it.) A
readable bucket policy must show at least 30 days of compliance retention.
An explicit refusal to expose Object Lock is allowed for the restricted key.
Verify the policy separately during setup and check the first live version.

The kit writes `offsite-manifest.json` last. Its schema is
`{ schema: 1, app, runId, objects: [{ path, fileId, sha256, bytes, sha1 }] }`.
It is limited to 8 MiB and contains every data object in input order. Only
after the manifest passes the same read-back checks does `pingHeartbeat` run.
The `verified` result carries `runId`, data object count (`files`), data byte
count (`bytes`), and `manifest` with the file ID and SHA-256 to pin for a drill.
The `offsite_archive_verified` log records the run ID and manifest SHA-256 outside the bucket. Compare this digest with the downloaded manifest before recovery.
A failed ping logs a warning and leaves monitoring to detect the missing ping.
An enabled job throws `BackupUploadError` with a fixed code on validation,
transfer or verification failure. Ignore incomplete remote runs. Recheck the
manifest and every stored object during recovery, then apply the app's own
restore procedure and business-data checks.

For an existing archive format, `await createB2BackupClient(config, signal)`
returns a client with `upload(bytes, fullKey, contentType)`. Upload objects
sequentially, each up to 64 MiB. The object client also verifies legacy
zero-byte documents. The same scope, encryption and read-back
checks apply. The caller owns the completion marker, run budget, receipt
and success heartbeat. Keep the app's format and recovery checks together.

### Daily backup schedule

`createDailyBackupSchedule({ hourUTC, minuteUTC, receiptPath, run })` is
for one process with a persistent disk. Set `receiptPath` to a dedicated
file outside the backup set. The app controls the time and what counts as
success. `run(signal, nowEpochMs)` must return `true` only after all required
checks. A rejection or `false` triggers a retry in 15 minutes or at the
next due time, whichever comes first. Keep local and off-site success
independent.

Call `start()` once after initialization. The first check runs five minutes
later and catches up the latest due UTC slot. Overlapping ticks share a
promise. On shutdown call `stop()` to cancel the active job, then await
`drain()` before releasing resources. A crash before the receipt is durable
can produce an extra archive. This scheduler does not coordinate multiple
instances.

## Business calendar

One stateless module for the fleet's trading day and the thirteen-period fiscal
year (End of Period Reporting ADR 0001; the business-day and period parts of
day-one standard 6, not yet Toronto weeks, quarters or location reportability). It does arithmetic
only: the confirmed fiscal-year dates are data an app stores and passes in.

In a browser project, use the calendar entry with an ES module bundler that
supports package exports. It needs `Intl.DateTimeFormat` with `America/Toronto`
time zone data and loads no server modules. Node callers can keep importing
the same functions and types from `@mule/fleet-kit`.

```ts
import { addWeek53, businessDayBounds, businessDayOf, periodOf, prefillFiscalYear } from "@mule/fleet-kit/calendar";

businessDayOf(new Date("2026-10-13T05:30:00Z")); // "2026-10-12": 1:30 a.m. is Monday's trading day

businessDayBounds("2026-10-31");
// { start: 2026-10-31T08:00:00.000Z, end: 2026-11-01T09:00:00.000Z }: 4 a.m. EDT to 4 a.m. EST, 25 hours

const fy2027 = prefillFiscalYear("2026-10-13");
// { fiscalYear: 2027, periods: [{ period: 1, start: "2026-10-13", end: "2026-11-09" }, ...
//   { period: 13, start: "2027-09-14", end: "2027-10-11" }] }

addWeek53(fy2027).periods[12]; // { period: 13, start: "2027-09-14", end: "2027-10-18" }

periodOf("2026-11-07", [fy2027]); // { fiscalYear: 2027, period: 1, start: "2026-10-13", end: "2026-11-09" }
```

- **A business day** runs 4 a.m. to 4 a.m. Toronto time and is written as the
  `YYYY-MM-DD` it starts on. `businessDayOf` takes a `Date` or epoch
  milliseconds. Pass a number to preserve fractions. For example,
  `businessDayOf(-54000000.5)` is `1969-12-30`. A `Date` stores only whole
  milliseconds, so `businessDayOf(new Date(-54000000.5))` sees the exact
  cutoff and returns `1969-12-31`. A Toronto business day outside
  1000-01-01 through 9999-12-31 throws `RangeError`. The last day continues
  until 04:00 Toronto time on January 1 of year 10000. Spring and fall
  clock changes give 23- and 25-hour business days.
- **`businessDayBounds(day)`** is its inverse: the instants `[start, end)` the
  business day covers, as two new `Date`s. Every instant from `start` up to
  `end` belongs to `day`; `end` is the next day's `start`. Each boundary is
  found by reading Toronto's wall clock, never by taking four hours off an
  instant. It takes 1000-01-01 to 9999-12-30.
- **`prefillFiscalYear(p1Start)`** gives thirteen straight 28-day periods,
  Tuesday to Monday, 364 days, from a Tuesday. The year is named by the calendar
  year its P13 ends in. It refuses a start that is not a Tuesday.
- **`addWeek53(year)`** returns a new year whose P13 ends seven days later;
  nothing else moves. It refuses a year whose P13 is already longer than four
  weeks.
- **`periodOf(day, calendar)`** takes one fiscal year or several and answers the
  period that business day is in, or `undefined` when the calendar does not
  cover it. A period's first Tuesday and last Monday both belong to it.
- Every function refuses input that is not a real `YYYY-MM-DD` date, and any
  fiscal year that is not thirteen contiguous Tuesday-to-Monday periods
  numbered 1 to 13 and named by the calendar year its P13 ends in; `periodOf`
  also refuses fiscal years that overlap. Period
  lengths other than P13's are not checked, because Ops may confirm dates other
  than the pre-fill's. Rules about who may change dates, and when, belong to the
  app that stores them.
- Results are frozen and share no objects with what was passed in, so a year
  read back from a database can be handed straight in; no function changes its
  input.

## Location keys and grant sets

Pure, stateless, zero-alias, browser-safe location-key canonicalization and
exact grant-set matching (`src/location.ts`, exported from both
`@mule/fleet-kit/location` and the package root `@mule/fleet-kit`). It has zero
Node built-ins, zero external dependencies, and zero role, auth, catalogue, or
Express awareness — callers pass already-authorized grants
(`readonly T[] | "all"`).

In a browser bundle, import from `@mule/fleet-kit/location` to avoid pulling in
server modules (`package.json` declares `"sideEffects": false`). Node callers
may import from either `@mule/fleet-kit/location` or `@mule/fleet-kit`.

```ts
import {
  canonicalLocationKey,
  filterGrantedLocations,
  findLocationGrant,
  hasLocationAccess,
  locationsMatch,
  type LocationGrant,
  type LocationGrants,
} from "@mule/fleet-kit/location";

canonicalLocationKey("The Mule — Hamilton"); // "hamilton"
canonicalLocationKey("Hamiltón");            // "hamilton"
canonicalLocationKey("St. Catharines");      // "stcatharines"
canonicalLocationKey("stcath");              // "stcath" (zero aliases in the kit)
canonicalLocationKey("The Mule");            // "" (brand-only rejected)

locationsMatch("hamilton", "milton");        // false (exact equality only)
locationsMatch("oakville", "oakville east"); // false (no prefix containment)
locationsMatch("", "");                      // false (empty matches nothing)

findLocationGrant("all", "The Mule");        // null (denied even under "all")
findLocationGrant(["hamilton", "hamilton"], "hamilton"); // null (ambiguous fails closed)
hasLocationAccess(["hamilton"], "The Mule — Hamilton");  // true

const rows = [{ id: 1, store: "The Mule — Burlington" }, { id: 2, store: "milton" }];
filterGrantedLocations(["burlington"], rows, (row) => row.store); // [rows[0]]
```

- **Exact Daily Close canonicalization, zero aliases:** non-strings (including
  boxed `new String(...)`) return `""` with zero coercion; strings undergo NFKD
  normalization, Unicode combining-mark removal (`\p{M}`), lowercasing,
  non-alphanumeric-to-space normalization, trimming, removal of one leading
  `"the mule "` prefix, and whitespace collapse; `""`, `"themule"`, and `"mule"`
  return `""`. No alias map and no alias option exist in the kit — legacy
  display-name bridges (`stcath` ↔ `stcatharines`, `"the mule to go "`, bare
  `"mule "`) stay app-local and deduplicate per-location keys before matching.
- **Whole-string exact equality only:** `locationsMatch` never uses substring or
  prefix containment, and empty canonical forms match nothing (not even each
  other).
- **Fail-closed grant-set matching:**
  - Blank, brand-only, non-Latin-only, and non-string targets return `null` /
    `false` / excluded **even when `grants === "all"`**.
  - `"all"` inside a grant array (`["all"]`) is a normal string entry, never
    fleet-wide access.
  - Blank, brand-only, malformed, non-own-`key`, or array entries inside
    `grants` are ignored; malformed runtime `grants` (neither `"all"` nor an
    array) fail closed.
  - Any canonical key matched by two or more entries in `grants` (including
    identical duplicates like `["hamilton", "hamilton"]` or 3+ copies) fails
    closed as ambiguous across `findLocationGrant`, `hasLocationAccess`, and
    `filterGrantedLocations`, while unambiguous sibling grants still resolve.
  - `filterGrantedLocations` builds an O(1) ambiguity-poisoned `Map` index once
    per call (no O(N×G) scan, immune to `Object.prototype` collisions like
    `constructor`/`toString`), preserves input order, and supports an optional
    `getKey` callback (throwing callbacks and hostile JS `Proxy`/getters are out
    of scope and propagate naturally).

## Audit events

Day-one standard 34: every write to a pay, hours, tip, cash or deposit figure
records an audit event in one shared shape. The kit owns that shape, and the
app owns where it is kept ([fleet-docs ADR 0002](https://github.com/mattjohnny/mule-fleet-docs/blob/main/docs/adr/0002-audit-event-shape-not-storage.md)).

```ts
import { auditCorrelationId, auditValue, canonicalAuditJson, createAuditEvent } from "@mule/fleet-kit";

await inTransaction(pool, async (client) => {
  const at = now();
  // ... the write itself ...
  const event = createAuditEvent({
    at,
    actor: { kind: "person", id: personId },
    action: "salary_override.set",
    subject: { kind: "manager_salary", id: `${staffId}:${line}`, location: locationKey },
    before: auditValue(previousCents),   // null if the figure was missing
    after: auditValue(newCents),
    correlationId: auditCorrelationId(res),
    reason,
    detail: { overrideRowId },         // a pointer, never in place of a figure
  });
  await client.query("INSERT INTO audit_events (event) VALUES ($1)", [canonicalAuditJson(event)]);
});
```

- **The kit owns the shape.** `mule.audit-event/1` has these parts:
  - `occurredAt`;
  - `actor`: `person` or `system`;
  - `action`: a lower-case token;
  - `subject`: kind, ID, and a Portal location key;
  - `before` and `after`;
  - `correlationId`;
  - `reason`;
  - `detail`.
- **The app owns the rest:** the table, IDs, ordering, any chain and reject
  triggers; the transaction; retention, at least as long as the figure;
  export, and who may read it; and the ratchet against new unrecorded writes.
  Nothing is backfilled.
- **Always real figures.** Each side of a change is `auditValue(figure)` or
  `AUDIT_NONE`. `AUDIT_NONE` means nothing was there: before a create, or
  after a removal. It may be on one side only. No hash or row reference stands
  in for a figure. Put row pointers in `detail` as context.
- **Whole units, one stored form each.** A figure is one of three things:
  - a safe integer: cents, hundredths, a count or minutes;
  - an exact decimal string, only for a whole number outside the safe-integer
    range;
  - `null` when the figure is missing, never 0.

  A value may also be a plain object of named figures (`{ cents, count }`).
  Fractions, -0, and decimal strings for safe numbers (`"5"`) are refused: the
  kit records figures, it never rounds or reformats them. There is no digit
  cap. The 64 KiB event limit bounds a decimal string's length.
- **The correlation ID** is required. In a request, use
  `auditCorrelationId(res)`. It is the server-issued request ID on the
  response's `X-Request-ID` and on the `http_request` log line, so the event,
  the response and the log join up. Inbound `X-Request-ID` headers are never
  adopted: telemetry mints a fresh UUID unless server middleware registered
  before caller attribution and telemetry already set a well-formed
  `res.locals.requestId` (1 to 200 visible ASCII characters). Telemetry keeps
  the first ID it chooses for a response: the log line, the header and
  `requestId(res)` keep it even if later middleware replaces `res.locals`.
  `auditCorrelationId(res)` returns it and refuses the write if
  `res.locals.requestId` has been changed to another ID after telemetry ran.
  The ID must come from request telemetry itself: caller attribution alone does
  not make it usable for an audit event. A route listed in
  `ignoreSuccessfulPaths` can still record an audit event with no
  `http_request` line, so do not list money routes there. If middleware
  registered between caller attribution and telemetry sets a different ID,
  telemetry refuses the request instead of overwriting it. Register any server
  middleware that sets the ID before `installRenderCallerAttribution` and
  `installRequestTelemetry`. Scheduled work passes its own run ID.
- **Read once, then checked.** The constructor copies its input's own,
  enumerable data properties once into null-prototype objects, then checks
  the copy. What is checked is exactly what is stored. A polluted
  `Object.prototype` can neither supply nor swallow a value. It refuses:
  - accessors, hidden and symbol keys, and `__proto__`;
  - named properties on a list, `Array` subclasses and class instances, at any
    level;
  - NUL and lone surrogates in any string or key, which a Postgres `jsonb`
    column refuses, and noncharacters (U+FFFE, U+FFFF and others), which
    `jsonb` accepts but the kit refuses as a fleet rule;
  - an unknown field.

  An explicit `undefined` for `reason`, `detail` or `subject.location` means
  absent, and the types allow it under `exactOptionalPropertyTypes`. The
  reader requires every part.
- **Text rules.**
  - **IDs** refuse controls, format characters, lone surrogates, line and
    paragraph separators, default-ignorable code points (U+034F, U+3164,
    U+FE0F and others), noncharacters, and U+2800. They also refuse leading
    or trailing whitespace.
  - **Reasons** may carry tabs, LF and CRLF, but no lone CR, other controls,
    bidi marks or controls, or other format characters.
  - **Locations** follow Portal's pattern, `^[a-z0-9][a-z0-9-]*$`, and the
    kit caps them at 100 characters.
  - **Size:** anything over 64 KiB is refused. The check counts real bytes,
    and the minimum size of a list or object is checked before any entry is
    read.

  Let a refusal fail the write.
- **The detail guard is a backstop, not a personal-data filter.** It refuses
  a key named like a secret, matched on whole name segments by a single-pass
  splitter. Singular and plural forms are both refused, in any case: `token`,
  `accessTokens`, `accessTOKENs`, `password`, `apiKeys`, `session`,
  `sessions`, `JWTs`, `bearers`, `SECRETs`, `authHeader`, `rawJson` and
  similar. Case does not hide a name: `JwTs`, `AUTHHEADERS` and `authorizations`
  are refused too. `tipToken` and `tipTokens`
  (tip counts) are allowed. The matcher keeps no intermediate list, so a
  polluted `Array.prototype` setter cannot hide a segment. Deciding what personal data belongs in an event
  is still the app's job.
- **`auditHash(payload)`** digests a large non-money payload for `detail`.
  It proves the payload was not changed. It does not hide it: a short or
  guessable payload can be recovered by trying candidates.
- **Store and export with `canonicalAuditJson`.** Keys are sorted and there is
  no whitespace, so equal events give equal strings. Read stored or exported
  events back through `readAuditEvent`. It applies the same checks, requires
  every part, and refuses another shape version.

- **Known limits** (accepted at review, fleet-docs ADR 0002):
  - Load one copy of fleet-kit per process. Two copies keep separate request-ID
    records, so one copy's `auditCorrelationId` cannot see the other's
    telemetry.
  - Lists made in another Node `vm` context are refused, because they are not
    this realm's `Array`.
  - `auditHash` payloads follow the same text rules, so NUL is refused there
    too.
  - The detail guard is a backstop for ordinary camel, snake and kebab names.
    Unusual mixed casing can slip past it (`AuThHeaders`) or catch a harmless
    name (`tipTokenS`).

## Slack notices through Mule Notify

An app never talks to Slack. It hands a short notice to Mule Notify, which
holds the Slack token, maps a named audience to a channel, and posts the
notice from its outbox. This is the calling side of the Mule Notify notice
contract (v1 with its Amendment 1), which mule-notify implements on the server
side.

```ts
import { createNoticeClient } from "@mule/fleet-kit";

// Once, at startup. Bad options throw a TypeError here, not on the first send.
const notices = createNoticeClient({
  url: process.env.MULE_NOTIFY_URL!,  // https:, or http: to localhost
  key: process.env.MULE_NOTIFY_KEY!,  // this app's key; never logged
});

const result = await notices.send({
  audience: "directors",                    // ^[a-z][a-z0-9-]{0,39}$
  kind: "operations.signoff-waiting",       // dotted, at most 100 characters
  text: "Burlington's close for Dec 11 is waiting for sign-off.",
  link: { label: "Open the close", url: "https://close.example/burlington" },
  idempotencyKey: "signoff-waiting:burlington:2026-12-11",
});
if (!result.ok) {
  // result.reason: invalid, unauthorized, forbidden, conflict, too_large,
  // rate_limited (with retryAfterSeconds when sent), unavailable, timeout,
  // network or unexpected. httpStatus is set when a response arrived.
}
```

- **`send` never throws.** A notice is a side effect of real work, and a
  Slack outage must not fail the close it was telling people about.
- **It never retries.** Retry from your job, **with the same idempotency
  key**: if the first attempt reached Mule Notify and only the answer was
  lost, the retry comes back `duplicate` (with the first notice's ID) rather
  than posting twice. Reusing a key for a *different* notice is `conflict`.
- **It checks the notice before sending.** A notice the server would refuse
  is `invalid`, and no request is made: a malformed field; text that, once
  trimmed, is empty, over 3000 characters, or holds a control character other
  than `\n` (so a trailing `\r\n` is fine, an inner `\r` or tab is not; the
  text is sent as given, untrimmed); a link label that is empty, over 80
  characters, only whitespace, or holds any control character, `\n`
  included; a link URL that is not `https:`, is over 2000 characters, or
  holds whitespace or a control character anywhere; `link: null`; an unknown
  key on the notice or the link. Only the notice's and the link's own
  properties are read, so a polluted `Object.prototype` cannot add a link.
- **A body over 16384 bytes is `too_large`, locally.** The JSON body is
  measured in UTF-8 bytes (a lone surrogate counts as its six-byte escape),
  and one over the server's 16 KB limit is refused with no request.
- **A response must be the documented one to count.** The status and its
  documented body must agree; anything else (a proxy's HTML error page,
  another service, a body over 8 KiB) is `unexpected`, never a success.
  Redirects are not followed.
- **The timeout** (`timeoutMs`, default 15 seconds, longer than the
  server's own 10, so a slow server answers `unavailable` first) covers the
  whole exchange, headers and body. It does not depend on `fetch` honouring
  the abort signal: an injected `fetch` that never answers, or a body that
  never ends, still comes back `timeout` on time, and the body is cancelled.
- **One `notice_send` line per send**, with `audience`, `kind`, `outcome`
  and `http_status` only. The text, the link, the key and the idempotency key
  never reach the log: notice text names staff and stores, and a caller may
  build an idempotency key from either.

## Events

| event | level | when |
| --- | --- | --- |
| `http_request` | info, `warn` at ≥1s / 5xx / aborted | every response that finishes **or** is aborted |
| `node_runtime` | info, `warn` on a ≥500ms stall | every 60s |
| `unhandled_error` | `error` at 5xx, `warn` at 4xx | anything reaching Express's error path |
| `unhandled_rejection` | error | a promise rejection nobody caught |
| `uncaught_exception` | error | a throw nobody caught |
| `job_started` / `job_finished` | info | `runTrackedJob` |
| `job_failed` | error | `runTrackedJob`, then re-thrown |
| `heartbeat_ping_failed` | warn | the ping failed; the heartbeat itself is the alert |
| `terminal_error_hook_failed` | error | the app's `onHeadersSent` hook threw or rejected; the socket was still destroyed |
| `notice_send` | info on success, `warn` otherwise | every `send` of a notice client, including a local refusal |

Every line carries `timestamp`, `level`, `event`, `build`, `service_id` and
`instance_id`, and a caller field cannot overwrite any of them — a colliding key
is prefixed `field_` so a line can never contradict the stream it was written to.
Request-scoped lines carry `request_id`; use `requestId(res)` to put it on your
own lines so they join up.

**Streams:** `info` on stdout, `warn` and `error` on stderr — Node's
`console.warn` is an alias for `console.error`. Verified from a child process
reading real file descriptors, because the previous in-process test asserted a
mapping it had defined itself, and the mapping was wrong.

**Successful `/health` responses are not logged.** They were 98.3% of one app's
volume — 14,701 lines in 24 hours against 206 for `/api/*` — on a platform that
bills by volume. A *failing* health check is always logged. Override with
`installRequestTelemetry(app, { ignoreSuccessfulPaths: [...] })`.

**Aborted requests are logged** with `aborted: true`. Listening only for `finish`
meant a client disconnecting mid-response produced no line at all, which hid
exactly the failures most likely to be invisible: client timeouts, Cloudflare
524s, load-balancer drops.

## Two rules with teeth

**Error messages are never logged.** Only an allow-listed error *name* plus a code
location — `TypeError at src/db.ts:412`. Messages in this fleet routinely carry
credentials, session-bearing URLs, and personal data quoted straight out of the
database. The convention started in `@mule/portal-auth`'s
`safe-error.ts`; this is the fleet-wide version. If you need the message,
reproduce it locally.

**Raw caller paths, query strings, and inbound request IDs are never logged.**
`http_request` and `unhandled_error` emit route patterns or fixed unrouted
labels via `loggedRequestPath(req, res)` — never raw `req.path` or
`req.originalUrl` — and every request receives a server-issued UUID rather than
echoing an inbound `X-Request-ID`. `cf_ray` is logged only when it matches
Cloudflare's `/^[0-9a-f]{16}-[A-Z]{3,4}$/` shape as a single header string.
`redactPath` remains exported for backward compatibility.

All three are covered by tests that assert the sensitive value is absent from the
emitted JSON, each backed by a mutation, so a regression fails CI rather than
quietly shipping.

## Crash semantics

`installProcessErrorHandlers` does **not** make a crashing app survive. An app
that continues after an uncaught exception is running on state it cannot vouch
for, and Render restarting it is the right outcome — so it logs, re-emits the
original error, and exits non-zero immediately, which is what Node would have
done anyway.

Three details, each of which was wrong in `v0.1.0`:

**It re-emits the original error.** Registering a handler for these signals
suppresses Node's own stack dump, so v0.1.0 silently traded a full
`Error: SQLITE_CANTOPEN: unable to open database file /data/app.db` plus stack
for a line reading `error_name: "Error"` — and when every frame is inside a
dependency there is no `error_site` either, leaving nothing to debug a failed
deploy with. Printing it is not a new leak: Node prints that exact text today.
The no-messages rule governs the structured lines, which are queried and shared;
a fatal crash dump is read once, by whoever is fixing the outage.

**Ownership is decided at crash time, not install time.** This README says
install early, so your own handler is normally registered *later* — reading the
listener count during install never saw it, and v0.1.0 hard-exited straight
through a graceful shutdown that had only just begun.

**It exits immediately.** v0.1.0 waited 100ms "to flush", which bought nothing
(stdio writes to a pipe are synchronous on Linux and Windows) and let the process
keep accepting requests on state it had just declared untrustworthy.

**Ownership asks *who*, not *how many* — fixed in `v0.2.2`.** Up to `v0.2.1` the
crash-time test was `process.listenerCount(signal) > 1`, which cannot tell "the
app will exit the process" from "the app also decided to defer". Installing twice
— two entry points in one process, or npm resolving the package at two paths —
gave two of *our* handlers, each of which read the other as an owner: both logged
`fatal: false`, **nobody exited**, and the app kept serving. Any third-party
log-only listener did the same. Now each listener we register carries a marker,
and a foreign owner exists only when some registered listener lacks it, so:

- sole listener → `fatal: true`, re-emit, exit 1 (unchanged);
- two fleet-kit copies → kin, so whichever runs first still exits;
- the app's own handler → `fatal: false`, no exit (unchanged) — a graceful
  shutdown is still never hard-exited through.

`installProcessErrorHandlers()` is also idempotent now: a second call is a no-op.
`test/fatal.test.js` covers all of it from child processes, because an exit code
is a fact about a real process.

## Development

```bash
npm ci
npm run verify    # typecheck + tests + mutation testing
```

`npm run mutation` breaks the implementation on purpose — 374 deliberate defects,
each one drawn from a real review finding or a rule the code guards — and **requires the suite to catch
every one**. This is the gate that matters. `v0.1.0` shipped 25 green tests that
12 of 18 breakages walked straight through, including "always log status 500" and
"read the error message as well as the stack". A suite that has never been
mutation-tested is not evidence; the fleet's
[verification bar](https://github.com/mattjohnny/mule-fleet-docs/blob/main/standards.md)
now says so in writing.

Run it on Node 22, as CI does. The defects that read a Backblaze reply without
its limit show only there: Node 24 keeps that limit by itself.

If you add behaviour, add a mutation for it. If a mutation survives, the suite
has a hole at exactly that point — that is the finding, not a nuisance.

The gate counts a kill only after a successful build and a completed test run
with an assertion failure inside a test body. Compiler errors, load or setup
failures, raw exceptions, cancellation, signals, and timeouts are invalid runs;
they fail the gate and do not count as kills. The runner retains full command
output, structured test events, applied source diffs, and restoration hashes in
a fresh temporary directory, whose path it prints. Set `MULE_MUTATION_PROOF_DIR`
to an empty directory to retain evidence at a chosen location. Diagnostics also
appear in the CI log. Sources are restored after each case and rebuilt at exit.

The September 7, 2026 run at `f6e8d3e` that reported 46/46 kills is withdrawn:
its old runner accepted two compile failures and one raw rejection. Another
43 outputs contained assertions, including a later-identified mixed assertion
and raw-error case; these are not 43 accepted clean assertion kills. The two
invalid catalog entries now
produce runtime defects; the existing no-throw and no-reject behavioral tests
use explicit assertions. These proof corrections do not change production code.

Tests run against **real Express over a real socket**, not a stub. The original
suite drove a hand-rolled fake response and could only confirm the mental model
it was built from; every bug it missed was a place where Node and that model
disagreed.

`dist/` is committed — consumers install the repo as-is. CI fails if it drifts
from `src/`. Run `npm run build` and commit the result with your change.
