// @mule/fleet-kit — shared bricks for The Mule's app fleet.
//
// Shared observability and Render caller-attribution infrastructure.
//
// Wiring an app takes five calls. Order matters for three of them:
//
//   installProcessErrorHandlers();          // once, as early as possible
//   startRuntimeTelemetry();                // once, anywhere after that
//   installRequestTelemetry(app);           // BEFORE the routes
//   ... your routes ...
//   installErrorTelemetry(app);             // AFTER the routes, BEFORE any
//                                          // error handler
//   ... your own error handlers, if any ...
//   installTerminalErrorHandler(app);       // LAST — it answers the caller
//
// An app that tracks per-request work for graceful drain passes a hook the
// handler calls before destroying a response that had already started:
//
//   installTerminalErrorHandler(app, {
//     onHeadersSent: (res) => completeTrackedRequestWork(res),
//   });
//
// An app that wants to keep its own terminal handler just does not make the
// last call; everything above it is unaffected.
//
// Render-hosted apps install caller attribution once, before their limiters:
//
//   const callerKey = installRenderCallerAttribution(app, {
//     probeKey: process.env.RATE_LIMIT_PROBE_KEY,
//   });
//
// And for each scheduled job:
//
//   await runTrackedJob("nightly-roster", () => captureRoster(), {
//     heartbeatUrl: process.env.ROSTER_HEARTBEAT_URL,
//   });
//
// And for each write to a pay, hours, tip, cash or deposit figure, inside the
// same transaction as the write (day-one standard 34; fleet-docs ADR 0002):
//
//   const event = createAuditEvent({ at, actor, action, subject, before, after,
//     correlationId: auditCorrelationId(res) });
//
// And to post a Slack notice through Mule Notify (the app never holds a Slack
// token; send never throws and never retries, so a job that retries reuses the
// same idempotency key):
//
//   const notices = createNoticeClient({
//     url: process.env.MULE_NOTIFY_URL, key: process.env.MULE_NOTIFY_KEY,
//   });
//   const result = await notices.send({ audience, kind, text, idempotencyKey });
//   if (!result.ok) ... // result.reason says why; nothing was thrown

export {
  buildSha,
  installRequestTelemetry,
  isWellFormedRequestId,
  logEvent,
  loggedRequestPath,
  recordRouterBase,
  redactPath,
  requestId,
  setRequestLogPattern,
  startRuntimeTelemetry,
  type LogLevel,
  type RequestTelemetryOptions,
  type UnroutedPathMode,
} from "./telemetry.js";

export {
  errorFields,
  errorSite,
  installErrorTelemetry,
  installProcessErrorHandlers,
  safeErrorName,
} from "./errors.js";

export {
  installTerminalErrorHandler,
  type TerminalErrorHandlerOptions,
} from "./terminal-error.js";

export {
  pingHeartbeat,
  runTrackedJob,
  type TrackedJobOptions,
} from "./jobs.js";

export {
  addWeek53,
  businessDayBounds,
  businessDayOf,
  periodOf,
  prefillFiscalYear,
  type BusinessDay,
  type BusinessDayBounds,
  type CalendarPeriod,
  type FiscalYear,
  type Period,
} from "./calendar.js";

export {
  canonicalLocationKey,
  filterGrantedLocations,
  findLocationGrant,
  hasLocationAccess,
  locationsMatch,
  type LocationGrant,
  type LocationGrants,
} from "./location.js";

export {
  installRenderCallerAttribution,
  type CallerKey,
  type RenderCallerAttributionOptions,
} from "./caller-attribution.js";

export {
  AUDIT_EVENT_SHAPE,
  AUDIT_NONE,
  auditCorrelationId,
  auditHash,
  auditValue,
  canonicalAuditJson,
  createAuditEvent,
  readAuditEvent,
  type AuditActor,
  type AuditDigest,
  type AuditEvent,
  type AuditEventInput,
  type AuditFigure,
  type AuditJson,
  type AuditNumber,
  type AuditState,
  type AuditSubject,
} from "./audit-event.js";

export {
  createNoticeClient,
  type Notice,
  type NoticeClient,
  type NoticeClientOptions,
  type NoticeFailureReason,
  type NoticeLink,
  type NoticeResult,
} from "./notices.js";

export {
  BackupUploadError,
  createB2BackupClient,
  type B2BackupClient,
  type B2BackupConfig,
  type VerifiedBackupObject,
} from "./b2-backup.js";

export {
  backupFileParts,
  uploadBackupArchive,
  type BackupArchiveOptions,
  type BackupArchiveResult,
  type BackupPart,
} from "./backup-archive.js";

export {
  createDailyBackupSchedule,
  type DailyBackupOptions,
  type DailyBackupSchedule,
} from "./backup-schedule.js";

export {
  DEFAULT_SESSION_TTL_MS,
  SAFE_HTTP_METHODS,
  applySecurityHeaders,
  buildContentSecurityPolicy,
  createCspNonce,
  createRateLimiter,
  createSameOriginMiddleware,
  createSecurityHeadersMiddleware,
  isProductionEnvironment,
  isSafeHttpMethod,
  isSecureRequest,
  normalizeOrigin,
  readCookie,
  readSessionCookie,
  requestCameFrom,
  requestIsSameOrigin,
  requestOriginIs,
  serializeExpiredSessionCookie,
  serializeExpiredSessionCookies,
  serializeSessionCookie,
  sessionCookieName,
  sessionCookieOptions,
  type CookieDuplicatePolicy,
  type CrossOriginOpenerPolicy,
  type CrossOriginResourcePolicy,
  type CspDirectiveKey,
  type CspOptions,
  type CspPreset,
  type RateLimiterOptions,
  type RateLimitRejectInfo,
  type RateLimitRejectScope,
  type ReadCookieOptions,
  type ReadSessionCookieOptions,
  type ReferrerPolicy,
  type RequestCameFromOptions,
  type SameOriginMiddlewareOptions,
  type SameOriginOptions,
  type SecurityHeadersOptions,
  type SerializeExpiredSessionCookieOptions,
  type SerializeExpiredSessionCookiesOptions,
  type SerializeSessionCookieOptions,
  type SessionCookieOptionsInput,
  type SessionCookiePriority,
  type SessionCookieSameSite,
  type XFrameOptions,
} from "./http-security.js";
