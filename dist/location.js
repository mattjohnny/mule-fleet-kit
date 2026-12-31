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
export function canonicalLocationKey(value) {
    if (typeof value !== "string")
        return "";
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
    if (!token || token === "themule" || token === "mule")
        return "";
    return token;
}
/**
 * Whole-string exact canonical equality between two location values.
 * Empty canonical forms (blank, brand-only, non-string) match nothing,
 * including each other.
 */
export function locationsMatch(a, b) {
    const left = canonicalLocationKey(a);
    if (!left)
        return false;
    return left === canonicalLocationKey(b);
}
function extractGrantKey(entry) {
    if (typeof entry === "string")
        return canonicalLocationKey(entry);
    if (typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        Object.hasOwn(entry, "key")) {
        return canonicalLocationKey(entry.key);
    }
    return "";
}
/**
 * Find the single unambiguous grant matching `requested`, `"all"` when
 * top-level `grants === "all"` and `requested` has a valid non-empty canonical
 * key, or `null` otherwise (failing closed on blank/brand-only targets,
 * malformed `grants`, missing matches, or ambiguous/duplicate matches).
 */
export function findLocationGrant(grants, requested) {
    const target = canonicalLocationKey(requested);
    if (!target)
        return null;
    if (grants === "all")
        return "all";
    if (!Array.isArray(grants))
        return null;
    let matched = null;
    let hasMatch = false;
    for (let i = 0; i < grants.length; i += 1) {
        const grant = grants[i];
        if (extractGrantKey(grant) !== target)
            continue;
        if (hasMatch)
            return null;
        matched = grant;
        hasMatch = true;
    }
    return hasMatch ? matched : null;
}
/**
 * Whether `grants` authorizes `requested`. Equivalent to
 * `findLocationGrant(grants, requested) !== null`.
 */
export function hasLocationAccess(grants, requested) {
    return findLocationGrant(grants, requested) !== null;
}
function buildGrantIndex(grants) {
    const index = new Map();
    for (let i = 0; i < grants.length; i += 1) {
        const key = extractGrantKey(grants[i]);
        if (!key)
            continue;
        if (index.has(key)) {
            index.set(key, AMBIGUOUS);
        }
        else {
            index.set(key, true);
        }
    }
    return index;
}
export function filterGrantedLocations(grants, items, getKey) {
    if (!Array.isArray(items))
        return [];
    if (getKey !== undefined && typeof getKey !== "function")
        return [];
    if (grants === "all") {
        const kept = [];
        for (let i = 0; i < items.length; i += 1) {
            const item = items[i];
            const key = getKey !== undefined ? canonicalLocationKey(getKey(item)) : extractGrantKey(item);
            if (key)
                kept.push(item);
        }
        return kept;
    }
    if (!Array.isArray(grants))
        return [];
    const index = buildGrantIndex(grants);
    const kept = [];
    for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const key = getKey !== undefined ? canonicalLocationKey(getKey(item)) : extractGrantKey(item);
        if (index.get(key) === true)
            kept.push(item);
    }
    return kept;
}
