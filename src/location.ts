// Pure, zero-alias, browser-safe location-key canonicalization and exact
// grant-set matching (fleet day-one standard 1; job #81).
//
// Zero Node built-ins, zero external dependencies, zero role/auth/catalogue/
// Express awareness. Callers pass already-authorized grants (`readonly T[] | "all"`).
//
// Canonicalization matches Daily Close's exact rules so server and browser
// bundles never disagree:
//   1. Non-string inputs (including boxed `new String(...)`) return "" with no coercion.
//   2. NFKD normalize, strip Unicode combining marks (\p{M}), lowercase, replace
//      runs of non-ASCII-alphanumerics with a single space, and trim.
//   3. Strip one leading "the mule " prefix if present.
//   4. Collapse whitespace; reject empty or brand-only tokens ("", "themule", "mule").
//
// Deliberately ZERO aliases and NO alias option: "stcath" stays "stcath",
// "The Mule To Go — Westdale" becomes "togowestdale", and exact canonical
// equality is used everywhere (never substring/prefix containment). Any legacy
// display-name bridge stays local to the calling app.

/** A single location grant: either a location string or an object with a `key` string. */
export type LocationGrant = string | { readonly key: string };

/**
 * Authorized location grants passed by the caller: either a list of grants or
 * the top-level `"all"` sentinel (which still rejects blank/brand-only targets).
 */
export type LocationGrants<T extends LocationGrant = LocationGrant> = readonly T[] | "all";

const COMBINING_MARKS = /\p{M}/gu;
const NON_ALNUM = /[^a-z0-9]+/g;
const WHITESPACE = /\s+/g;
const BRAND_PREFIX = "the mule ";
const AMBIGUOUS = Symbol("ambiguous");

/**
 * Canonicalize a location key or display name to its exact lowercase ASCII
 * `[a-z0-9]+` token, or `""` when blank, brand-only, non-Latin-only, or
 * non-string (zero coercion).
 */
export function canonicalLocationKey(value: unknown): string {
  if (typeof value !== "string") return "";

  let words = value
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(NON_ALNUM, " ")
    .trim();

  if (words.startsWith(BRAND_PREFIX)) {
    words = words.slice(BRAND_PREFIX.length);
  }

  const token = words.replace(WHITESPACE, "");
  if (!token || token === "themule" || token === "mule") return "";
  return token;
}

/**
 * Whole-string exact canonical equality between two location values.
 * Empty canonical forms (blank, brand-only, non-string) match nothing,
 * including each other.
 */
export function locationsMatch(a: unknown, b: unknown): boolean {
  const left = canonicalLocationKey(a);
  if (!left) return false;
  return left === canonicalLocationKey(b);
}

function extractGrantKey(entry: unknown): string {
  if (typeof entry === "string") return canonicalLocationKey(entry);
  if (
    typeof entry === "object" &&
    entry !== null &&
    !Array.isArray(entry) &&
    Object.hasOwn(entry, "key")
  ) {
    return canonicalLocationKey((entry as { readonly key?: unknown }).key);
  }
  return "";
}

/**
 * Find the single unambiguous grant matching `requested`, `"all"` when
 * top-level `grants === "all"` and `requested` has a valid non-empty canonical
 * key, or `null` otherwise (failing closed on blank/brand-only targets,
 * malformed `grants`, missing matches, or ambiguous/duplicate matches).
 */
export function findLocationGrant<T extends LocationGrant>(
  grants: LocationGrants<T>,
  requested: unknown,
): T | "all" | null {
  const target = canonicalLocationKey(requested);
  if (!target) return null;

  if (grants === "all") return "all";
  if (!Array.isArray(grants)) return null;

  let matched: T | null = null;
  let hasMatch = false;
  for (let i = 0; i < grants.length; i += 1) {
    const grant = grants[i];
    if (extractGrantKey(grant) !== target) continue;
    if (hasMatch) return null;
    matched = grant;
    hasMatch = true;
  }
  return hasMatch ? matched : null;
}

/**
 * Whether `grants` authorizes `requested`. Equivalent to
 * `findLocationGrant(grants, requested) !== null`.
 */
export function hasLocationAccess(grants: LocationGrants, requested: unknown): boolean {
  return findLocationGrant(grants, requested) !== null;
}

function buildGrantIndex(grants: readonly unknown[]): Map<string, true | typeof AMBIGUOUS> {
  const index = new Map<string, true | typeof AMBIGUOUS>();
  for (let i = 0; i < grants.length; i += 1) {
    const key = extractGrantKey(grants[i]);
    if (!key) continue;
    if (index.has(key)) {
      index.set(key, AMBIGUOUS);
    } else {
      index.set(key, true);
    }
  }
  return index;
}

/**
 * Filter `items` to those authorized by `grants`, preserving input order and
 * sharing `findLocationGrant`'s fail-closed ambiguity semantics via an internal
 * O(1) `Map` index built once per call.
 */
export function filterGrantedLocations<T extends LocationGrant>(
  grants: LocationGrants,
  items: readonly T[],
): T[];
export function filterGrantedLocations<T>(
  grants: LocationGrants,
  items: readonly T[],
  getKey: (item: T) => unknown,
): T[];
export function filterGrantedLocations<T>(
  grants: LocationGrants,
  items: readonly T[],
  getKey?: (item: T) => unknown,
): T[] {
  if (!Array.isArray(items)) return [];
  if (getKey !== undefined && typeof getKey !== "function") return [];

  if (grants === "all") {
    const kept: T[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const key = getKey !== undefined ? canonicalLocationKey(getKey(item)) : extractGrantKey(item);
      if (key) kept.push(item);
    }
    return kept;
  }

  if (!Array.isArray(grants)) return [];

  const index = buildGrantIndex(grants);
  const kept: T[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const key = getKey !== undefined ? canonicalLocationKey(getKey(item)) : extractGrantKey(item);
    if (index.get(key) === true) kept.push(item);
  }
  return kept;
}
