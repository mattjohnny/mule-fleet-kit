// The fleet audit event: the shared shape day-one standard 34 asks every write
// to a pay, hours, tip, cash or deposit figure to record (who, when, action,
// subject, before and after or a hash, correlation ID). ADR 0001 in docs/adr
// sets the boundary: the kit owns the shape and its validation; storage,
// ordering, chaining, transactions, retention and export stay in each app.
//
// Expected values come from outside the module: hand-written canonical JSON
// strings and digests computed here with node:crypto, never the module's own
// serializer.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";

import {
  AUDIT_EVENT_SHAPE,
  AUDIT_NONE,
  auditCorrelationId,
  auditHash,
  auditRef,
  auditValue,
  canonicalAuditJson,
  createAuditEvent,
  readAuditEvent,
} from "../dist/index.js";

const AT = new Date("2026-11-28T14:05:09.123Z");

/** A valid salary-override change, the way Period Report will build one. */
function input(overrides = {}) {
  return {
    at: AT,
    actor: { kind: "person", id: "person-42" },
    action: "salary_override.set",
    subject: { kind: "manager_salary", id: "staff-7:gm", location: "burlington" },
    before: auditValue(123_456),
    after: auditValue(130_000),
    correlationId: "3f0c2a7e-9b1d-4f7a-8c55-0d6e2b1a9f00",
    ...overrides,
  };
}

/** The refusal is the answer; any other outcome is the defect. */
function refuses(build, pattern) {
  let thrown;
  try {
    build();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, "expected the constructor to refuse this input");
  assert.ok(thrown instanceof TypeError || thrown instanceof RangeError, `unexpected ${thrown?.name}`);
  if (pattern) assert.match(thrown.message, pattern);
}

const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

describe("createAuditEvent builds the shared shape", () => {
  it("carries who, when, action, subject, before, after and the correlation ID", () => {
    const event = createAuditEvent(input({ reason: "Agreed with the GM", detail: { line: "gm" } }));
    assert.deepEqual(event, {
      shape: "mule.audit-event/1",
      occurredAt: "2026-11-28T14:05:09.123Z",
      actor: { kind: "person", id: "person-42" },
      action: "salary_override.set",
      subject: { kind: "manager_salary", id: "staff-7:gm", location: "burlington" },
      before: { kind: "value", value: 123456 },
      after: { kind: "value", value: 130000 },
      correlationId: "3f0c2a7e-9b1d-4f7a-8c55-0d6e2b1a9f00",
      reason: "Agreed with the GM",
      detail: { line: "gm" },
    });
    assert.equal(AUDIT_EVENT_SHAPE, "mule.audit-event/1");
  });

  it("fills the optional parts with null and an empty detail, never undefined", () => {
    const event = createAuditEvent(input({ subject: { kind: "report", id: "p1" } }));
    assert.equal(event.subject.location, null);
    assert.equal(event.reason, null);
    assert.deepEqual(event.detail, {});
    assert.ok(!JSON.stringify(event).includes("undefined"));
  });

  it("takes the time it is given and never reads the clock", () => {
    const a = createAuditEvent(input({ at: new Date(0) }));
    assert.equal(a.occurredAt, "1970-01-01T00:00:00.000Z");
  });

  it("is deterministic: the same input gives the same event", () => {
    assert.deepEqual(createAuditEvent(input()), createAuditEvent(input()));
  });

  it("keeps a missing figure as null, distinct from no state at all", () => {
    // Standard 28: a missing figure shows as missing, never as 0. A figure that
    // was missing before a write is a value of null; "none" means there was no
    // subject to have a figure (a create) or none after (a removal).
    const event = createAuditEvent(input({ before: auditValue(null), after: auditValue(0) }));
    assert.deepEqual(event.before, { kind: "value", value: null });
    assert.deepEqual(event.after, { kind: "value", value: 0 });
  });

  it("records a create as none-before and a removal as none-after", () => {
    assert.deepEqual(createAuditEvent(input({ before: AUDIT_NONE })).before, { kind: "none" });
    assert.deepEqual(createAuditEvent(input({ after: AUDIT_NONE })).after, { kind: "none" });
  });

  it("accepts a hash or an immutable-row reference in place of a value", () => {
    const event = createAuditEvent(input({ before: auditRef("restatement:41"), after: auditHash({ cents: 1 }) }));
    assert.deepEqual(event.before, { kind: "ref", ref: "restatement:41" });
    assert.equal(event.after.kind, "hash");
    assert.equal(event.after.algorithm, "sha256");
  });

  it("accepts a system actor for scheduled work", () => {
    const event = createAuditEvent(input({ actor: { kind: "system", id: "job:nightly-close" } }));
    assert.deepEqual(event.actor, { kind: "system", id: "job:nightly-close" });
  });
});

