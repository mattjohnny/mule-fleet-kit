// The Mule Notify notice client, against a real HTTP server.
//
// Every response the contract documents is answered by real Express over a real
// socket, and the client's fetch is the real global fetch. The exceptions are
// the default-timeout test, which drives the clock with node:test's mock timers
// and so needs a fetch that waits on the abort signal, and the few tests of a
// fetch or a body that misbehaves in a way real fetch does not (a fetch that
// throws, a body whose cancel rejects); where they can, those wrap the real
// fetch over the real socket and only drop the abort signal.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import express from "express";

import { createNoticeClient } from "../dist/index.js";

// A test fixture, not a credential: it opens nothing anywhere.
const KEY = "test-app-key-not-a-secret-7f3a";
const NOTICE_ID = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";
const FIRST_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const NOTICE = Object.freeze({
  audience: "directors",
  kind: "operations.signoff-waiting",
  text: "Burlington's close for Dec 11 is waiting for sign-off.",
  idempotencyKey: "signoff-waiting:burlington:2026-12-11",
});
const LINKED = Object.freeze({
  ...NOTICE,
  link: Object.freeze({ label: "Open the close", url: "https://close.example/burlington/2026-12-11" }),
});

// --- the server ----------------------------------------------------------------

let server;
let base;
let requests = [];
let stalled = [];
let closed = [];
let respond;

const queued = (_req, res) => res.status(202).json({ status: "queued", noticeId: NOTICE_ID });

