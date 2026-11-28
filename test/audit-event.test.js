// The fleet audit event: the shared shape day-one standard 34 asks every write
// to a pay, hours, tip, cash or deposit figure to record (who, when, action,
// subject, before and after, correlation ID). fleet-docs ADR 0002 sets the
// boundary: the kit owns the shape and its validation; storage, ordering,
// chaining, transactions, retention and export stay in each app.
//
// Matt's decisions on mule-workspace#880 (2026-11-28) are tested by name:
// "Keep valid" (request IDs), traceability (no row references in place of a
// figure), "always real figures" (no hash for a figure), "whole cents" (safe
// integers or exact decimal strings).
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
  auditValue,
  canonicalAuditJson,
  createAuditEvent,
  readAuditEvent,
} from "../dist/index.js";
import * as kit from "../dist/index.js";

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
  assert.ok(thrown, "expected a refusal");
  assert.ok(thrown instanceof TypeError || thrown instanceof RangeError, `unexpected ${thrown?.name}: ${thrown?.message}`);
  if (pattern) assert.match(thrown.message, pattern);
}

/** No refusal is the answer; a refusal is reported as an assertion failure. */
function accepts(build) {
  try {
    return build();
  } catch (error) {
    assert.fail(`refused a valid input: ${error?.name}: ${error?.message}`);
  }
}

const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const stored = (event) => JSON.parse(canonicalAuditJson(event));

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
    assert.ok(!canonicalAuditJson(event).includes("undefined"));
  });

  it("takes the time it is given and never reads the clock", () => {
    assert.equal(createAuditEvent(input({ at: new Date(0) })).occurredAt, "1970-01-01T00:00:00.000Z");
  });

  it("is deterministic: the same input gives the same event", () => {
    assert.deepEqual(createAuditEvent(input()), createAuditEvent(input()));
  });

  it("accepts a system actor for scheduled work", () => {
    const event = createAuditEvent(input({ actor: { kind: "system", id: "job:nightly-close" } }));
    assert.deepEqual(event.actor, { kind: "system", id: "job:nightly-close" });
  });
});

describe("before and after are always real figures (Matt: traceability, always real figures)", () => {
  it("keeps a missing figure as null, distinct from no state at all", () => {
    const event = createAuditEvent(input({ before: auditValue(null), after: auditValue(0) }));
    assert.deepEqual(event.before, { kind: "value", value: null });
    assert.deepEqual(event.after, { kind: "value", value: 0 });
  });

  it("records a create as none-before and a removal as none-after", () => {
    assert.deepEqual(createAuditEvent(input({ before: AUDIT_NONE })).before, { kind: "none" });
    assert.deepEqual(createAuditEvent(input({ after: AUDIT_NONE })).after, { kind: "none" });
  });

  it("refuses an event whose before and after both say nothing", () => {
    refuses(() => createAuditEvent(input({ before: AUDIT_NONE, after: AUDIT_NONE })), /before or after/);
  });

  it("has no row-reference state: a pointer never stands in for a figure", () => {
    assert.equal(kit.auditRef, undefined);
    refuses(() => createAuditEvent(input({ before: { kind: "ref", ref: "restatement:41" } })), /before/);
  });

  it("refuses a hash in place of a figure", () => {
    const digest = sha256("130000");
    refuses(() => createAuditEvent(input({ after: { kind: "hash", algorithm: "sha256", digest } })), /after/);
    refuses(() => createAuditEvent(input({ after: auditHash(130_000) })), /after/);
  });

  it("refuses a state that is not value or none", () => {
    refuses(() => createAuditEvent(input({ before: 123_456 })), /before/);
    refuses(() => createAuditEvent(input({ after: { kind: "value" } })), /after/);
    refuses(() => createAuditEvent(input({ after: { kind: "none", value: 1 } })), /after/);
  });
});

