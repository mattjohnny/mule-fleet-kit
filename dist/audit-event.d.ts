import type { Response } from "express";
/** The version of this shape. A stored event names it; a reader refuses any other. */
export declare const AUDIT_EVENT_SHAPE = "mule.audit-event/1";
/** A value JSON carries faithfully: no undefined, NaN, Infinity, Date, bigint or class instance. */
export type AuditJson = null | boolean | number | string | readonly AuditJson[] | {
    readonly [key: string]: AuditJson;
};
/**
 * One side of a change. A figure that was missing is `value: null` — a missing
 * figure is never 0 (day-one standard 28). `none` means there was nothing on
 * that side: before a create, or after a removal. `hash` stands in for a value
 * the event should not repeat in full; `ref` names an immutable row the app
 * keeps at least as long as this event.
 */
export type AuditState = {
    readonly kind: "value";
    readonly value: AuditJson;
} | {
    readonly kind: "hash";
    readonly algorithm: "sha256";
    readonly digest: string;
} | {
    readonly kind: "ref";
    readonly ref: string;
} | {
    readonly kind: "none";
};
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
    readonly detail: {
        readonly [key: string]: AuditJson;
    };
}
/** What an app passes in. `at` is a Date the app took from its own clock. */
export interface AuditEventInput {
    at: Date;
    actor: {
        kind: "person" | "system";
        id: string;
    };
    action: string;
    subject: {
        kind: string;
        id: string;
        location?: string | null;
    };
    before: AuditState;
    after: AuditState;
    correlationId: string;
    reason?: string | null;
    detail?: {
        readonly [key: string]: AuditJson;
    };
}
/**
 * Build a fleet audit event. Pure: the same input always gives the same,
 * deep-frozen event, which shares no objects with the input.
 */
export declare function createAuditEvent(input: AuditEventInput): AuditEvent;
/**
 * Check an event read back from storage or an export file, and return it in
 * the constructor's exact form. Refuses another shape version, a missing or
 * extra part, and a time the constructor would not have written.
 */
export declare function readAuditEvent(raw: unknown): AuditEvent;
/** The figure itself. `auditValue(null)` is a missing figure, not an absent one. */
export declare function auditValue(value: AuditJson): AuditState;
/** A SHA-256 digest of the value's canonical JSON, for a figure the event should not repeat. */
export declare function auditHash(value: AuditJson): AuditState;
/** A reference to an immutable row the app keeps at least as long as the event. */
export declare function auditRef(ref: string): AuditState;
/** Nothing on this side: before a create, or after a removal. */
export declare const AUDIT_NONE: AuditState;
/**
 * The one serialization of an event for storage, export and hashing: keys in
 * sorted order, no whitespace. Two equal events always give the same string.
 */
export declare function canonicalAuditJson(event: AuditEvent): string;
/**
 * The correlation ID for a write made while answering a request: the request
 * ID `installRequestTelemetry` put on the response, the same one every log line
 * for that request carries. Refuses when there is none rather than inventing
 * one, so a missing telemetry install shows up as a failed write in testing.
 * Scheduled work has no request; it passes its own run ID to the constructor.
 */
export declare function auditCorrelationId(res: Pick<Response, "locals"> | {
    locals?: unknown;
}): string;