before(async () => {
  const app = express();
  const record = (req) => requests.push({
    method: req.method,
    path: req.path,
    headers: req.headers,
    body: Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "",
  });
  const raw = express.raw({ type: () => true, limit: "1mb" });
  app.post("/v1/notices", raw, (req, res) => {
    record(req);
    // Resolves when the server sees the client let go of the response early.
    closed.push(new Promise((resolve) => res.on("close", () => resolve(!res.writableFinished))));
    respond(req, res);
  });
  app.post("/prefix/v1/notices", raw, (req, res) => {
    record(req);
    queued(req, res);
  });
  app.post("/elsewhere", raw, (req, res) => {
    record(req);
    queued(req, res);
  });
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

// --- the log -------------------------------------------------------------------

let output = [];
const real = { log: console.log, warn: console.warn, error: console.error };

beforeEach(() => {
  requests = [];
  stalled = [];
  closed = [];
  respond = queued;
  output = [];
  const push = (line) => output.push(String(line));
  console.log = push;
  console.warn = push;
  console.error = push;
});

afterEach(() => {
  console.log = real.log;
  console.warn = real.warn;
  console.error = real.error;
  for (const res of stalled) res.destroy();
});

function parsed(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
const sendLines = () => output.map(parsed).filter((line) => line?.event === "notice_send");

function client(overrides = {}) {
  return createNoticeClient({ url: base, key: KEY, ...overrides });
}

/** Send, asserting (rather than letting) a rejection fail the test. */
async function send(notice, overrides) {
  let result;
  await assert.doesNotReject(async () => {
    result = await client(overrides).send(notice);
  }, "send must never reject");
  return result;
}

const LATE = Symbol("late");
/** Resolve to LATE if the promise has not settled within `ms`. */
async function within(ms, promise) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(LATE), ms); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

// --- what is sent --------------------------------------------------------------

describe("the request", () => {
  it("is one POST to <url>/v1/notices with the bearer key and JSON", async () => {
    const result = await send(NOTICE);
    assert.deepEqual(result, { ok: true, status: "queued", noticeId: NOTICE_ID });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].path, "/v1/notices");
    assert.equal(requests[0].headers.authorization, `Bearer ${KEY}`);
    assert.equal(requests[0].headers["content-type"], "application/json");
  });

  it("sends exactly the contract's keys, in order, and no link when there is none", async () => {
    await send(NOTICE);
    assert.equal(
      requests[0].body,
      JSON.stringify({
        audience: NOTICE.audience,
        kind: NOTICE.kind,
        text: NOTICE.text,
        idempotencyKey: NOTICE.idempotencyKey,
      })
    );
  });

  it("sends the link as { label, url }", async () => {
    await send(LINKED);
    assert.equal(
      requests[0].body,
      JSON.stringify({
        audience: LINKED.audience,
        kind: LINKED.kind,
        text: LINKED.text,
        link: { label: LINKED.link.label, url: LINKED.link.url },
        idempotencyKey: LINKED.idempotencyKey,
      })
    );
  });

  it("treats an explicit undefined link as no link", async () => {
    const result = await send({ ...NOTICE, link: undefined });
    assert.equal(result.ok, true);
    assert.ok(!requests[0].body.includes("link"), requests[0].body);
  });

  it("sends the text as given, not trimmed, and keeps newlines", async () => {
    const text = "  Two lines:\nBurlington and Oakville.  ";
    await send({ ...NOTICE, text });
    assert.equal(JSON.parse(requests[0].body).text, text);
  });

  it("joins a base URL with a path or a trailing slash", async () => {
    assert.equal((await send(NOTICE, { url: `${base}/` })).ok, true);
    assert.equal((await send(NOTICE, { url: `${base}/prefix/` })).ok, true);
    assert.deepEqual(requests.map((r) => r.path), ["/v1/notices", "/prefix/v1/notices"]);
  });

  it("does not follow a redirect", async () => {
    respond = (_req, res) => res.redirect(307, "/elsewhere");
    const result = await send(NOTICE);
    assert.deepEqual(result, { ok: false, reason: "unexpected", httpStatus: 307 });
    assert.deepEqual(requests.map((r) => r.path), ["/v1/notices"], "the notice and key went to the redirect target");
  });

  it("uses the global fetch as it is at the time of each send, not at creation", async () => {
    const notices = client();
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = (url, init) => {
      calls.push(url);
      return original(url, init);
    };
    let result;
    try {
      result = await notices.send(NOTICE);
    } finally {
      globalThis.fetch = original;
    }
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [`${base}/v1/notices`], "the send did not go through the global fetch of the moment");
  });

  it("uses an injected fetch when one is given", async () => {
    const calls = [];
    const injected = (url, init) => {
      calls.push({ url, init });
      return fetch(url, init);
    };
    const result = await send(NOTICE, { fetch: injected });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${base}/v1/notices`);
  });
});

// --- every documented response ---------------------------------------------------

describe("responses", () => {
  const cases = [
    ["202 queued", (_q, r) => r.status(202).json({ status: "queued", noticeId: NOTICE_ID }),
      { ok: true, status: "queued", noticeId: NOTICE_ID }, 202, "queued"],
    ["200 duplicate", (_q, r) => r.status(200).json({ status: "duplicate", noticeId: FIRST_ID }),
      { ok: true, status: "duplicate", noticeId: FIRST_ID }, 200, "duplicate"],
    ["409 conflict", (_q, r) => r.status(409).json({ error: "idempotency_conflict" }),
      { ok: false, reason: "conflict", httpStatus: 409 }, 409, "conflict"],
    ["400 invalid", (_q, r) => r.status(400).json({ error: "invalid_notice", field: "text" }),
      { ok: false, reason: "invalid", httpStatus: 400 }, 400, "invalid"],
    ["401 unauthorized", (_q, r) => r.status(401).json({ error: "unauthorized" }),
      { ok: false, reason: "unauthorized", httpStatus: 401 }, 401, "unauthorized"],
    ["403 forbidden", (_q, r) => r.status(403).json({ error: "audience_not_allowed" }),
      { ok: false, reason: "forbidden", httpStatus: 403 }, 403, "forbidden"],
    ["413 too large", (_q, r) => r.status(413).json({ error: "too_large" }),
      { ok: false, reason: "too_large", httpStatus: 413 }, 413, "too_large"],
    ["429 with Retry-After", (_q, r) => r.status(429).set("Retry-After", "30").json({ error: "rate_limited" }),
      { ok: false, reason: "rate_limited", httpStatus: 429, retryAfterSeconds: 30 }, 429, "rate_limited"],
    ["429 with no Retry-After", (_q, r) => r.status(429).json({ error: "rate_limited" }),
      { ok: false, reason: "rate_limited", httpStatus: 429 }, 429, "rate_limited"],
    ["429 with a date Retry-After", (_q, r) => r.status(429).set("Retry-After", "Wed, 21 Oct 2026 07:28:00 GMT").json({ error: "rate_limited" }),
      { ok: false, reason: "rate_limited", httpStatus: 429 }, 429, "rate_limited"],
    ["503 unavailable", (_q, r) => r.status(503).json({ error: "unavailable" }),
      { ok: false, reason: "unavailable", httpStatus: 503 }, 503, "unavailable"],
    ["500, an undocumented status", (_q, r) => r.status(500).json({ error: "internal" }),
      { ok: false, reason: "unexpected", httpStatus: 500 }, 500, "unexpected"],
    ["201, an undocumented success", (_q, r) => r.status(201).json({ status: "queued", noticeId: NOTICE_ID }),
      { ok: false, reason: "unexpected", httpStatus: 201 }, 201, "unexpected"],
    ["202 with a non-JSON body", (_q, r) => r.status(202).type("text/html").send("<html>queued</html>"),
      { ok: false, reason: "unexpected", httpStatus: 202 }, 202, "unexpected"],
    ["202 with no body", (_q, r) => r.status(202).end(),
      { ok: false, reason: "unexpected", httpStatus: 202 }, 202, "unexpected"],
    ["202 with JSON that is not an object", (_q, r) => r.status(202).json([NOTICE_ID]),
      { ok: false, reason: "unexpected", httpStatus: 202 }, 202, "unexpected"],
    ["202 with a malformed notice ID", (_q, r) => r.status(202).json({ status: "queued", noticeId: "not-a-uuid" }),
      { ok: false, reason: "unexpected", httpStatus: 202 }, 202, "unexpected"],
    ["202 with no notice ID", (_q, r) => r.status(202).json({ status: "queued" }),
      { ok: false, reason: "unexpected", httpStatus: 202 }, 202, "unexpected"],
    ["202 that says duplicate", (_q, r) => r.status(202).json({ status: "duplicate", noticeId: NOTICE_ID }),
      { ok: false, reason: "unexpected", httpStatus: 202 }, 202, "unexpected"],
    ["200 that says queued", (_q, r) => r.status(200).json({ status: "queued", noticeId: NOTICE_ID }),
      { ok: false, reason: "unexpected", httpStatus: 200 }, 200, "unexpected"],
    ["409 with another service's body", (_q, r) => r.status(409).json({ error: "conflict" }),
      { ok: false, reason: "unexpected", httpStatus: 409 }, 409, "unexpected"],
    ["503 from a proxy, as HTML", (_q, r) => r.status(503).type("text/html").send("<h1>Service Unavailable</h1>"),
      { ok: false, reason: "unexpected", httpStatus: 503 }, 503, "unexpected"],
    ["202 with invalid UTF-8", (_q, r) => r.status(202).type("application/json").send(Buffer.from([0x7b, 0xff, 0x7d])),
      { ok: false, reason: "unexpected", httpStatus: 202 }, 202, "unexpected"],
    // Valid JSON in every way but one byte, inside a string, so only a strict
    // decoder (not one that substitutes U+FFFD) makes it unexpected.
    ["202 with one invalid UTF-8 byte inside a string", (_q, r) => r.status(202).type("application/json").send(Buffer.concat([
      Buffer.from(`{"status":"queued","noticeId":"${NOTICE_ID}","note":"`), Buffer.from([0xff]), Buffer.from('"}'),
    ])), { ok: false, reason: "unexpected", httpStatus: 202 }, 202, "unexpected"],
  ];

  for (const [name, handler, expected, httpStatus, outcome] of cases) {
    it(`${name} → ${expected.ok ? expected.status : expected.reason}, with one log line`, async () => {
      respond = handler;
      const result = await send(NOTICE);
      assert.deepEqual(result, expected);
      assert.equal(requests.length, 1, "exactly one request: no retries");
      const lines = sendLines();
      assert.equal(lines.length, 1, "one notice_send line per send");
      assert.equal(lines[0].outcome, outcome);
      assert.equal(lines[0].http_status, httpStatus);
      assert.equal(lines[0].level, expected.ok ? "info" : "warn");
    });
  }

  it("does not read an oversized body into memory; it is unexpected", async () => {
    // Valid in every other way, so only the size cap makes it unexpected.
    respond = (_q, r) => r.status(202).json({ status: "queued", noticeId: NOTICE_ID, pad: "x".repeat(64 * 1024) });
    const result = await send(NOTICE);
    assert.deepEqual(result, { ok: false, reason: "unexpected", httpStatus: 202 });
  });

  it("reads a body just under the cap", async () => {
    respond = (_q, r) => r.status(202).json({ status: "queued", noticeId: NOTICE_ID, pad: "x".repeat(7 * 1024) });
    assert.deepEqual(await send(NOTICE), { ok: true, status: "queued", noticeId: NOTICE_ID });
  });
});

