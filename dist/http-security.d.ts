import type { CookieOptions, Request, RequestHandler, Response } from "express";
import type { CallerKey } from "./caller-attribution.js";
export declare const DEFAULT_SESSION_TTL_MS: number;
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
export declare function isProductionEnvironment(env?: NodeJS.ProcessEnv): boolean;
export declare function isSecureRequest(req: Request, env?: NodeJS.ProcessEnv): boolean;
export declare function sessionCookieName(baseName: string, secure?: boolean): string;
export declare function sessionCookieOptions(options?: SessionCookieOptionsInput): CookieOptions;
export declare function serializeSessionCookie(options: SerializeSessionCookieOptions): string;
export declare function serializeExpiredSessionCookie(options: SerializeExpiredSessionCookieOptions): string;
export declare function serializeExpiredSessionCookies(options: SerializeExpiredSessionCookiesOptions): string[];
export declare function readCookie(reqOrHeader: Request | string | undefined, name: string, options?: ReadCookieOptions): string | null;
export declare function readSessionCookie(reqOrHeader: Request | string | undefined, baseName: string, options?: ReadSessionCookieOptions): string | null;
export declare const SAFE_HTTP_METHODS: ReadonlySet<string>;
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
export declare function isSafeHttpMethod(method: string): boolean;
export declare function normalizeOrigin(value: string | undefined): string | null;
export declare function requestOriginIs(req: Request, trustedUrl: string): boolean;
export declare function requestCameFrom(req: Request, trustedUrl: string, options?: RequestCameFromOptions): boolean;
export declare function requestIsSameOrigin(req: Request, options?: SameOriginOptions): boolean;
export declare function createSameOriginMiddleware(options?: SameOriginMiddlewareOptions): RequestHandler;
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
export declare function createRateLimiter(options: RateLimiterOptions): RequestHandler;
export type CspPreset = "browser" | "api";
export type CspDirectiveKey = "defaultSrc" | "scriptSrc" | "scriptSrcAttr" | "styleSrc" | "styleSrcElem" | "styleSrcAttr" | "imgSrc" | "fontSrc" | "connectSrc" | "frameSrc" | "workerSrc" | "objectSrc" | "baseUri" | "formAction" | "frameAncestors" | "upgradeInsecureRequests";
export interface CspOptions {
    preset?: CspPreset;
    extend?: Partial<Record<CspDirectiveKey, readonly string[]>>;
    directives?: Partial<Record<CspDirectiveKey, readonly string[] | null>>;
}
export type CrossOriginOpenerPolicy = "same-origin" | "same-origin-allow-popups" | "unsafe-none";
export type CrossOriginResourcePolicy = "same-origin" | "same-site" | "cross-origin";
export type ReferrerPolicy = "no-referrer" | "same-origin" | "strict-origin" | "strict-origin-when-cross-origin" | "origin" | "origin-when-cross-origin";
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
export declare function createCspNonce(): string;
export declare function buildContentSecurityPolicy(options?: CspOptions): string;
export declare function applySecurityHeaders(res: Response, options?: SecurityHeadersOptions): void;
export declare function createSecurityHeadersMiddleware(options?: SecurityHeadersOptions | ((req: Request, res: Response) => SecurityHeadersOptions)): RequestHandler;
