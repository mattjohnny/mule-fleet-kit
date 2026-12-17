import crypto from "node:crypto";
import type { CookieOptions, NextFunction, Request, RequestHandler, Response } from "express";
import type { CallerKey } from "./caller-attribution.js";

// --- Internal validation helpers ---------------------------------------------

function own<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function assertOptionsObject<T extends object>(
  options: T | undefined,
  label: string,
): T {
  if (options === undefined) return {} as T;
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError(`${label} options must be an object.`);
  }
  return options;
}

function assertRequiredOptionsObject<T extends object>(
  options: T,
  label: string,
): T {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError(`${label} requires an options object.`);
  }
  return options;
}

// --- Environment & Cookies ---------------------------------------------------

export const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export type SessionCookieSameSite = "Strict" | "Lax";
export type SessionCookiePriority = "low" | "medium" | "high";
export type CookieDuplicatePolicy = "differing" | "any";

export interface SessionCookieOptionsInput {
  secure?: boolean;
  sameSite?: SessionCookieSameSite;
  maxAgeMs?: number;
  priority?: SessionCookiePriority;
}

export interface SerializeSessionCookieOptions {
  baseName: string;
  token: string;
  secure?: boolean;
  sameSite?: SessionCookieSameSite;
  maxAgeMs?: number;
  maxAgeSeconds?: number;
}

export interface SerializeExpiredSessionCookieOptions {
  baseName: string;
  secure?: boolean;
  sameSite?: SessionCookieSameSite;
  useHostPrefix?: boolean;
}

export interface SerializeExpiredSessionCookiesOptions {
  baseName: string;
  secure?: boolean;
  sameSite?: SessionCookieSameSite;
}

export interface ReadCookieOptions {
  rejectDuplicates?: CookieDuplicatePolicy;
}

export interface ReadSessionCookieOptions {
  secure?: boolean;
  allowLegacyFallback?: boolean;
  rejectDuplicates?: CookieDuplicatePolicy;
}

// RFC 6265 §4.1.1 cookie-name token (RFC 2616 token).
const COOKIE_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_PREFIX_GUARD = /^__(?:host|secure)-/i;
const HEADER_CONTROL_CHARS = /[\r\n\0]/;
const VALID_PRIORITIES = new Set<string>(["low", "medium", "high"]);

function assertCookieTokenName(name: string): void {
  if (typeof name !== "string" || !COOKIE_NAME_TOKEN.test(name)) {
    throw new RangeError("Cookie name must be a non-empty RFC 6265 token.");
  }
}

function assertCookieBaseName(baseName: string): void {
  assertCookieTokenName(baseName);
  if (COOKIE_PREFIX_GUARD.test(baseName)) {
    throw new RangeError("Session cookie baseName must not already start with __Host- or __Secure-.");
  }
}

function assertSameSite(sameSite: SessionCookieSameSite | undefined): SessionCookieSameSite {
  const resolved = sameSite ?? "Strict";
  if (resolved !== "Strict" && resolved !== "Lax") {
    throw new RangeError("Session cookie sameSite must be \"Strict\" or \"Lax\".");
  }
  return resolved;
}

function assertNonNegativeSafeInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative integer.`);
  }
  return value;
}

function assertPositiveSafeInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a finite integer >= 1.`);
  }
  return value;
}

function assertDuplicatePolicy(policy: CookieDuplicatePolicy | undefined): CookieDuplicatePolicy {
  const resolved = policy ?? "differing";
  if (resolved !== "differing" && resolved !== "any") {
    throw new RangeError("rejectDuplicates must be \"differing\" or \"any\".");
  }
  return resolved;
}

export function isProductionEnvironment(env?: NodeJS.ProcessEnv): boolean {
  const source = env ?? process.env;
  return source.NODE_ENV === "production" || Boolean(source.RENDER);
}

export function isSecureRequest(req: Request, env?: NodeJS.ProcessEnv): boolean {
  return Boolean(req.secure) || isProductionEnvironment(env);
}

export function sessionCookieName(
  baseName: string,
  secure: boolean = isProductionEnvironment(),
): string {
  assertCookieBaseName(baseName);
  return secure ? `__Host-${baseName}` : baseName;
}

