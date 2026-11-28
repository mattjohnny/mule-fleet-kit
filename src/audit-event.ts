// The fleet audit event: one shared shape for the record day-one standard 34
// asks every write to a pay, hours, tip, cash or deposit figure to keep — who,
// when, action, subject, before and after, and a correlation ID.
//
// This module is the SHAPE and nothing else (fleet-docs ADR 0002). It builds
// and checks a value. It does not store it, number it, chain it, put it in a
// transaction, keep it, export it or backfill it: each app does those, because
// they depend on the app's database, its retention decisions and who may read
// its figures. The constructor is pure — it reads no clock, mints no ID and
// touches no I/O — so an app can call it inside its own transaction, right
// beside the write it describes, and the two commit or roll back together.
//
// Matt's decisions on mule-workspace#880 (2026-11-28) shape what follows:
// before and after are always the real figures ("always real figures"; no
// hash or row reference stands in for one), and every figure is whole cents
// ("whole cents": a safe integer, or an exact decimal string beyond 2^53).
//
// The input is read ONCE: the constructor first takes a snapshot of its own
// data properties (refusing accessors, inherited keys and `__proto__`), then
// checks the snapshot and freezes it. What is checked is exactly what is
// stored, exported and hashed.
//
// Refusals throw TypeError (wrong type) or RangeError (right type, bad value).
// An app should let a refusal fail the write: a money change that cannot say
// what it changed must not land silently.

import crypto from "node:crypto";
import type { Response } from "express";

import { isWellFormedRequestId, telemetryRequestId } from "./telemetry.js";

/** The version of this shape. A stored event names it; a reader refuses any other. */
export const AUDIT_EVENT_SHAPE = "mule.audit-event/1";

/** A value JSON carries faithfully: no undefined, NaN, Infinity, -0, Date, bigint or class instance. */
export type AuditJson =
  | null
  | boolean
  | number
  | string
  | readonly AuditJson[]
  | { readonly [key: string]: AuditJson };

/**
 * One figure: whole cents (or a whole count, or hundredths) as a safe integer;
 * an exact decimal string for a whole number beyond 2^53; or null when the
 * figure is missing — never 0 (day-one standard 28).
 */
export type AuditNumber = number | string | null;

/** One figure, or a plain object of named figures (`{ cents, count }`). */
export type AuditFigure = AuditNumber | { readonly [name: string]: AuditNumber };

/**
 * One side of a change: the real figure, or `none` when there was nothing on
 * that side — before a create, or after a removal. Never both `none`.
 */
export type AuditState =
  | { readonly kind: "value"; readonly value: AuditFigure }
  | { readonly kind: "none" };

/** Who caused the change: a person (their app or Portal ID), or scheduled work. */
export interface AuditActor {
  readonly kind: "person" | "system";
  readonly id: string;
}

/** What changed: a kind of record, its ID, and the Portal location key it belongs to. */
export interface AuditSubject {
  readonly kind: string;
  readonly id: string;
  readonly location: string | null;
}

/** The fleet audit event, as stored and as exported. */
export interface AuditEvent {
  readonly shape: typeof AUDIT_EVENT_SHAPE;
  /** When the change happened, `YYYY-MM-DDTHH:mm:ss.sssZ`, years 1970 to 9999. */
  readonly occurredAt: string;
  readonly actor: AuditActor;
  /** A lower-case token naming the change, e.g. `salary_override.set`. */
  readonly action: string;
  readonly subject: AuditSubject;
  readonly before: AuditState;
  readonly after: AuditState;
  /** The request ID of the request that caused the change, or a job run's ID. */
  readonly correlationId: string;
  readonly reason: string | null;
  /** App-specific context, such as row pointers. Never a figure's stand-in, never a secret. */
  readonly detail: { readonly [key: string]: AuditJson };
}

/** What an app passes in. `at` is a Date the app took from its own clock. */
export interface AuditEventInput {
  at: Date;
  actor: { kind: "person" | "system"; id: string };
  action: string;
  subject: { kind: string; id: string; location?: string | null | undefined };
  before: AuditState;
  after: AuditState;
  correlationId: string;
  reason?: string | null | undefined;
  detail?: { readonly [key: string]: AuditJson } | undefined;
}