describe("figures are whole cents (Matt: whole cents)", () => {
  it("accepts a safe integer, an exact decimal string and null", () => {
    for (const figure of [0, -1, 130_000, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, "9007199254740993", "-12345678901234567890", "0", null]) {
      assert.deepEqual(accepts(() => createAuditEvent(input({ after: auditValue(figure) }))).after.value, figure);
    }
  });

  it("refuses a fraction, an unsafe integer and negative zero", () => {
    for (const figure of [0.5, 1305.25, Number.MAX_SAFE_INTEGER + 1, -(2 ** 60), -0, Number.NaN, Number.POSITIVE_INFINITY]) {
      refuses(() => auditValue(figure), /figure/);
      refuses(() => createAuditEvent(input({ after: { kind: "value", value: figure } })), /after/);
    }
  });

  it("refuses a decimal string that is not an exact whole number", () => {
    for (const figure of ["1.5", "", "-", "-0", "007", "1e9", " 12", "12 ", "+12", "١٢"]) {
      refuses(() => createAuditEvent(input({ after: { kind: "value", value: figure } })), /after/);
    }
  });

  it("accepts named figures, each whole cents, a decimal string or null", () => {
    const value = { cents: 1250, count: null, hundredths: 4025, big: "90071992547409930" };
    assert.deepEqual(accepts(() => createAuditEvent(input({ before: auditValue(value) }))).before.value, value);
  });

  it("refuses named figures holding anything but figures", () => {
    for (const value of [{ cents: 0.5 }, { cents: "1.5" }, { nested: { cents: 1 } }, { list: [1] }, { flag: true },
      { label: "x" }, {}, { "Bad Name": 1 }, [1, 2], true, "label", { cents: -0 }]) {
      refuses(() => createAuditEvent(input({ before: { kind: "value", value } })), /before/);
    }
  });
});

describe("the event is a value, not a view of the caller's objects", () => {
  it("is frozen all the way down", () => {
    const event = createAuditEvent(input({ after: auditValue({ cents: 5 }), detail: { a: { b: [1] } } }));
    for (const part of [event, event.actor, event.subject, event.before, event.after, event.after.value,
      event.detail, event.detail.a, event.detail.a.b]) {
      assert.ok(Object.isFrozen(part), `not frozen: ${JSON.stringify(part)}`);
    }
  });

  it("hands out frozen states", () => {
    for (const state of [AUDIT_NONE, auditValue(1), auditValue({ cents: 1 })]) assert.ok(Object.isFrozen(state));
  });

  it("shares no objects with what was passed in", () => {
    const figure = { cents: 5 };
    const detail = { note: { n: 1 } };
    const actor = { kind: "person", id: "person-42" };
    const event = createAuditEvent(input({ actor, after: { kind: "value", value: figure }, detail }));
    assert.ok(!Object.isFrozen(figure), "the caller's figure must not be frozen");
    assert.ok(!Object.isFrozen(detail), "the caller's detail must not be frozen");
    figure.cents = 999;
    detail.note.n = 2;
    actor.id = "someone-else";
    assert.equal(event.after.value.cents, 5);
    assert.equal(event.detail.note.n, 1);
    assert.equal(event.actor.id, "person-42");
  });

  it("refuses accessor properties, so what is checked is what is stored", () => {
    // A getter could answer one thing to the check and another to the copy.
    let reads = 0;
    const actor = { kind: "person" };
    Object.defineProperty(actor, "id", { enumerable: true, get: () => (reads++ === 0 ? "person-42" : "a\nb") });
    refuses(() => createAuditEvent(input({ actor })), /actor/);
    assert.equal(reads, 0, "the getter must never run");
    const withGetter = {};
    Object.defineProperty(withGetter, "n", { enumerable: true, get: () => 1 });
    refuses(() => createAuditEvent(input({ detail: withGetter })), /detail/);
  });

  it("refuses an object with its own prototype rather than reading through it", () => {
    const detail = Object.create({ inherited: "x" });
    detail.own = 1;
    refuses(() => createAuditEvent(input({ detail })), /detail/);
  });

  it("never takes a part from a polluted Object.prototype", () => {
    const keys = ["id", "location", "inherited", "kind", "value"];
    try {
      Object.prototype.id = "polluted-person";
      Object.prototype.location = "polluted";
      Object.prototype.inherited = "x";
      refuses(() => createAuditEvent(input({ actor: { kind: "person" } })), /actor/);
      const event = createAuditEvent(input({ subject: { kind: "report", id: "1" }, detail: { own: 1 } }));
      assert.equal(event.subject.location, null);
      assert.deepEqual(Object.keys(event.detail), ["own"]);
      Object.prototype.kind = "value";
      Object.prototype.value = 1;
      refuses(() => createAuditEvent(input({ before: {} })), /before/);
    } finally {
      for (const key of keys) delete Object.prototype[key];
    }
  });
});

