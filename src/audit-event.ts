// The fleet audit event: one shared shape for the record day-one standard 34
// asks every write to a pay, hours, tip, cash or deposit figure to keep — who,
// when, action, subject, before and after (or a hash), and a correlation ID.
//
// This module is the SHAPE and nothing else (ADR 0001, docs/adr). It builds and
// checks a value. It does not store it, number it, chain it, put it in a
// transaction, keep it, export it or backfill it: each app does those, because
// they depend on the app's database, its retention decisions and who may read
// its figures. The constructor is pure — it reads no clock, mints no ID and
// touches no I/O — so an app can call it inside its own transaction, right
// beside the write it describes, and the two commit or roll back together.
//
// Refusals throw TypeError (wrong type) or RangeError (right type, bad value).
// An app should let a refusal fail the write: a money change that cannot say
// what it changed must not land silently.

import crypto from "node:crypto";
import type { Response } from "express";

import { requestId } from "./telemetry.js";

/** The version of this shape. A stored event names it; a reader refuses any other. */
export const AUDIT_EVENT_SHAPE = "mule.audit-event/1";

/** A value JSON carries faithfully: no undefined, NaN, Infinity, Date, bigint or class instance. */
export type AuditJson =
  | null
  | boolean
  | number
  | string
  | readonly AuditJson[]
  | { readonly [key: string]: AuditJson };

/**
 * One side of a change. A figure that was missing is `value: null` — a missing
 * figure is never 0 (day-one standard 28). `none` means there was nothing on
 * that side: before a create, or after a removal. `hash` stands in for a value
 * the event should not repeat in full; `ref` names an immutable row the app
 * keeps at least as long as this event.
 */
export type AuditState =
  | { readonly kind: "value"; readonly value: AuditJson }
  | { readonly kind: "hash"; readonly algorithm: "sha256"; readonly digest: string }
  | { readonly kind: "ref"; readonly ref: string }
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
  /** When the change happened, as `Date.prototype.toISOString` writes it. */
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
  /** App-specific context. Never a secret, a session or a raw provider payload. */
  readonly detail: { readonly [key: string]: AuditJson };
}

/** What an app passes in. `at` is a Date the app took from its own clock. */
export interface AuditEventInput {
  at: Date;
  actor: { kind: "person" | "system"; id: string };
  action: string;
  subject: { kind: string; id: string; location?: string | null };
  before: AuditState;
  after: AuditState;
  correlationId: string;
  reason?: string | null;
  detail?: { readonly [key: string]: AuditJson };
}

const MAX_EVENT_BYTES = 64 * 1024;
const MAX_ID = 200;
const MAX_REASON = 2000;
const MAX_DEPTH = 32;
// Lower-case tokens: `salary_override.set`, `manager_salary`, `burlington`.
const TOKEN = /^[a-z][a-z0-9_.-]{0,99}$/;
// The correlation ID is a request header up to 200 characters; keep it to
// visible ASCII so it cannot carry whitespace or control characters into a log
// line or an export.
const CORRELATION = /^[\x21-\x7e]{1,200}$/;
const DIGEST = /^[0-9a-f]{64}$/;
// Any C0 control character or DEL. Reason text alone may carry a newline or tab.
const CONTROL = /[\x00-\x1f\x7f]/;
const REASON_CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;
// Same guard as Daily Close's audit detail: the audit row must never become the
// place a secret, a session or a raw provider payload is retained.
const FORBIDDEN_DETAIL_KEY =
  /(^|_|-)(token|secret|password|credential|cookie|authorization|apikey|api_key|normalized_json|raw_json|object_key|object_ref)($|_|-)/i;
const SECRET_CAMEL_KEY = /(token|secret|password|credential|cookie|authorization|apikey)/i;

const INPUT_KEYS = ["at", "actor", "action", "subject", "before", "after", "correlationId", "reason", "detail"];
const EVENT_KEYS = ["shape", "occurredAt", "actor", "action", "subject", "before", "after", "correlationId", "reason", "detail"];

// --- the constructor ---------------------------------------------------------

/**
 * Build a fleet audit event. Pure: the same input always gives the same,
 * deep-frozen event, which shares no objects with the input.
 */