// --- timeouts and the network -----------------------------------------------------

describe("timeout and network failures never throw", () => {
  it("a server that never answers times out", async () => {
    respond = (_q, r) => { stalled.push(r); };
    const outcome = await within(3_000, send(NOTICE, { timeoutMs: 150 }));
    assert.notEqual(outcome, LATE, "the timeout was not applied: send was still waiting after 3s");
    assert.deepEqual(outcome, { ok: false, reason: "timeout" });
    const lines = sendLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].outcome, "timeout");
    assert.equal(lines[0].http_status, undefined);
  });

  it("a server that sends headers and then stalls times out too", async () => {
    respond = (_q, r) => {
      stalled.push(r);
      r.writeHead(202, { "content-type": "application/json" });
      r.write('{"status":"queued"');
    };
    const outcome = await within(3_000, send(NOTICE, { timeoutMs: 150 }));
    assert.notEqual(outcome, LATE, "a stalled body was not timed out");
    assert.deepEqual(outcome, { ok: false, reason: "timeout", httpStatus: 202 });
  });

  it("the default timeout is 15 seconds", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const waitForAbort = (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
      let settled = false;
      const pending = client({ fetch: waitForAbort }).send(NOTICE).then((result) => {
        settled = true;
        return result;
      });
      mock.timers.tick(14_999);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false, "aborted before 15 seconds");
      mock.timers.tick(1);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      // Asserted before awaiting, so a client that never aborts fails here
      // rather than leaving the test waiting forever.
      assert.equal(settled, true, "not aborted at 15 seconds");
      assert.deepEqual(await pending, { ok: false, reason: "timeout" });
    } finally {
      mock.timers.reset();
    }
  });

  it("the timeout aborts the request, so the connection is let go", async () => {
    respond = (_q, r) => { stalled.push(r); };
    let signal;
    const watched = (url, init) => {
      signal = init.signal;
      return fetch(url, init);
    };
    const outcome = await within(3_000, send(NOTICE, { timeoutMs: 100, fetch: watched }));
    assert.deepEqual(outcome, { ok: false, reason: "timeout" });
    assert.equal(signal?.aborted, true, "the request's signal was never aborted");
    assert.notEqual(await within(2_000, closed[0]), LATE, "the server never saw the connection let go");
  });

  // Real fetch over the real socket, minus the abort signal: the timeout must
  // not depend on fetch honouring it.
  const deaf = (url, init) => fetch(url, { ...init, signal: undefined });

  it("a fetch that ignores the abort signal and never answers still times out on time", async () => {
    respond = (_q, r) => { stalled.push(r); };
    const started = performance.now();
    const outcome = await within(3_000, send(NOTICE, { timeoutMs: 150, fetch: deaf }));
    const elapsed = performance.now() - started;
    assert.notEqual(outcome, LATE, "send waited on a fetch that ignores the abort signal");
    assert.deepEqual(outcome, { ok: false, reason: "timeout" });
    assert.ok(elapsed >= 140 && elapsed < 1_500, `timed out after ${Math.round(elapsed)}ms, not near 150ms`);
    const lines = sendLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].outcome, "timeout");
  });

  it("a body that never ends, from a fetch that ignores the signal, times out and is cancelled", async () => {
    respond = (_q, r) => {
      stalled.push(r);
      r.writeHead(202, { "content-type": "application/json" });
      r.write('{"status":"queued"');
    };
    const started = performance.now();
    const outcome = await within(3_000, send(NOTICE, { timeoutMs: 150, fetch: deaf }));
    const elapsed = performance.now() - started;
    assert.notEqual(outcome, LATE, "send waited on a body that never ends");
    assert.deepEqual(outcome, { ok: false, reason: "timeout", httpStatus: 202 });
    assert.ok(elapsed >= 140 && elapsed < 1_500, `timed out after ${Math.round(elapsed)}ms, not near 150ms`);
    assert.notEqual(await within(2_000, closed[0]), LATE, "the stalled body was never cancelled");
  });

  it("an answer that comes after the timeout has its body cancelled", async () => {
    respond = (_q, r) => {
      stalled.push(r);
      setTimeout(() => {
        r.writeHead(202, { "content-type": "application/json" });
        r.write('{"status":"queued"');
      }, 300);
    };
    const outcome = await within(3_000, send(NOTICE, { timeoutMs: 100, fetch: deaf }));
    assert.deepEqual(outcome, { ok: false, reason: "timeout" });
    assert.notEqual(await within(2_000, closed[0]), LATE, "the late answer's body was never cancelled");
  });

  it("an oversized body that never ends is cancelled, not left open", async () => {
    respond = (_q, r) => {
      stalled.push(r);
      r.writeHead(202, { "content-type": "application/json" });
      r.write(`{"status":"queued","pad":"${"x".repeat(64 * 1024)}`);
    };
    const outcome = await within(3_000, send(NOTICE, { timeoutMs: 2_000 }));
    assert.deepEqual(outcome, { ok: false, reason: "unexpected", httpStatus: 202 });
    assert.notEqual(await within(1_000, closed[0]), LATE, "the oversized body was never cancelled");
  });

  it("a send that fails on the network stops its timer", async () => {
    let signal;
    const refused = (_url, init) => {
      signal = init.signal;
      return Promise.reject(new TypeError("fetch failed"));
    };
    assert.deepEqual(await send(NOTICE, { timeoutMs: 50, fetch: refused }), { ok: false, reason: "network" });
    assert.ok(signal instanceof AbortSignal, "no abort signal reached fetch");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(signal.aborted, false, "the timer outlived the send and aborted it afterwards");
  });

  it("a send that completes stops its timer", async () => {
    let signal;
    const watched = (url, init) => {
      signal = init.signal;
      return fetch(url, init);
    };
    // Long enough that a slow runner still completes within it.
    assert.equal((await send(NOTICE, { timeoutMs: 500, fetch: watched })).ok, true);
    assert.ok(signal instanceof AbortSignal, "no abort signal reached fetch");
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(signal.aborted, false, "the timer outlived the send and aborted it afterwards");
  });

  it("leaves no unhandled rejection behind, under --unhandled-rejections=strict", () => {
    const script = new URL("./fixtures/notice-strict-rejections.mjs", import.meta.url);
    const child = spawnSync(process.execPath, ["--unhandled-rejections=strict", fileURLToPath(script)], {
      encoding: "utf8", timeout: 20_000,
    });
    assert.equal(child.error, undefined, String(child.error));
    assert.equal(child.signal, null);
    assert.equal(child.status, 0, `the child failed:\n${child.stdout}\n${child.stderr}`);
    assert.deepEqual(JSON.parse(child.stdout.trim().split("\n").at(-1)), {
      ignoresSignalThenRejects: { ok: false, reason: "timeout" },
      bodyCancelRejects: { ok: false, reason: "timeout", httpStatus: 202 },
      lateAnswerCancelRejects: { ok: false, reason: "timeout" },
    });
  });

  it("a refused connection is network, not a throw", async () => {
    const closed = http.createServer();
    await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = closed.address().port;
    await new Promise((resolve) => closed.close(resolve));
    const result = await send(NOTICE, { url: `http://127.0.0.1:${port}` });
    assert.deepEqual(result, { ok: false, reason: "network" });
    const lines = sendLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].outcome, "network");
  });

  it("a connection dropped mid-body is network, not a throw", async () => {
    respond = (_q, r) => {
      r.writeHead(202, { "content-type": "application/json" });
      r.write('{"status":"queued"', () => r.destroy());
    };
    const result = await send(NOTICE);
    assert.deepEqual(result, { ok: false, reason: "network", httpStatus: 202 });
  });

  it("an injected fetch that throws is network, not a throw", async () => {
    const result = await send(NOTICE, { fetch: () => { throw new TypeError("boom"); } });
    assert.deepEqual(result, { ok: false, reason: "network" });
  });
});