export function sessionCookieOptions(options?: SessionCookieOptionsInput): CookieOptions {
  const opts = assertOptionsObject(options, "sessionCookieOptions");
  const secure = own(opts, "secure") ?? isProductionEnvironment();
  const sameSite = assertSameSite(own(opts, "sameSite"));
  const maxAge = assertNonNegativeSafeInteger(
    own(opts, "maxAgeMs") ?? DEFAULT_SESSION_TTL_MS,
    "maxAgeMs",
  );
  const priority = own(opts, "priority");
  if (priority !== undefined && !VALID_PRIORITIES.has(priority)) {
    throw new RangeError("priority must be \"low\", \"medium\", or \"high\".");
  }
  const cookieOptions: CookieOptions = {
    httpOnly: true,
    secure,
    sameSite: sameSite.toLowerCase() as "strict" | "lax",
    maxAge,
    path: "/",
  };
  if (priority !== undefined) {
    cookieOptions.priority = priority;
  }
  return cookieOptions;
}

export function serializeSessionCookie(options: SerializeSessionCookieOptions): string {
  const opts = assertRequiredOptionsObject(options, "serializeSessionCookie");
  const secure = own(opts, "secure") ?? isProductionEnvironment();
  const name = sessionCookieName(own(opts, "baseName") as string, secure);
  const token = own(opts, "token");
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    HEADER_CONTROL_CHARS.test(token)
  ) {
    throw new RangeError("Session token must be a non-empty string without CR, LF, or NUL.");
  }
  const sameSite = assertSameSite(own(opts, "sameSite"));
  const rawMaxAgeMs = own(opts, "maxAgeMs");
  if (rawMaxAgeMs !== undefined) {
    assertNonNegativeSafeInteger(rawMaxAgeMs, "maxAgeMs");
  }
  const rawMaxAgeSeconds = own(opts, "maxAgeSeconds");
  const maxAgeSeconds =
    rawMaxAgeSeconds !== undefined
      ? assertNonNegativeSafeInteger(rawMaxAgeSeconds, "maxAgeSeconds")
      : Math.floor((rawMaxAgeMs ?? DEFAULT_SESSION_TTL_MS) / 1000);
  const secureAttr = secure ? "; Secure" : "";
  return `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly${secureAttr}; SameSite=${sameSite}; Max-Age=${maxAgeSeconds}`;
}