/**
 * A SHA-256 digest of a payload's canonical JSON, for `detail`. A type alias,
 * not an interface, so it is assignable inside `detail` without a cast.
 */
export type AuditDigest = {
  readonly algorithm: "sha256";
  readonly digest: string;
};

const MAX_EVENT_BYTES = 64 * 1024;
const MAX_ID = 200;
const MAX_REASON = 2000;
const MAX_DEPTH = 32;
const MIN_TIME = 0; // 1970-01-01T00:00:00.000Z
const MAX_TIME = Date.UTC(9999, 11, 31, 23, 59, 59, 999); // the last four-digit year
// Lower-case tokens: `salary_override.set`, `manager_salary`.
const TOKEN = /^[a-z][a-z0-9_.-]{0,99}$/;
// Portal location keys: `burlington`, `the-mule-hamilton`. Portal's own
// pattern is `^[a-z0-9][a-z0-9-]*$`; the kit also caps a key at 100 characters.
const LOCATION = /^[a-z0-9][a-z0-9-]{0,99}$/;
// Names inside a figure object: `cents`, `count`, `hundredths`.
const FIGURE_NAME = /^[a-z][A-Za-z0-9_]{0,63}$/;
// An exact whole number as text, ASCII digits with no leading zero. Accepted
// only outside the safe-integer range (decision 4: one stored form per figure),
// so its length is bounded by the 64 KiB event budget, not by a digit cap.
const DECIMAL = /^-?[1-9][0-9]*$/;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
// IDs refuse anything that is invisible or blank-looking: controls (Cc),
// format characters (Cf: zero-width, bidi, BOM, soft hyphen, tags), line and
// paragraph separators (Zl, Zp), Default_Ignorable_Code_Point (U+034F, U+115F,
// U+3164, U+FE0F, U+FFA0 ...), and the blank braille pattern U+2800. Lone
// surrogates and noncharacters are refused for every string (UNSTORABLE).
// Leading and trailing whitespace is refused separately.
const ID_FORBIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
// Reason text may carry tab, line feed, and carriage return only as part of
// CRLF; nothing else below U+0020, nor DEL and the C1 controls.
const REASON_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/;
// Bidi marks, embeddings, overrides and isolates can make "0001" read as "1000".
const REASON_BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
// Every other format character (zero-width, BOM, soft hyphen, tags) and the
// line and paragraph separators.
const REASON_FORMAT = /[\p{Cf}\p{Zl}\p{Zp}]/u;
// Text an event never carries: NUL and lone surrogates, which Postgres jsonb
// refuses, and the noncharacters (U+FFFE, U+FFFF and others), which jsonb
// accepts but this kit refuses as a fleet rule. Applied to every string and
// key in an event.
const UNSTORABLE = /[\u0000\p{Cs}\p{Noncharacter_Code_Point}]/u;
// A backstop, not a personal-data filter: a detail key named like a secret is
// refused, matched on whole name segments so `tipTokens` is not.
// Plurals are refused too (`accessTokens`, `apiKeys`); `tipTokens` and
// `tipToken` are tip counts, not credentials, and are allowed by name.
const SECRET_SEGMENTS = new Set([
  "token", "tokens", "secret", "secrets", "password", "passwords", "passwd", "credential",
  "credentials", "cookie", "cookies", "authorization", "authorizations", "session", "sessions", "jwt", "jwts",
  "bearer", "bearers", "apikey", "apikeys",
]);
const SECRET_PAIRS = new Set([
  "api key", "api keys", "auth header", "auth headers", "raw json", "normalized json",
  "object key", "object keys", "object ref", "object refs", "session id", "session ids",
  "access key", "access keys", "private key", "private keys",
]);
const TIP_COUNTS = new Set(["token", "tokens"]);
// Every secret name written as one word, so `AUTHHEADERS`, `RAWJSON` and a
// case-split `JwTs` (`jw` + `ts`) match too.
const SECRET_WORDS = new Set([...SECRET_SEGMENTS, ...[...SECRET_PAIRS].map((pair) => pair.replace(" ", ""))]);

const INPUT_KEYS = ["at", "actor", "action", "subject", "before", "after", "correlationId", "reason", "detail"];
const EVENT_KEYS = ["shape", "occurredAt", "actor", "action", "subject", "before", "after", "correlationId", "reason", "detail"];
const SUBJECT_KEYS = ["kind", "id", "location"];