describe("the event is a value, not a view of the caller's objects", () => {
  it("is frozen all the way down", () => {
    const event = createAuditEvent(input({ after: auditValue({ lines: [{ cents: 5 }] }), detail: { a: { b: 1 } } }));
    for (const part of [event, event.actor, event.subject, event.before, event.after, event.after.value,
      event.after.value.lines, event.after.value.lines[0], event.detail, event.detail.a]) {
      assert.ok(Object.isFrozen(part), `not frozen: ${JSON.stringify(part)}`);
    }
  });

  it("hands out frozen states", () => {
    for (const state of [AUDIT_NONE, auditValue(1), auditHash(1), auditRef("row:1")]) assert.ok(Object.isFrozen(state));
  });

  it("shares no objects with what was passed in", () => {
    const figure = { lines: [{ cents: 5 }] };
    const detail = { note: { n: 1 } };
    const actor = { kind: "person", id: "person-42" };
    const event = createAuditEvent(input({ actor, after: { kind: "value", value: figure }, detail }));
    assert.ok(!Object.isFrozen(figure), "the caller's figure must not be frozen");
    assert.ok(!Object.isFrozen(detail), "the caller's detail must not be frozen");
    figure.lines[0].cents = 999;
    detail.note.n = 2;
    actor.id = "someone-else";
    assert.equal(event.after.value.lines[0].cents, 5);
    assert.equal(event.detail.note.n, 1);
    assert.equal(event.actor.id, "person-42");
  });
});

