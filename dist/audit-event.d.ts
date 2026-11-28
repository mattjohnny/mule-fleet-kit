import type { Response } from "express";
/** The version of this shape. A stored event names it; a reader refuses any other. */
export declare const AUDIT_EVENT_SHAPE = "mule.audit-event/1";
/** A value JSON carries faithfully: no undefined, NaN, Infinity, -0, Date, bigint or class instance. */
export type AuditJson = null | boolean | number | string | readonly AuditJson[] | {
    readonly [key: string]: AuditJson;
};
/**
 * One figure: whole cents (or a whole count, or hundredths) as a safe integer;
 * an exact decimal string for a whole number beyond 2^53; or null when the
 * figure is missing — never 0 (day-one standard 28).
 */
export type AuditNumber = number | string | null;
/** One figure, or a plain object of named figures (`{ cents, count }`). */
export type AuditFigure = AuditNumber | {
    readonly [name: string]: AuditNumber;
};
/**
 * One side of a change: the real figure, or `none` when there was nothing on
 * that side — before a create, or after a removal. Never both `none`.
 */
export type AuditState = {
    readonly kind: "value";
    readonly value: AuditFigure;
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
        location?: string | null | undefined;
    };
    before: AuditState;
    after: AuditState;
    correlationId: string;
    reason?: string | null | undefined;
    detail?: {
        readonly [key: string]: AuditJson;
    } | undefined;
}
/**
 * A SHA-256 digest of a payload's canonical JSON, for `detail`. A type alias,
 * not an interface, so it is assignable inside `detail` without a cast.
 */
export type AuditDigest = {
    readonly algorithm: "sha256";
    readonly digest: string;
};
/**
 * Build a fleet audit event. Pure: the same input always gives the same,
 * deep-frozen event, which shares no objects with the input.
 */
export declare function createAuditEvent(input: AuditEventInput): AuditEvent;
/**
 * Check an event read back from storage or an export file, and return it in
 * the constructor's exact form. Every part must be present: a reader never
 * fills one in. Refuses another shape version, an extra part, and a time the
 * constructor would not have written.
 */
export declare function readAuditEvent(raw: unknown): AuditEvent;
/** The real figure. `auditValue(null)` is a missing figure, not an absent one. */
export declare function auditValue(value: AuditFigure): AuditState;
/** Nothing on this side: before a create, or after a removal. */
export declare const AUDIT_NONE: AuditState;
/**
 * A SHA-256 digest of a payload's canonical JSON, for putting a large
 * non-money payload in `detail` without repeating it. A digest proves the
 * payload was not changed; it does not hide it — a short or guessable payload
 * can be recovered by trying candidates. Never use it for a figure.
 */
export declare function auditHash(value: AuditJson): AuditDigest;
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
 *
 * The ID is the one telemetry kept for this response, which the log line and
 * the response header carry. If middleware registered after telemetry has since
 * put a different ID on `res.locals.requestId`, the write is refused: the
 * event must never name a request the log does not.
 */
export declare function auditCorrelationId(res: Pick<Response, "locals"> | {
    locals?: unknown;
}): string;