type Mode = "create" | "read";

// --- the constructor ---------------------------------------------------------

/**
 * Build a fleet audit event. Pure: the same input always gives the same,
 * deep-frozen event, which shares no objects with the input.
 */
export function createAuditEvent(input: AuditEventInput): AuditEvent {
  const fields = topLevel(input, "createAuditEvent", INPUT_KEYS);
  const occurredAt = isoTime(fields.get("at"));
  return build(snapshotParts(fields, "create"), occurredAt, "create");
}

/**
 * Check an event read back from storage or an export file, and return it in
 * the constructor's exact form. Every part must be present: a reader never
 * fills one in. Refuses another shape version, an extra part, and a time the
 * constructor would not have written.
 */
export function readAuditEvent(raw: unknown): AuditEvent {
  const fields = topLevel(raw, "readAuditEvent", EVENT_KEYS);
  for (const key of EVENT_KEYS) {
    if (!fields.has(key)) throw new RangeError(`A stored audit event is missing ${key}`);
  }
  if (fields.get("shape") !== AUDIT_EVENT_SHAPE) {
    throw new RangeError(`An audit event must have shape ${AUDIT_EVENT_SHAPE}`);
  }
  const occurredAt = fields.get("occurredAt");
  if (typeof occurredAt !== "string" || !isCanonicalInstant(occurredAt)) {
    throw new RangeError("A stored audit event needs its time in canonical ISO form, years 1970 to 9999");
  }
  return build(snapshotParts(fields, "read"), occurredAt, "read");
}

const PARTS: readonly (readonly [string, string])[] = [
  ["actor", "An audit event's actor"],
  ["action", "An audit event's action"],
  ["subject", "An audit event's subject"],
  ["before", "An audit event's before"],
  ["after", "An audit event's after"],
  ["correlationId", "An audit event's correlation ID"],
  ["reason", "An audit event's reason"],
  ["detail", "An audit event's detail"],
];

// In the constructor an explicit `undefined` for an optional part means absent.
// The reader stays strict: a stored event has every part.
const OPTIONAL_PARTS = new Set(["reason", "detail"]);

function snapshotParts(fields: Map<string, unknown>, mode: Mode): Record<string, AuditJson | undefined> {
  const budget = { left: MAX_EVENT_BYTES };
  const parts: Record<string, AuditJson | undefined> = Object.create(null);
  for (const [key, where] of PARTS) {
    const raw = fields.get(key);
    const absent = !fields.has(key) || (mode === "create" && raw === undefined && OPTIONAL_PARTS.has(key));
    const optional = mode === "create" && key === "subject" ? ["location"] : [];
    define(parts, key, absent ? undefined : snapshot(raw, where, 0, budget, optional));
  }
  return parts;
}

function build(parts: Record<string, AuditJson | undefined>, occurredAt: string, mode: Mode): AuditEvent {
  const actor = actorOf(parts.actor);
  const action = token(parts.action, "action");
  const subject = subjectOf(parts.subject, mode);
  const before = stateOf(parts.before, "before");
  const after = stateOf(parts.after, "after");
  if (before.kind === "none" && after.kind === "none") {
    throw new RangeError("An audit event must record the figure before or after the change");
  }
  const correlationId = parts.correlationId;
  if (typeof correlationId !== "string") throw new TypeError("An audit event needs a correlation ID");
  if (!isWellFormedRequestId(correlationId)) {
    throw new RangeError("An audit event's correlation ID must be 1 to 200 visible ASCII characters");
  }
  const reason = reasonOf(parts.reason);
  const detail = detailOf(parts.detail, mode);

  const event: AuditEvent = deepFreeze({
    shape: AUDIT_EVENT_SHAPE,
    occurredAt,
    actor,
    action,
    subject,
    before,
    after,
    correlationId,
    reason,
    detail,
  });
  if (Buffer.byteLength(canonicalAuditJson(event), "utf8") > MAX_EVENT_BYTES) {
    throw new RangeError("An audit event must serialize within 64 KiB");
  }
  return event;
}

// --- the time ----------------------------------------------------------------