export function serializeExpiredSessionCookie(
  options: SerializeExpiredSessionCookieOptions,
): string {
  const opts = assertRequiredOptionsObject(options, "serializeExpiredSessionCookie");
  const secure = own(opts, "secure") ?? isProductionEnvironment();
  const baseName = own(opts, "baseName") as string;
  assertCookieBaseName(baseName);
  const useHostPrefix = own(opts, "useHostPrefix");
  if (useHostPrefix === true && !secure) {
    throw new RangeError("__Host- cookies require Secure.");
  }
  const sameSite = assertSameSite(own(opts, "sameSite"));
  const name =
    useHostPrefix === false
      ? baseName
      : sessionCookieName(baseName, secure);
  const secureAttr = secure ? "; Secure" : "";
  return `${name}=; Path=/; HttpOnly${secureAttr}; SameSite=${sameSite}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

export function serializeExpiredSessionCookies(
  options: SerializeExpiredSessionCookiesOptions,
): string[] {
  const opts = assertRequiredOptionsObject(options, "serializeExpiredSessionCookies");
  const baseName = own(opts, "baseName") as string;
  const secure = own(opts, "secure") ?? isProductionEnvironment();
  const sameSite = assertSameSite(own(opts, "sameSite"));
  const cookies = [
    serializeExpiredSessionCookie({
      baseName,
      secure: false,
      sameSite,
      useHostPrefix: false,
    }),
  ];
  if (secure) {
    cookies.push(
      serializeExpiredSessionCookie({
        baseName,
        secure: true,
        sameSite,
        useHostPrefix: true,
      }),
    );
  }
  return cookies;
}

function cookieHeaderString(reqOrHeader: Request | string | undefined): string | null {
  if (reqOrHeader === undefined || reqOrHeader === null) return null;
  if (typeof reqOrHeader === "string") return reqOrHeader;
  const raw: unknown = reqOrHeader.headers?.cookie;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string").join("; ");
  }
  return null;
}

function findRawCookieEntries(header: string, name: string): string[] {
  const matches: string[] = [];
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at < 1) continue;
    const key = part.slice(0, at).trim();
    if (key !== name) continue;
    matches.push(part.slice(at + 1).trim());
  }
  return matches;
}

export function readCookie(
  reqOrHeader: Request | string | undefined,
  name: string,
  options?: ReadCookieOptions,
): string | null {
  const opts = assertOptionsObject(options, "readCookie");
  assertCookieTokenName(name);
  const rejectDuplicates = assertDuplicatePolicy(own(opts, "rejectDuplicates"));
  const header = cookieHeaderString(reqOrHeader);
  if (!header) return null;

  const matches = findRawCookieEntries(header, name);
  if (matches.length === 0) return null;
  if (rejectDuplicates === "any" && matches.length !== 1) return null;

  const decoded: string[] = [];
  for (const raw of matches) {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (value.length === 0) return null;
    decoded.push(value);
  }
  if (rejectDuplicates === "differing" && decoded.some((value) => value !== decoded[0])) {
    return null;
  }
  return decoded[0];
}

export function readSessionCookie(
  reqOrHeader: Request | string | undefined,
  baseName: string,
  options?: ReadSessionCookieOptions,
): string | null {
  const opts = assertOptionsObject(options, "readSessionCookie");
  assertCookieBaseName(baseName);
  const rejectDuplicates = assertDuplicatePolicy(own(opts, "rejectDuplicates"));
  if (own(opts, "allowLegacyFallback") === true) {
    const header = cookieHeaderString(reqOrHeader);
    if (!header) return null;
    const hostName = `__Host-${baseName}`;
    // If ANY __Host- entry exists (even malformed, empty, or duplicated), fail
    // closed against __Host- alone and NEVER fall back to the legacy cookie.
    if (findRawCookieEntries(header, hostName).length > 0) {
      return readCookie(header, hostName, { rejectDuplicates });
    }
    return readCookie(header, baseName, { rejectDuplicates });
  }
  const secure = own(opts, "secure") ?? isProductionEnvironment();
  return readCookie(reqOrHeader, sessionCookieName(baseName, secure), { rejectDuplicates });
}

// --- Origin & Same-Origin Verification ---------------------------------------

export const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export interface RequestCameFromOptions {
  allowRefererFallback?: boolean;
}

export interface SameOriginOptions {
  appUrls?: string | readonly string[];
  allowRequestHost?: boolean;
  allowRefererFallback?: boolean;
  allowSecFetchSiteFallback?: boolean;
}

export interface SameOriginMiddlewareOptions extends SameOriginOptions {
  exemptPaths?: readonly string[];
  errorMessage?: string;
  errorCode?: string;
  noStoreOnReject?: boolean;
}

const ORIGIN_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EDGE_WHITESPACE = /^\s|\s$/;
const HOST_DISALLOWED_CHARS = /[\s\u0000-\u001f\u007f/\\@?#]/;

export function isSafeHttpMethod(method: string): boolean {
  return typeof method === "string" && SAFE_HTTP_METHODS.has(method.toUpperCase());
}

export function normalizeOrigin(value: string | undefined): string | null {
  if (typeof value !== "string" || value.length === 0 || value === "null") return null;
  if (EDGE_WHITESPACE.test(value) || ORIGIN_CONTROL_CHARS.test(value)) return null;
  const schemeEnd = value.indexOf("://");
  if (schemeEnd === -1) return null;
  const afterScheme = value.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#\\]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authority.includes("@")) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (parsed.hostname === "" || parsed.origin === "null") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function requestOriginIs(req: Request, trustedUrl: string): boolean {
  const expected = normalizeOrigin(trustedUrl);
  const rawOrigin = req.get("origin");
  return Boolean(expected && rawOrigin && rawOrigin === expected);
}

export function requestCameFrom(
  req: Request,
  trustedUrl: string,
  options?: RequestCameFromOptions,
): boolean {
  const opts = assertOptionsObject(options, "requestCameFrom");
  const expected = normalizeOrigin(trustedUrl);
  if (!expected) return false;
  const rawOrigin = req.get("origin");
  if (rawOrigin !== undefined) {
    return rawOrigin === expected;
  }
  if (own(opts, "allowRefererFallback") === true) {
    return normalizeOrigin(req.get("referer")) === expected;
  }
  return false;
}

function originFromRequestHost(req: Request): string | null {
  const host = req.get("host");
  const protocol = req.protocol;
  if (typeof host !== "string" || host.length === 0) return null;
  if (protocol !== "http" && protocol !== "https") return null;
  if (HOST_DISALLOWED_CHARS.test(host)) return null;
  try {
    const parsed = new URL(`${protocol}://${host}`);
    if (parsed.protocol !== `${protocol}:`) return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;
    if (parsed.hostname === "" || parsed.origin === "null") return null;
    const loweredHost = host.toLowerCase();
    const defaultPort = protocol === "https" ? "443" : "80";
    if (
      loweredHost !== parsed.host &&
      loweredHost !== `${parsed.hostname}:${defaultPort}`
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function requestIsSameOrigin(req: Request, options?: SameOriginOptions): boolean {
  const opts = assertOptionsObject(options, "requestIsSameOrigin");
  const secFetchSites = (req.get("sec-fetch-site") || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (secFetchSites.includes("cross-site")) {
    return false;
  }
  const expected = new Set<string>();
  const rawAppUrls = own(opts, "appUrls");
  if (typeof rawAppUrls === "string") {
    const normalized = normalizeOrigin(rawAppUrls);
    if (normalized) expected.add(normalized);
  } else if (Array.isArray(rawAppUrls)) {
    for (const candidate of rawAppUrls) {
      const normalized = normalizeOrigin(candidate);
      if (normalized) expected.add(normalized);
    }
  }
  const allowRequestHost = own(opts, "allowRequestHost") ?? rawAppUrls === undefined;
  if (allowRequestHost) {
    const hostOrigin = originFromRequestHost(req);
    if (hostOrigin) expected.add(hostOrigin);
  }
  if (expected.size === 0) return false;

  const rawOrigin = req.get("origin");
  if (rawOrigin !== undefined) {
    return expected.has(rawOrigin);
  }
  if (own(opts, "allowRefererFallback") === true) {
    const rawReferer = req.get("referer");
    if (rawReferer !== undefined) {
      const normalizedReferer = normalizeOrigin(rawReferer);
      return Boolean(normalizedReferer && expected.has(normalizedReferer));
    }
  }
  if (own(opts, "allowSecFetchSiteFallback") === true) {
    return (
      secFetchSites.length === 1 &&
      (secFetchSites[0] === "same-origin" || secFetchSites[0] === "none")
    );
  }
  return false;
}

export function createSameOriginMiddleware(
  options?: SameOriginMiddlewareOptions,
): RequestHandler {
  const opts = assertOptionsObject(options, "createSameOriginMiddleware");
  const rawExemptPaths = own(opts, "exemptPaths");
  if (
    rawExemptPaths !== undefined &&
    (!Array.isArray(rawExemptPaths) ||
      rawExemptPaths.some((entry) => typeof entry !== "string" || entry.length === 0))
  ) {
    throw new TypeError("exemptPaths must be an array of non-empty strings.");
  }
  const exemptPaths = new Set(rawExemptPaths ?? []);
  const errorMessage = own(opts, "errorMessage") ?? "Cross-site request blocked.";
  if (typeof errorMessage !== "string" || errorMessage.length === 0) {
    throw new TypeError("errorMessage must be a non-empty string.");
  }
  const errorCode = own(opts, "errorCode");
  if (errorCode !== undefined && (typeof errorCode !== "string" || errorCode.length === 0)) {
    throw new TypeError("errorCode must be a non-empty string when provided.");
  }
  const noStoreOnReject = own(opts, "noStoreOnReject") === true;
  const originOptions: SameOriginOptions = {
    appUrls: own(opts, "appUrls"),
    allowRequestHost: own(opts, "allowRequestHost"),
    allowRefererFallback: own(opts, "allowRefererFallback"),
    allowSecFetchSiteFallback: own(opts, "allowSecFetchSiteFallback"),
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    if (isSafeHttpMethod(req.method) || exemptPaths.has(req.path)) {
      next();
      return;
    }
    if (requestIsSameOrigin(req, originOptions)) {
      next();
      return;
    }
    if (noStoreOnReject) {
      res.setHeader("Cache-Control", "no-store");
    }
    res.status(403).json(
      errorCode ? { error: errorMessage, code: errorCode } : { error: errorMessage },
    );
  };
}

// --- Rate-Limiter Factory (#61-safe) -----------------------------------------

export type RateLimitRejectScope = "caller" | "global" | "capacity";

export interface RateLimitRejectInfo {
  scope: RateLimitRejectScope;
  retryAfterSeconds: number;
}

export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  globalMax?: number | null;
  keyGenerator: CallerKey;
  message?: string;
  maxKeys?: number;
  now?: () => number;
  onReject?: (req: Request, res: Response, info: RateLimitRejectInfo) => void;
}

const DEFAULT_RATE_LIMIT_MAX_KEYS = 10_000;
const DEFAULT_RATE_LIMIT_MESSAGE = "Too many attempts. Try again shortly.";

export function createRateLimiter(options: RateLimiterOptions): RequestHandler {
  const opts = assertRequiredOptionsObject(options, "createRateLimiter");
  const windowMs = assertPositiveSafeInteger(own(opts, "windowMs") as number, "windowMs");
  const max = assertPositiveSafeInteger(own(opts, "max") as number, "max");
  const rawGlobalMax = own(opts, "globalMax");
  let effectiveGlobalMax: number | null;
  if (rawGlobalMax === null) {
    effectiveGlobalMax = null;
  } else if (rawGlobalMax === undefined) {
    effectiveGlobalMax = assertPositiveSafeInteger(max * 100, "globalMax");
  } else {
    effectiveGlobalMax = assertPositiveSafeInteger(rawGlobalMax, "globalMax");
  }
  const maxKeys = assertPositiveSafeInteger(
    own(opts, "maxKeys") ?? DEFAULT_RATE_LIMIT_MAX_KEYS,
    "maxKeys",
  );
  const keyGenerator = own(opts, "keyGenerator");
  if (typeof keyGenerator !== "function") {
    throw new TypeError("keyGenerator must be a function.");
  }
  const rawNow = own(opts, "now");
  if (rawNow !== undefined && typeof rawNow !== "function") {
    throw new TypeError("now must be a function.");
  }
  const clock = rawNow ?? Date.now;
  const onReject = own(opts, "onReject");
  if (onReject !== undefined && typeof onReject !== "function") {
    throw new TypeError("onReject must be a function.");
  }
  const message = own(opts, "message") ?? DEFAULT_RATE_LIMIT_MESSAGE;
  if (typeof message !== "string" || message.length === 0) {
    throw new TypeError("message must be a non-empty string.");
  }

  const attempts = new Map<string, { count: number; resetAt: number }>();
  let globalCount = 0;
  let globalResetAt = Number.NEGATIVE_INFINITY;

  const refuse = (
    req: Request,
    res: Response,
    scope: RateLimitRejectScope,
    resetAt: number,
    currentNow: number,
  ): void => {
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - currentNow) / 1000));
    if (onReject !== undefined) {
      try {
        onReject(req, res, { scope, retryAfterSeconds });
      } catch {
        // Never let an observer failure bypass the 429 refusal.
      }
    }
    if (!res.headersSent) {
      res.setHeader("Retry-After", String(retryAfterSeconds));
      res.status(429).json({ error: message });
    }
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    const currentNow = clock();
    if (globalResetAt <= currentNow) {
      globalCount = 0;
      globalResetAt = currentNow + windowMs;
    }

    const key = String(keyGenerator(req));
    const existing = attempts.get(key);
    const live = existing && existing.resetAt > currentNow ? existing : undefined;

    // #61 ordering: check caller limit BEFORE incrementing globalCount so a
    // noisy or hostile caller cannot exhaust the shared budget for everyone else.
    if (live && live.count >= max) {
      refuse(req, res, "caller", live.resetAt, currentNow);
      return;
    }

    // Check global ceiling BEFORE inserting or updating any caller bucket.
    if (effectiveGlobalMax !== null && globalCount >= effectiveGlobalMax) {
      refuse(req, res, "global", globalResetAt, currentNow);
      return;
    }

    // Bound map memory: sweep expired keys before failing closed on capacity.
    if (!live && attempts.size >= maxKeys) {
      for (const [candidate, value] of attempts) {
        if (value.resetAt <= currentNow) attempts.delete(candidate);
      }
      if (attempts.size >= maxKeys) {
        refuse(req, res, "capacity", globalResetAt, currentNow);
        return;
      }
    }

    const entry = live ?? { count: 0, resetAt: currentNow + windowMs };
    entry.count += 1;
    attempts.set(key, entry);
    globalCount += 1;
    next();
  };
}

