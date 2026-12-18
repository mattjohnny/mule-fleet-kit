// Real-Express, real-socket and unit behavioral tests for the http-security brick.
// Every security guarantee here is backed by deliberate breakages in scripts/mutation.mjs.

import assert from "node:assert/strict";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import express from "express";
import ts from "typescript";

import {
  DEFAULT_SESSION_TTL_MS,
  SAFE_HTTP_METHODS,
  applySecurityHeaders,
  buildContentSecurityPolicy,
  createCspNonce,
  createRateLimiter,
  createSameOriginMiddleware,
  createSecurityHeadersMiddleware,
  installRenderCallerAttribution,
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
} from "../dist/index.js";

async function withServer(app, run) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.close();
  }
}

function withEnv(overrides, fn) {
  const saved = new Map();
  for (const key of Object.keys(overrides)) {
    saved.set(key, process.env[key]);
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withEnvAsync(overrides, fn) {
  const saved = new Map();
  for (const key of Object.keys(overrides)) {
    saved.set(key, process.env[key]);
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// --- Environment & Cookies ---------------------------------------------------

describe("environment and secure-request detection", () => {
  it("detects production from NODE_ENV=production or non-empty RENDER", () => {
    assert.equal(isProductionEnvironment({ NODE_ENV: "production" }), true);
    assert.equal(isProductionEnvironment({ NODE_ENV: "development", RENDER: "true" }), true);
    assert.equal(isProductionEnvironment({ NODE_ENV: "development", RENDER: "1" }), true);
    assert.equal(isProductionEnvironment({ NODE_ENV: "development", RENDER: "" }), false);
    assert.equal(isProductionEnvironment({ NODE_ENV: "test" }), false);
    assert.equal(isProductionEnvironment({}), false);
  });

  it("defaults to process.env when env argument is omitted", () => {
    withEnv({ NODE_ENV: "production", RENDER: undefined }, () => {
      assert.equal(isProductionEnvironment(), true);
    });
    withEnv({ NODE_ENV: "test", RENDER: "true" }, () => {
      assert.equal(isProductionEnvironment(), true);
    });
    withEnv({ NODE_ENV: "test", RENDER: undefined }, () => {
      assert.equal(isProductionEnvironment(), false);
    });
  });

  it("isSecureRequest honors req.secure over real Express behind trusted proxy and falls back to env", async () => {
    const app = express();
    app.set("trust proxy", 1);
    app.get("/check", (req, res) => {
      res.json({
        devEnv: isSecureRequest(req, { NODE_ENV: "development" }),
        prodEnv: isSecureRequest(req, { NODE_ENV: "production" }),
        renderEnv: isSecureRequest(req, { RENDER: "true" }),
      });
    });

    await withServer(app, async (origin) => {
      const plain = await fetch(`${origin}/check`).then((r) => r.json());
      assert.deepEqual(plain, { devEnv: false, prodEnv: true, renderEnv: true });

      const forwardedHttps = await fetch(`${origin}/check`, {
        headers: { "x-forwarded-proto": "https" },
      }).then((r) => r.json());
      assert.deepEqual(forwardedHttps, { devEnv: true, prodEnv: true, renderEnv: true });
    });
  });
});

describe("sessionCookieName and sessionCookieOptions", () => {
  it("exports DEFAULT_SESSION_TTL_MS as 8 hours in milliseconds", () => {
    assert.equal(DEFAULT_SESSION_TTL_MS, 8 * 60 * 60 * 1000);
  });

  it("applies __Host- prefix when secure and keeps baseName when insecure", () => {
    assert.equal(sessionCookieName("mule_app_session", true), "__Host-mule_app_session");
    assert.equal(sessionCookieName("mule_app_session", false), "mule_app_session");
    withEnv({ NODE_ENV: "production", RENDER: undefined }, () => {
      assert.equal(sessionCookieName("mule_app_session"), "__Host-mule_app_session");
    });
    withEnv({ NODE_ENV: "development", RENDER: undefined }, () => {
      assert.equal(sessionCookieName("mule_app_session"), "mule_app_session");
    });
  });

  it("refuses invalid cookie names and already-prefixed __Host- / __Secure- names", () => {
    for (const bad of [
      "",
      "   ",
      "bad name",
      "bad;name",
      "bad=name",
      "bad\r\nname",
      "bad\0name",
      "__Host-mule_session",
      "__host-mule_session",
      "__HOST-mule_session",
      "__Secure-mule_session",
      "__secure-mule_session",
      123,
    ]) {
      assert.throws(() => sessionCookieName(bad, true), RangeError, `expected RangeError for ${String(bad)}`);
    }
  });

  it("sessionCookieOptions enforces HttpOnly, Path=/, Strict default, no domain, and validates options", () => {
    const prod = sessionCookieOptions({ secure: true });
    assert.deepEqual(prod, {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      maxAge: DEFAULT_SESSION_TTL_MS,
      path: "/",
    });
    assert.equal(Object.prototype.hasOwnProperty.call(prod, "domain"), false);

    const laxPriority = sessionCookieOptions({
      secure: false,
      sameSite: "Lax",
      maxAgeMs: 60_000,
      priority: "high",
    });
    assert.deepEqual(laxPriority, {
      httpOnly: true,
      secure: false,
      sameSite: "lax",
      maxAge: 60_000,
      path: "/",
      priority: "high",
    });
    assert.equal(Object.prototype.hasOwnProperty.call(laxPriority, "domain"), false);

    assert.throws(() => sessionCookieOptions({ sameSite: "None" }), RangeError);
    assert.throws(() => sessionCookieOptions({ sameSite: "strict" }), RangeError);
    assert.throws(() => sessionCookieOptions({ maxAgeMs: -1 }), RangeError);
    assert.throws(() => sessionCookieOptions({ maxAgeMs: 1.5 }), RangeError);
    assert.throws(() => sessionCookieOptions({ maxAgeMs: Number.POSITIVE_INFINITY }), RangeError);
    assert.throws(() => sessionCookieOptions({ priority: "urgent" }), RangeError);
  });
});

describe("serializeSessionCookie and expired cookie serializers", () => {
  it("serializes secure and insecure session cookies with synchronized __Host- and Secure", () => {
    assert.equal(
      serializeSessionCookie({
        baseName: "mule_smallwares_session",
        token: "tok/1+2=3",
        secure: true,
      }),
      "__Host-mule_smallwares_session=tok%2F1%2B2%3D3; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800",
    );
    assert.equal(
      serializeSessionCookie({
        baseName: "mule_smallwares_session",
        token: "tok-plain",
        secure: false,
      }),
      "mule_smallwares_session=tok-plain; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800",
    );
    assert.equal(
      serializeSessionCookie({
        baseName: "mule_portal_session",
        token: "abc",
        secure: true,
        sameSite: "Lax",
        maxAgeSeconds: 3600,
      }),
      "__Host-mule_portal_session=abc; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600",
    );
    assert.equal(
      serializeSessionCookie({
        baseName: "mule_portal_session",
        token: "abc",
        secure: false,
        maxAgeMs: 65_900,
      }),
      "mule_portal_session=abc; Path=/; HttpOnly; SameSite=Strict; Max-Age=65",
    );
  });

  it("refuses empty tokens, control-character injection, bad sameSite, and bad maxAge", () => {
    for (const token of ["", "a\r\nSet-Cookie: evil=1", "a\nb", "a\rb", "a\0b", null]) {
      assert.throws(
        () => serializeSessionCookie({ baseName: "sess", token, secure: true }),
        RangeError,
      );
    }
    assert.throws(
      () => serializeSessionCookie({ baseName: "sess", token: "ok", sameSite: "None" }),
      RangeError,
    );
    assert.throws(
      () => serializeSessionCookie({ baseName: "sess", token: "ok", maxAgeSeconds: -1 }),
      RangeError,
    );
    assert.throws(
      () => serializeSessionCookie({ baseName: "sess", token: "ok", maxAgeSeconds: 1.5 }),
      RangeError,
    );
    assert.throws(
      () => serializeSessionCookie({ baseName: "sess", token: "ok", maxAgeMs: -5 }),
      RangeError,
    );
  });

  it("serializes expired session cookies and refuses __Host- without Secure", () => {
    assert.equal(
      serializeExpiredSessionCookie({ baseName: "mule_smallwares_session", secure: true }),
      "__Host-mule_smallwares_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
    assert.equal(
      serializeExpiredSessionCookie({ baseName: "mule_smallwares_session", secure: false }),
      "mule_smallwares_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
    assert.equal(
      serializeExpiredSessionCookie({
        baseName: "mule_portal_session",
        secure: true,
        sameSite: "Lax",
        useHostPrefix: false,
      }),
      "mule_portal_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
    assert.throws(
      () => serializeExpiredSessionCookie({ baseName: "sess", secure: false, useHostPrefix: true }),
      RangeError,
    );
  });

  it("serializeExpiredSessionCookies matches Portal's dual-clear pattern", () => {
    assert.deepEqual(
      serializeExpiredSessionCookies({ baseName: "mule_portal_session", secure: false, sameSite: "Lax" }),
      [
        "mule_portal_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
      ],
    );
    assert.deepEqual(
      serializeExpiredSessionCookies({ baseName: "mule_portal_session", secure: true, sameSite: "Lax" }),
      [
        "mule_portal_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
        "__Host-mule_portal_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
      ],
    );
  });
});

describe("readCookie and readSessionCookie over real Express requests", () => {
  it("reads cookies cleanly, decodes URI components, and fails closed on duplicates or bad encoding", () => {
    assert.equal(readCookie("a=1; sess=hello%20world; b=2", "sess"), "hello world");
    assert.equal(readCookie("other=1", "sess"), null);
    assert.equal(readCookie(undefined, "sess"), null);
    assert.equal(readCookie("sess=", "sess"), null);
    assert.equal(readCookie("sess=%E0%A4%A", "sess"), null);
    assert.equal(readCookie("sess=good; sess=%E0%A4%A", "sess"), null);
    assert.equal(readCookie("sess=good; sess=", "sess"), null);

    // Default rejectDuplicates: "differing"
    assert.equal(readCookie("sess=same; sess=same", "sess"), "same");
    assert.equal(readCookie("sess=first; sess=second", "sess"), null);

    // Strict rejectDuplicates: "any"
    assert.equal(readCookie("sess=same; sess=same", "sess", { rejectDuplicates: "any" }), null);
    assert.equal(readCookie("sess=only", "sess", { rejectDuplicates: "any" }), "only");

    // Prototype keys do not collide with Object.prototype
    assert.equal(readCookie("a=1", "toString"), null);
    assert.equal(readCookie("a=1", "constructor"), null);
    assert.equal(readCookie("__proto__=x", "__proto__"), "x");

    // Values containing '=' (e.g. base64 padding) survive intact
    assert.equal(readCookie("sess=YWJj==; other=1", "sess"), "YWJj==");

    // Invalid names and policies throw RangeError
    assert.throws(() => readCookie("a=1", ""), RangeError);
    assert.throws(() => readCookie("a=1", "bad=name"), RangeError);
    assert.throws(() => readCookie("a=1", "a", { rejectDuplicates: "none" }), RangeError);
    assert.throws(() => readSessionCookie("a=1", "__Host-sess"), RangeError);
    assert.throws(() => readSessionCookie("a=1", "__Secure-sess"), RangeError);
  });

  it("readSessionCookie with allowLegacyFallback never falls back when __Host- is present but invalid or duplicated", async () => {
    const app = express();
    app.get("/cookie", (req, res) => {
      res.json({
        strictSecure: readSessionCookie(req, "mule_sess", { secure: true }),
        strictDev: readSessionCookie(req, "mule_sess", { secure: false }),
        fallbackDiffering: readSessionCookie(req, "mule_sess", {
          allowLegacyFallback: true,
        }),
        fallbackAny: readSessionCookie(req, "mule_sess", {
          allowLegacyFallback: true,
          rejectDuplicates: "any",
        }),
      });
    });

    await withServer(app, async (origin) => {
      const ask = async (cookie) => {
        const response = await fetch(`${origin}/cookie`, {
          headers: cookie === undefined ? {} : { cookie },
        });
        assert.equal(response.status, 200);
        return response.json();
      };

      // Both present: __Host- wins
      assert.deepEqual(await ask("__Host-mule_sess=hostTok; mule_sess=legacyTok"), {
        strictSecure: "hostTok",
        strictDev: "legacyTok",
        fallbackDiffering: "hostTok",
        fallbackAny: "hostTok",
      });

      // Only legacy present: fallback reads legacy, strictSecure returns null
      assert.deepEqual(await ask("mule_sess=legacyTok"), {
        strictSecure: null,
        strictDev: "legacyTok",
        fallbackDiffering: "legacyTok",
        fallbackAny: "legacyTok",
      });

      // Duplicated differing __Host- plus valid legacy: MUST fail closed (never fall back!)
      assert.deepEqual(
        await ask("__Host-mule_sess=tokA; __Host-mule_sess=tokB; mule_sess=legacyTok"),
        {
          strictSecure: null,
          strictDev: "legacyTok",
          fallbackDiffering: null,
          fallbackAny: null,
        },
      );

      // Duplicated identical __Host- plus valid legacy under rejectDuplicates: "any": MUST fail closed
      assert.deepEqual(
        await ask("__Host-mule_sess=tokA; __Host-mule_sess=tokA; mule_sess=legacyTok"),
        {
          strictSecure: "tokA",
          strictDev: "legacyTok",
          fallbackDiffering: "tokA",
          fallbackAny: null,
        },
      );

      // Empty or malformed __Host- plus valid legacy: MUST fail closed (never fall back!)
      assert.deepEqual(await ask("__Host-mule_sess=; mule_sess=legacyTok"), {
        strictSecure: null,
        strictDev: "legacyTok",
        fallbackDiffering: null,
        fallbackAny: null,
      });
      assert.deepEqual(await ask("__Host-mule_sess=%ZZ; mule_sess=legacyTok"), {
        strictSecure: null,
        strictDev: "legacyTok",
        fallbackDiffering: null,
        fallbackAny: null,
      });
    });
  });
});

// --- Origin & Same-Origin Verification ---------------------------------------

describe("origin normalization and same-origin checks", () => {
  it("SAFE_HTTP_METHODS and isSafeHttpMethod recognize GET, HEAD, OPTIONS only", () => {
    assert.deepEqual([...SAFE_HTTP_METHODS].sort(), ["GET", "HEAD", "OPTIONS"]);
    assert.equal(isSafeHttpMethod("GET"), true);
    assert.equal(isSafeHttpMethod("get"), true);
    assert.equal(isSafeHttpMethod("head"), true);
    assert.equal(isSafeHttpMethod("OPTIONS"), true);
    assert.equal(isSafeHttpMethod("POST"), false);
    assert.equal(isSafeHttpMethod("PUT"), false);
    assert.equal(isSafeHttpMethod("PATCH"), false);
    assert.equal(isSafeHttpMethod("DELETE"), false);
    assert.equal(isSafeHttpMethod(" GET "), false);
  });

  it("normalizeOrigin strictly validates http/https origins without whitespace, controls, or userinfo", () => {
    assert.equal(normalizeOrigin("https://app.example/path?a=1"), "https://app.example");
    assert.equal(normalizeOrigin("https://APP.Example:443/"), "https://app.example");
    assert.equal(normalizeOrigin("http://127.0.0.1:3000/foo"), "http://127.0.0.1:3000");
    assert.equal(normalizeOrigin("https://app.example/users/matt@otherbird.com"), "https://app.example");

    for (const bad of [
      undefined,
      "",
      "null",
      " https://app.example",
      "https://app.example ",
      "https://app.example\r\n",
      "https://app.example\0",
      "javascript:alert(1)",
      "ftp://app.example",
      "file:///etc/passwd",
      "https://user:pass@app.example",
      "https://user@app.example",
      "https://@app.example",
      "not-a-url",
    ]) {
      assert.equal(normalizeOrigin(bad), null, `expected null for ${String(bad)}`);
    }
  });

  it("requestOriginIs and requestCameFrom enforce strict Origin equality and never fall back when Origin is present", async () => {
    const app = express();
    const trusted = "https://portal.example/login";
    app.post("/check", (req, res) => {
      res.json({
        originIs: requestOriginIs(req, trusted),
        cameFromStrict: requestCameFrom(req, trusted),
        cameFromFallback: requestCameFrom(req, trusted, { allowRefererFallback: true }),
      });
    });

    await withServer(app, async (origin) => {
      const post = (headers) =>
        fetch(`${origin}/check`, { method: "POST", headers }).then((r) => r.json());

      // Exact matching Origin
      assert.deepEqual(await post({ origin: "https://portal.example" }), {
        originIs: true,
        cameFromStrict: true,
        cameFromFallback: true,
      });

      // Decorated Origin (trailing slash / path / userinfo) MUST fail
      assert.deepEqual(await post({ origin: "https://portal.example/" }), {
        originIs: false,
        cameFromStrict: false,
        cameFromFallback: false,
      });
      assert.deepEqual(await post({ origin: "https://portal.example/path" }), {
        originIs: false,
        cameFromStrict: false,
        cameFromFallback: false,
      });

      // Wrong Origin with matching Referer: MUST NOT fall back to Referer!
      assert.deepEqual(
        await post({
          origin: "https://evil.example",
          referer: "https://portal.example/app",
        }),
        {
          originIs: false,
          cameFromStrict: false,
          cameFromFallback: false,
        },
      );

      // Null Origin with matching Referer: MUST NOT fall back to Referer!
      assert.deepEqual(
        await post({
          origin: "null",
          referer: "https://portal.example/app",
        }),
        {
          originIs: false,
          cameFromStrict: false,
          cameFromFallback: false,
        },
      );

      // Empty Origin header with matching Referer: MUST NOT fall back to Referer!
      assert.deepEqual(
        await post({
          origin: "",
          referer: "https://portal.example/app",
        }),
        {
          originIs: false,
          cameFromStrict: false,
          cameFromFallback: false,
        },
      );

      // Absent Origin with matching Referer: allowed ONLY when allowRefererFallback is true
      assert.deepEqual(await post({ referer: "https://portal.example/app" }), {
        originIs: false,
        cameFromStrict: false,
        cameFromFallback: true,
      });
    });
  });

  it("requestIsSameOrigin enforces Sec-Fetch-Site: cross-site, Host validation, appUrls fail-closed, and fallback precedence", async () => {
    const app = express();
    app.post("/default", (req, res) => {
      res.json({ ok: requestIsSameOrigin(req) });
    });
    app.post("/configured", (req, res) => {
      res.json({
        ok: requestIsSameOrigin(req, {
          appUrls: ["https://app.example"],
          allowRefererFallback: true,
          allowSecFetchSiteFallback: true,
        }),
      });
    });
    app.post("/empty-app-urls", (req, res) => {
      res.json({
        emptyStr: requestIsSameOrigin(req, { appUrls: "" }),
        emptyArr: requestIsSameOrigin(req, { appUrls: [] }),
      });
    });
    app.post("/both", (req, res) => {
      res.json({
        ok: requestIsSameOrigin(req, {
          appUrls: "https://app.example",
          allowRequestHost: true,
        }),
      });
    });

    await withServer(app, async (origin) => {
      const post = (path, headers = {}) =>
        fetch(`${origin}${path}`, { method: "POST", headers }).then((r) => r.json());

      // Default uses request Host over real socket
      assert.deepEqual(await post("/default", { origin }), { ok: true });
      assert.deepEqual(await post("/default", { origin: "https://evil.example" }), { ok: false });
      assert.deepEqual(await post("/default"), { ok: false });

      // Sec-Fetch-Site: cross-site immediately refuses EVEN with matching Origin!
      assert.deepEqual(
        await post("/default", { origin, "sec-fetch-site": "cross-site" }),
        { ok: false },
      );
      assert.deepEqual(
        await post("/configured", {
          origin: "https://app.example",
          "sec-fetch-site": "CROSS-SITE",
        }),
        { ok: false },
      );
      assert.deepEqual(
        await post("/configured", {
          origin: "https://app.example",
          "sec-fetch-site": "same-origin, cross-site",
        }),
        { ok: false },
      );

      // Configured appUrls refuses request Host when allowRequestHost is omitted
      assert.deepEqual(await post("/configured", { origin }), { ok: false });
      assert.deepEqual(await post("/configured", { origin: "https://app.example" }), { ok: true });
      // Wrong Origin does NOT fall back to Referer or Sec-Fetch-Site
      assert.deepEqual(
        await post("/configured", {
          origin: "https://evil.example",
          referer: "https://app.example/page",
          "sec-fetch-site": "same-origin",
        }),
        { ok: false },
      );
      // Absent Origin uses Referer fallback; wrong Referer does NOT fall through to Sec-Fetch-Site
      assert.deepEqual(
        await post("/configured", {
          referer: "https://app.example/page",
          "sec-fetch-site": "same-origin",
        }),
        { ok: true },
      );
      assert.deepEqual(
        await post("/configured", {
          referer: "https://evil.example/page",
          "sec-fetch-site": "same-origin",
        }),
        { ok: false },
      );
      // Absent Origin and Referer uses Sec-Fetch-Site fallback ("same-origin" or "none")
      assert.deepEqual(await post("/configured", { "sec-fetch-site": "same-origin" }), { ok: true });
      assert.deepEqual(await post("/configured", { "sec-fetch-site": "none" }), { ok: true });
      assert.deepEqual(await post("/configured", { "sec-fetch-site": "same-site" }), { ok: false });
      assert.deepEqual(await post("/configured"), { ok: false });

      // Empty appUrls ("", []) MUST fail closed instead of falling back to Host
      assert.deepEqual(await post("/empty-app-urls", { origin }), {
        emptyStr: false,
        emptyArr: false,
      });

      // Explicit allowRequestHost: true allows both appUrls and request Host
      assert.deepEqual(await post("/both", { origin }), { ok: true });
      assert.deepEqual(await post("/both", { origin: "https://app.example" }), { ok: true });
    });
  });

  it("requestIsSameOrigin refuses malformed Host headers with path or userinfo", () => {
    const fakeReq = (host, originHeader, protocol = "https") => ({
      protocol,
      get(name) {
        const lower = name.toLowerCase();
        if (lower === "host") return host;
        if (lower === "origin") return originHeader;
        return undefined;
      },
    });
    assert.equal(requestIsSameOrigin(fakeReq("app.example:443", "https://app.example")), true);
    assert.equal(requestIsSameOrigin(fakeReq("app.example/evil", "https://app.example")), false);
    assert.equal(requestIsSameOrigin(fakeReq("evil@app.example", "https://app.example")), false);
    assert.equal(requestIsSameOrigin(fakeReq("app.example?x=1", "https://app.example")), false);
  });

  it("createSameOriginMiddleware skips safe methods and exemptPaths, blocks cross-site POSTs with 403 JSON and optional no-store", async () => {
    const app = express();
    app.use(
      createSameOriginMiddleware({
        exemptPaths: ["/sso"],
        errorMessage: "Origin denied.",
        errorCode: "CROSS_SITE",
        noStoreOnReject: true,
      }),
    );
    app.get("/data", (_req, res) => res.json({ ok: true }));
    app.post("/sso", (_req, res) => res.json({ sso: true }));
    app.post("/mutate", (_req, res) => res.json({ mutated: true }));

    await withServer(app, async (origin) => {
      const getRes = await fetch(`${origin}/data`);
      assert.equal(getRes.status, 200);

      const exemptRes = await fetch(`${origin}/sso`, {
        method: "POST",
        headers: { origin: "https://portal.example" },
      });
      assert.equal(exemptRes.status, 200);

      const allowedPost = await fetch(`${origin}/mutate`, {
        method: "POST",
        headers: { origin },
      });
      assert.equal(allowedPost.status, 200);

      const blockedPost = await fetch(`${origin}/mutate`, {
        method: "POST",
        headers: { origin: "https://evil.example" },
      });
      assert.equal(blockedPost.status, 403);
      assert.equal(blockedPost.headers.get("cache-control"), "no-store");
      assert.deepEqual(await blockedPost.json(), {
        error: "Origin denied.",
        code: "CROSS_SITE",
      });
    });
  });
});

// --- Rate-Limiter Factory (#61-safe) -----------------------------------------

describe("createRateLimiter (#61-safe)", () => {
  it("validates options strictly at creation time", () => {
    const keyGenerator = () => "k";
    assert.throws(() => createRateLimiter(null), TypeError);
    assert.throws(() => createRateLimiter({ windowMs: 0, max: 1, keyGenerator }), RangeError);
    assert.throws(() => createRateLimiter({ windowMs: 1.5, max: 1, keyGenerator }), RangeError);
    assert.throws(() => createRateLimiter({ windowMs: 1000, max: 0, keyGenerator }), RangeError);
    assert.throws(() => createRateLimiter({ windowMs: 1000, max: 1, globalMax: 0, keyGenerator }), RangeError);
    assert.throws(() => createRateLimiter({ windowMs: 1000, max: 1, globalMax: 1.2, keyGenerator }), RangeError);
    assert.throws(() => createRateLimiter({ windowMs: 1000, max: 1, maxKeys: 0, keyGenerator }), RangeError);
    assert.throws(() => createRateLimiter({ windowMs: 1000, max: 1, keyGenerator: "not-fn" }), TypeError);
    assert.throws(() => createRateLimiter({ windowMs: 1000, max: 1, keyGenerator, now: 123 }), TypeError);
    assert.throws(() => createRateLimiter({ windowMs: 1000, max: 1, keyGenerator, onReject: "no" }), TypeError);
  });

  it("preserves #61 lockout fix with installRenderCallerAttribution: noisy caller cannot exhaust global cap for other callers", async () => {
    const app = express();
    const callerKey = installRenderCallerAttribution(app, {
      probeKey: "test-probe-key-for-http-security-rate-limiter-tests",
    });
    let clock = 1_000_000;
    const rejections = [];
    app.use(
      "/sso",
      createRateLimiter({
        windowMs: 60_000,
        max: 2,
        globalMax: 3,
        keyGenerator: callerKey,
        now: () => clock,
        onReject: (_req, _res, info) => rejections.push(info),
      }),
    );
    app.post("/sso", (_req, res) => res.json({ ok: true }));

    await withServer(app, async (origin) => {
      const hit = (clientIp) =>
        fetch(`${origin}/sso`, {
          method: "POST",
          headers: { "x-forwarded-for": `${clientIp}, 198.51.100.20` },
        });

      // Caller A spends its 2-attempt allowance (global = 2/3)
      assert.equal((await hit("203.0.113.10")).status, 200);
      assert.equal((await hit("203.0.113.10")).status, 200);

      // Caller A hammers 5 more times (even with forged X-Forwarded-For prefix!)
      for (let i = 0; i < 5; i += 1) {
        const res = await fetch(`${origin}/sso`, {
          method: "POST",
          headers: { "x-forwarded-for": `192.0.2.${i}, 203.0.113.10, 198.51.100.20` },
        });
        assert.equal(res.status, 429);
        assert.equal(res.headers.get("retry-after"), "60");
        assert.deepEqual(await res.json(), { error: "Too many attempts. Try again shortly." });
      }

      // Caller B MUST still succeed (global was NOT burned by Caller A's refused attempts!)
      assert.equal((await hit("203.0.113.11")).status, 200);

      // Now global cap (3/3) is exhausted: Caller C is refused with scope "global"
      const globalBlocked = await hit("203.0.113.12");
      assert.equal(globalBlocked.status, 429);
      assert.equal(globalBlocked.headers.get("retry-after"), "60");

      assert.equal(rejections.length, 6);
      assert.equal(rejections.slice(0, 5).every((r) => r.scope === "caller"), true);
      assert.deepEqual(rejections[5], { scope: "global", retryAfterSeconds: 60 });

      // Advance clock past window: Caller C succeeds immediately
      clock += 60_000;
      assert.equal((await hit("203.0.113.12")).status, 200);
    });
  });

  it("bounds map memory via maxKeys (sweeps expired, fails closed with scope capacity) and supports globalMax: null", async () => {
    const app = express();
    let clock = 500_000;
    const scopes = [];
    app.use(
      "/cap",
      createRateLimiter({
        windowMs: 10_000,
        max: 2,
        globalMax: null,
        maxKeys: 2,
        keyGenerator: (req) => req.get("x-client") || "anon",
        now: () => clock,
        onReject: (_req, _res, info) => {
          scopes.push(info.scope);
          // Even if onReject throws, the 429 response MUST still be sent.
          if (info.scope === "capacity") throw new Error("observer boom");
        },
      }),
    );
    app.get("/cap", (_req, res) => res.json({ ok: true }));

    await withServer(app, async (origin) => {
      const hit = (client) => fetch(`${origin}/cap`, { headers: { "x-client": client } });

      // Two distinct callers fill maxKeys=2
      assert.equal((await hit("a")).status, 200);
      assert.equal((await hit("b")).status, 200);
      // Existing live caller "a" is still admitted under its per-caller max=2
      assert.equal((await hit("a")).status, 200);
      // Existing caller "a" exceeds per-caller max
      assert.equal((await hit("a")).status, 429);
      // Third new caller "c" is refused fail-closed with scope "capacity"
      const capRes = await hit("c");
      assert.equal(capRes.status, 429);
      assert.equal(Number(capRes.headers.get("retry-after")) >= 1, true);
      assert.deepEqual(scopes, ["caller", "capacity"]);

      // After window expires, expired entries are swept and "c" is admitted
      clock += 10_000;
      assert.equal((await hit("c")).status, 200);
    });
  });

  it("global rejection does not insert or increment the refused caller's bucket", async () => {
    const app = express();
    let clock = 10_000;
    app.use(
      "/g",
      createRateLimiter({
        windowMs: 10_000,
        max: 2,
        globalMax: 2,
        maxKeys: 10,
        keyGenerator: (req) => req.get("x-client") || "anon",
        now: () => clock,
      }),
    );
    app.get("/g", (_req, res) => res.json({ ok: true }));

    await withServer(app, async (origin) => {
      const hit = (client) => fetch(`${origin}/g`, { headers: { "x-client": client } });
      // t=10_000: "a" uses 1/2 global (globalResetAt=20_000)
      assert.equal((await hit("a")).status, 200);
      // t=15_000: "b" uses 2/2 global (b.count=1, b.resetAt=25_000)
      clock = 15_000;
      assert.equal((await hit("b")).status, 200);
      // t=16_000: "b" is blocked by global cap -> b.count MUST remain 1 (not become 2!)
      clock = 16_000;
      assert.equal((await hit("b")).status, 429);
      // t=21_000: global window has reset while b's window (resetAt=25_000) is still live!
      // "b" MUST still have its 2nd per-caller attempt available.
      clock = 21_000;
      assert.equal((await hit("b")).status, 200);
      // And now b.count is 2/2, so a 3rd attempt in b's window is blocked.
      assert.equal((await hit("b")).status, 429);
    });
  });
});

// --- Security Headers & CSP --------------------------------------------------

describe("createCspNonce, buildContentSecurityPolicy, applySecurityHeaders, createSecurityHeadersMiddleware", () => {
  it("createCspNonce returns a fresh 24-char base64 nonce (18 random bytes)", () => {
    const a = createCspNonce();
    const b = createCspNonce();
    assert.match(a, /^[A-Za-z0-9+/]{24}$/);
    assert.match(b, /^[A-Za-z0-9+/]{24}$/);
    assert.notEqual(a, b);
  });

  it("buildContentSecurityPolicy matches Smallwares browser default byte-for-byte and supports api preset, extend, and directives", () => {
    const smallwaresCsp = [
      "default-src 'self'",
      "script-src 'self'",
      "script-src-attr 'none'",
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");

    assert.equal(buildContentSecurityPolicy(), smallwaresCsp);
    assert.equal(buildContentSecurityPolicy({ preset: "browser" }), smallwaresCsp);
    assert.equal(
      buildContentSecurityPolicy({ preset: "api" }),
      "default-src 'none'; frame-ancestors 'none'",
    );

    // extend appends unique tokens without duplicating existing ones
    const extended = buildContentSecurityPolicy({
      extend: {
        scriptSrc: ["'self'", "'nonce-abc123'"],
        formAction: ["https://portal.example"],
      },
      directives: {
        baseUri: ["'none'"],
        workerSrc: ["'self'"],
        frameSrc: ["'none'"],
        upgradeInsecureRequests: [],
      },
    });
    assert.ok(extended.includes("script-src 'self' 'nonce-abc123'"));
    assert.ok(extended.includes("form-action 'self' https://portal.example"));
    assert.ok(extended.includes("base-uri 'none'"));
    assert.ok(extended.includes("worker-src 'self'"));
    assert.ok(extended.includes("frame-src 'none'"));
    assert.ok(extended.endsWith("upgrade-insecure-requests"));
  });

  it("buildContentSecurityPolicy refuses unsafe-inline, unsafe-eval, header/token injection, unknown keys, and weakening frame-ancestors", () => {
    for (const unsafe of ["'unsafe-inline'", "'UNSAFE-INLINE'", "'unsafe-eval'", "'Unsafe-Eval'"]) {
      for (const key of ["defaultSrc", "scriptSrc", "scriptSrcAttr", "styleSrc", "styleSrcElem", "styleSrcAttr"]) {
        assert.throws(
          () => buildContentSecurityPolicy({ extend: { [key]: [unsafe] } }),
          RangeError,
          `expected RangeError for ${key} ${unsafe}`,
        );
        assert.throws(
          () => buildContentSecurityPolicy({ directives: { [key]: ["'self'", unsafe] } }),
          RangeError,
          `expected RangeError for directives.${key} ${unsafe}`,
        );
      }
    }

    // Token smuggling via whitespace or directive separators
    for (const badToken of [
      "",
      "   ",
      "'self' 'unsafe-inline'",
      "https://a.example; script-src 'unsafe-inline'",
      "https://a.example,https://b.example",
      "https://a.example\r\nX-Evil: 1",
      "https://a.example\n",
      "https://a.example\0",
    ]) {
      assert.throws(
        () => buildContentSecurityPolicy({ extend: { connectSrc: [badToken] } }),
        RangeError,
        `expected RangeError for token ${JSON.stringify(badToken)}`,
      );
    }

    // frame-ancestors 'none' cannot be dropped or weakened
    assert.throws(() => buildContentSecurityPolicy({ directives: { frameAncestors: null } }), RangeError);
    assert.throws(() => buildContentSecurityPolicy({ directives: { frameAncestors: [] } }), RangeError);
    assert.throws(() => buildContentSecurityPolicy({ directives: { frameAncestors: ["'self'"] } }), RangeError);
    assert.throws(() => buildContentSecurityPolicy({ extend: { frameAncestors: ["https://a.example"] } }), RangeError);

    // Unknown directives, bad preset, empty value-bearing directive, non-empty upgrade-insecure-requests
    assert.throws(() => buildContentSecurityPolicy({ preset: "loose" }), RangeError);
    assert.throws(() => buildContentSecurityPolicy({ extend: { unknownSrc: ["'self'"] } }), RangeError);
    assert.throws(() => buildContentSecurityPolicy({ directives: { unknownSrc: ["'self'"] } }), RangeError);
    assert.throws(() => buildContentSecurityPolicy({ directives: { scriptSrc: [] } }), RangeError);
    assert.throws(
      () => buildContentSecurityPolicy({ directives: { upgradeInsecureRequests: ["'self'"] } }),
      RangeError,
    );
  });

  it("applySecurityHeaders matches mule-smallwares headers byte-for-byte in dev and production over real Express", async () => {
    const app = express();
    app.use(createSecurityHeadersMiddleware());
    app.get("/ping", (_req, res) => res.json({ ok: true }));

    const expectedBase = {
      "content-security-policy":
        "default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-resource-policy": "same-origin",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    };

    await withServer(app, async (origin) => {
      await withEnvAsync({ NODE_ENV: "test", RENDER: undefined }, async () => {
        const res = await fetch(`${origin}/ping`);
        assert.equal(res.status, 200);
        for (const [header, value] of Object.entries(expectedBase)) {
          assert.equal(res.headers.get(header), value, `dev header mismatch for ${header}`);
        }
        assert.equal(res.headers.get("strict-transport-security"), null);
        assert.equal(res.headers.get("x-permitted-cross-domain-policies"), null);
      });

      await withEnvAsync({ NODE_ENV: "production", RENDER: undefined }, async () => {
        const res = await fetch(`${origin}/ping`);
        assert.equal(res.status, 200);
        for (const [header, value] of Object.entries(expectedBase)) {
          assert.equal(res.headers.get(header), value, `prod header mismatch for ${header}`);
        }
        assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");
        assert.equal(res.headers.get("x-permitted-cross-domain-policies"), null);
      });
    });
  });

  it("supports typed overrides, opt-out headers, per-request callback nonces, and fail-fast static validation", async () => {
    // Static bad CSP / bad header values fail fast at middleware creation
    assert.throws(
      () => createSecurityHeadersMiddleware({ csp: { extend: { scriptSrc: ["'unsafe-inline'"] } } }),
      RangeError,
    );
    assert.throws(
      () => createSecurityHeadersMiddleware({ permissionsPolicy: "camera=()\r\nX-Evil: 1" }),
      RangeError,
    );
    assert.throws(() => createSecurityHeadersMiddleware({ coop: "invalid" }), RangeError);
    assert.throws(() => createSecurityHeadersMiddleware({ corp: "invalid" }), RangeError);
    assert.throws(() => createSecurityHeadersMiddleware({ referrerPolicy: "unsafe-url" }), RangeError);
    assert.throws(() => createSecurityHeadersMiddleware({ xFrameOptions: "ALLOWALL" }), RangeError);
    assert.throws(() => createSecurityHeadersMiddleware({ permittedCrossDomainPolicies: "all" }), RangeError);

    const app = express();
    app.get("/custom", (_req, res) => {
      applySecurityHeaders(res, {
        csp: { preset: "api" },
        coop: false,
        corp: false,
        permissionsPolicy: false,
        referrerPolicy: "same-origin",
        xFrameOptions: "SAMEORIGIN",
        permittedCrossDomainPolicies: "none",
        hsts: true,
      });
      res.json({ ok: true });
    });

    app.get(
      "/nonce",
      createSecurityHeadersMiddleware((_req, res) => {
        const nonce = createCspNonce();
        res.locals.cspNonce = nonce;
        return {
          csp: { extend: { scriptSrc: [`'nonce-${nonce}'`] } },
          hsts: false,
        };
      }),
      (_req, res) => {
        res.json({ nonce: res.locals.cspNonce });
      },
    );

    await withServer(app, async (origin) => {
      const customRes = await fetch(`${origin}/custom`);
      assert.equal(customRes.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'");
      assert.equal(customRes.headers.get("cross-origin-opener-policy"), null);
      assert.equal(customRes.headers.get("cross-origin-resource-policy"), null);
      assert.equal(customRes.headers.get("permissions-policy"), null);
      assert.equal(customRes.headers.get("referrer-policy"), "same-origin");
      assert.equal(customRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(customRes.headers.get("x-frame-options"), "SAMEORIGIN");
      assert.equal(customRes.headers.get("x-permitted-cross-domain-policies"), "none");
      assert.equal(customRes.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");

      const n1 = await fetch(`${origin}/nonce`);
      const n2 = await fetch(`${origin}/nonce`);
      const body1 = await n1.json();
      const body2 = await n2.json();
      assert.notEqual(body1.nonce, body2.nonce);
      assert.ok(n1.headers.get("content-security-policy").includes(`'nonce-${body1.nonce}'`));
      assert.ok(n2.headers.get("content-security-policy").includes(`'nonce-${body2.nonce}'`));
      assert.equal(n1.headers.get("strict-transport-security"), null);
    });
  });

  it("ignores polluted Object.prototype security options", async () => {
    const polluted = {
      allowLegacyFallback: true,
      allowRefererFallback: true,
      allowSecFetchSiteFallback: true,
      allowRequestHost: true,
      hsts: false,
      coop: false,
      sameSite: "Lax",
      globalMax: null,
      exemptPaths: ["/mutate"],
    };
    for (const [k, v] of Object.entries(polluted)) {
      Object.defineProperty(Object.prototype, k, {
        value: v,
        configurable: true,
        writable: true,
      });
    }
    try {
      assert.equal(readSessionCookie("mule_sess=legacy", "mule_sess", { secure: true }), null);
      assert.equal(
        serializeSessionCookie({ baseName: "mule_sess", token: "tok", secure: true }),
        "__Host-mule_sess=tok; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800",
      );

      const app = express();
      app.use(createSecurityHeadersMiddleware({}));
      app.use(createSameOriginMiddleware({ appUrls: ["https://app.example"] }));
      app.post("/mutate", (_req, res) => res.json({ ok: true }));

      await withServer(app, async (origin) => {
        await withEnvAsync({ NODE_ENV: "production", RENDER: undefined }, async () => {
          const blocked = await fetch(`${origin}/mutate`, {
            method: "POST",
            headers: {
              referer: "https://app.example/page",
              "sec-fetch-site": "same-origin",
            },
          });
          assert.equal(blocked.status, 403);
          assert.equal(blocked.headers.get("cross-origin-opener-policy"), "same-origin");
          assert.equal(
            blocked.headers.get("strict-transport-security"),
            "max-age=31536000; includeSubDomains",
          );
        });
      });
    } finally {
      for (const k of Object.keys(polluted)) {
        delete Object.prototype[k];
      }
    }
  });

  it("published TypeScript declarations compile cleanly for a strict consumer", () => {
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
    const file = path.join(root, "test", "__http_security_consumer__.ts");
    const source = `
      import type { Request, Response } from "express";
      import {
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
        type CspOptions,
        type RateLimiterOptions,
        type SecurityHeadersOptions,
        type SessionCookieSameSite,
      } from "../dist/index.js";

      export function exercise(req: Request, res: Response): void {
        const ttl: number = DEFAULT_SESSION_TTL_MS;
        const safe: boolean = SAFE_HTTP_METHODS.has("GET") && isSafeHttpMethod(req.method);
        const prod: boolean = isProductionEnvironment() || isSecureRequest(req);
        const sameSite: SessionCookieSameSite = "Strict";
        const name: string = sessionCookieName("mule_app_session", prod);
        const opts = sessionCookieOptions({ secure: prod, sameSite, maxAgeMs: ttl });
        res.cookie(name, "tok", opts);
        const setHdr: string = serializeSessionCookie({ baseName: "mule_app_session", token: "tok", secure: prod });
        const expHdr: string = serializeExpiredSessionCookie({ baseName: "mule_app_session", secure: prod });
        const expList: string[] = serializeExpiredSessionCookies({ baseName: "mule_app_session", secure: prod });
        const raw: string | null = readCookie(req, name) ?? readSessionCookie(req, "mule_app_session", { allowLegacyFallback: true });
        const origin: string | null = normalizeOrigin("https://app.example");
        const ok: boolean = safe && requestOriginIs(req, "https://portal.example")
          && requestCameFrom(req, "https://portal.example", { allowRefererFallback: true })
          && requestIsSameOrigin(req, { appUrls: ["https://app.example"] });
        const cspOpts: CspOptions = { preset: "browser", extend: { scriptSrc: [\`'nonce-\${createCspNonce()}'\`] } };
        const csp: string = buildContentSecurityPolicy(cspOpts);
        const hdrOpts: SecurityHeadersOptions = { csp: cspOpts, hsts: prod };
        applySecurityHeaders(res, hdrOpts);
        const rlOpts: RateLimiterOptions = { windowMs: 60_000, max: 20, keyGenerator: () => "k" };
        void [setHdr, expHdr, expList, raw, origin, ok, csp, hdrOpts, createRateLimiter(rlOpts), createSameOriginMiddleware(), createSecurityHeadersMiddleware()];
      }
    `;
    const options = {
      strict: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      skipLibCheck: true,
    };
    const host = ts.createCompilerHost(options);
    const readFile = host.readFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    host.readFile = (f) => (path.resolve(f) === file ? source : readFile(f));
    host.fileExists = (f) => path.resolve(f) === file || fileExists(f);
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (f, lang, ...rest) =>
      path.resolve(f) === file ? ts.createSourceFile(f, source, lang, true) : getSourceFile(f, lang, ...rest);
    const program = ts.createProgram([file], options, host);
    const errors = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    assert.deepEqual(errors, []);
  });
});