// --- local validation ------------------------------------------------------------

describe("local validation refuses a bad notice without a request", () => {
  const httpsOf = (length) => {
    const head = "https://close.example/";
    return head + "a".repeat(length - head.length);
  };
  const refused = [
    ["no audience", { ...NOTICE, audience: undefined }],
    ["an audience that is not a string", { ...NOTICE, audience: 7 }],
    ["an upper-case audience", { ...NOTICE, audience: "Directors" }],
    ["an audience starting with a digit", { ...NOTICE, audience: "1directors" }],
    ["an audience of 41 characters", { ...NOTICE, audience: "a".repeat(41) }],
    ["an audience with a space", { ...NOTICE, audience: "store managers" }],
    ["a kind with no dot", { ...NOTICE, kind: "operations" }],
    ["a kind ending in a dot", { ...NOTICE, kind: "operations." }],
    ["an upper-case kind", { ...NOTICE, kind: "Operations.signoff" }],
    ["a kind of 101 characters", { ...NOTICE, kind: `operations.${"a".repeat(90)}` }],
    ["no text", { ...NOTICE, text: undefined }],
    ["empty text", { ...NOTICE, text: "" }],
    ["whitespace-only text", { ...NOTICE, text: " \n\t\r\n " }],
    ["text of 3001 characters after trimming", { ...NOTICE, text: "a".repeat(3001) }],
    ["text with an interior tab", { ...NOTICE, text: "close\twaiting" }],
    ["text with an interior carriage return", { ...NOTICE, text: "close\r\nwaiting" }],
    ["text with a carriage return just inside the trim", { ...NOTICE, text: "close waiting\r.\n" }],
    ["text with NUL", { ...NOTICE, text: "close\u0000waiting" }],
    ["text with DEL", { ...NOTICE, text: "close\u007fwaiting" }],
    ["text with a C1 control", { ...NOTICE, text: "close\u0085waiting" }],
    ["a link that is null", { ...NOTICE, link: null }],
    ["a link that is a string", { ...NOTICE, link: "https://close.example/" }],
    ["a link with no label", { ...NOTICE, link: { url: "https://close.example/" } }],
    ["a link with an empty label", { ...NOTICE, link: { label: "", url: "https://close.example/" } }],
    ["a link label of 81 characters", { ...NOTICE, link: { label: "a".repeat(81), url: "https://close.example/" } }],
    ["a whitespace-only link label", { ...NOTICE, link: { label: "   ", url: "https://close.example/" } }],
    ["a link label of non-breaking spaces", { ...NOTICE, link: { label: "\u00a0\u00a0", url: "https://close.example/" } }],
    ["a link label with a newline", { ...NOTICE, link: { label: "Open\nthe close", url: "https://close.example/" } }],
    ["a link label ending in a newline", { ...NOTICE, link: { label: "Open the close\n", url: "https://close.example/" } }],
    ["a link label with a tab", { ...NOTICE, link: { label: "Open\tthe close", url: "https://close.example/" } }],
    ["a link label with DEL", { ...NOTICE, link: { label: "Open\u007f", url: "https://close.example/" } }],
    ["a link label with a C1 control", { ...NOTICE, link: { label: "Open\u0085", url: "https://close.example/" } }],
    ["an http link", { ...NOTICE, link: { label: "Open", url: "http://close.example/" } }],
    ["a javascript: link", { ...NOTICE, link: { label: "Open", url: "javascript:alert(1)" } }],
    ["a link that is not a URL", { ...NOTICE, link: { label: "Open", url: "close.example/x" } }],
    ["a link URL padded with spaces", { ...NOTICE, link: { label: "Open", url: " https://close.example/ " } }],
    ["a link URL with an interior tab", { ...NOTICE, link: { label: "Open", url: "https://close.example/a\tb" } }],
    ["a link URL with an interior newline", { ...NOTICE, link: { label: "Open", url: "https://close.example/a\nb" } }],
    ["a link URL with an interior space", { ...NOTICE, link: { label: "Open", url: "https://close.example/a b" } }],
    ["a link URL with a non-breaking space", { ...NOTICE, link: { label: "Open", url: "https://close.example/a\u00a0b" } }],
    ["a link URL with a C1 control", { ...NOTICE, link: { label: "Open", url: "https://close.example/a\u0085b" } }],
    ["a link URL of 2001 characters", { ...NOTICE, link: { label: "Open", url: httpsOf(2001) } }],
    ["a link with an extra key", { ...NOTICE, link: { label: "Open", url: "https://close.example/", title: "x" } }],
    ["no idempotency key", { ...NOTICE, idempotencyKey: undefined }],
    ["an empty idempotency key", { ...NOTICE, idempotencyKey: "" }],
    ["an idempotency key of 201 characters", { ...NOTICE, idempotencyKey: "a".repeat(201) }],
    ["an idempotency key with a space", { ...NOTICE, idempotencyKey: "close 2026-12-11" }],
    ["an idempotency key with a slash", { ...NOTICE, idempotencyKey: "close/2026-12-11" }],
    ["an unknown key", { ...NOTICE, channel: "C0123" }],
    ["no notice at all", undefined],
    ["null", null],
    ["a string", "Burlington is waiting"],
    ["an array", [NOTICE]],
  ];

  for (const [name, notice] of refused) {
    it(`refuses ${name}`, async () => {
      const result = await send(notice);
      assert.deepEqual(result, { ok: false, reason: "invalid" });
      assert.equal(requests.length, 0, "an invalid notice reached the server");
      const lines = sendLines();
      assert.equal(lines.length, 1, "one notice_send line per send");
      assert.equal(lines[0].outcome, "invalid");
      assert.equal(lines[0].http_status, undefined);
    });
  }

  it("refuses a notice whose getter throws, without throwing", async () => {
    const hostile = { ...NOTICE };
    Object.defineProperty(hostile, "text", { enumerable: true, get() { throw new Error("nope"); } });
    assert.deepEqual(await send(hostile), { ok: false, reason: "invalid" });
    assert.equal(requests.length, 0);
  });

  it("refuses a revoked proxy, without throwing", async () => {
    const { proxy, revoke } = Proxy.revocable({ ...NOTICE }, {});
    revoke();
    assert.deepEqual(await send(proxy), { ok: false, reason: "invalid" });
    assert.equal(requests.length, 0);
  });

  it("reads each field once, so a getter cannot validate one value and send another", async () => {
    let reads = 0;
    const shifty = { ...NOTICE };
    Object.defineProperty(shifty, "text", {
      enumerable: true,
      get() { reads += 1; return reads === 1 ? "fine" : "x\u0000"; },
    });
    assert.equal((await send(shifty)).ok, true);
    assert.equal(JSON.parse(requests[0].body).text, "fine");
  });

  /** Pollute Object.prototype for one send, and always clean up after it. */
  async function sendPolluted(key, value, notice) {
    Object.prototype[key] = value;
    try {
      return await client().send(notice);
    } finally {
      delete Object.prototype[key];
    }
  }

  it("ignores a link inherited from a polluted Object.prototype", async () => {
    const result = await sendPolluted("link", { label: "Injected", url: "https://elsewhere.example/" }, NOTICE);
    assert.equal(Object.prototype.link, undefined, "the pollution was not cleaned up");
    assert.deepEqual(result, { ok: true, status: "queued", noticeId: NOTICE_ID });
    assert.equal(requests.length, 1);
    assert.ok(!requests[0].body.includes("Injected"), requests[0].body);
    assert.ok(!("link" in JSON.parse(requests[0].body)), requests[0].body);
  });

  it("does not take a missing text from a polluted Object.prototype", async () => {
    const { text, ...untexted } = NOTICE;
    const result = await sendPolluted("text", "Injected text", untexted);
    assert.deepEqual(result, { ok: false, reason: "invalid" });
    assert.equal(requests.length, 0);
  });

  it("does not take a missing link URL from a polluted Object.prototype", async () => {
    const result = await sendPolluted("url", "https://elsewhere.example/", { ...NOTICE, link: { label: "Open" } });
    assert.deepEqual(result, { ok: false, reason: "invalid" });
    assert.equal(requests.length, 0);
  });

  it("does not read fields from a notice's own prototype", async () => {
    const notice = Object.assign(Object.create({ idempotencyKey: NOTICE.idempotencyKey }), {
      audience: NOTICE.audience, kind: NOTICE.kind, text: NOTICE.text,
    });
    assert.deepEqual(await send(notice), { ok: false, reason: "invalid" });
    assert.equal(requests.length, 0);
  });

  const accepted = [
    ["an audience of 40 characters", { ...NOTICE, audience: `a${"-".repeat(39)}` }],
    ["a one-letter audience", { ...NOTICE, audience: "d" }],
    ["a kind of exactly 100 characters", { ...NOTICE, kind: `operations.${"a".repeat(89)}` }],
    ["a kind with several dots", { ...NOTICE, kind: "ops.close.signoff-waiting" }],
    ["text of exactly 3000 characters", { ...NOTICE, text: "a".repeat(3000) }],
    ["text of 3000 characters padded with spaces", { ...NOTICE, text: `  ${"a".repeat(3000)}  ` }],
    ["one character of text", { ...NOTICE, text: "a" }],
    ["text ending in CRLF", { ...NOTICE, text: "Burlington's close is waiting.\r\n" }],
    ["text led and trailed by tabs", { ...NOTICE, text: "\tBurlington's close is waiting.\t" }],
    ["3000 characters of text inside tabs and CRLFs", { ...NOTICE, text: `\t\r\n${"a".repeat(3000)}\r\n\t` }],
    ["a link label of 80 characters", { ...NOTICE, link: { label: "a".repeat(80), url: "https://close.example/" } }],
    ["a link label with inner and outer spaces", { ...NOTICE, link: { label: " Open the close ", url: "https://close.example/" } }],
    ["a link URL of exactly 2000 characters", { ...NOTICE, link: { label: "Open", url: httpsOf(2000) } }],
    ["an idempotency key of 200 characters", { ...NOTICE, idempotencyKey: "a".repeat(200) }],
    ["an idempotency key using every allowed symbol", { ...NOTICE, idempotencyKey: "Close:2026-12-11_burlington.v2" }],
  ];

  for (const [name, notice] of accepted) {
    it(`accepts ${name}`, async () => {
      const result = await send(notice);
      assert.deepEqual(result, { ok: true, status: "queued", noticeId: NOTICE_ID });
      assert.equal(requests.length, 1);
    });
  }

  it("the boundary fixtures are the lengths they claim", () => {
    assert.equal(`operations.${"a".repeat(89)}`.length, 100);
    assert.equal(`operations.${"a".repeat(90)}`.length, 101);
    assert.equal(httpsOf(2000).length, 2000);
    assert.equal(httpsOf(2001).length, 2001);
    assert.equal(`a${"-".repeat(39)}`.length, 40);
  });
});