// --- Security Headers & CSP --------------------------------------------------

export type CspPreset = "browser" | "api";

export type CspDirectiveKey =
  | "defaultSrc"
  | "scriptSrc"
  | "scriptSrcAttr"
  | "styleSrc"
  | "styleSrcElem"
  | "styleSrcAttr"
  | "imgSrc"
  | "fontSrc"
  | "connectSrc"
  | "frameSrc"
  | "workerSrc"
  | "objectSrc"
  | "baseUri"
  | "formAction"
  | "frameAncestors"
  | "upgradeInsecureRequests";

export interface CspOptions {
  preset?: CspPreset;
  extend?: Partial<Record<CspDirectiveKey, readonly string[]>>;
  directives?: Partial<Record<CspDirectiveKey, readonly string[] | null>>;
}

export type CrossOriginOpenerPolicy =
  | "same-origin"
  | "same-origin-allow-popups"
  | "unsafe-none";

export type CrossOriginResourcePolicy = "same-origin" | "same-site" | "cross-origin";

export type ReferrerPolicy =
  | "no-referrer"
  | "same-origin"
  | "strict-origin"
  | "strict-origin-when-cross-origin"
  | "origin"
  | "origin-when-cross-origin";

export type XFrameOptions = "DENY" | "SAMEORIGIN";