describe("__proto__ cannot make the stored record differ from the event", () => {
  const parsed = (text) => JSON.parse(text);

  it("refuses a __proto__ key in detail, nested or not", () => {
    refuses(() => createAuditEvent(input({ detail: parsed('{"__proto__":{"x":1}}') })), /__proto__/);
    refuses(() => createAuditEvent(input({ detail: parsed('{"a":[{"__proto__":{"x":1}}]}') })), /__proto__/);
  });

  it("refuses a __proto__ key among named figures", () => {
    refuses(() => createAuditEvent(input({ after: { kind: "value", value: parsed('{"__proto__":{"cents":1}}') } })), /__proto__/);
  });

  it("refuses a __proto__ key in a stored event", () => {
    const raw = stored(createAuditEvent(input()));
    refuses(() => readAuditEvent({ ...raw, detail: parsed('{"__proto__":{"x":1}}') }), /__proto__/);
    refuses(() => readAuditEvent(parsed(`{"__proto__":{"x":1},${canonicalAuditJson(createAuditEvent(input())).slice(1)}`)), /__proto__/);
  });

  it("refuses to hash a __proto__ key, so two payloads cannot share a digest", () => {
    refuses(() => auditHash(parsed('{"__proto__":{"a":1}}')), /__proto__/);
    assert.notEqual(auditHash({ a: 1 }).digest, auditHash({}).digest);
  });
});

