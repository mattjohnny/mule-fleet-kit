// A Backblaze reply that stalls or is cut off, over a loopback HTTP connection.
// Node 20 and 22 lose the link between a caller's signal and a reply once
// memory is cleaned up, so these tests force the clean-up. That switch is why
// they have a file, and so a process, of their own.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import v8 from "node:v8";
import vm from "node:vm";
import { createB2BackupClient, uploadBackupArchive } from "../dist/index.js";

v8.setFlagsFromString("--expose-gc");
const collect = vm.runInNewContext("gc");

const prefix = "test-app/production/";
const config = { accountId: "acct", bucketId: "bucket", keyId: "key", applicationKey: "credential", prefix };
const env = {
  TEST_APP_B2_ENABLED: "true", TEST_APP_B2_ACCOUNT_ID: "acct", TEST_APP_B2_BUCKET_ID: "bucket",
  TEST_APP_B2_KEY_ID: "key", TEST_APP_B2_APPLICATION_KEY: "credential", TEST_APP_B2_PREFIX: prefix,
  TEST_APP_OFFSITE_HEARTBEAT_URL: "https://heartbeat.invalid/ping",
};
const bytes = Buffer.alloc(3000, 7);
const CALLS = ["b2_authorize_account", "b2_list_buckets", "b2_get_upload_url", "b2_upload_file", "b2_download_file_by_id"];
const [AUTHORIZE, BUCKETS, UPLOAD_URL, UPLOAD, DOWNLOAD] = CALLS;
const digest = (algorithm, data) => createHash(algorithm).update(data).digest("hex");

// One case at a time. `fault` says which call goes wrong, how, and how often.
let state;
function start(fault = {}) {
  state = { fault: { status: 200, times: 1, ...fault }, calls: [], stored: [], timers: [], waits: [], unheld: [], broken: 0 };
  state.reached = new Promise((resolve) => { state.reach = resolve; });
  state.closed = new Promise((resolve) => { state.close = resolve; });
}
const count = (call) => state.calls.filter((name) => name === call).length;

function answer(call, req, body) {
  if (call === AUTHORIZE) return [{ accountId: "acct", authorizationToken: "access", apiInfo: { storageApi: {
    apiUrl: "https://api005.backblazeb2.com", downloadUrl: "https://f005.backblazeb2.com",
    allowed: { namePrefix: prefix, buckets: [{ id: "bucket" }], capabilities: ["listBuckets", "readFiles", "writeFiles"] },
  } } }];
  if (call === BUCKETS) return [{ buckets: [{ accountId: "acct", bucketId: "bucket", bucketType: "allPrivate",
    fileLockConfiguration: { isClientAuthorizedToRead: false, value: null } }] }];
  if (call === UPLOAD_URL) return [{ bucketId: "bucket", authorizationToken: "upload",
    uploadUrl: "https://pod-005.backblaze.com/b2api/v4/b2_upload_file" }];
  if (call === UPLOAD) {
    const receipt = { action: "upload", accountId: "acct", bucketId: "bucket", fileId: "v_" + state.stored.length,
      fileName: decodeURIComponent(req.headers["x-bz-file-name"]), contentSha1: digest("sha1", body),
      contentLength: body.length, fileInfo: { sha256: req.headers["x-bz-info-sha256"] },
      serverSideEncryption: { mode: "SSE-B2", algorithm: "AES256" } };
    state.stored.push({ ...receipt, body });
    return [receipt];
  }
  if (call !== DOWNLOAD) return [""];
  const file = state.stored.find(({ fileId }) => fileId === JSON.parse(body).fileId);
  return [file.body, { "x-bz-file-id": file.fileId, "x-bz-file-name": encodeURIComponent(file.fileName),
    "x-bz-content-sha1": file.contentSha1, "x-bz-info-sha256": file.fileInfo.sha256 }];
}

