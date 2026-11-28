# ADR 0001: the audit event is a shape in the kit; storage stays in each app

- **Status:** proposed with fleet-kit 0.6.0 (mule-workspace#880, fleet-kit-to-standard ticket 21)
- **Date:** 2026-11-28
- **Decided by:** Matt. Day-one standard 34 and the standing decision "one shared shape in
  fleet-kit; backfill nothing" (2026-11-08, standards review decision 7); first adopter changed
  from Daily Close to Period Report (2026-11-28, "Let's build the fleet kit piece and then wire
  in period as the first one").

## Context

Standard 34 says every write to a pay, hours, tip, cash or deposit figure records an audit
event: who, when, action, subject, before and after (or a hash), and a correlation ID. The event
is kept as long as the figure and exportable on request, in fleet-kit's shared shape. Four apps
are bound by it: Period Report (Pass 4 finding SEC-06), Daily Close before launch, Labour Live and
the Quarterly (jobs 49 and 50).

They store very differently. Daily Close already has one cross-domain chain with a `sequence`,
reject triggers and a schema guard. Period Report keeps append-only history per feature.
Labour Live and the Quarterly have no event store yet. The apps run Postgres with their own
migration runners and transaction helpers, and each decides retention and who may read its
salary figures.

## Decision

The kit owns the **shape** and nothing else:

- the `AuditEvent` type, versioned as `mule.audit-event/1`;
- `createAuditEvent`, a pure constructor. It reads no clock, mints no ID and does no I/O. It
  validates every part and returns a deep-frozen copy;
- the four states a side of a change can take: `auditValue` (`null` is a missing figure, never
  0), `auditHash` (SHA-256 of canonical JSON), `auditRef` (an immutable row the app keeps), and
  `AUDIT_NONE` (before a create or after a removal);
- `canonicalAuditJson`, the one serialization for storage, export and hashing;
- `readAuditEvent`, the same checks on an event read back from storage or an export file;
- `auditCorrelationId(res)`, which takes the correlation ID from the kit's own `requestId`.

Each **app** owns everything that depends on its database or its rules:

- the table, its IDs, ordering, any hash chain, reject triggers and schema guard;
- calling the constructor **inside the same transaction** as the write it describes;
- retention (at least as long as the figure), export, and who may read an export;
- the ratchet that fails CI when a new money write has no event;
- the action names and subject kinds it uses, and what goes in `detail`.

No backfill, in the kit or in any app.

## Rules the shape enforces, and why

- **Something is recorded.** At least one side is not `none`. A money event that says neither
  what the figure was nor what it became is not an audit record.
- **A missing figure is `value: null`.** That keeps standard 28's distinction: missing is not 0,
  and missing is not "no subject".
- **The correlation ID is required.** It is 1–200 visible ASCII characters. A request writes the
  kit's request ID, the same one on its `http_request` log line. Scheduled work passes its own
  run ID. The request ID can come from a caller's `X-Request-ID` header, so it may not carry
  whitespace or control characters into an export.
- **Values are JSON a reader gets back unchanged.** No `NaN`, `Infinity`, `undefined`, `Date`,
  `bigint` or class instance. Apps record money the way they store it (integer cents in Period
  Report). The kit imposes no money rule.
- **Detail never holds a secret.** It uses Daily Close's leak guard, plus camel-case keys.
- **An event fits in 64 KiB** and nests at most 32 levels deep.
- **Unknown fields are refused.** A typo such as `befor` must fail, not drop the figure it
  carried.

A refusal throws. An app lets it fail the write, so a money change that cannot say what it
changed never lands silently.

## Consequences

- An app adopts the brick by building its row from `createAuditEvent` and storing
  `canonicalAuditJson` (or the event's columns). Its storage design does not change.
- Daily Close can keep its chain, `sequence`, triggers and schema guard. Its row gains the
  constructor's validation, and its system-actor writes need a run ID in place of `null`.
- A later change to the shape gets a new `shape` version. `readAuditEvent` refuses the other
  version, so an app reading both does so on purpose.
- The kit gains no storage or database dependency.

## Not decided here

Export formats and routes, retention periods beyond "as long as the figure", which roles may
export, and each app's action vocabulary all belong to the adopting app's own decision record.