function isoTime(at: unknown): string {
  let ms: number;
  try {
    // The built-in, not the caller's: a Date whose getTime or toISOString was
    // replaced still records its own time, and a non-Date is refused.
    ms = Date.prototype.getTime.call(at);
  } catch {
    throw new TypeError("An audit event needs its time as a Date");
  }
  if (!(ms >= MIN_TIME && ms <= MAX_TIME)) {
    throw new RangeError("An audit event needs a valid time, years 1970 to 9999");
  }
  return Date.prototype.toISOString.call(new Date(ms));
}

function isCanonicalInstant(value: string): boolean {
  const ms = Date.parse(value);
  return ms >= MIN_TIME && ms <= MAX_TIME && Date.prototype.toISOString.call(new Date(ms)) === value;
}

// --- the two states ----------------------------------------------------------

/** The real figure. `auditValue(null)` is a missing figure, not an absent one. */
export function auditValue(value: AuditFigure): AuditState {
  const copy = snapshot(value, "An audit value", 0, { left: MAX_EVENT_BYTES });
  return deepFreeze({ kind: "value", value: figureOf(copy, "An audit value") });
}

/** Nothing on this side: before a create, or after a removal. */
export const AUDIT_NONE: AuditState = Object.freeze({ kind: "none" });

function stateOf(raw: AuditJson | undefined, side: "before" | "after"): AuditState {
  const where = `An audit event's ${side}`;
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError(`${where} must be a state from auditValue or AUDIT_NONE`);
  }
  const state = raw as Record<string, AuditJson>;
  switch (state.kind) {
    case "value":
      onlyKeys(state, ["kind", "value"], where);
      if (!Object.hasOwn(state, "value")) throw new TypeError(`${where} value is missing`);
      return { kind: "value", value: figureOf(state.value as AuditJson, where) };
    case "none":
      onlyKeys(state, ["kind"], where);
      return { kind: "none" };
    default:
      throw new RangeError(`${where} must be value or none; a hash or row reference never stands in for a figure`);
  }
}

function figureOf(raw: AuditJson, where: string): AuditFigure {
  if (isFigureNumber(raw)) return raw;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const names = Object.keys(raw);
    if (names.length === 0) throw new RangeError(`${where} figure object must name at least one figure`);
    for (const name of names) {
      if (!FIGURE_NAME.test(name)) {
        throw new RangeError(`${where} figure name ${JSON.stringify(name)} is not a lower-camel name`);
      }
      if (!isFigureNumber((raw as Record<string, AuditJson>)[name])) {
        throw new RangeError(
          `${where} figure ${name} must be whole units as a safe integer, a decimal string only beyond +/-(2^53-1), or null`,
        );
      }
    }
    return raw as { readonly [name: string]: AuditNumber };
  }
  throw new RangeError(
    `${where} must be a figure: whole units as a safe integer, a decimal string only beyond +/-(2^53-1), null, or an object of named figures`,
  );
}

function isFigureNumber(value: AuditJson): value is AuditNumber {
  if (value === null) return true;
  if (typeof value === "number") return Number.isSafeInteger(value) && !Object.is(value, -0);
  if (typeof value === "string") {
    if (!DECIMAL.test(value)) return false;
    const big = BigInt(value);
    return big > MAX_SAFE || big < -MAX_SAFE;
  }
  return false;
}

// --- the parts ---------------------------------------------------------------

function actorOf(raw: AuditJson | undefined): AuditActor {
  const actor = plainObject(raw, "An audit event needs an actor object");
  onlyKeys(actor, ["kind", "id"], "An audit event's actor");
  const kind = actor.kind as AuditActor["kind"];
  if (kind !== "person" && kind !== "system") {
    throw new RangeError("An audit event's actor must be a person or system");
  }
  return { kind, id: text(actor.id, "An audit event's actor ID") };
}