describe("createAuditEvent refuses an event that would not say what happened", () => {
  it("refuses a missing or invalid time", () => {
    refuses(() => createAuditEvent(input({ at: new Date("nope") })), /time/);
    refuses(() => createAuditEvent(input({ at: "2026-11-28T14:05:09.123Z" })), /time/);
    refuses(() => createAuditEvent(input({ at: undefined })), /time/);
  });

  it("uses the Date's own time, not a method the caller replaced", () => {
    const at = new Date("2026-11-28T14:05:09.123Z");
    at.toISOString = () => "1999-01-01T00:00:00.000Z";
    at.getTime = () => 0;
    assert.equal(createAuditEvent(input({ at })).occurredAt, "2026-11-28T14:05:09.123Z");
    refuses(() => createAuditEvent(input({ at: Object.create(Date.prototype) })), /time/);
  });

  it("keeps the year to four digits so stored times sort as text", () => {
    refuses(() => createAuditEvent(input({ at: new Date("+010000-01-01T00:00:00.000Z") })), /time/);
    refuses(() => createAuditEvent(input({ at: new Date("1969-12-31T23:59:59.999Z") })), /time/);
    assert.equal(createAuditEvent(input({ at: new Date("9999-12-31T23:59:59.999Z") })).occurredAt, "9999-12-31T23:59:59.999Z");
  });

  it("refuses an unknown actor kind or an empty actor", () => {
    refuses(() => createAuditEvent(input({ actor: { kind: "robot", id: "x" } })), /actor/);
    refuses(() => createAuditEvent(input({ actor: { kind: "person", id: "" } })), /actor/);
    refuses(() => createAuditEvent(input({ actor: "person-42" })), /actor/);
  });

  it("caps actor and subject IDs at exactly 200 characters", () => {
    accepts(() => createAuditEvent(input({ actor: { kind: "person", id: "a".repeat(200) } })));
    accepts(() => createAuditEvent(input({ subject: { kind: "report", id: "s".repeat(200) } })));
    refuses(() => createAuditEvent(input({ actor: { kind: "person", id: "a".repeat(201) } })), /actor/);
    refuses(() => createAuditEvent(input({ subject: { kind: "report", id: "s".repeat(201) } })), /subject/);
  });

  it("refuses IDs that would look the same as another, or forge a line", () => {
    const bad = ["a\nb", "a\u0000", "a\u007f", "a\u0085b", "a​b", "a‍b", "﻿a", "a b", "a b",
      "a‮b", "a⁦b", " person-42", "person-42 ", "\tperson", "   "];
    for (const id of bad) {
      refuses(() => createAuditEvent(input({ actor: { kind: "person", id } })), /actor/);
      refuses(() => createAuditEvent(input({ subject: { kind: "report", id } })), /subject/);
    }
    accepts(() => createAuditEvent(input({ actor: { kind: "person", id: "Ana Pérez" } })));
  });

  it("refuses an action or subject kind that is not a lower-case token", () => {
    for (const action of ["", "Salary_override.set", "salary_override.Set", "set override", "x".repeat(101), "1set", 42]) {
      refuses(() => createAuditEvent(input({ action })), /action/);
    }
    for (const kind of ["", "Manager_salary", "manager salary", "x".repeat(101)]) {
      refuses(() => createAuditEvent(input({ subject: { kind, id: "1" } })), /subject/);
    }
    assert.equal(createAuditEvent(input({ action: "input_override.clear" })).action, "input_override.clear");
    assert.equal(createAuditEvent(input({ action: "a".repeat(100) })).action, "a".repeat(100));
  });

  it("takes location keys in Portal's form", () => {
    for (const location of ["Burlington", "burlington ", "-burlington", "burl_ington", "burl.ington", "", "b".repeat(101)]) {
      refuses(() => createAuditEvent(input({ subject: { kind: "report", id: "1", location } })), /location/);
    }
    for (const location of ["burlington", "the-mule-hamilton", "4th-street", "b".repeat(100)]) {
      assert.equal(createAuditEvent(input({ subject: { kind: "report", id: "1", location } })).subject.location, location);
    }
  });

  it("refuses a missing, empty or malformed correlation ID", () => {
    for (const correlationId of [undefined, null, "", "has space", "x".repeat(201), "tab\there", "é-accent"]) {
      refuses(() => createAuditEvent(input({ correlationId })), /correlation/);
    }
    accepts(() => createAuditEvent(input({ correlationId: "x".repeat(200) })));
  });

  it("refuses a field it does not know, so a typo cannot drop a figure", () => {
    refuses(() => createAuditEvent({ ...input(), befor: auditValue(1) }), /befor/);
  });

  it("refuses an event larger than 64 KiB", () => {
    refuses(() => createAuditEvent(input({ detail: { blob: "x".repeat(65 * 1024) } })), /64 KiB/);
    refuses(() => createAuditEvent(input({ detail: { list: Array.from({ length: 40_000 }, () => 1) } })), /64 KiB/);
    accepts(() => createAuditEvent(input({ detail: { blob: "x".repeat(60 * 1024) } })));
  });
});

