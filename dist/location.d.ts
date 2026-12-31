/** A single location grant: either a location string or an object with a `key` string. */
export type LocationGrant = string | {
    readonly key: string;
};
/**
 * Authorized location grants passed by the caller: either a list of grants or
 * the top-level `"all"` sentinel (which still rejects blank/brand-only targets).
 */
export type LocationGrants<T extends LocationGrant = LocationGrant> = readonly T[] | "all";
/**
 * Canonicalize a location key or display name to its exact lowercase ASCII
 * `[a-z0-9]+` token, or `""` when blank, brand-only, non-Latin-only, or
 * non-string (zero coercion).
 */
export declare function canonicalLocationKey(value: unknown): string;
/**
 * Whole-string exact canonical equality between two location values.
 * Empty canonical forms (blank, brand-only, non-string) match nothing,
 * including each other.
 */
export declare function locationsMatch(a: unknown, b: unknown): boolean;
/**
 * Find the single unambiguous grant matching `requested`, `"all"` when
 * top-level `grants === "all"` and `requested` has a valid non-empty canonical
 * key, or `null` otherwise (failing closed on blank/brand-only targets,
 * malformed `grants`, missing matches, or ambiguous/duplicate matches).
 */
export declare function findLocationGrant<T extends LocationGrant>(grants: LocationGrants<T>, requested: unknown): T | "all" | null;
/**
 * Whether `grants` authorizes `requested`. Equivalent to
 * `findLocationGrant(grants, requested) !== null`.
 */
export declare function hasLocationAccess(grants: LocationGrants, requested: unknown): boolean;
/**
 * Filter `items` to those authorized by `grants`, preserving input order and
 * sharing `findLocationGrant`'s fail-closed ambiguity semantics via an internal
 * O(1) `Map` index built once per call.
 */
export declare function filterGrantedLocations<T extends LocationGrant>(grants: LocationGrants, items: readonly T[]): T[];
export declare function filterGrantedLocations<T>(grants: LocationGrants, items: readonly T[], getKey: (item: T) => unknown): T[];