const server = http.createServer(async (req, res) => {
  const { fault, close, reach } = state;
  const call = req.url.split("/").at(-1);
  const body = Buffer.concat(await req.toArray());
  state.calls.push(call);
  const faulty = call === fault.call && fault.times-- > 0;
  const refused = faulty && fault.status !== 200;
  const [reply, headers] = refused ? ["refused"] : answer(call, req, body);
  const data = Buffer.isBuffer(reply) ? reply : Buffer.from(JSON.stringify(reply));
  if (!faulty) return res.writeHead(200, headers).end(data);
  state.socket = req.socket.once("close", close);
  if (fault.how === "never starts") return reach();
  if (fault.how === "no answer") return req.socket.destroy();
  res.writeHead(fault.status, { ...headers, ...fault.headers, "x-faulty": "1" });
  if (fault.how === "whole") return res.end(data);
  // None of these ends: they withhold half the bytes, or only the end.
  res.write(fault.how === "every byte, no end" ? data : data.subarray(0, data.length >> 1));
  if (fault.how === "dribbles") {
    const drip = setInterval(() => res.write(" "), 5);
    req.socket.once("close", () => clearInterval(drip));
  }
});

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
const realDelay = timers.setTimeout;
const held = ({ signal }) => getEventListeners(signal, "abort").length > 0;
before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  // A test fires a limit itself, so the clean-up always comes first.
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    const fire = () => controller.abort(new DOMException("limit reached", "TimeoutError"));
    state.timers.push({ ms, signal: controller.signal, fire });
    return controller.signal;
  };
  // The uploader's pauses are recorded, not waited for.
  timers.setTimeout = (ms, value, options) => { state.waits.push(ms); return realDelay(0, value, options); };
  syncBuiltinESMExports();
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(input);
    if (!pathname.endsWith("/ping") && !(held(state.timers[0]) && held(state.timers.at(-1)))) state.unheld.push(pathname);
    const response = await realFetch(`http://127.0.0.1:${server.address().port}${pathname}`, init);
    if (!response.headers.has("x-faulty")) return response;
    if (state.fault.how === "cut off") {
      // The client has the status. Break the body, and wait until its side has failed.
      const reader = response.body.getReader();
      state.socket.destroy();
      await reader.closed.catch(() => { state.broken++; });
      reader.releaseLock();
    } else if (/discard/.test(state.fault.how)) {
      const { body } = response;
      const cancel = body.cancel.bind(body);
      body.cancel = async () => {
        if (state.fault.how === "limit as the discard starts") state.fire();
        await cancel();
        if (state.fault.how === "limit as the discard ends") state.fire();
      };
    } else {
      // By then the client is reading the body.
      setImmediate(() => (state.fault.how === "cut off while read" ? state.socket.destroy() : state.reach()));
    }
    return response;
  };
});
after(() => {
  globalThis.fetch = realFetch;
  AbortSignal.timeout = realTimeout;
  timers.setTimeout = realDelay;
  syncBuiltinESMExports();
  server.closeAllConnections();
  server.close();
});

const code = (error) => error.code ?? error;
const archive = (signal) => uploadBackupArchive({ app: "test-app", envPrefix: "TEST_APP", env, signal,
  files: [{ path: "database.db.part-000001", bytes }] }).then(({ status }) => status, code);
const object = () => createB2BackupClient(config, new AbortController().signal)
  .then((client) => client.upload(bytes, prefix + "run/database.db", "application/octet-stream")).then(() => "verified", code);
const soon = (promise) => Promise.race([promise, realDelay(1000, "still waiting", { ref: false })]);

const LIMITS = {
  "the call's own limit": ["transport_failed_or_timed_out", () => state.timers.at(-1).fire()],
  "the whole copy's limit": ["run_deadline_exceeded", () => state.timers[0].fire()],
  "the caller's stop": ["cancelled", (stop) => stop.abort(new Error("credential"))],
};

test("every limit ends a call whose reply never starts, stops halfway, dribbles or never ends, after a memory clean-up", async () => {
  for (const how of ["never starts", "stops halfway", "dribbles", "every byte, no end"])
    for (const call of CALLS)
      for (const [limit, [expected, fire]] of Object.entries(LIMITS)) {
        const label = `${limit}, ${call}, ${how}`;
        start({ call, how });
        const stop = new AbortController();
        const outcome = archive(stop.signal);
        assert.equal(await soon(state.reached), undefined, `${label}: the call was reached`);
        for (let i = 0; i < 3; i++) { collect(); await new Promise(setImmediate); }
        assert.deepEqual([state.timers[0].ms, state.timers.at(-1).ms],
          [3_600_000, call === UPLOAD || call === DOWNLOAD ? 31_000 : 30_000], label);
        assert.ok(held(state.timers[0]) && held(state.timers.at(-1)), `${label}: both limits are held while it waits`);
        const requests = state.calls.length;
        fire(stop);
        // Both answers are in hand before anything here touches the socket.
        const ended = await soon(outcome);
        const closed = await soon(state.closed);
        state.socket.destroy();
        assert.equal(ended, expected, label);
        assert.notEqual(closed, "still waiting", `${label}: the connection was closed`);
        assert.equal(state.calls.length, requests, `${label}: nothing more was sent`);
      }
});

