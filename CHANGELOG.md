# Changelog

## 0.13.0 — 2026-12-31

A minor release adding the pure, zero-alias, browser-safe location-key
canonicalization and exact grant-set helper module (`src/location.ts`; fleet
job #81, ticket #1720), exported from both `@mule/fleet-kit/location` and the
package root `@mule/fleet-kit`. Zero new runtime dependencies; no existing
exports changed.

- **Pure location-key canonicalization & exact matching:** exported
  `canonicalLocationKey`, `locationsMatch`, `findLocationGrant`,
  `hasLocationAccess`, `filterGrantedLocations`, `LocationGrant`, and
  `LocationGrants`.
  - Follows Daily Close's exact canonicalization rules (`typeof value !== "string"`
    returns `""` with zero coercion, including boxed `new String(...)`; NFKD +
    combining-mark strip `\p{M}` + lowercase + non-alphanumeric collapse +
    trim + strip one leading `"the mule "` + whitespace collapse + reject `""`,
    `"themule"`, `"mule"`).
  - **Zero aliases and no alias option:** `"stcath"` stays `"stcath"`,
    `"The Mule To Go — Westdale"` becomes `"togowestdale"`, and non-Latin-only
    strings canonicalize to `""` and fail closed.
  - **Whole-string exact equality only:** `locationsMatch` rejects containment
    and prefix pairs (`"hamilton"`/`"milton"`, `"oakville"`/`"oakville east"`,
    `"westdale"`/`"hamilton"`) and never matches empty canonical forms.
  - **Fail-closed grant sets (zero role/auth/catalogue/Express awareness):**
    denies blank/brand-only/non-string requested keys even under top-level
    `"all"`, treats `["all"]` as a literal entry rather than wildcard access,
    ignores blank/brand-only/malformed/inherited-key grant entries, fails closed
    on malformed runtime `grants`/`items`/`getKey`, and poisons ambiguous
    multi-matches (2 or 3+ colliding entries in `grants`, including identical
    duplicates) across `findLocationGrant`, `hasLocationAccess`, and
    `filterGrantedLocations`.
  - **`filterGrantedLocations`:** builds an O(1) ambiguity-poisoned `Map` index
    once per call (preventing `Object.prototype` collisions on `constructor`,
    `toString`, etc.), preserves input order, and supports optional `getKey`.
- **Browser-safe subpath & tree-shaking:** added `exports["./location"]` and
  `"sideEffects": false` to `package.json` (audited all `src/*.ts` for zero
  import-time side effects), with zero imports in compiled `dist/location.js`
  and `dist/location.d.ts`.
- **Verification & CI:** added unit tests (`test/location.test.js`), standalone
  package/VM/TypeScript declaration tests (`test/location-package.test.js` and
  `test/fixtures/standalone-location.mjs`), 38 new location & package mutation
  cases in `scripts/mutation.mjs` (374 in all), and raised the `verify` CI job
  timeout from 130 to 150 minutes.

## 0.12.0 — 2026-12-25

