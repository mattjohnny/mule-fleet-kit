# Changelog

## 0.6.0 — prepared 2026-11-28, not yet tagged

A minor release adding the fleet audit-event shape (fleet-kit-to-standard
ticket 21, mule-workspace#880, [ADR 0001](docs/adr/0001-audit-event-shape-not-storage.md)).
Day-one standard 34 asks every write to a pay, hours, tip, cash or deposit
figure to record one. No existing export changes, and no app has to adopt it.
Period Report is the first adopter, under its Pass 4 finding SEC-06.

- `createAuditEvent(input)`: a pure constructor for who, when, action, subject,
  before, after and the correlation ID, plus an optional reason and detail. It
  validates every part and returns a deep-frozen copy that shares nothing with
  its input. It reads no clock and has no storage, chain, ordering,
  transaction or backfill.
- `auditValue`, `auditHash`, `auditRef` and `AUDIT_NONE`: the four states one
  side of a change can take. `auditValue(null)` is a missing figure, not an
  absent one. An event with nothing on either side is refused.
- `canonicalAuditJson(event)`: the one serialization for storage, export and
  hashing, with keys sorted and no whitespace.
- `readAuditEvent(raw)`: the same checks on an event read back from storage
  or an export file. It refuses another shape version, a missing or extra
  part, and a non-canonical time.
- `auditCorrelationId(res)`: the request ID `installRequestTelemetry`
  assigned. It refuses when there is none rather than inventing one.
- 35 new tests, one of them over a real Express request, and 25 new breakages
  in the mutation gate (86 in all).

After review and merge, the `v0.6.0` tag must point at the reviewed merge
commit containing version 0.6.0 and its committed `dist/`. The `roster.md`
row and the `standards.md` #15 scope line land in mule-fleet-docs with the tag.

## 0.5.0 — released 2026-11-07

A minor release adding the fleet's first business-calendar module (End of
Period Reporting ticket 02, ADR 0001). No existing export changes; no app has to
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