export function createAuditEvent(input: AuditEventInput): AuditEvent {
  const record = plainObject(input, "createAuditEvent takes an object");
  onlyKeys(record, INPUT_KEYS, "createAuditEvent");
  const at = record.at;
  if (!(at instanceof Date)) throw new TypeError("An audit event needs its time as a Date");
  if (!Number.isFinite(at.getTime())) throw new RangeError("An audit event needs a valid time");
  return build(record, at.toISOString());
}

/**
 * Check an event read back from storage or an export file, and return it in
 * the constructor's exact form. Refuses another shape version, a missing or
 * extra part, and a time the constructor would not have written.
 */
export function readAuditEvent(raw: unknown): AuditEvent {
  const record = plainObject(raw, "readAuditEvent takes a parsed event object");
  onlyKeys(record, EVENT_KEYS, "readAuditEvent");
  if (record.shape !== AUDIT_EVENT_SHAPE) {
    throw new RangeError(`An audit event must have shape ${AUDIT_EVENT_SHAPE}`);
  }
  const occurredAt = record.occurredAt;
  if (typeof occurredAt !== "string" || !isCanonicalInstant(occurredAt)) {
    throw new RangeError("A stored audit event needs its time in canonical ISO form");
  }
  return build(record, occurredAt);
}

function build(record: Record<string, unknown>, occurredAt: string): AuditEvent {
  const actor = actorOf(record.actor);
  const action = token(record.action, "action");
  const subject = subjectOf(record.subject);
  const before = stateOf(record.before, "before");
  const after = stateOf(record.after, "after");
  if (before.kind === "none" && after.kind === "none") {
    throw new RangeError("An audit event must record the figure before or after the change");
  }
  const correlationId = record.correlationId;
  if (typeof correlationId !== "string") throw new TypeError("An audit event needs a correlation ID");
  if (!CORRELATION.test(correlationId)) {
    throw new RangeError("An audit event's correlation ID must be 1 to 200 visible ASCII characters");
  }
  const reason = reasonOf(record.reason);
  const detail = detailOf(record.detail);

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

// --- the four states ---------------------------------------------------------

/** The figure itself. `auditValue(null)` is a missing figure, not an absent one. */
export function auditValue(value: AuditJson): AuditState {
  return deepFreeze({ kind: "value", value: jsonCopy(value, "value", 0) });
}

/** A SHA-256 digest of the value's canonical JSON, for a figure the event should not repeat. */
export function auditHash(value: AuditJson): AuditState {
  const copy = jsonCopy(value, "value", 0);
  const digest = crypto.createHash("sha256").update(canonicalJson(copy), "utf8").digest("hex");
  return Object.freeze({ kind: "hash", algorithm: "sha256", digest });
}

/** A reference to an immutable row the app keeps at least as long as the event. */
export function auditRef(ref: string): AuditState {
  return Object.freeze({ kind: "ref", ref: text(ref, "ref", "A reference") });
}

/** Nothing on this side: before a create, or after a removal. */
export const AUDIT_NONE: AuditState = Object.freeze({ kind: "none" });

function stateOf(raw: unknown, side: "before" | "after"): AuditState {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError(`An audit event's ${side} must be a state from auditValue, auditHash, auditRef or AUDIT_NONE`);
  }
  const state = raw as Record<string, unknown>;
  switch (state.kind) {
    case "value":
      onlyKeys(state, ["kind", "value"], side);
      if (!Object.hasOwn(state, "value")) throw new TypeError(`An audit event's ${side} value is missing`);
      return { kind: "value", value: jsonCopy(state.value, side, 0) };
    case "hash":
      onlyKeys(state, ["kind", "algorithm", "digest"], side);
      if (state.algorithm !== "sha256" || typeof state.digest !== "string" || !DIGEST.test(state.digest)) {
        throw new RangeError(`An audit event's ${side} hash must be a lower-case SHA-256 hex digest`);
      }
      return { kind: "hash", algorithm: "sha256", digest: state.digest };
    case "ref":
      onlyKeys(state, ["kind", "ref"], side);
      return { kind: "ref", ref: text(state.ref, side, `An audit event's ${side} reference`) };
    case "none":
      onlyKeys(state, ["kind"], side);
      return { kind: "none" };
    default:
      throw new RangeError(`An audit event's ${side} has an unknown kind`);
  }
}

// --- the parts ---------------------------------------------------------------