// --- body size -------------------------------------------------------------------

describe("a body over 16384 bytes is refused locally as too_large", () => {
  /** NOTICE with text "a" and then spaces, so its body is exactly `bytes` long. */
  const ofBytes = (bytes) => {
    const overhead = Buffer.byteLength(JSON.stringify({ ...NOTICE, text: "a" }));
    return { ...NOTICE, text: `a${" ".repeat(bytes - overhead)}` };
  };
  const tooLarge = [
    ["3000 characters of text padded with 14000 spaces", { ...NOTICE, text: `${"a".repeat(3000)}${" ".repeat(14_000)}` }],
    ["3000 lone surrogates, each escaped to six bytes", { ...NOTICE, text: "\ud800".repeat(3000) }],
    ["a body that is short in characters but long in UTF-8 bytes", { ...NOTICE, text: `${"\u20ac".repeat(3000)}${" ".repeat(8000)}` }],
    ["a body of 16385 bytes", ofBytes(16_385)],
  ];

  it("the fixtures are the sizes they claim", () => {
    const size = (notice) => Buffer.byteLength(JSON.stringify(notice));
    assert.equal(size(ofBytes(16_384)), 16_384);
    assert.equal(size(ofBytes(16_385)), 16_385);
    const short = tooLarge[2][1];
    assert.ok(JSON.stringify(short).length <= 16_384 && size(short) > 16_384, "characters and bytes must disagree");
    assert.equal(tooLarge[1][1].text.length, 3000);
  });

  for (const [name, notice] of tooLarge) {
    it(`refuses ${name}, with no request`, async () => {
      const result = await send(notice);
      assert.deepEqual(result, { ok: false, reason: "too_large" });
      assert.equal(requests.length, 0, "an oversized notice reached the server");
      const lines = sendLines();
      assert.equal(lines.length, 1, "one notice_send line per send");
      assert.equal(lines[0].outcome, "too_large");
      assert.equal(lines[0].http_status, undefined);
    });
  }

  it("sends a body of exactly 16384 bytes", async () => {
    const result = await send(ofBytes(16_384));
    assert.deepEqual(result, { ok: true, status: "queued", noticeId: NOTICE_ID });
    assert.equal(Buffer.byteLength(requests[0].body), 16_384);
  });
});