describe("createAuditEvent refuses an event that would not say what happened", () => {
  it("refuses a missing or invalid time", () => {
    refuses(() => createAuditEvent(input({ at: new Date("nope") })), /time/);
    refuses(() => createAuditEvent(input({ at: "2026-11-28T14:05:09.123Z" })), /time/);
    refuses(() => createAuditEvent(input({ at: undefined })), /time/);
  });

  it("refuses an unknown actor kind or an empty actor", () => {
    refuses(() => createAuditEvent(input({ actor: { kind: "robot", id: "x" } })), /actor/);
    refuses(() => createAuditEvent(input({ actor: { kind: "person", id: "" } })), /actor/);
    refuses(() => createAuditEvent(input({ actor: { kind: "person", id: "   " } })), /actor/);
    refuses(() => createAuditEvent(input({ actor: "person-42" })), /actor/);
  });

  it("refuses an action that is not a lower-case token", () => {
    for (const action of ["", "Set Override", "set override", "x".repeat(101), "1set", 42]) {
      refuses(() => createAuditEvent(input({ action })), /action/);
    }
    assert.equal(createAuditEvent(input({ action: "input_override.clear" })).action, "input_override.clear");
  });

  it("refuses a subject without a kind or an id, or with a malformed location", () => {
    refuses(() => createAuditEvent(input({ subject: { kind: "", id: "1" } })), /subject/);
    refuses(() => createAuditEvent(input({ subject: { kind: "report", id: "" } })), /subject/);
    refuses(() => createAuditEvent(input({ subject: { kind: "report", id: "1", location: "Burlington " } })), /location/);
    refuses(() => createAuditEvent(input({ subject: null })), /subject/);
  });

  it("refuses text with control characters where a log or export would be forged by them", () => {
    refuses(() => createAuditEvent(input({ actor: { kind: "person", id: "a\nb" } })), /actor/);
    refuses(() => createAuditEvent(input({ subject: { kind: "report", id: "1\u0000" } })), /subject/);
  });

  it("refuses an event whose before and after both say nothing", () => {
    refuses(() => createAuditEvent(input({ before: AUDIT_NONE, after: AUDIT_NONE })), /before or after/);
  });

  it("refuses a state that is not one of the four shapes", () => {
    refuses(() => createAuditEvent(input({ before: 123_456 })), /before/);
    refuses(() => createAuditEvent(input({ after: { kind: "value" } })), /after/);
    refuses(() => createAuditEvent(input({ after: { kind: "hash", algorithm: "md5", digest: "0".repeat(64) } })), /after/);
    refuses(() => createAuditEvent(input({ after: { kind: "hash", algorithm: "sha256", digest: "ABC" } })), /after/);
    refuses(() => createAuditEvent(input({ after: { kind: "ref", ref: "" } })), /after/);
    refuses(() => createAuditEvent(input({ after: { kind: "none", value: 1 } })), /after/);
  });

  it("refuses a value JSON cannot carry faithfully", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, undefined, 10n, () => 1, new Date(0), Symbol("x")]) {
      refuses(() => createAuditEvent(input({ after: { kind: "value", value: bad } })), /after/);
    }
    refuses(() => createAuditEvent(input({ after: { kind: "value", value: { when: new Date(0) } } })), /after/);
    refuses(() => createAuditEvent(input({ after: { kind: "value", value: [1, undefined] } })), /after/);
    refuses(() => auditValue({ when: new Date(0) }), /value/);
    const cycle = { a: 1 };
    cycle.self = cycle;
    refuses(() => createAuditEvent(input({ after: { kind: "value", value: cycle } })), /after/);
  });

  it("refuses a missing, empty or malformed correlation ID", () => {
    for (const correlationId of [undefined, null, "", "has space", "x".repeat(201), "tab\there", "é-accent"]) {
      refuses(() => createAuditEvent(input({ correlationId })), /correlation/);
    }
  });

  it("refuses a reason that is not text, or too long", () => {
    refuses(() => createAuditEvent(input({ reason: 5 })), /reason/);
    refuses(() => createAuditEvent(input({ reason: "x".repeat(2001) })), /reason/);
    assert.equal(createAuditEvent(input({ reason: "Line one\nline two" })).reason, "Line one\nline two");
  });

  it("refuses detail that would make the audit row the place a secret is kept", () => {
    for (const key of ["token", "session_token", "password", "apiKey", "api_key", "cookie", "authorization", "raw_json"]) {
      refuses(() => createAuditEvent(input({ detail: { [key]: "x" } })), /detail/);
      refuses(() => createAuditEvent(input({ detail: { nested: [{ [key]: "x" }] } })), /detail/);
    }
    refuses(() => createAuditEvent(input({ detail: [1, 2] })), /detail/);
    refuses(() => createAuditEvent(input({ detail: "text" })), /detail/);
  });

  it("refuses a field it does not know, so a typo cannot drop a figure", () => {
    refuses(() => createAuditEvent({ ...input(), befor: auditValue(1) }), /befor/);
  });

  it("refuses an event larger than 64 KiB", () => {
    refuses(() => createAuditEvent(input({ detail: { blob: "x".repeat(65 * 1024) } })), /64 KiB/);
    createAuditEvent(input({ detail: { blob: "x".repeat(60 * 1024) } }));
  });
});

describe("auditHash digests a value the same way everywhere", () => {
  it("is SHA-256 over canonical JSON: sorted keys, no whitespace", () => {
    const digest = sha256('{"a":[1,"two",null,true],"b":{"c":2,"d":1}}');
    assert.deepEqual(auditHash({ b: { d: 1, c: 2 }, a: [1, "two", null, true] }), {
      kind: "hash",
      algorithm: "sha256",
      digest,
    });
  });

  it("does not depend on the order keys were written in", () => {
    assert.deepEqual(auditHash({ x: 1, y: 2 }), auditHash({ y: 2, x: 1 }));
    assert.notDeepEqual(auditHash({ x: 1, y: 2 }), auditHash({ x: 2, y: 1 }));
  });

  it("refuses what auditValue refuses", () => {
    refuses(() => auditHash(Number.NaN));
    refuses(() => auditHash({ a: undefined }));
  });
});