export interface SecurityHeadersOptions {
  csp?: CspOptions;
  coop?: CrossOriginOpenerPolicy | false;
  corp?: CrossOriginResourcePolicy | false;
  permissionsPolicy?: string | false;
  referrerPolicy?: ReferrerPolicy;
  xFrameOptions?: XFrameOptions | false;
  permittedCrossDomainPolicies?: "none";
  hsts?: boolean;
}

const CSP_DIRECTIVE_NAMES = new Map<string, string>([
  ["defaultSrc", "default-src"],
  ["scriptSrc", "script-src"],
  ["scriptSrcAttr", "script-src-attr"],
  ["styleSrc", "style-src"],
  ["styleSrcElem", "style-src-elem"],
  ["styleSrcAttr", "style-src-attr"],
  ["imgSrc", "img-src"],
  ["fontSrc", "font-src"],
  ["connectSrc", "connect-src"],
  ["frameSrc", "frame-src"],
  ["workerSrc", "worker-src"],
  ["objectSrc", "object-src"],
  ["baseUri", "base-uri"],
  ["formAction", "form-action"],
  ["frameAncestors", "frame-ancestors"],
  ["upgradeInsecureRequests", "upgrade-insecure-requests"],
]);

const NO_UNSAFE_DIRECTIVES = new Set<string>([
  "defaultSrc",
  "scriptSrc",
  "scriptSrcAttr",
  "styleSrc",
  "styleSrcElem",
  "styleSrcAttr",
]);

