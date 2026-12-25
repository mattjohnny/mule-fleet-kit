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
import { performance } from "node:perf_hooks";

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
/** Event copies are null-prototype objects; compare their content. */
const json = (value) => JSON.parse(JSON.stringify(value));

describe("createAuditEvent builds the shared shape", () => {
  it("carries who, when, action, subject, before, after and the correlation ID", () => {
    const event = createAuditEvent(input({ reason: "Agreed with the GM", detail: { line: "gm" } }));
    assert.deepEqual(json(event), {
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
    assert.deepEqual(json(event.detail), {});
    assert.ok(!canonicalAuditJson(event).includes("undefined"));
  });

  it("reads an explicit undefined optional field as absent, in the constructor only", () => {
    const event = accepts(() => createAuditEvent(input({ reason: undefined, detail: undefined,
      subject: { kind: "report", id: "p1", location: undefined } })));
    assert.equal(event.reason, null);
    assert.equal(event.subject.location, null);
    assert.deepEqual(json(event.detail), {});
    const raw = stored(createAuditEvent(input()));
    refuses(() => readAuditEvent({ ...raw, reason: undefined }), /reason/);
    refuses(() => readAuditEvent({ ...raw, subject: { ...raw.subject, location: undefined } }), /location|subject/);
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
    for (const figure of [0, -1, 130_000, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, "9007199254740992", "-9007199254740992",
      "-12345678901234567890", "1" + "0".repeat(1000), null]) {
      assert.deepEqual(accepts(() => createAuditEvent(input({ after: auditValue(figure) }))).after.value, figure);
    }
  });

  it("refuses a fraction, an unsafe integer and negative zero", () => {
    for (const figure of [0.5, 1305.25, Number.MAX_SAFE_INTEGER + 1, -(2 ** 60), -0, Number.NaN, Number.POSITIVE_INFINITY]) {
      refuses(() => auditValue(figure), /value/);
      refuses(() => createAuditEvent(input({ after: { kind: "value", value: figure } })), /after/);
    }
  });

  it("refuses a decimal string that is not an exact whole number", () => {
    for (const figure of ["1.5", "", "-", "-0", "007", "1e9", " 12", "12 ", "+12", "١٢", "0", "5", "-5",
      "9007199254740991", "-9007199254740991", "09007199254740993", "-09007199254740993"]) {
      refuses(() => createAuditEvent(input({ after: { kind: "value", value: figure } })), /after/);
    }
  });

  it("accepts named figures, each whole cents, a decimal string or null", () => {
    const value = { cents: 1250, count: null, hundredths: 4025, big: "90071992547409930" };
    refuses(() => createAuditEvent(input({ before: { kind: "value", value: { cents: "1250" } } })), /before/);
    assert.deepEqual(json(accepts(() => createAuditEvent(input({ before: auditValue(value) }))).before.value), value);
  });

  it("refuses named figures holding anything but figures", () => {
    for (const value of [{ cents: 0.5 }, { cents: "1.5" }, { nested: { cents: 1 } }, { list: [1] }, { flag: true },
      { label: "x" }, {}, { "Bad Name": 1 }, { Cents: 1 }, { _cents: 1 }, [1, 2], true, "label", { cents: -0 }]) {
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
    const bad = ["a\nb", "a\u0000", "a\u007f", "a\u0085b", "a\u200bb", "a\u200db", "\ufeffa", "a\u2028b", "a\u2029b",
      "a\u202eb", "a\u2066b", " person-42", "person-42 ", "\tperson", "   "];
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
    for (const reason of ["a\u0000", "a\u0008", "a\u000b", "a\u000c", "a\u000e", "a\u001f", "a\u007f", "a\u0085", "a\u009f",
      "a\rb", "a\r", "\r\n\rb"]) {
      refuses(() => createAuditEvent(input({ reason })), /reason.*control/);
    }
  });

  it("refuses bidi controls that would make the reason read differently", () => {
    for (const reason of ["pay \u202e0001", "a\u061cb", "a\u200eb", "a\u200fb", "a\u202ab", "a\u202bb", "a\u202cb", "a\u202db", "a\u2066b", "a\u2067b", "a\u2068b", "a\u2069b"]) {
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
      "raw_json", "rawJson", "secret", "credential", "normalized_json", "object_key",
      "accessTokens", "refreshTokens", "apiKeys", "privateKeys", "clientSecrets", "passwords", "secrets",
      "cookies", "sessions", "jwts", "tokens", "session_ids", "auth_headers",
      "JWTs", "bearers", "accessTOKENs", "SECRETs", "APIKEYs", "COOKIES", "myJWTs", "JWTsCount", "Bearers",
      "JwTs", "AUTHHEADERS", "authorizations", "Authorizations", "AUTHORIZATION", "AuthHeaders", "ApiKeys", "RAWJSON",
      "myAUTHHEADERS", "x_rawjson", "staff_apikeys"];
    for (const key of keys) {
      refuses(() => createAuditEvent(input({ detail: { [key]: "x" } })), /detail/);
      refuses(() => createAuditEvent(input({ detail: { nested: [{ [key]: "x" }] } })), /detail/);
    }
  });

  it("does not refuse harmless keys that merely contain a secret word", () => {
    for (const key of ["tipTokens", "tip_tokens", "tipToken", "TipTokens", "tipTOKENs", "TIP_TOKENS", "overrideRowId", "versionId",
      "passwordless_note", "keyCount", "IDs", "URLs", "APIs"]) {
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
    assert.deepEqual(json(event.detail), { overrideRowId: 41, replaces: null });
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
    const expected = sha256('{"rows":[{"item":"tacos","note":"swap"}],"source":"toast"}');
    const event = createAuditEvent(input({ detail: { payload: auditHash({ source: "toast", rows: [{ note: "swap", item: "tacos" }] }) } }));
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
    for (const occurredAt of ["2026-11-28", "2026-11-28T14:05:09Z", "2026-02-30T00:00:00.000Z", "+010000-01-01T00:00:00.000Z",
      "1969-12-31T23:59:59.999Z", 1795000000000]) {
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
  it("refuses an ID set by hand on a response telemetry never saw", () => {
    refuses(() => auditCorrelationId({ locals: { requestId: "req-1" } }), /request ID/);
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

describe("request IDs over a real request (SEC-04: server-issued UUIDs)", () => {
  it("joins the recorded event to the response header and the request's one log line", async () => {
    const { header, recorded, logged } = await changeOverRealRequest(undefined);
    assert.match(header ?? "", UUID);
    assert.equal(recorded?.correlationId, header);
    assert.equal(logged.length, 1, "exactly one http_request line, on stdout or stderr");
    assert.equal(logged[0].request_id, header);
  });

  it("never adopts even a well-formed inbound X-Request-ID", async () => {
    const { header, recorded, logged } = await changeOverRealRequest("upstream-7f3a:batch_17");
    assert.match(header ?? "", UUID);
    assert.notEqual(header, "upstream-7f3a:batch_17");
    assert.equal(recorded?.correlationId, header);
    assert.equal(logged[0]?.request_id, header);
  });

  for (const sent of ["a b", "café", "batch 17", "x".repeat(201)]) {
    it(`mints its own ID instead of keeping ${JSON.stringify(sent.slice(0, 12))}`, async () => {
      const { header, recorded, logged } = await changeOverRealRequest(sent);
      assert.match(header ?? "", UUID);
      assert.equal(recorded?.correlationId, header);
      assert.equal(logged[0]?.request_id, header);
    });
  }
});

// --- round 3 (mule-fleet-kit#12 review of 4ce5978) ----------------------------

describe("copies cannot be fed or emptied through Object.prototype", () => {
  it("never reads a figure from a polluted Object.prototype.value", () => {
    const keys = ["value", "get"];
    const figure = {};
    Object.defineProperty(figure, "cents", { enumerable: true, get: () => 5 });
    const detail = {};
    Object.defineProperty(detail, "n", { enumerable: true, get: () => 1 });
    const plain = input({ after: auditValue({ cents: 7 }), detail: { n: 1 } });
    try {
      Object.defineProperty(Object.prototype, "value", { value: 999, configurable: true, writable: true });
      refuses(() => createAuditEvent(input({ after: { kind: "value", value: figure } })), /after/);
      refuses(() => createAuditEvent(input({ detail })), /detail/);
      Object.defineProperty(Object.prototype, "get", { value: () => 1, configurable: true, writable: true });
      const event = accepts(() => createAuditEvent(plain));
      assert.equal(Object.getOwnPropertyDescriptor(event.after.value, "cents")?.value, 7);
    } finally {
      for (const key of keys) delete Object.prototype[key];
    }
  });

  it("writes every key, and still guards detail, when a prototype has a setter", () => {
    let hits = 0;
    try {
      Object.defineProperty(Object.prototype, "cents", {
        configurable: true,
        set() { hits += 1; },
        get() { return undefined; },
      });
      Object.defineProperty(Object.prototype, "note", {
        configurable: true,
        set() { hits += 1; },
        get() { return undefined; },
      });
      Object.defineProperty(Array.prototype, "0", {
        configurable: true,
        set() { hits += 1; },
        get() { return undefined; },
      });
      const event = createAuditEvent(input({ after: auditValue({ cents: 5 }), detail: { note: "x", list: [6] } }));
      assert.equal(Object.getOwnPropertyDescriptor(event.detail.list, "0")?.value, 6);
      assert.equal(Object.getOwnPropertyDescriptor(event.after.value, "cents")?.value, 5);
      assert.equal(Object.getOwnPropertyDescriptor(event.detail, "note")?.value, "x");
      assert.match(canonicalAuditJson(event), /"cents":5/);
      refuses(() => createAuditEvent(input({ detail: { accessToken: "x" } })), /detail/);
      assert.equal(hits, 0, "a prototype setter must never see a figure");
    } finally {
      delete Object.prototype.cents;
      delete Object.prototype.note;
      delete Array.prototype["0"];
    }
  });

  it("hands back null-prototype copies for figures and detail", () => {
    const event = createAuditEvent(input({ after: auditValue({ cents: 5 }), detail: { a: { b: 1 } } }));
    assert.equal(Object.getPrototypeOf(event.after.value), null);
    assert.equal(Object.getPrototypeOf(event.detail), null);
    assert.equal(Object.getPrototypeOf(event.detail.a), null);
  });
});

describe("the snapshot refuses what it would otherwise drop", () => {
  it("refuses an array carrying named properties, own __proto__ included", () => {
    const named = [1, 2];
    named.extra = "x";
    refuses(() => createAuditEvent(input({ detail: { list: named } })), /detail/);
    const proto = [1];
    Object.defineProperty(proto, "__proto__", { value: { x: 1 }, enumerable: true, configurable: true, writable: true });
    refuses(() => createAuditEvent(input({ detail: { list: proto } })), /detail/);
  });

  it("refuses non-enumerable and symbol keys in detail", () => {
    const hidden = { shown: 1 };
    Object.defineProperty(hidden, "hidden", { value: 2, enumerable: false });
    refuses(() => createAuditEvent(input({ detail: hidden })), /detail/);
    refuses(() => createAuditEvent(input({ detail: { [Symbol("s")]: 1 } })), /detail/);
  });

  it("refuses a class instance as the input itself", () => {
    class Input {
      constructor() { Object.assign(this, input()); }
    }
    refuses(() => createAuditEvent(new Input()), /createAuditEvent/);
    refuses(() => readAuditEvent(Object.assign(Object.create({}), stored(createAuditEvent(input())))), /readAuditEvent/);
  });
});

describe("size is checked before the copy is built", () => {
  it("refuses a 40,000-entry list before reading a single entry", () => {
    const list = Array.from({ length: 40_000 }, () => 1);
    Object.defineProperty(list, 0, { enumerable: true, get: () => { throw new Error("entry was read"); } });
    refuses(() => createAuditEvent(input({ detail: { list } })), /64 KiB/);
  });

  it("refuses an object with 20,000 keys before reading a single value", () => {
    const wide = {};
    for (let index = 0; index < 20_000; index += 1) wide[`k${index}`] = 1;
    Object.defineProperty(wide, "k0", { enumerable: true, get: () => { throw new Error("value was read"); } });
    refuses(() => createAuditEvent(input({ detail: { wide } })), /64 KiB/);
  });

  it("counts each number's real digits, so a long list stops before its last entry", () => {
    const list = Array.from({ length: 30_000 }, () => 12_345);
    Object.defineProperty(list, 29_999, { enumerable: true, get: () => { throw new Error("last entry was read"); } });
    refuses(() => createAuditEvent(input({ detail: { list } })), /64 KiB/);
  });

  it("counts real bytes, so a list that fits is accepted and one byte over is not", () => {
    const base = canonicalAuditJson(createAuditEvent(input({ detail: { list: [] } }))).length;
    const room = 64 * 1024 - base;
    const fits = Array.from({ length: Math.floor((room + 1) / 2) }, () => 1);
    accepts(() => createAuditEvent(input({ detail: { list: fits } })));
    refuses(() => createAuditEvent(input({ detail: { list: [...fits, 1] } })), /64 KiB/);
  });
});

describe("the detail-key matcher is linear", () => {
  it("checks a pathological 60,000-character key quickly", () => {
    const key = "A".repeat(60_000);
    const started = performance.now();
    accepts(() => createAuditEvent(input({ detail: { [key]: 1 } })));
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 250, `took ${elapsed.toFixed(0)} ms`);
  });

  it("still splits camel case, acronyms, digits and separators", () => {
    for (const key of ["APIKey", "myAPIKey", "OAuthToken", "x2Token", "sessionID", "client-secret", "auth.header",
      "HTTPCookie", "JWTToken", "SSNSecret"]) {
      refuses(() => createAuditEvent(input({ detail: { [key]: 1 } })), /detail/);
    }
  });
});

describe("text rules for reasons and IDs (round 3)", () => {
  it("refuses every format character in a reason", () => {
    for (const reason of ["a\u200eb", "a\u200fb", "a\u061cb", "a\u200bb", "\ufeffa", "a\u00adb", "a\u2060b", "a\u2064b",
      "a\u{e0001}b", "a\u{e0041}b", "a\u2028b", "a\u2029b"]) {
      refuses(() => createAuditEvent(input({ reason })), /reason/);
    }
    assert.equal(createAuditEvent(input({ reason: "Café — 50% off, 2×" })).reason, "Café — 50% off, 2×");
  });

  it("refuses default-ignorable, blank-looking, surrogate and non-characters in IDs", () => {
    for (const id of ["a\u034fb", "a\u3164b", "a\u2800b", "a\ufe0fb", "a\u115fb", "a\uffa0b", "a\ud800b", "a\udc00b",
      "a\ufffeb", "a\uffffb", "\u3164", "\u2800"]) {
      refuses(() => createAuditEvent(input({ actor: { kind: "person", id } })), /actor/);
      refuses(() => createAuditEvent(input({ subject: { kind: "report", id } })), /subject/);
    }
    accepts(() => createAuditEvent(input({ actor: { kind: "person", id: "Zoë Ng 😀" } })));
  });
});

describe("request IDs a server already set (round 3)", () => {
  async function withPreset(preset, sent) {
    const { default: express } = await import("express");
    const { once } = await import("node:events");
    const http = await import("node:http");
    const { installRequestTelemetry } = await import("../dist/index.js");
    const app = express();
    app.use((_req, res, next) => {
      res.locals.requestId = preset;
      next();
    });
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
        if (sent !== undefined) request.setHeader("x-request-id", sent);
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

  it("keeps a well-formed server-issued ID over the caller's", async () => {
    const { header, recorded, logged } = await withPreset("srv-6c1f0e2a", "caller-chosen");
    assert.equal(header, "srv-6c1f0e2a");
    assert.equal(recorded?.correlationId, header);
    assert.equal(logged[0]?.request_id, header);
  });

  for (const preset of ["bad id", "x".repeat(201), "", 42]) {
    it(`mints its own ID when the pre-set ID is ${JSON.stringify(preset).slice(0, 14)}`, async () => {
      const { header, recorded, logged } = await withPreset(preset, "caller-chosen");
      assert.match(header ?? "", UUID);
      assert.equal(recorded?.correlationId, header);
      assert.equal(logged[0]?.request_id, header);
    });
  }
});

// --- round 4 (final review of 8c72d7f) ---------------------------------------

describe("one request ID per response (round 4)", () => {
  // Middleware runs before and after telemetry; the route records an event or
  // the refusal. In every case the header, the log line and the event agree,
  // or the write is refused.
  async function run({ before = [], after = [], sent } = {}) {
    const { default: express } = await import("express");
    const { once } = await import("node:events");
    const http = await import("node:http");
    const { installRequestTelemetry, requestId } = await import("../dist/index.js");
    const app = express();
    for (const step of before) app.use(step);
    installRequestTelemetry(app);
    for (const step of after) app.use(step);
    let recorded;
    let refusal;
    let kitId;
    app.post("/change", (_req, res) => {
      kitId = requestId(res);
      try {
        recorded = createAuditEvent(input({ correlationId: auditCorrelationId(res) }));
      } catch (error) {
        refusal = error;
      }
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
        if (sent !== undefined) request.setHeader("x-request-id", sent);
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
    assert.ok(logged.length >= 1, "an http_request line");
    assert.equal(new Set(logged.map((line) => line.request_id)).size, 1, "every log line names the same request");
    return { header, recorded, refusal, kitId, logged: logged[0].request_id };
  }

  it("agrees in the normal order and ignores inbound X-Request-ID", async () => {
    const { header, recorded, refusal, logged } = await run({ sent: "upstream-1" });
    assert.equal(refusal, undefined);
    assert.match(header ?? "", UUID);
    assert.notEqual(header, "upstream-1");
    assert.equal(logged, header);
    assert.equal(recorded?.correlationId, header);
  });

  it("agrees when later middleware replaces res.locals", async () => {
    const { header, recorded, refusal, kitId, logged } = await run({
      before: [(_req, res, next) => { res.locals.requestId = "srv-upstream-2"; next(); }],
      sent: "caller-upstream-2",
      after: [(_req, res, next) => { res.locals = {}; next(); }],
    });
    assert.equal(refusal, undefined, refusal?.message);
    assert.equal(kitId, "srv-upstream-2", "requestId(res) keeps the telemetry ID too");
    assert.equal(header, "srv-upstream-2");
    assert.equal(logged, header);
    assert.equal(recorded?.correlationId, header);
  });

  it("refuses the write when later middleware replaces res.locals with another ID", async () => {
    const { header, recorded, refusal, logged } = await run({
      before: [(_req, res, next) => { res.locals.requestId = "srv-upstream-3"; next(); }],
      sent: "caller-upstream-3",
      after: [(_req, res, next) => { res.locals = { requestId: "replaced-id" }; next(); }],
    });
    assert.equal(recorded, undefined);
    assert.ok(refusal instanceof RangeError);
    assert.match(refusal.message, /after request telemetry/);
    assert.equal(header, "srv-upstream-3");
    assert.equal(logged, header);
  });

  it("refuses the write when later middleware sets a different ID", async () => {
    const { header, recorded, refusal, logged } = await run({
      after: [(_req, res, next) => { res.locals.requestId = "late-id"; next(); }],
    });
    assert.equal(recorded, undefined);
    assert.match(refusal?.message ?? "", /after request telemetry/);
    assert.match(header ?? "", UUID);
    assert.equal(logged, header);
  });

  it("refuses the write when later middleware puts a getter on the ID", async () => {
    const { header, recorded, refusal, logged } = await run({
      before: [(_req, res, next) => { res.locals.requestId = "srv-upstream-4"; next(); }],
      sent: "caller-upstream-4",
      after: [(_req, res, next) => {
        Object.defineProperty(res.locals, "requestId", { configurable: true, get: () => "getter-id" });
        next();
      }],
    });
    assert.equal(recorded, undefined);
    assert.match(refusal?.message ?? "", /after request telemetry/);
    assert.equal(header, "srv-upstream-4");
    assert.equal(logged, header);
  });

  it("keeps the first ID when telemetry runs again on the same response", async () => {
    const { installRequestTelemetry } = await import("../dist/index.js");
    const second = (await import("express")).default();
    installRequestTelemetry(second);
    const { header, recorded, refusal, logged } = await run({
      after: [(req, res, next) => { res.locals.requestId = undefined; second(req, res, next); }],
    });
    assert.equal(refusal, undefined, refusal?.message);
    assert.match(header ?? "", UUID);
    assert.equal(logged, header);
    assert.equal(recorded?.correlationId, header);
  });
});

describe("text a jsonb column can store (round 4)", () => {
  it("refuses NUL, lone surrogates and noncharacters in a reason", () => {
    for (const reason of ["a\u0000b", "a\ud800b", "a\udfffb", "a\ufffeb", "a\uffffb"]) {
      refuses(() => createAuditEvent(input({ reason })), /reason/);
    }
  });

  it("refuses them in detail strings and keys", () => {
    for (const bad of ["a\u0000b", "a\ud800b", "a\ufffeb", "a\uffffb"]) {
      refuses(() => createAuditEvent(input({ detail: { note: bad } })), /detail/);
      refuses(() => createAuditEvent(input({ detail: { [bad]: 1 } })), /detail/);
      refuses(() => createAuditEvent(input({ detail: { list: [{ note: bad }] } })), /detail/);
    }
    accepts(() => createAuditEvent(input({ detail: { note: "Zoë 😀 ✓" } })));
  });
});

describe("refusal messages (round 4)", () => {
  it("says figure once, and names the decimal-string range", () => {
    const messageOf = (build) => {
      try {
        build();
      } catch (error) {
        return error.message;
      }
      assert.fail("expected a refusal");
    };
    for (const build of [
      () => auditValue("5"),
      () => auditValue({ cents: "5" }),
      () => createAuditEvent(input({ after: { kind: "value", value: "5" } })),
      () => createAuditEvent(input({ after: { kind: "value", value: { cents: "5" } } })),
    ]) {
      const message = messageOf(build);
      assert.ok(!/figure figure/.test(message), message);
      assert.match(message, /2\^53/);
    }
  });
});

describe("shape consistency (round 4)", () => {
  it("gives an omitted detail the same null-prototype object as a readback", () => {
    const event = createAuditEvent(input());
    assert.equal(Object.getPrototypeOf(event.detail), null);
    assert.equal(Object.getPrototypeOf(readAuditEvent(stored(event)).detail), null);
  });

  it("refuses Array subclasses and class instances at every level", () => {
    class Lines extends Array {}
    const lines = Lines.from([1, 2]);
    class Row {
      constructor() { this.n = 1; }
    }
    refuses(() => createAuditEvent(input({ detail: { lines } })), /detail/);
    refuses(() => createAuditEvent(input({ detail: { deep: [{ lines }] } })), /detail/);
    refuses(() => createAuditEvent(input({ detail: { deep: [[new Row()]] } })), /detail/);
    refuses(() => createAuditEvent(input({ after: { kind: "value", value: new Row() } })), /after/);
  });
});

// --- round 5 (review of 882acc7) ---------------------------------------------

const PROBE_KEY = "round-five-probe-key-0123456789abcdef";

async function request(app, sent) {
  const { once } = await import("node:events");
  const http = await import("node:http");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const lines = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (line) => lines.push(String(line));
  console.error = (line) => lines.push(String(line));
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      const outgoing = http.request(
        { host: "127.0.0.1", port: server.address().port, path: "/change", method: "POST", agent: false },
        (incoming) => {
          incoming.resume();
          incoming.on("end", () => resolve({ status: incoming.statusCode, header: incoming.headers["x-request-id"] }));
        },
      );
      outgoing.on("error", reject);
      if (sent !== undefined) outgoing.setHeader("x-request-id", sent);
      outgoing.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
  } finally {
    console.log = realLog;
    console.error = realError;
    server.close();
  }
  const logged = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
    .filter((line) => line.event === "http_request" && line.path === "/change").map((line) => line.request_id);
  return { ...response, logged };
}

describe("a trusted ID set between caller attribution and telemetry (round 5)", () => {
  it("refuses the request instead of overwriting the trusted ID with the caller's", async () => {
    const { default: express } = await import("express");
    const { installRenderCallerAttribution, installRequestTelemetry } = await import("../dist/index.js");
    const app = express();
    installRenderCallerAttribution(app, { probeKey: PROBE_KEY });
    app.use((_req, res, next) => {
      res.locals.requestId = "srv-trusted-0001";
      next();
    });
    installRequestTelemetry(app);
    let recorded;
    app.post("/change", (_req, res) => {
      recorded = createAuditEvent(input({ correlationId: auditCorrelationId(res) }));
      res.json({ ok: true });
    });
    const { status } = await request(app, "caller-chosen");
    assert.equal(recorded, undefined, "no event may be recorded under the caller-chosen ID");
    assert.equal(status, 500);
  });

  it("keeps the trusted ID when it is set before caller attribution", async () => {
    const { default: express } = await import("express");
    const { installRenderCallerAttribution, installRequestTelemetry } = await import("../dist/index.js");
    const app = express();
    app.use((_req, res, next) => {
      res.locals.requestId = "srv-trusted-0002";
      next();
    });
    installRenderCallerAttribution(app, { probeKey: PROBE_KEY });
    installRequestTelemetry(app);
    let recorded;
    app.post("/change", (_req, res) => {
      recorded = createAuditEvent(input({ correlationId: auditCorrelationId(res) }));
      res.json({ ok: true });
    });
    const { status, header, logged } = await request(app, "caller-chosen");
    assert.equal(status, 200);
    assert.equal(header, "srv-trusted-0002");
    assert.deepEqual(logged, ["srv-trusted-0002"]);
    assert.equal(recorded?.correlationId, "srv-trusted-0002");
  });
});

describe("the audit ID comes from request telemetry (round 5)", () => {
  it("refuses when only caller attribution has run", async () => {
    const { default: express } = await import("express");
    const { installRenderCallerAttribution } = await import("../dist/index.js");
    const app = express();
    installRenderCallerAttribution(app, { probeKey: PROBE_KEY });
    let refusal;
    app.post("/change", (_req, res) => {
      try {
        auditCorrelationId(res);
      } catch (error) {
        refusal = error;
      }
      res.json({ ok: true });
    });
    const { header } = await request(app, "caller-chosen");
    assert.ok(header, "caller attribution still sets X-Request-ID");
    assert.ok(refusal instanceof RangeError, "auditCorrelationId must refuse without request telemetry");
    assert.match(refusal.message, /request telemetry/);
  });
});