function subjectOf(raw: AuditJson | undefined, mode: Mode): AuditSubject {
  const subject = plainObject(raw, "An audit event needs a subject object");
  onlyKeys(subject, SUBJECT_KEYS, "An audit event's subject");
  if (mode === "read") {
    for (const key of SUBJECT_KEYS) {
      if (!Object.hasOwn(subject, key)) throw new RangeError(`A stored audit event's subject is missing ${key}`);
    }
  }
  const location = subject.location;
  let locationKey: string | null = null;
  if (location !== undefined && location !== null) {
    if (typeof location !== "string") throw new TypeError("An audit event's location must be text");
    if (!LOCATION.test(location)) {
      throw new RangeError("An audit event's location must be a Portal location key (lower-case letters, digits, hyphens)");
    }
    locationKey = location;
  }
  return {
    kind: token(subject.kind, "subject kind"),
    id: text(subject.id, "An audit event's subject ID"),
    location: locationKey,
  };
}

function reasonOf(raw: AuditJson | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new TypeError("An audit event's reason must be text");
  if (raw.length > MAX_REASON) throw new RangeError(`An audit event's reason must be at most ${MAX_REASON} characters`);
  if (REASON_CONTROL.test(raw)) {
    throw new RangeError("An audit event's reason must not contain control characters other than tabs, LF and CRLF");
  }
  if (REASON_BIDI.test(raw)) {
    throw new RangeError("An audit event's reason must not contain text-direction controls");
  }
  if (REASON_FORMAT.test(raw)) {
    throw new RangeError("An audit event's reason must not contain invisible format characters or line separators");
  }
  return raw;
}

function detailOf(raw: AuditJson | undefined, mode: Mode): { readonly [key: string]: AuditJson } {
  if (raw === undefined && mode === "create") return Object.create(null);
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("An audit event's detail must be an object");
  }
  const leak = leakingKey(raw, []);
  if (leak) throw new RangeError(`An audit event's detail must not carry ${leak}`);
  return raw as { readonly [key: string]: AuditJson };
}

function leakingKey(value: AuditJson, path: string[]): string | null {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = leakingKey(item, [...path, String(index)]);
      if (found) return found;
    }
    return null;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (namedLikeASecret(key)) return [...path, key].join(".");
      const found = leakingKey(item as AuditJson, [...path, key]);
      if (found) return found;
    }
  }
  return null;
}

function namedLikeASecret(key: string): boolean {
  let previous = "";
  let found = false;
  eachNameSegment(key, (segment) => {
    if (found) return;
    const tipCount = previous === "tip" && TIP_COUNTS.has(segment);
    if (!tipCount && (SECRET_WORDS.has(segment) || SECRET_WORDS.has(previous + segment))) found = true;
    previous = segment;
  });
  return found;
}

type CharKind = "upper" | "lower" | "digit" | "other";

function charKind(code: number): CharKind {
  if (code >= 65 && code <= 90) return "upper";
  if (code >= 97 && code <= 122) return "lower";
  if (code >= 48 && code <= 57) return "digit";
  return "other";
}

/**
 * Walk a key's lower-case name segments in one pass, with no intermediate
 * array (so a polluted Array.prototype setter cannot swallow one). A segment
 * ends at any non-ASCII-alphanumeric, before an upper-case letter that follows
 * a lower-case letter or digit (`accessToken`), and before the last upper-case
 * letter of a run that a lower-case letter follows (`APIKey` is `api`, `key`).
 */
function eachNameSegment(key: string, visit: (segment: string) => void): void {
  let start = -1;
  for (let index = 0; index <= key.length; index += 1) {
    const kind = index < key.length ? charKind(key.charCodeAt(index)) : "other";
    if (kind === "other") {
      if (start >= 0) visit(key.slice(start, index).toLowerCase());
      start = -1;
      continue;
    }
    if (start < 0) {
      start = index;
      continue;
    }
    if (kind === "upper") {
      const previous = charKind(key.charCodeAt(index - 1));
      const next = index + 1 < key.length ? charKind(key.charCodeAt(index + 1)) : "other";
      // `JWTs`, `SECRETs`: an upper-case run that ends in a plural "s" stays one segment.
      const pluralS =
        next === "lower" && key.charCodeAt(index + 1) === 115 &&
        (index + 2 >= key.length || charKind(key.charCodeAt(index + 2)) !== "lower");
      if (previous === "lower" || previous === "digit" || (previous === "upper" && next === "lower" && !pluralS)) {
        visit(key.slice(start, index).toLowerCase());
        start = index;
      }
    }
  }
}

