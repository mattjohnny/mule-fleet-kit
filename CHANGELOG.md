# Changelog

## 0.6.0 — 2026-11-28

A minor release adding the fleet audit-event shape (fleet-kit-to-standard
ticket 21, mule-workspace#880, [fleet-docs ADR 0002](https://github.com/mattjohnny/mule-fleet-docs/blob/main/docs/adr/0002-audit-event-shape-not-storage.md)).
Day-one standard 34 asks every write to a pay, hours, tip, cash or deposit
figure to record one. Period Report adopts it first, under its Pass 4
finding SEC-06.

**Adopt when needed** (Matt, 2026-11-28). v0.6.0 is the current release, but
the `roster.md` floor stays at v0.5.0, so this tag does not start the
one-week upgrade clock of standard #18 for every app. An app pins v0.6.0
when it adopts the audit shape: Period Report now, then Daily Close, Labour
Live and the Quarterly.

- `createAuditEvent(input)`: a pure constructor for who, when, action,
  subject, before, after and the correlation ID, plus an optional reason and
  detail.
  - It reads its input once, as a snapshot of own data properties. It refuses
    accessors, inherited keys and `__proto__`, then checks the snapshot and
    returns it deep-frozen.
  - It reads no clock. It has no storage, chain, ordering, transaction or
    backfill.
- **Always real figures.** `before` and `after` are `auditValue(figure)` or
  `AUDIT_NONE`, and `none` may be on one side only (a create or a removal).
  No hash or row reference stands in for a figure. Row pointers go in
  `detail` as context.
- **Whole cents.** A figure is one of three things:
  - a safe integer;
  - an exact decimal string, for a whole number beyond 2^53;
  - `null` for a missing figure, never 0.
  A value may also be a plain object of named figures (`{ cents, count }`).
  Fractions, unsafe integers and -0 are refused.
- `auditHash(payload)`: a SHA-256 digest of a large non-money payload's
  canonical JSON, for `detail`. It proves integrity, not confidentiality.
- `canonicalAuditJson(event)`: the one serialization for storage, export
  and hashing, with keys sorted and no whitespace.
- `readAuditEvent(raw)`: the same checks on an event read back from storage
  or an export file. Every part must be present. It refuses another shape
  version, an extra part, and a time outside canonical four-digit-year form.
- `auditCorrelationId(res)`: the request ID `installRequestTelemetry`
  assigned. It refuses when there is none rather than inventing one.
- **Telemetry behaviour change ("Keep valid").** `installRequestTelemetry`
  and caller attribution now keep an inbound `X-Request-ID` only when it is 1
  to 200 visible ASCII characters (`isWellFormedRequestId`). Otherwise they
  mint a UUID, so the log line, the response header and any audit event
  always carry the same ID. Until 0.6.0 a malformed header was kept, cut to
  200 characters.
- 63 new tests, six of them over real Express requests. There are 47 new
  breakages in the mutation gate, 108 in all.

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