A minor release building SEC-04 request telemetry directly into `@mule/fleet-kit`
(fleet job #66, ticket #1596) so all app-local request-telemetry and
server-request-ID shims across the fleet can be retired. Zero new runtime
dependencies.

- **Server-issued request IDs by default (breaking change from v0.6.0
  "Keep valid"):** `ensureRequestId` never reads or adopts an inbound
  `X-Request-ID` header. When server middleware registered before caller
  attribution and request telemetry has not already set a well-formed
  `res.locals.requestId`, a fresh `crypto.randomUUID()` is always minted and
  shared across `X-Request-ID`, `http_request`, `unhandled_error`,
  `caller_attribution_probe`, `requestId(res)`, and `auditCorrelationId(res)`.
  Pre-set server `res.locals.requestId` preservation and post-selection
  tamper-detection throws are unchanged.
- **Validated `CF-Ray`:** `http_request` emits `cf_ray` only when
  `req.headers["cf-ray"]` is a single string matching
  `/^[0-9a-f]{16}-[A-Z]{3,4}$/`. Missing, malformed, uppercase-hex,
  duplicate-joined, and array values are omitted (`cf_ray` key absent) without
  mutating `req.headers`.
- **Route-pattern logging (no raw caller paths) in `http_request` and
  `unhandled_error`:**
  - Exported `loggedRequestPath(req, res)` (computed directly with zero
    `Object.defineProperty` shadowing of `req.path`) for `installRequestTelemetry`,
    `installErrorTelemetry`, and app-local error middleware (such as Weekly
    Meeting's `sqlite-conflict.ts`). Kept `redactPath` exported for backward
    compatibility.
  - Exported `recordRouterBase(mountPattern, router)` for mounted and nested
    sub-routers. Requires a validated static `mountPattern` (never emits raw
    `req.baseUrl`, avoiding `:param` PII leaks and `/API` case bypasses),
    preserves `mergeParams: true` in Express 4 & 5, retains nested bases across
    sync/async error unwinds (including error handlers before
    `installErrorTelemetry`), and pops the frame while ignoring stale
    `req.route` entries on clean router exits (`next()`, `next("router")` with
    `err === null`, `next("route")`).
  - Exported `setRequestLogPattern(res, pattern)` for pre-route gates and
    `RegExp` catch-all handlers (concrete matched routes take precedence over
    pre-route gate marks; unlabelled `RegExp` routes log `"/(regexp)"` or
    `"${base}/(regexp)"`).
  - Added router-relative and segment-by-segment `:param` matching for array
    `route.path` routes (handling mounted static arrays, parameterized arrays
    with percent-encoded params, literal+wildcard arrays, and deterministic
    `"|"` fallback).
  - Exported `RequestTelemetryOptions` and `UnroutedPathMode` (`"web"` default
    or `"api"` for API-only services such as Mule Notify), propagated per
    response so `http_request` and `unhandled_error` always agree. Normalized
    trailing slashes in `ignoreSuccessfulPaths` and matched quiet paths against
    the resolved route pattern so `/health`, `/HEALTH`, and mounted
    `/api/health` stay quiet on `< 400` and log on failures and aborts.
- **Small follow-up (job #71):** Updated the reproduction comment in
  `scripts/compare-daily-close-bounds.mjs` to fetch the pre-delegation Daily
  Close commit `d8dad1d10a055800c99352fe379c65e0d2827b97`.
- **Verification & CI:** Added real-HTTP/socket tests and published `.d.ts`
  declaration checks in `test/request-telemetry.test.js`, updated v0.6.0
  inbound-ID tests, verified Express 4 compatibility, added 30 new SEC-04
  mutation cases in `scripts/mutation.mjs` (336 in all), and raised the `verify`
  CI job timeout from 110 to 130 minutes.

## 0.11.2 — 2026-12-23

Two fixes to the off-site backup uploader (`uploadBackupArchive` and
`createB2BackupClient`). No export, type, request or error code changes.

- A reply that Backblaze starts and never finishes now ends at the call's own
  limit, the copy's one-hour limit or the caller's stop. On Node 20 and 22 a
  memory clean-up could cut all three off from the reply, so it ran on for
  minutes and held up whatever waited for the backup. On Node 20 a call's own
  limit, or the one-hour limit of a copy with a caller's signal, could also be
  lost before the reply began.
- A 429 or 503, or a 408 on an upload, is now tried again when the refusal
  itself arrives cut off, with the same waits and number of tries as a whole
  one. Before, it ended the copy with `transport_failed_or_timed_out`. An
  upload whose answer was lost is still never sent twice.

## 0.11.1 — 2026-12-18

- Fixed `businessDayOf` in the package root and `@mule/fleet-kit/calendar`.
  Numeric instants just before 04:00 Toronto now stay on the previous trading
  day even before 1970. A `Date` supplies its stored whole milliseconds.
- A resulting trading day outside 1000-01-01 through 9999-12-31 now throws
  `RangeError`. Callers handling provider timestamps should account for
  refusals where older versions returned misleading or malformed dates.
  `businessDayBounds` still accepts 1000-01-01 through 9999-12-30.

## 0.11.0 — 2026-12-17

A minor release adding the pure `http-security` brick (`src/http-security.ts`,
re-exported from the package root; fleet job #79, ticket #1363). Zero new
runtime dependencies; database and session stores stay app-side. No existing
export changes.

- **Environment & session cookies:** `DEFAULT_SESSION_TTL_MS`,
  `isProductionEnvironment`, `isSecureRequest`, `sessionCookieName`,
  `sessionCookieOptions`, `serializeSessionCookie`,
  `serializeExpiredSessionCookie`, `serializeExpiredSessionCookies`,
  `readCookie`, and `readSessionCookie`.
  - Enforces RFC 6265 cookie-name tokens, synchronized `__Host-` + `Secure` +
    `Path=/` + no `Domain`, `SameSite` defaulting to `"Strict"` (opt-in `"Lax"`,
    refusing `"None"`), control-character rejection, and fail-closed duplicate
    cookie handling (`"differing"` default, `"any"` strict mode, and never
    falling back to legacy when `__Host-` is present but invalid or duplicated).
- **Origin & same-origin verification:** `SAFE_HTTP_METHODS`,
  `isSafeHttpMethod`, `normalizeOrigin`, `requestOriginIs`, `requestCameFrom`,
  `requestIsSameOrigin`, and `createSameOriginMiddleware`.
  - Enforces strict exact `Origin` string matching, immediate refusal on
    `Sec-Fetch-Site: cross-site`, malformed `Host` rejection, fail-closed empty
    `appUrls`, optional `Referer` and `Sec-Fetch-Site` fallbacks, and never
    falling back when an `Origin` header is present.
- **`#61`-safe rate limiter:** `createRateLimiter` checks both per-caller `max`
  and `globalMax` (or `null`) before incrementing either counter, bounds map
  memory via `maxKeys` with fail-closed `capacity` refusals, supports injectable
  `now` and isolated `onReject`, and answers `429` JSON + `Retry-After >= 1`.
- **Security headers & CSP:** `createCspNonce`, `buildContentSecurityPolicy`
  (`"browser"` default byte-identical to `mule-smallwares`, `"api"` preset,
  `extend`/`directives`, refusing `'unsafe-inline'`, `'unsafe-eval'`,
  token/header smuggling, unknown directives, and weakening
  `frame-ancestors 'none'`), `applySecurityHeaders`, and fail-fast
  `createSecurityHeadersMiddleware`.
- **Verification & CI:** 30 real-Express/real-socket and declaration tests in
  `test/http-security.test.js`, Smallwares byte-identical parity dry-run, 30
  new mutation cases in `scripts/mutation.mjs` (283 in all), and `verify` CI
  `timeout-minutes` raised from 75 to 110.

## 0.10.0 — release candidate

- Added `@mule/fleet-kit/calendar` for browser bundlers. It exposes the existing
  five calendar functions and their TypeScript declarations without pulling
  in server modules. The package root and Toronto 4 a.m. boundary are unchanged.

## 0.9.0 — 2026-12-12

- Added `createB2BackupClient` for scoped B2 Native v4 uploads and verification
  by exact version. Each transfer checks the receipt, metadata and downloaded
  bytes, including the SHA-256 used during recovery.
- Added `backupFileParts` for bounded streams and `uploadBackupArchive` for a
  manifest written last. The off-site heartbeat runs only after the manifest
  and all its objects pass verification. Failures use `BackupUploadError`.
- Added `createDailyBackupSchedule` for persistent, single-process daily jobs
  with catch-up, retries, shutdown and drain. Apps retain their own snapshot
  policy, sanitation, storage lifetime and restore checks.
- Added loopback transfer tests and timing tests with 29 mutation cases.
  These tests do not establish that a cloud backup or recovery succeeded.

## 0.8.0 — 2026-12-12

A minor release with one additive export and no change to any existing one:
the calling side of the Mule Notify notice contract (v1, written 2026-12-11 and
shared with mule-notify, which implements the server side against the same
text), with the contract's Amendment 1 (the same day, after independent
review). An app posts a Slack notice through Mule Notify and never holds a Slack
token. Every app moves to it within a week of the tag (standard #18).

- `createNoticeClient({ url, key, timeoutMs?, fetch? })` returns
  `{ send(notice) }`. Notices go to `<url>/v1/notices` as a `POST` with
  `Authorization: Bearer <key>` and a JSON body of exactly the contract's
  keys. New type exports: `Notice`, `NoticeLink`, `NoticeClient`,
  `NoticeClientOptions`, `NoticeResult` and `NoticeFailureReason`.
  - **`send` never throws and never retries.** Every remote, network and
    timeout failure comes back as `{ ok: false, reason }`, with `httpStatus`
    when a response arrived and `retryAfterSeconds` on a 429 that sent a
    whole-second `Retry-After`. The caller's job retries with the same
    idempotency key, so a retry after a lost response is answered
    `duplicate`, not posted twice.
  - It checks the notice locally first, with the contract's rules, and
    refuses a bad one as `invalid` without making a request. Text is checked
    once trimmed: 1 to 3000 characters and no control character but `\n`, so
    a trailing `\r\n` is accepted and an inner `\r` or tab is refused; the
    untrimmed text is what is sent. A link label is 1 to 80 characters, not
    only whitespace, with no control character at all, `\n` included. A link
    URL is `https:`, at most 2000 characters, with no whitespace or control
    character anywhere. `link: null` is refused (an absent link is fine).
    Unknown keys, on the notice or the link, are refused, as the server
    refuses them. Only own properties are read, so a polluted
    `Object.prototype` cannot add a link or fill a missing field, and each is
    read once, so a getter cannot pass the check with one value and send
    another.
  - A JSON body over 16384 UTF-8 bytes (`Buffer.byteLength`) is refused
    locally as `too_large`, with no request: text padded past the limit with
    spaces, or 3000 lone surrogates (six bytes each once escaped), passes the
    3000-character rule but not this one.
  - The status and the documented body must agree. A success without a
    well-formed notice ID, a 202 that says `duplicate`, an error status
    without its documented error code (a proxy's HTML page, another
    service), an undocumented status, or a body that is not UTF-8 JSON is
    `unexpected`, never a success.
  - The response is read to 8 KiB at most; a larger body is cancelled and is
    `unexpected`. Redirects are not followed, so the key and the notice go
    only to the configured host.
  - The timeout (default 15 seconds, longer than the server's own 10, so a
    slow server shows as its `unavailable` rather than a client `timeout`)
    covers the whole exchange: a server that sends headers and then stalls
    times out like one that never answers. The deadline races the request
    and each body read, so it does not depend on `fetch` honouring the abort
    signal; a body that outlives it, or an answer that arrives after it, is
    cancelled, and nothing it leaves behind is an unhandled rejection.
  - Bad options throw a `TypeError` at startup: a `url` that is not `https:`
    (or `http:` to `localhost`, `127.0.0.1` or `::1`), or carries
    credentials, a query or a fragment; a `key` that is empty or not visible
    ASCII; a `timeoutMs` that is not a whole number from 1 to 2147483647; a
    `fetch` that is not a function. No message repeats the key.
  - One `notice_send` line per send: `audience`, `kind`, `outcome` (the
    status or the reason) and `http_status`, at `info` on success and `warn`
    otherwise. Never the text, the link, the key or the idempotency key
    (standard #17). An audience or kind that is not well formed is left out
    of the line rather than logged raw.
- Tests run against real Express over a real socket for every documented
  response, a timeout, a stalled body, a refused and a dropped connection, and
  each local refusal with no request reaching the server. A fetch that ignores
  the abort signal is the real fetch over the real socket with the signal
  dropped; the one hand-built body (a cancel that rejects) runs in a child
  process under `--unhandled-rejections=strict`.
- Mutation gate: 49 new mutants (220 in all), including the key, text, link
  and idempotency key reaching the log, local validation skipped, a 409 read
  as a success, a throw on a network failure, no timeout, `http:` allowed to
  a non-local host, each Amendment 1 rule, the local size check, a deadline
  that waits on a fetch or body that ignores the signal, a body not
  cancelled, a timer left running, the global fetch captured at creation, and
  a non-fatal UTF-8 decoder.
- Mutation harness: `classifyMutation` no longer calls a run invalid when
  Node's runner reports a failed file's wrapper as one more failed test
  because the child's last messages were still unparsed when it exited (CI
  run 48868593402, mutant 25). Only that exact wrapper shape, around a file
  whose own tests failed, is accepted; anything else stays invalid.
- CI: the verify job's timeout is 75 minutes, up from 45 (the gate took
  38m16s of 45 at 195 mutants).

## 0.7.0 — 2026-12-06

A minor release with two additive exports and no change to any existing one
(fleet-kit-to-standard ticket 08, run mule-workspace#646;
[fleet-docs ADR 0003](https://github.com/mattjohnny/mule-fleet-docs/blob/main/docs/adr/0003-terminal-handler-calls-back-on-headers-sent.md)).
Every app moves to it within a week of the tag (standard #18).

- `installTerminalErrorHandler(app, { onHeadersSent })`: an optional hook,
  called with the response only when an error arrives after the headers were
  sent, immediately before `res.destroy()`. It lets an app release its
  graceful-drain token (`completeTrackedRequestWork(res)` in accountability,
  rollout, quarterly and portal) so those apps can adopt the kit's handler
  without losing drain.
  - A hook that throws, or returns a promise or thenable that rejects, cannot
    escape the handler. The handler writes one `terminal_error_hook_failed`
    line at level `error`, with the request ID and nothing read from the
    failure (standard #17), and still destroys the socket.
  - A hook that is not a function is refused at install with a `TypeError`.
  - With no options (or `{}`), the handler behaves exactly as v0.6.0's: the
    v0.6.0 terminal-handler tests run unchanged and green.
  - New type export: `TerminalErrorHandlerOptions`.
- `businessDayBounds(day)`: the instants `[start, end)` a Toronto business day
  covers, 4 a.m. to 4 a.m., as `{ start: Date, end: Date }` (frozen, new
  `Date`s each call). It is the exact inverse of `businessDayOf`, and is 23
  hours across the March change and 25 across the November one. Each boundary
  is solved from Toronto's wall clock, to the second, never by taking four
  hours off an instant. It takes 1000-01-01 to 9999-12-30. New type export:
  `BusinessDayBounds`.
  - Parity: identical to Daily Close's `torontoBusinessDayUtcBounds` on every
    day from 1883-01-01 to 2100-12-31 and every 97th day from 1000 to 9999
    (113,514 days, no difference; `scripts/compare-daily-close-bounds.mjs`).
- Mutation gate: 16 new mutants (171 in all), and `MULE_MUTATION_ONLY`
  re-runs a sample by number or name for a checker.

## 0.6.0 — 2026-11-28

A minor release adding the fleet audit-event shape (fleet-kit-to-standard
ticket 21, mule-workspace#880, [fleet-docs ADR 0002](https://github.com/mattjohnny/mule-fleet-docs/blob/main/docs/adr/0002-audit-event-shape-not-storage.md)).
Day-one standard 34 asks every write to a pay, hours, tip, cash or deposit
figure to record one. Period Report adopts it first, under its Pass 4
finding SEC-06.

**Adopt when needed** (Matt, 2026-11-28). v0.6.0 is the current release, but
the `roster.md` floor stays at v0.5.0. Standard #18's one-week clock runs
from the floor moving, not from a tag. An app pins v0.6.0 when it adopts the
audit shape: Period Report now, then Daily Close, Labour Live and the
Quarterly.

- `createAuditEvent(input)`: a pure constructor for who, when, action,
  subject, before, after and the correlation ID, plus an optional reason and
  detail.
  - It reads its input once, as a snapshot of own, enumerable data
    properties. Figures and detail are copied into null-prototype objects
    written with `defineProperty`, so a polluted `Object.prototype` can
    neither supply nor swallow a value.
  - It refuses accessors, hidden and symbol keys, `__proto__`, named
    properties on lists, and class instances.
  - An explicit `undefined` for `reason`, `detail` or `subject.location`
    means the part is absent, and the input types say so (`| undefined`, for
    `exactOptionalPropertyTypes`). An omitted `detail` is a null-prototype
    `{}`, the same as on readback.
  - Lists must be plain arrays and objects plain or null-prototype, at every
    level: an `Array` subclass or class instance is refused anywhere.
  - No string or key may hold NUL or a lone surrogate, which Postgres
    `jsonb` refuses, or a noncharacter, which `jsonb` accepts but the kit
    refuses as a fleet rule.
  - It reads no clock. It has no storage, chain, ordering, transaction or
    backfill.
- **Always real figures.** `before` and `after` are `auditValue(figure)` or
  `AUDIT_NONE`, and `none` may be on one side only (a create or a removal).
  No hash or row reference stands in for a figure. Row pointers go in
  `detail` as context.
- **Whole units, one stored form each.** A figure is one of three things:
  - a safe integer (cents, hundredths, counts or minutes);
  - an exact decimal string (`-?[1-9][0-9]*`), accepted only when the
    number is outside the safe-integer range;
  - `null` for a missing figure, never 0.

  No digit cap applies: the 64 KiB event budget bounds the size. A value may
  also be a plain object of named figures (`{ cents, count }`). Fractions
  and -0 are refused, and so are `"5"` and `"0"`, which have a number form.
- `auditHash(payload)`: a SHA-256 digest of a large non-money payload's
  canonical JSON, for `detail`. It proves integrity, not confidentiality.
  `AuditDigest` is a type alias, so a digest fits inside `detail` without a
  cast.
- `canonicalAuditJson(event)`: the one serialization for storage, export
  and hashing, with keys sorted and no whitespace.
- `readAuditEvent(raw)`: the same checks on an event read back from storage
  or an export file. Every part must be present, with no `undefined`. It
  refuses another shape version, an extra part, and a time outside canonical
  four-digit-year form (1970 to 9999).
- `auditCorrelationId(res)`: the request ID `installRequestTelemetry`
  assigned. It refuses when there is none rather than inventing one.
- **Text rules.**
  - **IDs** refuse controls, format characters, lone surrogates,
    line/paragraph separators, `Default_Ignorable_Code_Point` (U+034F,
    U+3164, U+FE0F and others), noncharacters (U+FFFE, U+FFFF) and U+2800.
    They also refuse leading or trailing whitespace.
  - **Reasons** allow tab, LF and CRLF. They refuse a lone CR, other
    controls, bidi marks and controls, and every other format character.
  - **Locations** are Portal keys (`^[a-z0-9][a-z0-9-]*$`), at most 100
    characters.
- **Detail guard: a backstop, not a personal-data filter.** It matches whole
  name segments, using a single-pass splitter that stays linear on long keys.
  It refuses singular and plural secret names in any case: `token`/`tokens`,
  `apiKey`/`apiKeys`, `session`/`sessions`, `JWTs`, `bearers`, `accessTOKENs`,
  `SECRETs`, `password`/`passwords`, `cookie`/`cookies` and similar. An
  upper-case run ending in a plural "s" stays one segment. Two-word names
  written as one (`AUTHHEADERS`) and case-split ones (`JwTs`) match too,
  and `authorization`/`authorizations` are refused. `tipToken` and
  `tipTokens` are tip counts and are allowed. The matcher keeps no
  intermediate list, so a polluted `Array.prototype` setter cannot hide a
  segment from it.
- **Size.** The early size budget counts real canonical bytes and checks a
  list's or object's minimum size before reading any entry. The exact 64 KiB
  check runs on the finished event.
- **Telemetry behaviour change ("Keep valid").** `installRequestTelemetry`
  and caller attribution now keep a request ID only when it is 1 to 200
  visible ASCII characters (`isWellFormedRequestId`). An ID a server already
  set on `res.locals.requestId` wins over the inbound header, under the same
  rule; otherwise a UUID is minted. The first ID chosen for a response is
  kept for that response. The log line, the header and `requestId(res)` keep
  it even if later middleware replaces `res.locals`. `auditCorrelationId(res)`
  returns it, and refuses the write if `res.locals.requestId` has since been
  changed to another ID, so an event never disagrees with the log. Only
  request telemetry makes an ID usable for an audit event: caller attribution
  alone does not. A route listed in `ignoreSuccessfulPaths` can still record
  an event with no `http_request` line, so money routes should not be listed
  there. If middleware
  between caller attribution and telemetry sets a different ID, telemetry
  refuses the request rather than overwrite a trusted ID with the caller's. Until 0.6.0 a malformed header was
  kept, cut to 200 characters.

  A well-formed inbound ID is still chosen by the caller, and an audit event
  keeps it permanently. An app that writes money should set a server-issued ID
  first, as Period Report's `installTrustedRequestId` does (SEC-04).
- 100 new tests: 20 of them over real Express requests and three
  compiling the published types as a TypeScript consumer. There are
  94 new breakages in the mutation gate, 155 in all.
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

The [`v0.6.0` tag](https://github.com/mattjohnny/mule-fleet-kit/tree/v0.6.0)
points to the reviewed merge commit containing version 0.6.0 and its
committed `dist/`.

## 0.5.0 — released 2026-11-07

A minor release adding the fleet's first business-calendar module (End of
Period Reporting ticket 02, End of Period Reporting ADR 0001). No existing export changes; no app has to
adopt it.

- `businessDayOf(instant)`: the 4 a.m. Toronto business day, correct across both
  daylight-saving changes.
- `prefillFiscalYear(p1Start)`: thirteen 28-day Tuesday-to-Monday periods from a
  Tuesday, named by the calendar year P13 ends in.
- `addWeek53(year)`: lengthens P13 alone by seven days.
- `periodOf(businessDay, calendar)`: the period a business day falls in, for one
  fiscal year or several.
- Property tests across DST changes, year ends and week 53, checked against an
  explicit statement of Toronto's daylight-saving rule rather than the time-zone
  database the module uses; thirteen new breakages in the mutation gate.

0.4.1 was never tagged, so 0.5.0 also carries its changes below. The
[`v0.5.0` tag](https://github.com/mattjohnny/mule-fleet-kit/tree/v0.5.0) points to
the reviewed merge commit `b1c0870` containing version 0.5.0 and its committed
`dist/`.

## 0.4.1 — prepared, never tagged (carried in 0.5.0)

This patch is prepared for owner review. It does not authorize a merge, tag,
publication, or consumer update. Distribution continues through immutable GitHub
refs serving committed `dist/`; no npm-registry publication is proposed.

- An exactly empty `RATE_LIMIT_PROBE_KEY` now disables the optional probe and
  emits the existing safe warning while caller attribution and rate limits
  remain active. Whitespace-only and other nonempty keys shorter than 32
  characters after trimming still refuse startup. Valid-key authorization,
  trimming, proxy-conflict refusal, and log privacy remain intact. This is the
  already merged [D23 fix, PR 5](https://github.com/mattjohnny/mule-fleet-kit/pull/5).
- Includes the already merged [development dependency follow-up, PR 4](https://github.com/mattjohnny/mule-fleet-kit/pull/4).
  Express remains a public `>=4` peer; the development Express 5 dependency does
  not upgrade an application's Express runtime.
- Retains the strict mutation gate and the withdrawn September 7 proof history
  documented in the README. No new runtime API or consumer policy is introduced.

Proposed release basis: `6a5cfc3fa1a5a786e270c6862bcdaae36ef6d384`, plus
this version/changelog preparation. After approval, the new `v0.4.1` tag must
point to the final reviewed, merged commit containing version 0.4.1. Recheck
that exact commit and committed distribution before tagging; do not retarget
`v0.4.0` (`75f96ecdd9a8ca623b97408823c8496713993217`).

After the tag exists, each consumer needs explicit manifest and lock re-resolution
to the accepted commit, installed-package and app verification, and separately
authorized deployment acceptance. Portal must declare the accepted 40-character
commit directly in both its manifest and resolved lock entry. Jobs 32 and
Training Days STAB-17 stay open until their release and consumer proof is filed.