const FORBIDDEN_UNSAFE_TOKENS = new Set<string>(["'unsafe-inline'", "'unsafe-eval'"]);
const CSP_TOKEN_FORBIDDEN_CHARS = /[\s\r\n\0;,]/;

const BROWSER_DEFAULT_CSP: ReadonlyArray<readonly [CspDirectiveKey, readonly string[]]> = [
  ["defaultSrc", ["'self'"]],
  ["scriptSrc", ["'self'"]],
  ["scriptSrcAttr", ["'none'"]],
  ["styleSrc", ["'self'"]],
  ["imgSrc", ["'self'", "data:"]],
  ["fontSrc", ["'self'", "data:"]],
  ["connectSrc", ["'self'"]],
  ["objectSrc", ["'none'"]],
  ["baseUri", ["'self'"]],
  ["formAction", ["'self'"]],
  ["frameAncestors", ["'none'"]],
];

const API_DEFAULT_CSP: ReadonlyArray<readonly [CspDirectiveKey, readonly string[]]> = [
  ["defaultSrc", ["'none'"]],
  ["frameAncestors", ["'none'"]],
];

const VALID_COOP = new Set<string>(["same-origin", "same-origin-allow-popups", "unsafe-none"]);
const VALID_CORP = new Set<string>(["same-origin", "same-site", "cross-origin"]);
const VALID_REFERRER = new Set<string>([
  "no-referrer",
  "same-origin",
  "strict-origin",
  "strict-origin-when-cross-origin",
  "origin",
  "origin-when-cross-origin",
]);
const VALID_X_FRAME = new Set<string>(["DENY", "SAMEORIGIN"]);