function token(raw: AuditJson | undefined, name: string): string {
  if (typeof raw !== "string") throw new TypeError(`An audit event's ${name} must be text`);
  if (!TOKEN.test(raw)) {
    throw new RangeError(`An audit event's ${name} must be a lower-case token of at most 100 characters`);
  }
  return raw;
}

function text(raw: AuditJson | undefined, label: string): string {
  if (typeof raw !== "string") throw new TypeError(`${label} must be text`);
  if (!raw || raw.length > MAX_ID || raw !== raw.trim() || ID_FORBIDDEN.test(raw)) {
    throw new RangeError(
      `${label} must be 1 to ${MAX_ID} characters, with no surrounding space and no control or invisible characters`,
    );
  }
  return raw;
}

// --- hashing -----------------------------------------------------------------

/**
 * A SHA-256 digest of a payload's canonical JSON, for putting a large
 * non-money payload in `detail` without repeating it. A digest proves the
 * payload was not changed; it does not hide it — a short or guessable payload
 * can be recovered by trying candidates. Never use it for a figure.
 */
export function auditHash(value: AuditJson): AuditDigest {
  const copy = snapshot(value, "An audit hash payload", 0, { left: Number.POSITIVE_INFINITY });
  const digest = crypto.createHash("sha256").update(canonicalJson(copy), "utf8").digest("hex");
  return Object.freeze({ algorithm: "sha256", digest });
}

// --- JSON --------------------------------------------------------------------

/**
 * The one serialization of an event for storage, export and hashing: keys in
 * sorted order, no whitespace. Two equal events always give the same string.
 */
export function canonicalAuditJson(event: AuditEvent): string {
  return canonicalJson(event as unknown as AuditJson);
}