// --- options ---------------------------------------------------------------------

describe("createNoticeClient refuses bad options with a TypeError", () => {
  const bad = [
    ["no options", undefined],
    ["null options", null],
    ["no url", { key: KEY }],
    ["a url that is not a string", { url: new URL("https://notify.example"), key: KEY }],
    ["a relative url", { url: "/v1", key: KEY }],
    ["http to a non-local host", { url: "http://notify.example", key: KEY }],
    ["http to a host that only starts with localhost", { url: "http://localhost.notify.example", key: KEY }],
    ["http to a 127.0.0.2 look-alike", { url: "http://127.0.0.2", key: KEY }],
    ["an ftp url", { url: "ftp://notify.example", key: KEY }],
    ["a url with credentials", { url: "https://user:pass@notify.example", key: KEY }],
    ["a url with a query", { url: "https://notify.example/?x=1", key: KEY }],
    ["a url with a fragment", { url: "https://notify.example/#x", key: KEY }],
    ["no key", { url: "https://notify.example" }],
    ["an empty key", { url: "https://notify.example", key: "" }],
    ["a key that is not a string", { url: "https://notify.example", key: 12345 }],
    ["a key with a newline", { url: "https://notify.example", key: "abc\ndef" }],
    ["a key with a space", { url: "https://notify.example", key: "abc def" }],
    ["a zero timeout", { url: "https://notify.example", key: KEY, timeoutMs: 0 }],
    ["a negative timeout", { url: "https://notify.example", key: KEY, timeoutMs: -1 }],
    ["a fractional timeout", { url: "https://notify.example", key: KEY, timeoutMs: 1.5 }],
    ["a timeout as a string", { url: "https://notify.example", key: KEY, timeoutMs: "1000" }],
    ["an infinite timeout", { url: "https://notify.example", key: KEY, timeoutMs: Infinity }],
    ["a timeout past setTimeout's ceiling", { url: "https://notify.example", key: KEY, timeoutMs: 2_147_483_648 }],
    ["a fetch that is not a function", { url: "https://notify.example", key: KEY, fetch: "fetch" }],
  ];

  for (const [name, options] of bad) {
    it(`refuses ${name}`, () => {
      assert.throws(() => createNoticeClient(options), TypeError);
    });
  }

  it("never puts the key in the error message", () => {
    const secret = "abc def-should-not-appear";
    assert.throws(() => createNoticeClient({ url: "https://notify.example", key: secret }), (error) => {
      assert.ok(error instanceof TypeError);
      assert.ok(!error.message.includes("should-not-appear"), error.message);
      return true;
    });
  });

  const good = [
    ["https", { url: "https://notify.example", key: KEY }],
    ["http to localhost", { url: "http://localhost:4100", key: KEY }],
    ["http to 127.0.0.1", { url: "http://127.0.0.1:4100", key: KEY }],
    ["http to ::1", { url: "http://[::1]:4100", key: KEY }],
    ["a base path", { url: "https://notify.example/mule/", key: KEY }],
    ["the longest timeout", { url: "https://notify.example", key: KEY, timeoutMs: 2_147_483_647 }],
    ["an explicit undefined timeout", { url: "https://notify.example", key: KEY, timeoutMs: undefined }],
  ];

  for (const [name, options] of good) {
    it(`accepts ${name}`, () => {
      const notices = createNoticeClient(options);
      assert.equal(typeof notices.send, "function");
    });
  }
});