describe("canonicalAuditJson is the one serialization for storage and export", () => {
  it("writes keys in sorted order with no whitespace", () => {
    const event = createAuditEvent(input({ before: AUDIT_NONE, after: auditValue({ z: 1, a: 2 }) }));
    assert.equal(
      canonicalAuditJson(event),
      '{"action":"salary_override.set","actor":{"id":"person-42","kind":"person"},' +
        '"after":{"kind":"value","value":{"a":2,"z":1}},"before":{"kind":"none"},' +
        '"correlationId":"3f0c2a7e-9b1d-4f7a-8c55-0d6e2b1a9f00","detail":{},' +
        '"occurredAt":"2026-11-28T14:05:09.123Z","reason":null,"shape":"mule.audit-event/1",' +
        '"subject":{"id":"staff-7:gm","kind":"manager_salary","location":"burlington"}}',
    );
  });
});

describe("readAuditEvent checks a stored or exported event on the way back in", () => {
  it("round-trips an event through JSON unchanged", () => {
    const event = createAuditEvent(input({ reason: "r", detail: { k: [1, { j: null }] }, before: auditRef("row:1") }));
    const back = readAuditEvent(JSON.parse(canonicalAuditJson(event)));
    assert.deepEqual(back, event);
    assert.ok(Object.isFrozen(back));
  });

  it("refuses a different shape version", () => {
    const raw = JSON.parse(canonicalAuditJson(createAuditEvent(input())));
    refuses(() => readAuditEvent({ ...raw, shape: "mule.audit-event/2" }), /shape/);
    const { shape: _shape, ...noShape } = raw;
    refuses(() => readAuditEvent(noShape), /shape/);
  });

  it("refuses a time that is not the canonical ISO form the constructor writes", () => {
    const raw = JSON.parse(canonicalAuditJson(createAuditEvent(input())));
    for (const occurredAt of ["2026-11-28", "2026-11-28T14:05:09Z", "2026-02-30T00:00:00.000Z", 1795000000000]) {
      refuses(() => readAuditEvent({ ...raw, occurredAt }), /time/);
    }
  });

  it("refuses a stored row missing a part or carrying an extra one", () => {
    const raw = JSON.parse(canonicalAuditJson(createAuditEvent(input())));
    const { correlationId: _c, ...noCorrelation } = raw;
    refuses(() => readAuditEvent(noCorrelation), /correlation/);
    refuses(() => readAuditEvent({ ...raw, extra: 1 }), /extra/);
    refuses(() => readAuditEvent({ ...raw, subject: { ...raw.subject, colour: "red" } }), /colour/);
    refuses(() => readAuditEvent(null));
    refuses(() => readAuditEvent("{}"));
  });
});

describe("auditCorrelationId takes the correlation ID from the kit's request ID", () => {
  it("returns the request ID installRequestTelemetry put on the response", () => {
    assert.equal(auditCorrelationId({ locals: { requestId: "req-1" } }), "req-1");
  });

  it("refuses when there is no request ID, rather than inventing one", () => {
    refuses(() => auditCorrelationId({ locals: {} }), /request ID/);
    refuses(() => auditCorrelationId({}), /request ID/);
  });
});

// Real Express over a real socket: the correlation ID an app records is the
// same request ID the response carries and the http_request log line names.
describe("auditCorrelationId over a real request", () => {
  it("joins the recorded event to the response header and the request's log line", async () => {
    const { default: express } = await import("express");
    const { once } = await import("node:events");
    const { installRequestTelemetry } = await import("../dist/index.js");
    const app = express();
    installRequestTelemetry(app);
    let recorded;
    app.post("/change", (_req, res) => {
      recorded = createAuditEvent(input({ correlationId: auditCorrelationId(res) }));
      res.json({ ok: true });
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const lines = [];
    const realLog = console.log;
    console.log = (line) => lines.push(String(line));
    let header;
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/change`, {
        method: "POST",
        headers: { connection: "close" },
      });
      header = response.headers.get("x-request-id");
      await response.text();
      await new Promise((resolve) => setTimeout(resolve, 80));
    } finally {
      console.log = realLog;
      server.close();
    }
    assert.ok(header, "the response must carry X-Request-ID");
    assert.equal(recorded.correlationId, header);
    const logged = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
      .find((line) => line.event === "http_request" && line.path === "/change");
    assert.equal(logged?.request_id, header);
  });
});