describe("the reason is text a person wrote", () => {
  it("keeps line breaks and tabs, including Windows line ends", () => {
    for (const reason of ["Line one\nline two", "Line one\r\nline two", "a\tb"]) {
      assert.equal(accepts(() => createAuditEvent(input({ reason }))).reason, reason);
    }
  });

  it("refuses other control characters, with its own message", () => {
    for (const reason of ["a\u0000", "a\u0008", "a\u000b", "a\u000c", "a\u000e", "a\u001f", "a\u007f", "a\u0085", "a\u009f"]) {
      refuses(() => createAuditEvent(input({ reason })), /reason.*control/);
    }
  });

  it("refuses bidi controls that would make the reason read differently", () => {
    for (const reason of ["pay ‮0001", "a‪b", "a‫b", "a‬b", "a‭b", "a⁦b", "a⁧b", "a⁨b", "a⁩b"]) {
      refuses(() => createAuditEvent(input({ reason })), /reason.*direction/);
    }
  });

  it("refuses a reason that is not text, or longer than 2000 characters", () => {
    refuses(() => createAuditEvent(input({ reason: 5 })), /reason/);
    refuses(() => createAuditEvent(input({ reason: "x".repeat(2001) })), /reason/);
    assert.equal(createAuditEvent(input({ reason: "x".repeat(2000) })).reason.length, 2000);
  });
});

describe("detail is context, with a backstop against secrets", () => {
  it("refuses detail keys named like a secret, nested too", () => {
    const keys = ["token", "accessToken", "session_token", "password", "apiKey", "api_key", "APIKey", "cookie",
      "authorization", "session", "sessionId", "session_id", "jwt", "bearer", "authHeader", "auth_header",
      "raw_json", "rawJson", "secret", "credential", "normalized_json", "object_key"];
    for (const key of keys) {
      refuses(() => createAuditEvent(input({ detail: { [key]: "x" } })), /detail/);
      refuses(() => createAuditEvent(input({ detail: { nested: [{ [key]: "x" }] } })), /detail/);
    }
  });

  it("does not refuse harmless keys that merely contain a secret word", () => {
    for (const key of ["tipTokens", "tip_tokens", "sessions", "overrideRowId", "versionId", "passwordless_note"]) {
      accepts(() => createAuditEvent(input({ detail: { [key]: 1 } })));
    }
  });

  it("refuses detail that is not a JSON object", () => {
    refuses(() => createAuditEvent(input({ detail: [1, 2] })), /detail/);
    refuses(() => createAuditEvent(input({ detail: "text" })), /detail/);
    for (const bad of [Number.NaN, undefined, 10n, () => 1, new Date(0), Symbol("x"), -0]) {
      refuses(() => createAuditEvent(input({ detail: { bad } })), /detail/);
    }
    const cycle = { a: 1 };
    cycle.self = cycle;
    refuses(() => createAuditEvent(input({ detail: cycle })), /detail/);
  });

  it("carries a row pointer as context next to the real figures", () => {
    const event = createAuditEvent(input({ detail: { overrideRowId: 41, replaces: null } }));
    assert.deepEqual(event.detail, { overrideRowId: 41, replaces: null });
    assert.equal(event.after.value, 130000);
  });
});