// --- the log ---------------------------------------------------------------------

describe("the notice_send line never carries the notice or the key", () => {
  const PRIVATE = {
    audience: "directors",
    kind: "people.sick-call",
    text: "Dana Whitfield called in sick for the Burlington close",
    link: { label: "Dana's shift swap", url: "https://swap.example/shift/dana-whitfield-7731" },
    idempotencyKey: "sickcall:dana-whitfield:2026-12-11",
  };
  const secrets = [
    KEY,
    "Dana Whitfield",
    "Dana's shift swap",
    "swap.example",
    "dana-whitfield-7731",
    "sickcall:dana-whitfield",
  ];

  const paths = [
    ["a queued notice", queued, PRIVATE],
    ["a refused notice", (_q, r) => r.status(503).json({ error: "unavailable" }), PRIVATE],
    ["a notice that times out", (_q, r) => { stalled.push(r); }, PRIVATE, { timeoutMs: 100 }],
    ["an invalid notice", queued, { ...PRIVATE, text: "Dana Whitfield\u0000" }],
  ];

  for (const [name, handler, notice, overrides] of paths) {
    it(`${name}: audience, kind, outcome and status only`, async () => {
      respond = handler;
      const outcome = await within(3_000, send(notice, overrides));
      assert.notEqual(outcome, LATE, "send was still waiting after 3s");
      const lines = sendLines();
      assert.equal(lines.length, 1);
      const raw = output.join("\n");
      for (const secret of secrets) {
        assert.ok(!raw.includes(secret), `the log carries "${secret}": ${raw}`);
      }
      const { timestamp, level, event, build, service_id, instance_id, ...fields } = lines[0];
      assert.deepEqual(Object.keys(fields).sort().filter((key) => key !== "http_status"), ["audience", "kind", "outcome"]);
      assert.equal(fields.audience, "directors");
      assert.equal(fields.kind, "people.sick-call");
    });
  }

  it("a malformed audience or kind is left out of the line, not logged raw", async () => {
    await send({ ...PRIVATE, audience: "Dana Whitfield", kind: "Dana Whitfield sick" });
    const lines = sendLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].audience, undefined);
    assert.equal(lines[0].kind, undefined);
    assert.ok(!output.join("\n").includes("Dana"), output.join("\n"));
  });
});