function actorOf(raw: unknown): AuditActor {
  const actor = plainObject(raw, "An audit event needs an actor object");
  onlyKeys(actor, ["kind", "id"], "actor");
  const kind = actor.kind as AuditActor["kind"];
  if (kind !== "person" && kind !== "system") {
    throw new RangeError("An audit event's actor must be a person or system");
  }
  return { kind, id: text(actor.id, "actor", "An audit event's actor ID") };
}

function subjectOf(raw: unknown): AuditSubject {
  const subject = plainObject(raw, "An audit event needs a subject object");
  onlyKeys(subject, ["kind", "id", "location"], "subject");
  const location = subject.location;
  return {
    kind: token(subject.kind, "subject kind"),
    id: text(subject.id, "subject", "An audit event's subject ID"),
    location: location === undefined || location === null ? null : token(location, "location"),
  };
}

function reasonOf(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new TypeError("An audit event's reason must be text");
  if (raw.length > MAX_REASON || REASON_CONTROL.test(raw)) {
    throw new RangeError(`An audit event's reason must be at most ${MAX_REASON} characters of text`);
  }
  return raw;
}

function detailOf(raw: unknown): { readonly [key: string]: AuditJson } {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("An audit event's detail must be an object");
  }
  const leak = leakingKey(raw, []);
  if (leak) throw new RangeError(`An audit event's detail must not carry ${leak}`);
  return jsonCopy(raw, "detail", 0) as { readonly [key: string]: AuditJson };
}

function leakingKey(value: unknown, path: string[]): string | null {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = leakingKey(item, [...path, String(index)]);
      if (found) return found;
    }
    return null;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_DETAIL_KEY.test(key) || SECRET_CAMEL_KEY.test(key)) return [...path, key].join(".");
      const found = leakingKey(item, [...path, key]);
      if (found) return found;
    }
  }
  return null;
}

function token(raw: unknown, name: string): string {
  if (typeof raw !== "string") throw new TypeError(`An audit event's ${name} must be text`);
  if (!TOKEN.test(raw)) {
    throw new RangeError(`An audit event's ${name} must be a lower-case token of at most 100 characters`);
  }
  return raw;
}

function text(raw: unknown, name: string, label: string): string {
  if (typeof raw !== "string") throw new TypeError(`${label} (${name}) must be text`);
  if (!raw.trim() || raw.length > MAX_ID || CONTROL.test(raw)) {
    throw new RangeError(`${label} (${name}) must be 1 to ${MAX_ID} characters with no control characters`);
  }
  return raw;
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

// A cycle is refused by the depth limit: it never reaches the bottom.
function jsonCopy(value: unknown, name: string, depth: number): AuditJson {
  if (depth > MAX_DEPTH) throw new RangeError(`An audit event's ${name} is nested too deeply`);
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError(`An audit event's ${name} must hold finite numbers`);
    return value;
  }
  if (typeof value !== "object") {
    throw new TypeError(`An audit event's ${name} must hold only JSON values`);
  }
  if (Array.isArray(value)) {
    const items: AuditJson[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw new TypeError(`An audit event's ${name} must not have holes`);
      items.push(jsonCopy(value[index], name, depth + 1));
    }
    return items;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(`An audit event's ${name} must hold only plain objects`);
  }
  const copy: Record<string, AuditJson> = {};
  for (const [key, item] of Object.entries(value)) {
    copy[key] = jsonCopy(item, name, depth + 1);
  }
  return copy;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

// --- helpers -----------------------------------------------------------------

function plainObject(raw: unknown, message: string): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError(message);
  return raw as Record<string, unknown>;
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new RangeError(`${where} does not take ${key}`);
  }
}

function isCanonicalInstant(value: string): boolean {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

// --- correlation -------------------------------------------------------------

/**
 * The correlation ID for a write made while answering a request: the request
 * ID `installRequestTelemetry` put on the response, the same one every log line
 * for that request carries. Refuses when there is none rather than inventing
 * one, so a missing telemetry install shows up as a failed write in testing.
 * Scheduled work has no request; it passes its own run ID to the constructor.
 */
export function auditCorrelationId(res: Pick<Response, "locals"> | { locals?: unknown }): string {
  const id = requestId(res as Response);
  if (!id) throw new RangeError("No request ID on this response; install request telemetry before the routes");
  return id;
}