function validateCspToken(directiveKey: string, token: unknown): string {
  if (typeof token !== "string" || token.length === 0 || CSP_TOKEN_FORBIDDEN_CHARS.test(token)) {
    throw new RangeError(`Invalid CSP token for ${directiveKey}.`);
  }
  if (
    NO_UNSAFE_DIRECTIVES.has(directiveKey) &&
    FORBIDDEN_UNSAFE_TOKENS.has(token.toLowerCase())
  ) {
    throw new RangeError(`${token} is forbidden in ${CSP_DIRECTIVE_NAMES.get(directiveKey)}.`);
  }
  return token;
}

export function createCspNonce(): string {
  return crypto.randomBytes(18).toString("base64");
}

export function buildContentSecurityPolicy(options?: CspOptions): string {
  const opts = assertOptionsObject(options, "buildContentSecurityPolicy");
  const preset = own(opts, "preset") ?? "browser";
  if (preset !== "browser" && preset !== "api") {
    throw new RangeError("CSP preset must be \"browser\" or \"api\".");
  }

  const baseEntries = preset === "api" ? API_DEFAULT_CSP : BROWSER_DEFAULT_CSP;
  const active = new Map<string, string[]>();
  for (const [key, tokens] of baseEntries) {
    active.set(key, [...tokens]);
  }

  const nulled = new Set<string>();
  const directives = own(opts, "directives");
  if (directives !== undefined) {
    if (!directives || typeof directives !== "object" || Array.isArray(directives)) {
      throw new RangeError("CSP directives must be an object.");
    }
    for (const key of Object.keys(directives)) {
      if (!CSP_DIRECTIVE_NAMES.has(key)) {
        throw new RangeError(`Unknown CSP directive: ${key}.`);
      }
      const value = directives[key as CspDirectiveKey];
      if (value === undefined) continue;
      if (value === null) {
        if (key === "frameAncestors") {
          throw new RangeError("frame-ancestors 'none' cannot be removed.");
        }
        active.delete(key);
        nulled.add(key);
        continue;
      }
      if (!Array.isArray(value)) {
        throw new RangeError(`CSP directive ${key} must be an array or null.`);
      }
      if (key === "upgradeInsecureRequests") {
        if (value.length !== 0) {
          throw new RangeError("upgradeInsecureRequests takes an empty array.");
        }
        active.set(key, []);
        continue;
      }
      if (value.length === 0) {
        throw new RangeError(`CSP directive ${key} must not be empty.`);
      }
      const deduped: string[] = [];
      for (const token of value) {
        const clean = validateCspToken(key, token);
        if (!deduped.includes(clean)) deduped.push(clean);
      }
      active.set(key, deduped);
    }
  }

  const extend = own(opts, "extend");
  if (extend !== undefined) {
    if (!extend || typeof extend !== "object" || Array.isArray(extend)) {
      throw new RangeError("CSP extend must be an object.");
    }
    for (const key of Object.keys(extend)) {
      if (!CSP_DIRECTIVE_NAMES.has(key)) {
        throw new RangeError(`Unknown CSP directive: ${key}.`);
      }
      const extra = extend[key as CspDirectiveKey];
      if (extra === undefined) continue;
      if (nulled.has(key)) {
        throw new RangeError(`Cannot extend removed CSP directive: ${key}.`);
      }
      if (!Array.isArray(extra)) {
        throw new RangeError(`CSP extend.${key} must be an array.`);
      }
      if (key === "upgradeInsecureRequests") {
        if (extra.length !== 0) {
          throw new RangeError("upgradeInsecureRequests takes an empty array.");
        }
        active.set(key, []);
        continue;
      }
      const current = active.get(key) ?? [];
      const merged = [...current];
      for (const token of extra) {
        const clean = validateCspToken(key, token);
        if (!merged.includes(clean)) merged.push(clean);
      }
      if (merged.length === 0) {
        throw new RangeError(`CSP directive ${key} must not be empty.`);
      }
      active.set(key, merged);
    }
  }

  const frameAncestors = active.get("frameAncestors");
  if (!frameAncestors || frameAncestors.length !== 1 || frameAncestors[0] !== "'none'") {
    throw new RangeError("frame-ancestors must remain 'none'.");
  }

  const parts: string[] = [];
  for (const [key, tokens] of active) {
    const directiveName = CSP_DIRECTIVE_NAMES.get(key)!;
    if (tokens.length === 0) {
      parts.push(directiveName);
    } else {
      parts.push(`${directiveName} ${tokens.join(" ")}`);
    }
  }
  return parts.join("; ");
}