describe("auditHash digests a large non-money payload for detail", () => {
  it("is SHA-256 over canonical JSON: sorted keys, no whitespace", () => {
    const digest = sha256('{"a":[1,"two",null,true],"b":{"c":2,"d":1.5}}');
    assert.deepEqual(auditHash({ b: { d: 1.5, c: 2 }, a: [1, "two", null, true] }), { algorithm: "sha256", digest });
  });

  it("does not depend on the order keys were written in", () => {
    assert.deepEqual(auditHash({ x: 1, y: 2 }), auditHash({ y: 2, x: 1 }));
    assert.notDeepEqual(auditHash({ x: 1, y: 2 }), auditHash({ x: 2, y: 1 }));
  });

  it("keeps the same digest through construction, export and readback", () => {
    const expected = sha256('{"lines":[{"cents":5,"line":"gm"}],"source":"7shifts"}');
    const event = createAuditEvent(input({ detail: { payload: auditHash({ source: "7shifts", lines: [{ line: "gm", cents: 5 }] }) } }));
    assert.equal(event.detail.payload.digest, expected);
    assert.equal(readAuditEvent(stored(event)).detail.payload.digest, expected);
  });

  it("refuses what detail refuses", () => {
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
    const event = createAuditEvent(input({ reason: "r", detail: { k: [1, { j: null }] }, before: auditValue({ cents: 1, count: null }) }));
    const back = readAuditEvent(stored(event));
    assert.deepEqual(back, event);
    assert.ok(Object.isFrozen(back));
  });

  it("refuses a different shape version", () => {
    const raw = stored(createAuditEvent(input()));
    refuses(() => readAuditEvent({ ...raw, shape: "mule.audit-event/2" }), /shape/);
  });

  it("refuses a time that is not the canonical ISO form the constructor writes", () => {
    const raw = stored(createAuditEvent(input()));
    for (const occurredAt of ["2026-11-28", "2026-11-28T14:05:09Z", "2026-02-30T00:00:00.000Z", "+010000-01-01T00:00:00.000Z", 1795000000000]) {
      refuses(() => readAuditEvent({ ...raw, occurredAt }), /time/);
    }
  });

  it("refuses a stored event missing any part, rather than filling it in", () => {
    const raw = stored(createAuditEvent(input({ reason: "r", detail: { a: 1 } })));
    for (const key of Object.keys(raw)) {
      const { [key]: _gone, ...rest } = raw;
      refuses(() => readAuditEvent(rest), new RegExp(key));
    }
    for (const key of ["kind", "id", "location"]) {
      const { [key]: _gone, ...subject } = raw.subject;
      refuses(() => readAuditEvent({ ...raw, subject }), new RegExp(key));
    }
  });

  it("refuses a stored event carrying an extra part", () => {
    const raw = stored(createAuditEvent(input()));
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
async function changeOverRealRequest(sentRequestId) {
  const { default: express } = await import("express");
  const { once } = await import("node:events");
  const http = await import("node:http");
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
  const realError = console.error;
  console.log = (line) => lines.push(String(line));
  console.error = (line) => lines.push(String(line));
  let header;
  try {
    header = await new Promise((resolve, reject) => {
      const request = http.request(
        { host: "127.0.0.1", port: server.address().port, path: "/change", method: "POST", agent: false },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.headers["x-request-id"]));
        },
      );
      request.on("error", reject);
      if (sentRequestId !== undefined) request.setHeader("x-request-id", sentRequestId);
      request.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
  } finally {
    console.log = realLog;
    console.error = realError;
    server.close();
  }
  const logged = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
    .filter((line) => line.event === "http_request" && line.path === "/change");
  return { header, recorded, logged };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("request IDs over a real request (Matt: keep valid)", () => {
  it("joins the recorded event to the response header and the request's one log line", async () => {
    const { header, recorded, logged } = await changeOverRealRequest(undefined);
    assert.match(header ?? "", UUID);
    assert.equal(recorded.correlationId, header);
    assert.equal(logged.length, 1, "exactly one http_request line, on stdout or stderr");
    assert.equal(logged[0].request_id, header);
  });

  it("keeps a well-formed inbound X-Request-ID", async () => {
    const { header, recorded, logged } = await changeOverRealRequest("upstream-7f3a:batch_17");
    assert.equal(header, "upstream-7f3a:batch_17");
    assert.equal(recorded.correlationId, header);
    assert.equal(logged[0]?.request_id, header);
  });

  for (const sent of ["a b", "café", "batch 17", "x".repeat(201)]) {
    it(`mints its own ID instead of keeping ${JSON.stringify(sent.slice(0, 12))}`, async () => {
      const { header, recorded, logged } = await changeOverRealRequest(sent);
      assert.match(header ?? "", UUID);
      assert.equal(recorded.correlationId, header);
      assert.equal(logged[0]?.request_id, header);
    });
  }
});