function canonicalJson(value: AuditJson): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, AuditJson>)[key])}`);
  return `{${entries.join(",")}}`;
}

/**
 * Copy a value into fresh JSON, reading only own, enumerable data properties,
 * once. Objects become null-prototype copies written with defineProperty, so a
 * polluted or setter-bearing Object.prototype can neither supply nor swallow a
 * value. Refuses accessors, hidden and symbol keys, `__proto__`, holes, named
 * properties on arrays, class instances, and anything JSON would not give back
 * unchanged. A cycle never reaches the bottom, so the depth limit refuses it.
 *
 * The budget counts the canonical bytes exactly, and a container's minimum
 * size is checked against it before any of its entries is read, so an
 * oversized input is refused before it is copied.
 */
function snapshot(
  value: unknown,
  where: string,
  depth: number,
  budget: { left: number },
  optional: readonly string[] = [],
): AuditJson {
  if (depth > MAX_DEPTH) throw new RangeError(`${where} is nested too deeply`);
  if (value === null) return spend(budget, 4, value);
  if (typeof value === "boolean") return spend(budget, value ? 4 : 5, value);
  if (typeof value === "string") {
    if (UNSTORABLE.test(value)) throw unstorable(where);
    return spend(budget, Buffer.byteLength(JSON.stringify(value), "utf8"), value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new RangeError(`${where} must hold finite numbers, and not -0`);
    }
    return spend(budget, String(value).length, value);
  }
  if (typeof value !== "object") throw new TypeError(`${where} must hold only JSON values`);
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new TypeError(`${where} must hold only plain lists`);
    const length = value.length;
    // Every entry is at least one byte, with a comma between entries.
    if (2 + Math.max(0, 2 * length - 1) > budget.left) throw tooLarge();
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "symbol") throw new TypeError(`${where} must not have symbol keys`);
      if (key === "length") continue;
      if (!isIndex(key, length)) throw new RangeError(`${where} must not carry named properties on a list (${key})`);
    }
    spend(budget, 2 + Math.max(0, length - 1), null);
    const items: AuditJson[] = [];
    for (let index = 0; index < length; index += 1) {
      define(items, String(index), snapshot(ownData(value, String(index), where, true), where, depth + 1, budget));
    }
    return items;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(`${where} must hold only plain objects`);
  }
  const keys = Reflect.ownKeys(value);
  // Every entry is at least `"":0`, with a comma between entries.
  if (2 + Math.max(0, 5 * keys.length - 1) > budget.left) throw tooLarge();
  const copy: Record<string, AuditJson> = Object.create(null);
  let entries = 0;
  for (const key of keys) {
    if (typeof key === "symbol") throw new TypeError(`${where} must not have symbol keys`);
    if (key === "__proto__") throw new RangeError(`${where} must not carry a __proto__ key`);
    if (UNSTORABLE.test(key)) throw unstorable(where);
    const item = ownData(value, key, where, false);
    if (item === undefined && optional.includes(key)) continue;
    spend(budget, Buffer.byteLength(JSON.stringify(key), "utf8") + 1, null);
    define(copy, key, snapshot(item, where, depth + 1, budget));
    entries += 1;
  }
  spend(budget, 2 + Math.max(0, entries - 1), null);
  return copy;
}

function isIndex(key: string, length: number): boolean {
  if (!/^(0|[1-9][0-9]*)$/.test(key)) return false;
  return Number(key) < length;
}

function ownData(record: object, key: string, where: string, required: boolean): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor) {
    if (required) throw new TypeError(`${where} must not have holes`);
    return undefined;
  }
  // Own checks on the descriptor itself: a polluted Object.prototype.value
  // must not turn an accessor into a data property.
  if (!Object.hasOwn(descriptor, "value")) throw new TypeError(`${where} must not have an accessor property (${key})`);
  if (descriptor.enumerable !== true) throw new TypeError(`${where} must not have a hidden property (${key})`);
  return descriptor.value;
}

/** Write a property without consulting any setter on the prototype chain. */
function define(target: object, key: string, value: unknown): void {
  // A null-prototype descriptor: a polluted Object.prototype.get cannot turn it
  // into an accessor.
  Object.defineProperty(target, key, { __proto__: null, value, enumerable: true, writable: true, configurable: true } as PropertyDescriptor);
}

function unstorable(where: string): RangeError {
  return new RangeError(`${where} must not contain NUL (a control character), lone surrogates or noncharacters`);
}

function tooLarge(): RangeError {
  return new RangeError("An audit event must serialize within 64 KiB");
}

function spend<T extends AuditJson>(budget: { left: number }, bytes: number, value: T): T {
  budget.left -= bytes;
  if (budget.left < 0) throw tooLarge();
  return value;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

// --- helpers -----------------------------------------------------------------

/** The top level's own data properties, read once. */
function topLevel(raw: unknown, where: string, allowed: readonly string[]): Map<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError(`${where} takes an event object`);
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw new TypeError(`${where} takes a plain event object`);
  const fields = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key === "symbol") throw new TypeError(`${where} must not have symbol keys`);
    if (key === "__proto__") throw new RangeError(`${where} must not carry a __proto__ key`);
    if (!allowed.includes(key)) throw new RangeError(`${where} does not take ${key}`);
    fields.set(key, ownData(raw, key, where, false));
  }
  return fields;
}

// Parts are read straight off the snapshot: its objects have no prototype, so a
// polluted Object.prototype can never supply a part.
function plainObject(raw: AuditJson | undefined, message: string): Record<string, AuditJson> {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError(message);
  return raw as Record<string, AuditJson>;
}

function onlyKeys(record: Record<string, AuditJson>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new RangeError(`${where} does not take ${key}`);
  }
}

// --- correlation -------------------------------------------------------------

/**
 * The correlation ID for a write made while answering a request: the request
 * ID `installRequestTelemetry` put on the response, the same one every log line
 * for that request carries. Refuses when there is none rather than inventing
 * one, so a missing telemetry install shows up as a failed write in testing.
 * Scheduled work has no request; it passes its own run ID to the constructor.
 *
 * The ID is the one telemetry kept for this response, which the log line and
 * the response header carry. If middleware registered after telemetry has since
 * put a different ID on `res.locals.requestId`, the write is refused: the
 * event must never name a request the log does not.
 */
export function auditCorrelationId(res: Pick<Response, "locals"> | { locals?: unknown }): string {
  const id = telemetryRequestId(res);
  if (!id) throw new RangeError("No request ID from request telemetry on this response; install request telemetry before the routes");
  const current: unknown = (res as { locals?: { requestId?: unknown } }).locals?.requestId;
  if (current !== undefined && current !== id) {
    throw new RangeError(
      "res.locals.requestId was changed after request telemetry ran; set it in middleware registered " +
        "before installRequestTelemetry, so the audit event cannot disagree with the log",
    );
  }
  return id;
}