interface ResolvedSecurityHeaders {
  staticHeaders: ReadonlyArray<readonly [string, string]>;
  hsts: boolean | undefined;
}

function resolveSecurityHeaders(options?: SecurityHeadersOptions): ResolvedSecurityHeaders {
  const opts = assertOptionsObject(options, "applySecurityHeaders");
  const csp = buildContentSecurityPolicy(own(opts, "csp"));
  const headers: Array<readonly [string, string]> = [["Content-Security-Policy", csp]];

  const rawCoop = own(opts, "coop");
  const coop = rawCoop === undefined ? "same-origin" : rawCoop;
  if (coop !== false) {
    if (typeof coop !== "string" || !VALID_COOP.has(coop)) {
      throw new RangeError("Invalid Cross-Origin-Opener-Policy value.");
    }
    headers.push(["Cross-Origin-Opener-Policy", coop]);
  }

  const rawCorp = own(opts, "corp");
  const corp = rawCorp === undefined ? "same-origin" : rawCorp;
  if (corp !== false) {
    if (typeof corp !== "string" || !VALID_CORP.has(corp)) {
      throw new RangeError("Invalid Cross-Origin-Resource-Policy value.");
    }
    headers.push(["Cross-Origin-Resource-Policy", corp]);
  }

  const rawPermissionsPolicy = own(opts, "permissionsPolicy");
  const permissionsPolicy =
    rawPermissionsPolicy === undefined
      ? "camera=(), microphone=(), geolocation=()"
      : rawPermissionsPolicy;
  if (permissionsPolicy !== false) {
    if (
      typeof permissionsPolicy !== "string" ||
      permissionsPolicy.length === 0 ||
      HEADER_CONTROL_CHARS.test(permissionsPolicy)
    ) {
      throw new RangeError("Invalid Permissions-Policy value.");
    }
    headers.push(["Permissions-Policy", permissionsPolicy]);
  }

  const referrerPolicy = own(opts, "referrerPolicy") ?? "no-referrer";
  if (typeof referrerPolicy !== "string" || !VALID_REFERRER.has(referrerPolicy)) {
    throw new RangeError("Invalid Referrer-Policy value.");
  }
  headers.push(["Referrer-Policy", referrerPolicy]);

  headers.push(["X-Content-Type-Options", "nosniff"]);

  const rawXFrame = own(opts, "xFrameOptions");
  const xFrameOptions = rawXFrame === undefined ? "DENY" : rawXFrame;
  if (xFrameOptions !== false) {
    if (typeof xFrameOptions !== "string" || !VALID_X_FRAME.has(xFrameOptions)) {
      throw new RangeError("Invalid X-Frame-Options value.");
    }
    headers.push(["X-Frame-Options", xFrameOptions]);
  }

  const permitted = own(opts, "permittedCrossDomainPolicies");
  if (permitted !== undefined) {
    if (permitted !== "none") {
      throw new RangeError("permittedCrossDomainPolicies must be \"none\" when set.");
    }
    headers.push(["X-Permitted-Cross-Domain-Policies", "none"]);
  }

  const hsts = own(opts, "hsts");
  if (hsts !== undefined && typeof hsts !== "boolean") {
    throw new RangeError("hsts must be a boolean when set.");
  }

  return { staticHeaders: headers, hsts };
}

function writeResolvedSecurityHeaders(res: Response, resolved: ResolvedSecurityHeaders): void {
  for (const [name, value] of resolved.staticHeaders) {
    res.setHeader(name, value);
  }
  if ((resolved.hsts ?? isProductionEnvironment()) === true) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
}

export function applySecurityHeaders(res: Response, options?: SecurityHeadersOptions): void {
  writeResolvedSecurityHeaders(res, resolveSecurityHeaders(options));
}

export function createSecurityHeadersMiddleware(
  options?: SecurityHeadersOptions | ((req: Request, res: Response) => SecurityHeadersOptions),
): RequestHandler {
  if (typeof options === "function") {
    return (req: Request, res: Response, next: NextFunction): void => {
      applySecurityHeaders(res, options(req, res));
      next();
    };
  }
  const resolved = resolveSecurityHeaders(options);
  return (_req: Request, res: Response, next: NextFunction): void => {
    writeResolvedSecurityHeaders(res, resolved);
    next();
  };
}
