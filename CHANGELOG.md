# Changelog

## 0.7.0 — unreleased (tagged on the reviewed merge commit)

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