const RETRIED = [...CALLS.flatMap((call) => [[429, call], [503, call]]), [408, UPLOAD]];

test("a refusal that is tried again when whole is tried again when it arrives cut off", async () => {
  for (const how of ["whole", "cut off"])
    for (const [status, call] of RETRIED)
      for (const [asked, waits] of [[undefined, [1000, 2000]], ["30", [30_000, 30_000]]]) {
        const label = `${status}, ${call}, ${how}, ${asked ? "Retry-After: " + asked : "no Retry-After"}`;
        start({ call, how, status, times: 2, headers: asked && { "retry-after": asked } });
        const outcome = await object();
        assert.equal(count(call), 3, `${label}: tried twice more`);
        assert.equal(outcome, "verified", label);
        assert.deepEqual(state.waits, waits, `${label}: waits`);
        assert.equal(count(UPLOAD_URL), call === UPLOAD || call === UPLOAD_URL ? 3 : 1, `${label}: a fresh address for each new upload`);
        assert.equal(state.stored.length, 1, `${label}: stored once`);
        assert.equal(state.broken, how === "whole" ? 0 : 2, `${label}: the body had failed before the client saw it`);
      }
});

test("a refusal that is not tried again keeps its error and its number of tries, whole or cut off", async () => {
  for (const [status, call, times, after, error] of [
    [401, AUTHORIZE, 1, "0", "provider_request_failed"], [400, UPLOAD, 1, "31", "upload_rejected"],
    [500, DOWNLOAD, 1, "0", "provider_request_failed"], [408, DOWNLOAD, 1, "0", "provider_request_failed"],
    [503, BUCKETS, 3, "0", "provider_request_failed"], [408, UPLOAD, 3, "0", "upload_rejected"],
    [429, UPLOAD, 1, "31", "provider_retry_deferred"], [429, UPLOAD_URL, 1, "soon", "provider_retry_deferred"],
  ])
    for (const how of ["whole", "cut off"]) {
      const label = `${status}, ${call}, ${how}`;
      start({ call, how, status, times, headers: { "retry-after": after } });
      assert.equal(await object(), how === "whole" ? error : "transport_failed_or_timed_out", label);
      assert.equal(count(call), times, `${label}: tries`);
      assert.equal(state.stored.length, call === DOWNLOAD ? 1 : 0, `${label}: stored`);
      assert.equal(state.broken, how === "whole" ? 0 : times, `${label}: the body had failed before the client saw it`);
    }
});

test("an upload is sent once when its answer is lost, before the reply starts or halfway through the receipt", async () => {
  for (const how of ["no answer", "cut off", "cut off while read"]) {
    start({ call: UPLOAD, how });
    assert.equal(await object(), "transport_failed_or_timed_out", how);
    assert.equal(state.broken, how === "cut off" ? 1 : 0, how);
    assert.deepEqual([count(UPLOAD), state.stored.length, count(UPLOAD_URL), count(DOWNLOAD)], [1, 1, 1, 0], how);
  }
});

test("a limit that ends while a refusal is thrown away names the error and stops the retry", async () => {
  for (const how of ["limit as the discard starts", "limit as the discard ends"])
    for (const status of [503, 400])
      for (const [limit, [expected, fire]] of Object.entries(LIMITS)) {
        const label = `${status}, ${limit}, ${how}`;
        start({ call: UPLOAD, how, status, headers: { "retry-after": "0" } });
        const stop = new AbortController();
        state.fire = () => fire(stop);
        assert.equal(await archive(stop.signal), expected, label);
        assert.deepEqual([count(UPLOAD), count(UPLOAD_URL), state.stored.length], [1, 1, 0], `${label}: nothing more was sent`);
      }
});

test("each limit is held while its work runs and let go when that work ends, well or badly", async () => {
  for (const [fault, expected] of [[{}, "verified"], [{ call: UPLOAD, how: "whole", status: 400 }, "upload_rejected"]]) {
    start(fault);
    assert.equal(await archive(), expected);
    assert.deepEqual(state.unheld, [], "calls whose own limit, or the whole copy's, nothing held");
    // The heartbeat's 10-second limit belongs to pingHeartbeat, not to the uploader.
    const limits = state.timers.filter(({ ms }) => ms !== 10_000);
    assert.deepEqual(limits.map(({ ms }) => ms), expected === "verified"
      ? [3_600_000, 30_000, 30_000, 30_000, 31_000, 31_000, 31_000, 31_000] : [3_600_000, 30_000, 30_000, 30_000, 31_000]);
    assert.deepEqual(limits.filter(held).map(({ ms }) => ms), [], "limits still held afterwards");
  }
});
