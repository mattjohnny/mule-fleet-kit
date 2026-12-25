// SEC-04 request telemetry: server-issued request IDs, route-pattern logging,
// validated CF-Ray, mounted/nested routers, pre-route gates, unrouted labels,
// and Express 4/5 edge cases — driven over real Express and real sockets.

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import net from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import ts from "typescript";

import {
  auditCorrelationId,
  installErrorTelemetry,
  installRenderCallerAttribution,
  installRequestTelemetry,
  installTerminalErrorHandler,
  loggedRequestPath,
  recordRouterBase,
  redactPath,
  requestId,
  setRequestLogPattern,
} from "../dist/index.js";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PLANTED_EMAIL = "jane.doe@example.com";
const PLANTED_ID = "caller-chosen-jane.doe@example.com";
const PROBE_KEY = "sec04-telemetry-probe-key-0123456789abcdef";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function withServer(app, run) {
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    return await run(port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function captureLogs(run, { expectSilence = false } = {}) {
  const out = [];
  const err = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (line) => out.push(String(line));
  console.error = (line) => err.push(String(line));
  const parse = (chunks) =>
    chunks
      .flatMap((chunk) => chunk.split("\n"))
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
  let result;
  try {
    result = await run();
    if (expectSilence) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    } else {
      for (let i = 0; i < 40; i += 1) {
        const lines = [...parse(out), ...parse(err)];
        if (lines.some((line) => line.event === "http_request")) break;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }
  } finally {
    console.log = realLog;
    console.error = realError;
  }
  const stdout = parse(out);
  const stderr = parse(err);
  return { result, stdout, stderr, lines: [...stdout, ...stderr], raw: [...out, ...err].join("\n") };
}

/**
 * Plain HTTP/1.1 request over a fresh socket. Accepts `headers` as an array of
 * `[name, value]` pairs so duplicate wire headers (like two `CF-Ray` lines) can
 * be sent verbatim.
 */
function rawRequest(port, reqPath, { method = "GET", headers = [], body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const chunks = [];
    socket.on("connect", () => {
      const pairs = Array.isArray(headers) ? headers : Object.entries(headers);
      const head = [`${method} ${reqPath} HTTP/1.1`, "Host: test", "Connection: close"];
      for (const [key, value] of pairs) head.push(`${key}: ${value}`);
      if (body) head.push(`Content-Length: ${Buffer.byteLength(body)}`);
      socket.write(head.join("\r\n") + "\r\n\r\n" + body);
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const at = raw.indexOf("\r\n\r\n");
      const head = at === -1 ? raw : raw.slice(0, at);
      const status = Number(head.split(" ")[1]);
      const headerMap = {};
      for (const line of head.split("\r\n").slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) headerMap[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
      }
      resolve({ status, headers: headerMap, body: at === -1 ? "" : raw.slice(at + 4) });
    });
  });
}

describe("server-issued request IDs (SEC-04)", () => {
  it("never adopts inbound X-Request-ID across header, logs, probe, or auditCorrelationId, and mints a fresh UUID per request", async () => {
    const app = express();
    installRenderCallerAttribution(app, { probeKey: PROBE_KEY });
    installRequestTelemetry(app);
    const seen = [];
    app.get("/locations/:locationKey", (_req, res) => {
      seen.push({ reqId: requestId(res), auditId: auditCorrelationId(res) });
      res.json({ ok: true });
    });
    app.get("/locations/:locationKey/boom", () => {
      throw new Error("boom");
    });
    installErrorTelemetry(app);
    installTerminalErrorHandler(app);

    await withServer(app, async (port) => {
      const first = await captureLogs(() =>
        rawRequest(port, `/locations/${PLANTED_EMAIL}`, {
          headers: { "X-Request-ID": PLANTED_ID, "x-rate-limit-probe": PROBE_KEY },
        }),
      );
      const second = await captureLogs(() =>
        rawRequest(port, `/locations/${PLANTED_EMAIL}`, {
          headers: { "X-Request-ID": PLANTED_ID },
        }),
      );
      const errored = await captureLogs(() =>
        rawRequest(port, `/locations/${PLANTED_EMAIL}/boom`, {
          headers: { "X-Request-ID": PLANTED_ID },
        }),
      );

      const id1 = first.result.headers["x-request-id"];
      const id2 = second.result.headers["x-request-id"];
      const id3 = errored.result.headers["x-request-id"];
      assert.match(id1 ?? "", UUID_V4);
      assert.match(id2 ?? "", UUID_V4);
      assert.match(id3 ?? "", UUID_V4);
      assert.notEqual(id1, id2, "repeated inbound X-Request-ID must still get distinct minted UUIDs");
      assert.notEqual(id1, PLANTED_ID);
      assert.notEqual(id3, PLANTED_ID);

      const http1 = first.lines.find((l) => l.event === "http_request");
      const probe1 = first.lines.find((l) => l.event === "caller_attribution_probe");
      assert.equal(http1?.request_id, id1);
      assert.equal(probe1?.request_id, id1);
      assert.equal(seen[0]?.reqId, id1);
      assert.equal(seen[0]?.auditId, id1);

      const errLine = errored.lines.find((l) => l.event === "unhandled_error");
      const http3 = errored.lines.find((l) => l.event === "http_request");
      assert.equal(errLine?.request_id, id3);
      assert.equal(http3?.request_id, id3);
      assert.equal(errLine?.path, "/locations/:locationKey/boom");
      assert.equal(http3?.path, "/locations/:locationKey/boom");

      for (const dump of [first.raw, second.raw, errored.raw]) {
        assert.ok(!dump.includes(PLANTED_ID), `inbound X-Request-ID leaked: ${dump}`);
        assert.ok(!dump.includes(PLANTED_EMAIL), `raw email path leaked: ${dump}`);
      }
    });
  });

  it("preserves a well-formed server pre-set res.locals.requestId and rejects post-selection tamper", async () => {
    const app = express();
    app.use((_req, res, next) => {
      res.locals.requestId = "srv-preset-9a8b7c";
      next();
    });
    installRenderCallerAttribution(app, { probeKey: PROBE_KEY });
    let tamperBetween = false;
    app.use((_req, res, next) => {
      if (tamperBetween) res.locals.requestId = "tampered-between";
      next();
    });
    installRequestTelemetry(app);
    let tamperAfter = false;
    app.use((_req, res, next) => {
      if (tamperAfter) res.locals.requestId = "tampered-after";
      next();
    });
    let auditId;
    let auditErr;
    app.get("/ok", (_req, res) => {
      auditId = undefined;
      auditErr = undefined;
      try {
        auditId = auditCorrelationId(res);
      } catch (err) {
        auditErr = err;
      }
      res.json({ ok: true });
    });
    installErrorTelemetry(app);
    installTerminalErrorHandler(app);

    await withServer(app, async (port) => {
      const { result, lines } = await captureLogs(() =>
        rawRequest(port, "/ok", { headers: { "X-Request-ID": PLANTED_ID } }),
      );
      assert.equal(result.status, 200);
      assert.equal(result.headers["x-request-id"], "srv-preset-9a8b7c");
      assert.equal(auditId, "srv-preset-9a8b7c");
      assert.equal(auditErr, undefined);
      assert.equal(lines.find((l) => l.event === "http_request")?.request_id, "srv-preset-9a8b7c");

      tamperAfter = true;
      try {
        await captureLogs(() => rawRequest(port, "/ok"));
        assert.equal(auditId, undefined);
        assert.ok(auditErr instanceof RangeError);
        assert.match(auditErr.message, /after request telemetry/);
      } finally {
        tamperAfter = false;
      }

      tamperBetween = true;
      try {
        const resBetween = await captureLogs(() => rawRequest(port, "/ok"));
        assert.equal(resBetween.result.status, 500, "mutating res.locals.requestId between attribution and telemetry must throw");
      } finally {
        tamperBetween = false;
      }
    });
  });
});

describe("validated CF-Ray (SEC-04)", () => {
  it("keeps valid 16-hex + 3-4 uppercase letters and drops missing, malformed, uppercase-hex, duplicate, and array values without mutating req.headers", async () => {
    const app = express();
    let injectArrayRay = false;
    let seenHeaderAfterTelemetry;
    app.use((req, _res, next) => {
      if (injectArrayRay) {
        req.headers["cf-ray"] = ["0123456789abcdef-YYZ", "fedcba9876543210-IAD"];
      }
      next();
    });
    installRequestTelemetry(app);
    app.get("/ping", (req, res) => {
      seenHeaderAfterTelemetry = req.headers["cf-ray"];
      res.json({ ok: true });
    });

    await withServer(app, async (port) => {
      for (const valid of ["0123456789abcdef-YYZ", "fedcba9876543210-ABCD"]) {
        const { lines } = await captureLogs(() =>
          rawRequest(port, "/ping", { headers: { "CF-Ray": valid } }),
        );
        const line = lines.find((l) => l.event === "http_request");
        assert.equal(line?.cf_ray, valid);
        assert.equal(seenHeaderAfterTelemetry, valid);
      }

      const invalidCases = [
        ["missing", []],
        ["email", [["CF-Ray", PLANTED_EMAIL]]],
        ["uppercase hex", [["CF-Ray", "0123456789ABCDEF-YYZ"]]],
        ["short hex", [["CF-Ray", "0123456789abcde-YYZ"]]],
        ["long hex", [["CF-Ray", "0123456789abcdef0-YYZ"]]],
        ["lowercase colo", [["CF-Ray", "0123456789abcdef-yyz"]]],
        ["2-letter colo", [["CF-Ray", "0123456789abcdef-YY"]]],
        ["5-letter colo", [["CF-Ray", "0123456789abcdef-ABCDE"]]],
        ["trailing text", [["CF-Ray", "0123456789abcdef-YYZ jane"]]],
        ["duplicate wire headers", [["CF-Ray", "0123456789abcdef-YYZ"], ["CF-Ray", "fedcba9876543210-IAD"]]],
      ];
      for (const [label, headers] of invalidCases) {
        const { lines, raw } = await captureLogs(() => rawRequest(port, "/ping", { headers }));
        const line = lines.find((l) => l.event === "http_request");
        assert.ok(line, label);
        assert.equal(Object.hasOwn(line, "cf_ray"), false, `${label}: cf_ray key must be omitted`);
        assert.ok(!raw.includes("jane"), `${label}: forged CF-Ray leaked`);
        if (headers.length === 1) {
          assert.equal(seenHeaderAfterTelemetry, headers[0][1], `${label}: req.headers["cf-ray"] must not be mutated`);
        }
      }

      injectArrayRay = true;
      try {
        const { lines } = await captureLogs(() => rawRequest(port, "/ping"));
        const line = lines.find((l) => l.event === "http_request");
        assert.equal(Object.hasOwn(line, "cf_ray"), false, "array cf-ray must be omitted");
        assert.deepEqual(seenHeaderAfterTelemetry, ["0123456789abcdef-YYZ", "fedcba9876543210-IAD"]);
      } finally {
        injectArrayRay = false;
      }

      // Prototype pollution on Object.prototype["cf-ray"] must never be read
      Object.defineProperty(Object.prototype, "cf-ray", {
        value: "0123456789abcdef-YYZ",
        configurable: true,
        writable: true,
      });
      try {
        const { lines } = await captureLogs(() => rawRequest(port, "/ping"));
        const line = lines.find((l) => l.event === "http_request");
        assert.equal(Object.hasOwn(line, "cf_ray"), false, "inherited cf-ray must never be emitted");
      } finally {
        delete Object.prototype["cf-ray"];
      }
    });
  });
});

describe("mounted and nested routers via recordRouterBase", () => {
  it("logs nested parameterized router patterns on success, sync/async throw, pre-telemetry error handler, clean exit, next('router'), and stale req.route 404 without mutating req.path", async () => {
    const app = express();
    installRequestTelemetry(app, { ignoreSuccessfulPaths: ["/health/", "/api/health/"] });

    let pathDescriptorInsideHandler;
    let rawReqPathInsideHandler;
    let customConflictLoggedPath;
    let scopedNextRouterHit = false;

    const api = express.Router();
    api.get("/health", (_req, res) => res.json({ ok: true }));

    const scoped = express.Router({ mergeParams: true });
    scoped.get("/cash/:day", (req, res) => {
      pathDescriptorInsideHandler = Object.getOwnPropertyDescriptor(req, "path");
      rawReqPathInsideHandler = req.path;
      res.json({ locationKey: req.params.locationKey, day: req.params.day });
    });
    scoped.get(["/configuration/discovery/toast", "/configuration/discovery/sevenshifts"], (_req, res) => {
      res.status(429).json({ error: "limited" });
    });
    scoped.get("/sync-boom", () => {
      throw new Error("sync boom");
    });
    scoped.get("/async-boom", async () => {
      throw new Error("async boom");
    });
    scoped.get("/conflict", () => {
      const err = new Error("conflict");
      err.isConflict = true;
      throw err;
    });
    scoped.get("/next-router", (_req, _res, next) => {
      scopedNextRouterHit = true;
      next("router");
    });
    scoped.get("/pass-to-404", (_req, _res, next) => next());
    scoped.get("/next-router-404", (_req, _res, next) => next("router"));

    api.use("/locations/:locationKey", recordRouterBase("/locations/:locationKey", scoped));
    // Registered AFTER scoped so requests enter scoped first, call next("router"), and fall through here.
    api.get("/locations/:locationKey/next-router", (req, res) => {
      res.json({ caughtByApi: true, locationKey: req.params.locationKey });
    });

    const erasure = express.Router();
    erasure.get("/preview/:personId", (_req, res) => res.json({ ok: true }));
    api.use("/person-erasure/", recordRouterBase("/person-erasure/", erasure));

    const sso = express.Router();
    sso.post("/", (_req, res) => res.json({ ok: true }));
    sso.get("/boom", () => {
      throw new Error("sso boom");
    });

    const rootMounted = express.Router();
    rootMounted.get("/root-health", (_req, res) => res.json({ ok: true }));

    const wildcardMounted = express.Router();
    wildcardMounted.get("*splat", (_req, res) => res.json({ ok: true }));

    app.use("/api", recordRouterBase("/api", api));
    app.use("/sso", recordRouterBase("/sso", sso));
    app.use("/", recordRouterBase("/", rootMounted));
    app.use("/wild", recordRouterBase("/wild", wildcardMounted));

    // Fallthrough route outside /sso — must not inherit /sso base!
    app.get("/sso/fallthrough", (_req, res) => res.json({ ok: true }));

    // App-local error handler BEFORE installErrorTelemetry (like sqlite-conflict.ts).
    app.use((err, req, res, next) => {
      if (!err?.isConflict) {
        next(err);
        return;
      }
      customConflictLoggedPath = loggedRequestPath(req, res);
      res.status(409).json({ error: "conflict" });
    });

    installErrorTelemetry(app);
    installTerminalErrorHandler(app);

    await withServer(app, async (port) => {
      // 1. Nested parameterized router with mergeParams + non-mutated req.path
      const nested = await captureLogs(() =>
        rawRequest(port, `/api/locations/${PLANTED_EMAIL}/cash/2026-12-25`),
      );
      assert.equal(nested.result.status, 200);
      assert.deepEqual(JSON.parse(nested.result.body), {
        locationKey: PLANTED_EMAIL,
        day: "2026-12-25",
      });
      assert.equal(pathDescriptorInsideHandler, undefined, "req.path must never be shadowed with Object.defineProperty");
      assert.equal(rawReqPathInsideHandler, "/cash/2026-12-25");
      assert.equal(
        nested.lines.find((l) => l.event === "http_request")?.path,
        "/api/locations/:locationKey/cash/:day",
      );
      assert.ok(!nested.raw.includes(PLANTED_EMAIL));

      // 2. Mounted array route inside nested parameterized router (mule-daily-close:387 shape)
      const disc = await captureLogs(() =>
        rawRequest(port, `/api/locations/${PLANTED_EMAIL}/configuration/discovery/sevenshifts`),
      );
      assert.equal(disc.result.status, 429);
      assert.equal(
        disc.lines.find((l) => l.event === "http_request")?.path,
        "/api/locations/:locationKey/configuration/discovery/sevenshifts",
      );
      assert.ok(!disc.raw.includes(PLANTED_EMAIL));

      // 3. Trailing slash mountPattern normalization (/person-erasure/)
      const erase = await captureLogs(() =>
        rawRequest(port, `/api/person-erasure/preview/${PLANTED_EMAIL}`),
      );
      assert.equal(
        erase.lines.find((l) => l.event === "http_request")?.path,
        "/api/person-erasure/preview/:personId",
      );
      assert.ok(!erase.raw.includes(PLANTED_EMAIL));

      // 4. Mounted router root route /sso + / -> /sso (no trailing slash)
      const ssoOk = await captureLogs(() => rawRequest(port, "/sso", { method: "POST" }));
      assert.equal(ssoOk.lines.find((l) => l.event === "http_request")?.path, "/sso");

      // 5. Root mount recordRouterBase("/", router) + /root-health -> /root-health (not //root-health)
      const rootRes = await captureLogs(() => rawRequest(port, "/root-health"));
      assert.equal(rootRes.lines.find((l) => l.event === "http_request")?.path, "/root-health");

      // 6. Mounted wildcard /wild + *splat -> /wild/*splat
      const wildRes = await captureLogs(() => rawRequest(port, `/wild/${PLANTED_EMAIL}/x`));
      assert.equal(wildRes.lines.find((l) => l.event === "http_request")?.path, "/wild/*splat");
      assert.ok(!wildRes.raw.includes(PLANTED_EMAIL));

      // 7. Sync & async throws inside nested router retain full nested base in both unhandled_error and http_request
      for (const suffix of ["sync-boom", "async-boom"]) {
        const boom = await captureLogs(() =>
          rawRequest(port, `/api/locations/${PLANTED_EMAIL}/${suffix}`),
        );
        assert.equal(boom.result.status, 500);
        const errLine = boom.lines.find((l) => l.event === "unhandled_error");
        const reqLine = boom.lines.find((l) => l.event === "http_request");
        assert.equal(errLine?.path, `/api/locations/:locationKey/${suffix}`);
        assert.equal(reqLine?.path, `/api/locations/:locationKey/${suffix}`);
        assert.ok(!boom.raw.includes(PLANTED_EMAIL));
      }

      // 8. Pre-installErrorTelemetry app error handler (sqlite-conflict.ts shape) retains nested base
      const conflict = await captureLogs(() =>
        rawRequest(port, `/api/locations/${PLANTED_EMAIL}/conflict`),
      );
      assert.equal(conflict.result.status, 409);
      assert.equal(customConflictLoggedPath, "/api/locations/:locationKey/conflict");
      assert.equal(
        conflict.lines.find((l) => l.event === "http_request")?.path,
        "/api/locations/:locationKey/conflict",
      );
      assert.ok(!conflict.raw.includes(PLANTED_EMAIL));

      // 9. next("router") clean exit pops nested base so outer api route is NOT doubled
      scopedNextRouterHit = false;
      const nextRouter = await captureLogs(() =>
        rawRequest(port, `/api/locations/${PLANTED_EMAIL}/next-router`),
      );
      assert.equal(scopedNextRouterHit, true, "request must enter scoped before calling next('router')");
      assert.equal(nextRouter.result.status, 200);
      assert.equal(
        nextRouter.lines.find((l) => l.event === "http_request")?.path,
        "/api/locations/:locationKey/next-router",
      );
      assert.ok(!nextRouter.raw.includes(PLANTED_EMAIL));

      // 10. Clean exit after matched route -> trailing 404 ignores stale req.route
      for (const passPath of ["pass-to-404", "next-router-404"]) {
        const stale = await captureLogs(() =>
          rawRequest(port, `/api/locations/${PLANTED_EMAIL}/${passPath}`),
        );
        assert.equal(stale.result.status, 404);
        assert.equal(
          stale.lines.find((l) => l.event === "http_request")?.path,
          "/api/(unrouted)",
          `${passPath}: stale req.route from exited router must not be logged`,
        );
        assert.ok(!stale.raw.includes(PLANTED_EMAIL));
      }

      // 11. Clean exit from /sso router to app-level route does not inherit /sso base
      const fallthrough = await captureLogs(() => rawRequest(port, "/sso/fallthrough"));
      assert.equal(fallthrough.result.status, 200);
      assert.equal(fallthrough.lines.find((l) => l.event === "http_request")?.path, "/sso/fallthrough");

      // 12. Mounted /api/health and uppercase /API/health stay quiet under ignoreSuccessfulPaths
      for (const healthPath of ["/api/health", "/API/health", "/api/health/"]) {
        const quiet = await captureLogs(() => rawRequest(port, healthPath), { expectSilence: true });
        assert.equal(quiet.result.status, 200);
        assert.equal(
          quiet.lines.filter((l) => l.event === "http_request").length,
          0,
          `${healthPath} must stay quiet`,
        );
      }
    });
  });
});

describe("array routes, RegExp routes, pre-route gates, and unrouted labels", () => {
  it("handles parameterized array routes, literal/wildcard arrays, RegExp routes, pre-route gates, and web unrouted rules", async () => {
    const app = express();
    installRequestTelemetry(app);

    // Pre-route gate (mule-inventory-variances /api/setup/:location shape)
    app.use("/api/setup/:location", (req, res, next) => {
      const sub = req.path === "/" ? "" : ["/items", "/activate"].includes(req.path) ? req.path : "/(unrouted)";
      setRequestLogPattern(res, `/api/setup/:location${sub}`);
      if (req.headers["x-deny"] === "1") {
        res.status(403).json({ error: "denied" });
        return;
      }
      if (req.method === "GET" && req.path === "/") {
        res.json({ ok: true });
        return;
      }
      next();
    });

    // Parameterized array route (mule-inventory-variances:386 shape)
    app.post(["/api/setup/:location/items", "/api/setup/:location/activate"], (_req, res) => {
      res.json({ ok: true });
    });

    // Concrete route after gate that marked /(unrouted) — concrete route must win!
    app.post("/api/setup/:location/concrete", (_req, res) => {
      res.json({ ok: true });
    });

    // Ambiguous parameterized array route -> deterministic "|" join, no leak
    app.get(["/ambig/:a/:b", "/ambig/:x/:y"], (_req, res) => res.json({ ok: true }));

    // Literal + wildcard array route (mule-labour-live:1537 shape)
    app.all(["/api", "/api/*splat"], (_req, res) => res.status(404).json({ error: "not_found" }));

    // Literal array route (mule-rollout:1744 shape)
    app.get(["/", "/index.html"], (_req, res) => res.json({ ok: true }));

    // RegExp route without gate override
    app.get(/^\/regex-only\/.*/, (_req, res) => res.json({ ok: true }));

    // RegExp route WITH explicit setRequestLogPattern override
    app.get(/^\/regex-labelled\/.*/, (_req, res) => {
      setRequestLogPattern(res, "/(page)");
      res.json({ ok: true });
    });

    // Pre-route gate answering 503 on /health (mule-inventory-variances privacy-pending shape)
    let healthDown = false;
    app.use("/health", (_req, res, next) => {
      if (healthDown) {
        res.status(503).json({ status: "unavailable" });
        return;
      }
      next();
    });
    app.get("/health", (_req, res) => res.json({ ok: true }));

    // Mounted RegExp route
    const rxRouter = express.Router();
    rxRouter.get(/^\/inner\/.*/, (_req, res) => res.json({ ok: true }));
    app.use("/rx", recordRouterBase("/rx", rxRouter));

    // Pre-route body parser error on unrouted path
    app.use("/parse-fail", express.json({ limit: "64b" }));
    installErrorTelemetry(app);
    installTerminalErrorHandler(app);

    await withServer(app, async (port) => {
      const cases = [
        // [path, options, expectedStatus, expectedLoggedPath]
        [`/api/setup/${encodeURIComponent(PLANTED_EMAIL)}`, {}, 200, "/api/setup/:location"],
        [`/api/setup/${encodeURIComponent(PLANTED_EMAIL)}/items`, { headers: { "x-deny": "1" } }, 403, "/api/setup/:location/items"],
        [`/api/setup/${encodeURIComponent(PLANTED_EMAIL)}/items`, { method: "POST" }, 200, "/api/setup/:location/items"],
        [`/api/setup/${encodeURIComponent(PLANTED_EMAIL)}/activate`, { method: "POST" }, 200, "/api/setup/:location/activate"],
        [`/api/setup/${encodeURIComponent(PLANTED_EMAIL)}/concrete`, { method: "POST" }, 200, "/api/setup/:location/concrete"],
        [`/ambig/${PLANTED_EMAIL}/secret`, {}, 200, "/ambig/:a/:b|/ambig/:x/:y"],
        ["/api", {}, 404, "/api"],
        [`/api/${PLANTED_EMAIL}/nope`, {}, 404, "/api/*splat"],
        ["/", {}, 200, "/"],
        ["/index.html", {}, 200, "/index.html"],
        ["/INDEX.HTML", {}, 200, "/index.html"],
        [`/regex-only/${PLANTED_EMAIL}`, {}, 200, "/(regexp)"],
        [`/regex-labelled/${PLANTED_EMAIL}`, {}, 200, "/(page)"],
        [`/rx/inner/${PLANTED_EMAIL}`, {}, 200, "/rx/(regexp)"],
        // Unrouted web labels
        [`/AUTH/${PLANTED_EMAIL}`, {}, 404, "/auth/(unrouted)"],
        [`/assets/${PLANTED_EMAIL}.js`, {}, 404, "/(asset)"],
        [`/fonts/${PLANTED_EMAIL}.woff2`, {}, 404, "/(asset)"],
        [`/${PLANTED_EMAIL}`, {}, 404, "/(asset)"],
        [`/${PLANTED_EMAIL}/private-note`, {}, 404, "/(page)"],
        [`/${PLANTED_EMAIL}/private-note%E0%A4%A`, {}, 404, "/(page)"],
        [`/${PLANTED_EMAIL}`, { method: "POST" }, 404, "(unrouted)"],
        [`/app.js`, { method: "POST" }, 404, "(unrouted)"],
        [`/health`, { method: "POST" }, 404, "(unrouted)"],
      ];

      for (const [reqPath, opts, expectedStatus, expectedLogged] of cases) {
        const { result, lines, raw } = await captureLogs(() => rawRequest(port, reqPath, opts));
        assert.equal(result.status, expectedStatus, reqPath);
        const line = lines.find((l) => l.event === "http_request");
        assert.equal(line?.path, expectedLogged, `${opts.method ?? "GET"} ${reqPath}`);
        assert.ok(!raw.includes("jane.doe"), `${reqPath} leaked email: ${raw}`);
        assert.ok(!raw.includes("private-note"), `${reqPath} leaked path segment: ${raw}`);
      }

      // Unrouted /api (test on a second app with no /api/*splat route)
      const apiUnroutedApp = express();
      installRequestTelemetry(apiUnroutedApp);
      await withServer(apiUnroutedApp, async (p2) => {
        for (const [reqPath, method, expected] of [
          [`/API/${PLANTED_EMAIL}`, "GET", "/api/(unrouted)"],
          [`/api/${PLANTED_EMAIL}.js`, "GET", "/api/(unrouted)"],
          [`/api/health`, "GET", "/api/health"],
          [`/api/health`, "POST", "/api/(unrouted)"],
          [`/`, "GET", "/"],
          [`/`, "POST", "(unrouted)"],
        ]) {
          const { lines, raw } = await captureLogs(() => rawRequest(p2, reqPath, { method }));
          assert.equal(lines.find((l) => l.event === "http_request")?.path, expected, `${method} ${reqPath}`);
          assert.ok(!raw.includes("jane.doe"));
        }
      });

      // Pre-route 503 on /health logs path "/health"
      healthDown = true;
      try {
        const sick = await captureLogs(() => rawRequest(port, "/health"));
        assert.equal(sick.result.status, 503);
        assert.equal(sick.lines.find((l) => l.event === "http_request")?.path, "/health");
      } finally {
        healthDown = false;
      }

      // Pre-route body-parser 400 logs unrouted label on BOTH unhandled_error and http_request
      const badJson = await captureLogs(() =>
        rawRequest(port, `/parse-fail/${PLANTED_EMAIL}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{not json",
        }),
      );
      assert.equal(badJson.result.status, 400);
      assert.equal(badJson.lines.find((l) => l.event === "unhandled_error")?.path, "(unrouted)");
      assert.equal(badJson.lines.find((l) => l.event === "http_request")?.path, "(unrouted)");
      assert.ok(!badJson.raw.includes("jane.doe"));
    });
  });

  it("supports unroutedMode: 'api' consistently across http_request and unhandled_error (mule-notify shape)", async () => {
    const app = express();
    installRequestTelemetry(app, { unroutedMode: "api" });
    app.use(express.json({ limit: "64b" }));
    app.post("/v1/notices", (_req, res) => res.status(202).json({ ok: true }));
    app.get("/health", (_req, res) => res.json({ ok: true }));
    app.use((req, _res, next) => {
      if (req.url.startsWith("/pre-route-err")) {
        next(new Error("pre-route failure"));
        return;
      }
      next();
    });
    installErrorTelemetry(app);
    installTerminalErrorHandler(app);

    await withServer(app, async (port) => {
      // Unrouted GET /v1/..., GET /api/health, POST /health, GET /page all log "(unrouted)"
      for (const [reqPath, method] of [
        [`/v1/${PLANTED_EMAIL}/notices`, "GET"],
        ["/api/health", "GET"],
        ["/health", "POST"],
        [`/${PLANTED_EMAIL}`, "GET"],
      ]) {
        const { lines, raw } = await captureLogs(() => rawRequest(port, reqPath, { method }));
        assert.equal(lines.find((l) => l.event === "http_request")?.path, "(unrouted)", `${method} ${reqPath}`);
        assert.ok(!raw.includes("jane.doe"));
      }

      // Pre-route error on GET in api mode: BOTH unhandled_error and http_request log "(unrouted)" (never "/(page)")
      const errRes = await captureLogs(() => rawRequest(port, `/pre-route-err/${PLANTED_EMAIL}`));
      assert.equal(errRes.result.status, 500);
      assert.equal(errRes.lines.find((l) => l.event === "unhandled_error")?.path, "(unrouted)");
      assert.equal(errRes.lines.find((l) => l.event === "http_request")?.path, "(unrouted)");
      assert.ok(!errRes.raw.includes("jane.doe"));

      // Successful /health is still quiet
      const okHealth = await captureLogs(() => rawRequest(port, "/health"), { expectSilence: true });
      assert.equal(okHealth.result.status, 200);
      assert.equal(okHealth.lines.filter((l) => l.event === "http_request").length, 0);
    });
  });

  it("handles mid-response aborts with route patterns and handles minimal req stubs safely in loggedRequestPath", async () => {
    const app = express();
    installRequestTelemetry(app);
    app.get("/stream/:secret", (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "1000" });
      res.write("x".repeat(10));
    });

    await withServer(app, async (port) => {
      const { lines, raw } = await captureLogs(async () => {
        const socket = net.connect(port, "127.0.0.1");
        await once(socket, "connect");
        socket.write(`GET /stream/${PLANTED_EMAIL} HTTP/1.1\r\nHost: test\r\n\r\n`);
        await once(socket, "data");
        socket.destroy();
      });
      const line = lines.find((l) => l.event === "http_request");
      assert.equal(line?.path, "/stream/:secret");
      assert.equal(line?.aborted, true);
      assert.equal(line?.level, "warn");
      assert.ok(!raw.includes(PLANTED_EMAIL));
    });

    // Minimal stub without originalUrl or url (sqlite-conflict.test.ts shape)
    assert.equal(
      loggedRequestPath({ method: "PATCH", path: "/api/people/7" }, { locals: {} }),
      "/api/(unrouted)",
    );
    assert.equal(
      loggedRequestPath({ method: "PATCH", route: { path: "/api/people/:id" } }, { locals: {} }),
      "/api/people/:id",
    );
    assert.equal(requestId(null), undefined);
    assert.equal(requestId(undefined), undefined);
    // redactPath stays exported for backward compatibility
    assert.equal(redactPath("/api/shift/550e8400-e29b-41d4-a716-446655440000"), "/api/shift/:id");
  });

  it("handles RFC 9112 absolute-form HTTP/1.1 URIs, aborted quiet paths, HEAD, custom quiet paths, outer-route guards, falsy next(), error recovery, and mixed arrays", async () => {
    const app = express();
    installRequestTelemetry(app, { ignoreSuccessfulPaths: ["/health", "/readyz"] });

    // Custom middleware-answered quiet path in web mode
    let readyDown = false;
    app.use("/readyz", (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      res.status(readyDown ? 503 : 200).json({ ready: !readyDown });
    });

    // Abortable quiet /health route — aborting a quiet path MUST still log!
    let abortHealth = false;
    app.get("/health", (_req, res) => {
      if (abortHealth) {
        res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "1000" });
        res.write("ok");
        return;
      }
      res.json({ ok: true });
    });

    // RFC 9112 absolute-form targets against array routes
    app.get(["/abs-a", "/abs-b/*splat"], (_req, res) => res.json({ ok: true }));

    // Mixed suffixed/complex + simple :param array route -> must not misattribute to simple :param
    app.get(["/files/:name.json", "/files/:id"], (_req, res) => res.json({ ok: true }));

    // Mixed [string, RegExp] array route with & without setRequestLogPattern
    app.get(["/mixed-lit", /^\/mixed-rx\/.*/], (req, res) => {
      if (req.headers["x-label"] === "1") setRequestLogPattern(res, "/mixed-rx/:item/");
      res.json({ ok: true });
    });

    // Pure-RegExp array route
    app.get([/^\/rx-arr-1\/.*/, /^\/rx-arr-2\/.*/], (_req, res) => res.json({ ok: true }));

    // Outer route guard (app.all) -> recordRouterBase child router
    app.all("/guarded/*splat", (_req, _res, next) => next());
    const guardedRouter = express.Router();
    guardedRouter.use((req, res, next) => {
      if (req.headers["x-gate"] === "1") {
        setRequestLogPattern(res, "/guarded/gate/");
        res.status(403).json({ error: "denied" });
        return;
      }
      if (req.headers["x-throw"] === "1") {
        next(new Error("guarded mw fail"));
        return;
      }
      next();
    });
    guardedRouter.get("/ok/:id", (_req, res) => res.json({ ok: true }));
    app.use("/guarded", recordRouterBase("/guarded", guardedRouter));

    // Falsy next(false) / next("") clean exit from wrapped router
    const falsyRouter = express.Router();
    falsyRouter.get("/falsy-false", (_req, _res, next) => next(false));
    falsyRouter.get("/falsy-empty", (_req, _res, next) => next(""));
    app.use("/falsy", recordRouterBase("/falsy", falsyRouter));
    app.get("/falsy/falsy-false", (_req, res) => res.json({ ok: true }));
    app.get("/falsy/falsy-empty", (_req, res) => res.json({ ok: true }));

    // Nested error recovery: inner router throws, outer router error handler recovers with next()
    const recoverOuter = express.Router();
    const recoverInner = express.Router({ mergeParams: true });
    recoverInner.get("/inner", () => {
      throw new Error("recoverable");
    });
    recoverInner.get("/outer-exit", () => {
      throw new Error("recover-to-app");
    });
    recoverOuter.use("/loc/:loc", recordRouterBase("/loc/:loc", recoverInner));
    recoverOuter.use((err, _req, _res, next) => {
      if (err instanceof Error && (err.message === "recoverable" || err.message === "recover-to-app")) {
        next();
        return;
      }
      next(err);
    });
    recoverOuter.get("/loc/:loc/inner", (_req, res) => res.json({ recovered: "outer" }));
    app.use("/rec", recordRouterBase("/rec", recoverOuter));
    app.get("/rec/loc/:loc/outer-exit", (_req, res) => res.json({ recovered: "app" }));

    // Async thenable handler wrapped in recordRouterBase
    app.use(
      "/async-wrap",
      recordRouterBase("/async-wrap", async () => {
        throw new Error("async wrapper rejection");
      }),
    );

    installErrorTelemetry(app);
    installTerminalErrorHandler(app);

    await withServer(app, async (port) => {
      // 1. Aborted request on a quiet path (/health) MUST still be logged with aborted: true
      abortHealth = true;
      try {
        const aborted = await captureLogs(async () => {
          const socket = net.connect(port, "127.0.0.1");
          await once(socket, "connect");
          socket.write("GET /health HTTP/1.1\r\nHost: test\r\n\r\n");
          await once(socket, "data");
          socket.destroy();
        });
        const line = aborted.lines.find((l) => l.event === "http_request");
        assert.equal(line?.path, "/health");
        assert.equal(line?.aborted, true);
        assert.equal(line?.level, "warn");
      } finally {
        abortHealth = false;
      }

      // 2. Custom middleware-answered quiet path in web mode (/readyz) + HEAD
      assert.equal(
        (await captureLogs(() => rawRequest(port, "/readyz"), { expectSilence: true }))
          .lines.filter((l) => l.event === "http_request").length,
        0,
      );
      readyDown = true;
      try {
        const down = await captureLogs(() => rawRequest(port, "/readyz", { method: "HEAD" }));
        assert.equal(down.result.status, 503);
        assert.equal(down.lines.find((l) => l.event === "http_request")?.path, "/readyz");
      } finally {
        readyDown = false;
      }

      // 3. HEAD unrouted labels (page & asset)
      const headPage = await captureLogs(() => rawRequest(port, `/${PLANTED_EMAIL}/view`, { method: "HEAD" }));
      assert.equal(headPage.lines.find((l) => l.event === "http_request")?.path, "/(page)");
      const headAsset = await captureLogs(() => rawRequest(port, `/assets/${PLANTED_EMAIL}.js`, { method: "HEAD" }));
      assert.equal(headAsset.lines.find((l) => l.event === "http_request")?.path, "/(asset)");

      // 4. RFC 9112 absolute-form HTTP/1.1 URIs
      const absA = await captureLogs(() => rawRequest(port, "http://evil.com/abs-a"));
      assert.equal(absA.lines.find((l) => l.event === "http_request")?.path, "/abs-a");
      const absUnroutedApi = await captureLogs(() => rawRequest(port, `http://evil.com/api/${PLANTED_EMAIL}`));
      assert.equal(absUnroutedApi.lines.find((l) => l.event === "http_request")?.path, "/api/(unrouted)");
      const absHealth = await captureLogs(() => rawRequest(port, "http://evil.com/health"), { expectSilence: true });
      assert.equal(absHealth.lines.filter((l) => l.event === "http_request").length, 0);

      // 5. Mixed suffixed + simple :param array route -> falls back to "|" instead of false simple-param claim
      const mixedParam = await captureLogs(() => rawRequest(port, "/files/report.json"));
      assert.equal(mixedParam.lines.find((l) => l.event === "http_request")?.path, "/files/:name.json|/files/:id");

      // 6. Mixed [string, RegExp] array route with & without setRequestLogPattern (also proves trailing slash trim)
      const mixedLit = await captureLogs(() => rawRequest(port, "/mixed-lit"));
      assert.equal(mixedLit.lines.find((l) => l.event === "http_request")?.path, "/mixed-lit");
      const mixedRxLabelled = await captureLogs(() =>
        rawRequest(port, `/mixed-rx/${PLANTED_EMAIL}`, { headers: { "x-label": "1" } }),
      );
      assert.equal(mixedRxLabelled.lines.find((l) => l.event === "http_request")?.path, "/mixed-rx/:item");
      const mixedRxRaw = await captureLogs(() => rawRequest(port, `/mixed-rx/${PLANTED_EMAIL}`));
      assert.equal(mixedRxRaw.lines.find((l) => l.event === "http_request")?.path, "/mixed-lit|/(regexp)");

      // 7. Pure-RegExp array route
      const rxArr = await captureLogs(() => rawRequest(port, `/rx-arr-2/${PLANTED_EMAIL}`));
      assert.equal(rxArr.lines.find((l) => l.event === "http_request")?.path, "/(regexp)");

      // 8. Outer app.all guard -> child recordRouterBase gate, throw, and inner route
      const gGate = await captureLogs(() =>
        rawRequest(port, `/guarded/${PLANTED_EMAIL}`, { headers: { "x-gate": "1" } }),
      );
      assert.equal(gGate.result.status, 403);
      assert.equal(gGate.lines.find((l) => l.event === "http_request")?.path, "/guarded/gate");

      const gThrow = await captureLogs(() =>
        rawRequest(port, `/guarded/${PLANTED_EMAIL}`, { headers: { "x-throw": "1" } }),
      );
      assert.equal(gThrow.result.status, 500);
      assert.equal(gThrow.lines.find((l) => l.event === "unhandled_error")?.path, "/guarded/*splat");
      assert.equal(gThrow.lines.find((l) => l.event === "http_request")?.path, "/guarded/*splat");

      const gInner = await captureLogs(() => rawRequest(port, `/guarded/ok/${PLANTED_EMAIL}`));
      assert.equal(gInner.lines.find((l) => l.event === "http_request")?.path, "/guarded/ok/:id");

      // 9. Falsy next(false) and next("") pop wrapped router frame cleanly
      for (const p of ["/falsy/falsy-false", "/falsy/falsy-empty"]) {
        const res = await captureLogs(() => rawRequest(port, p));
        assert.equal(res.result.status, 200);
        assert.equal(res.lines.find((l) => l.event === "http_request")?.path, p);
      }

      // 10. Nested error recovery: neither inner-router recovery nor outer-app recovery orphans child frame
      const recOuter = await captureLogs(() => rawRequest(port, `/rec/loc/${PLANTED_EMAIL}/inner`));
      assert.equal(recOuter.result.status, 200);
      assert.equal(recOuter.lines.find((l) => l.event === "http_request")?.path, "/rec/loc/:loc/inner");
      const recApp = await captureLogs(() => rawRequest(port, `/rec/loc/${PLANTED_EMAIL}/outer-exit`));
      assert.equal(recApp.result.status, 200);
      assert.equal(recApp.lines.find((l) => l.event === "http_request")?.path, "/rec/loc/:loc/outer-exit");

      // 11. Async thenable rejection inside recordRouterBase reaches error telemetry cleanly
      const asyncWrap = await captureLogs(() => rawRequest(port, `/async-wrap/${PLANTED_EMAIL}/view`));
      assert.equal(asyncWrap.result.status, 500);
      assert.equal(asyncWrap.lines.find((l) => l.event === "unhandled_error")?.path, "/(page)");
      assert.ok(!asyncWrap.raw.includes(PLANTED_EMAIL));
    });

    // Custom quiet path in "api" mode (e.g. /api/health configured explicitly)
    const apiApp = express();
    installRequestTelemetry(apiApp, { unroutedMode: "api", ignoreSuccessfulPaths: ["/api/health"] });
    let apiHealthDown = false;
    apiApp.use("/api/health", (req, res, next) => {
      if (req.method !== "GET") { next(); return; }
      res.status(apiHealthDown ? 503 : 200).json({ ok: !apiHealthDown });
    });
    await withServer(apiApp, async (port) => {
      assert.equal(
        (await captureLogs(() => rawRequest(port, "/api/health"), { expectSilence: true }))
          .lines.filter((l) => l.event === "http_request").length,
        0,
      );
      apiHealthDown = true;
      const down = await captureLogs(() => rawRequest(port, "/api/health"));
      assert.equal(down.lines.find((l) => l.event === "http_request")?.path, "/api/health");
    });
  });
});

describe("fail-fast option and helper validation", () => {
  it("rejects invalid recordRouterBase, setRequestLogPattern, and installRequestTelemetry options", () => {
    const router = express.Router();
    for (const badPattern of [123, null, undefined]) {
      assert.throws(() => recordRouterBase(badPattern, router), TypeError);
    }
    for (const badPattern of ["", "api", "(unrouted)", "/api?x=1", "/api#frag", "/api bad", "//api", `/${"a".repeat(200)}`]) {
      assert.throws(() => recordRouterBase(badPattern, router), RangeError, `accepted ${JSON.stringify(badPattern)}`);
    }
    for (const badRouter of [undefined, null, {}, "/api"]) {
      assert.throws(() => recordRouterBase("/api", badRouter), TypeError);
    }

    const fakeRes = {};
    for (const badRes of [null, undefined, "res", 42]) {
      assert.throws(() => setRequestLogPattern(badRes, "/ok"), TypeError);
    }
    for (const badPattern of [123, null, undefined]) {
      assert.throws(() => setRequestLogPattern(fakeRes, badPattern), TypeError);
    }
    for (const badPattern of ["", "api", "other", "/ok?a=1", "/ok#b", "/ok bad", "//ok", `/${"a".repeat(200)}`]) {
      assert.throws(() => setRequestLogPattern(fakeRes, badPattern), RangeError, `accepted ${JSON.stringify(badPattern)}`);
    }
    assert.doesNotThrow(() => setRequestLogPattern(fakeRes, "(unrouted)"));
    assert.doesNotThrow(() => setRequestLogPattern(fakeRes, "/api/setup/:location/"));
    assert.equal(loggedRequestPath({ method: "GET" }, fakeRes), "/api/setup/:location");

    assert.throws(() => installRequestTelemetry(express(), null), TypeError);
    assert.throws(() => installRequestTelemetry(express(), []), TypeError);
    assert.throws(() => installRequestTelemetry(express(), { unroutedMode: "other" }), RangeError);
    assert.throws(() => installRequestTelemetry(express(), { ignoreSuccessfulPaths: "/health" }), TypeError);
    assert.throws(() => installRequestTelemetry(express(), { ignoreSuccessfulPaths: [123] }), TypeError);
    assert.throws(() => installRequestTelemetry(express(), { ignoreSuccessfulPaths: [""] }), RangeError);
    assert.throws(() => installRequestTelemetry(express(), { ignoreSuccessfulPaths: ["not-a-path"] }), RangeError);
    assert.throws(() => installRequestTelemetry(express(), { ignoreSuccessfulPaths: ["/health?x=1"] }), RangeError);
  });
});

describe("published TypeScript declarations for request telemetry", () => {
  function diagnosticsFor(source) {
    const file = path.join(root, "test", "__telemetry_consumer__.ts");
    const options = {
      strict: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      skipLibCheck: true,
      types: [],
    };
    const host = ts.createCompilerHost(options);
    const readFile = host.readFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    host.readFile = (name) => (path.resolve(name) === file ? source : readFile(name));
    host.fileExists = (name) => path.resolve(name) === file || fileExists(name);
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (name, languageVersion, ...rest) =>
      path.resolve(name) === file
        ? ts.createSourceFile(name, source, languageVersion, true)
        : getSourceFile(name, languageVersion, ...rest);
    const program = ts.createProgram([file], options, host);
    return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  }

  it("exports typed helpers and rejects missing required arguments", () => {
    const ok = diagnosticsFor(`
      import type { Express, Request, Response, Router } from "express";
      import {
        installRequestTelemetry,
        loggedRequestPath,
        recordRouterBase,
        setRequestLogPattern,
        type RequestTelemetryOptions,
        type UnroutedPathMode,
      } from "../dist/index.js";
      declare const app: Express;
      declare const req: Request;
      declare const res: Response;
      declare const router: Router;
      const mode: UnroutedPathMode = "api";
      const opts: RequestTelemetryOptions = { ignoreSuccessfulPaths: ["/health"], unroutedMode: mode };
      installRequestTelemetry(app, opts);
      app.use("/api", recordRouterBase("/api", router));
      setRequestLogPattern(res, "/api/setup/:location");
      const p: string = loggedRequestPath(req, res);
      void p;
    `);
    assert.deepEqual(ok, []);

    const missingRouter = diagnosticsFor(`
      import { recordRouterBase } from "../dist/index.js";
      recordRouterBase("/api");
    `);
    assert.ok(missingRouter.length > 0, "1-arg recordRouterBase must be a compile error");

    const missingRes = diagnosticsFor(`
      import type { Request } from "express";
      import { loggedRequestPath } from "../dist/index.js";
      declare const req: Request;
      loggedRequestPath(req);
    `);
    assert.ok(missingRes.length > 0, "1-arg loggedRequestPath must be a compile error");
  });
});
