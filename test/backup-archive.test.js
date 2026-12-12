// Protocol and fault tests over a loopback HTTP connection. These exercise
// Node's real request/response streams. No cloud key, lock or restore evidence.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { Readable } from "node:stream";
import { BackupUploadError, backupFileParts, createB2BackupClient, uploadBackupArchive } from "../dist/index.js";

const app = "test-app";
const prefix = app + "/production/";
const config = { accountId: "acct", bucketId: "bucket", keyId: "key", applicationKey: "credential", prefix };
const heartbeat = "https://heartbeat.invalid/test-token";
const env = {
  TEST_APP_B2_ENABLED: "true", TEST_APP_B2_ACCOUNT_ID: config.accountId, TEST_APP_B2_BUCKET_ID: config.bucketId,
  TEST_APP_B2_KEY_ID: config.keyId, TEST_APP_B2_APPLICATION_KEY: config.applicationKey,
  TEST_APP_B2_PREFIX: prefix, TEST_APP_OFFSITE_HEARTBEAT_URL: heartbeat,
};
const part = { path: "database.db.part-000001", bytes: Buffer.from("verified database") };
const options = { app, envPrefix: "TEST_APP", files: [part], env };
const manifest = "offsite-manifest.json";
const digest = (algorithm, data) => createHash(algorithm).update(data).digest("hex");
const refused = { isClientAuthorizedToRead: false, value: null };
const visible = {
  isClientAuthorizedToRead: true,
  value: { isFileLockEnabled: true, defaultRetention: { mode: "compliance", period: { duration: 30, unit: "days" } } },
};

let state;
function reset() {
  state = {
    calls: [], objects: [], urls: 0, errors: [], statuses: [],
    storage: {
      apiUrl: "https://api005.backblazeb2.com", downloadUrl: "https://f005.backblazeb2.com",
      allowed: { namePrefix: prefix, buckets: [{ id: "bucket" }], capabilities: ["readFiles", "writeFiles", "listBuckets"] },
    },
    bucket: { accountId: "acct", bucketId: "bucket", bucketType: "allPrivate", fileLockConfiguration: refused },
  };
}

async function respond(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const send = (item) => res.end(JSON.stringify(item));
  const call = req.url.split("/").at(-1);
  const auth = req.headers.authorization;
  state.calls.push(call);
  if (call === "test-token") return res.end();
  if (call === "b2_authorize_account") {
    if (auth !== "Basic " + Buffer.from("key:credential").toString("base64")) return res.writeHead(401).end();
    if (state.largeJson) return res.end("x".repeat(65537));
    return send({ accountId: "acct", authorizationToken: "access", apiInfo: { storageApi: state.storage } });
  }
  if (call === "upload") {
    if (auth !== "upload-" + state.urls || req.headers["x-bz-content-sha1"] !== digest("sha1", body) ||
        req.headers["x-bz-info-sha256"] !== digest("sha256", body) ||
        req.headers["x-bz-server-side-encryption"] !== "AES256" || !req.headers["content-type"] ||
        req.headers["content-length"] !== String(body.length))
      return res.writeHead(400).end();
    const status = state.statuses.shift();
    if (status) return res.writeHead(status, { "retry-after": state.after ?? "0" }).end("credential");
    const receipt = {
      action: "upload", accountId: "acct", bucketId: "bucket", fileId: "v_" + state.objects.length,
      fileName: decodeURIComponent(req.headers["x-bz-file-name"]),
      contentSha1: digest("sha1", body), contentLength: body.length,
      fileInfo: { sha256: req.headers["x-bz-info-sha256"] },
      serverSideEncryption: { mode: "SSE-B2", algorithm: "AES256" },
    };
    state.objects.push({ ...receipt, body });
    if (state.drop) return req.socket.destroy();
    if (state.badReceipt) return res.end("credential");
    return send({ ...receipt, ...state.receipt });
  }
  if (auth !== "access") return res.writeHead(401).end();
  if (call === "b2_list_buckets") return send({ buckets: [state.bucket] });
  if (call === "b2_get_upload_url") {
    return send({
      bucketId: "bucket", authorizationToken: "upload-" + (++state.urls),
      uploadUrl: state.uploadUrl ?? "https://pod-005.backblaze.com/b2api/v4/upload",
    });
  }
  if (call === "b2_download_file_by_id") {
    const file = state.objects.find((entry) => entry.fileId === JSON.parse(body).fileId);
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, {
      "x-bz-file-id": state.downloadId ?? file.fileId,
      "x-bz-file-name": state.downloadName ?? encodeURIComponent(file.fileName),
      "x-bz-content-sha1": file.contentSha1,
      "x-bz-info-sha256": state.metadata ?? file.fileInfo.sha256,
    });
    if (state.abort) {
      res.write(file.body.subarray(0, 1));
      state.abort.abort(new Error("credential"));
      return;
    }
    const data = Buffer.from(file.body);
    if (state.corrupt && file.fileName.endsWith(state.corrupt)) data[0] ^= 0xff;
    res.write(data.subarray(0, 1));
    res.end(state.short ? undefined : Buffer.concat([data.subarray(1), Buffer.from(state.extra ?? "")]));
    return;
  }
  res.writeHead(404).end();
}

const realFetch = globalThis.fetch;
const server = http.createServer((req, res) => {
  respond(req, res).catch((error) => { state.errors.push(error); res.destroy(); });
});
before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  globalThis.fetch = (input, init) => {
    const url = new URL(input);
    if (init.redirect !== (input === heartbeat ? "manual" : "error")) state.errors.push("unsafe redirect");
    if (input === heartbeat && init.method !== "POST") state.errors.push("wrong heartbeat method");
    return realFetch(`http://127.0.0.1:${server.address().port}${url.pathname}`, init);
  };
});
beforeEach(reset);
after(() => {
  globalThis.fetch = realFetch;
  server.closeAllConnections();
  server.close();
});

async function rejected(code, overrides = {}) {
  const error = await uploadBackupArchive({ ...options, ...overrides }).catch((e) => e);
  assert.ok(error instanceof BackupUploadError, `expected ${code}, received ${error?.status}`);
  assert.equal(error.code, code);
  assert.equal(error.message, code);
  assert.deepEqual(state.errors, []);
  assert.equal(state.calls.includes("test-token"), false);
}

test("part boundaries preserve binary bytes across uneven reads, even with an exact multiple", async () => {
  const size = 8 * 1024 * 1024;
  const a = Buffer.alloc(size - 2, 0x41);
  const b = Buffer.alloc(size + 2, 0x42);
  const chunks = [a, Buffer.alloc(0), b];
  const parts = [];
  for await (const entry of backupFileParts("docs/a-b.dat", Readable.from(chunks))) parts.push(entry);
  assert.deepEqual(parts.map(({ path, bytes }) => [path, bytes.length]),
    [["docs/a-b.dat.part-000001", size], ["docs/a-b.dat.part-000002", size]]);
  assert.ok(Buffer.concat(parts.map((p) => p.bytes)).equals(Buffer.concat(chunks)));
  await assert.rejects(backupFileParts("empty", Readable.from([])).next(), { code: "empty_backup_file" });
  await assert.rejects(backupFileParts("bad", Readable.from(["text"])).next(), { code: "invalid_backup_chunk" });
});

test("an off job never touches the source or the network and malformed settings fail locally", async () => {
  for (const flag of [undefined, "", "false"]) {
    const result = await uploadBackupArchive({ ...options, env: { TEST_APP_B2_ENABLED: flag },
      get files() { throw new Error("source accessed"); } });
    assert.deepEqual(result, { status: "disabled" });
  }
  for (const [key, value, code] of [
    ["B2_ENABLED", "TRUE", "invalid_enabled_flag"], ["B2_PREFIX", "other/production/", "invalid_prefix"],
    ["B2_MAX_BYTES", "4294967297", "invalid_max_bytes"], ["B2_MAX_BYTES", "1e2", "invalid_max_bytes"],
    ["B2_KEY_ID", "acct", "credential_scope_mismatch"], ["B2_APPLICATION_KEY", "", "invalid_configuration"],
    ["OFFSITE_HEARTBEAT_URL", "", "invalid_heartbeat_url"],
    ["OFFSITE_HEARTBEAT_URL", "http://echo.invalid/t", "invalid_heartbeat_url"],
    ["OFFSITE_HEARTBEAT_URL", "https://user:pass@echo.invalid/t", "invalid_heartbeat_url"],
  ]) await rejected(code, { env: { ...env, ["TEST_APP_" + key]: value } });
  assert.deepEqual(state.calls, []);
});

test("only the exact app key and a private bucket pass before the first write", async () => {
  for (const amend of [
    (a) => a.capabilities.push("bypassGovernance"), (a) => a.capabilities.push("deleteFiles"),
    (a) => { a.capabilities[1] = "listFiles"; }, (a) => a.buckets.push({ id: "another" }),
    (a) => { a.namePrefix = "test-app/"; }, (a) => { a.buckets = null; },
  ]) {
    reset();
    amend(state.storage.allowed);
    await rejected("credential_scope_mismatch");
    assert.deepEqual(state.calls, ["b2_authorize_account"]);
  }
  reset();
  state.bucket.bucketType = "allPublic";
  await rejected("private_bucket_required");
  assert.equal(state.urls, 0);
});

test("only explicit lock refusal or a visible 30-day compliance default is accepted", async () => {
  for (const [value, code] of [
    [null, "invalid_provider_json"], [undefined, "invalid_provider_json"],
    [{ ...visible, value: { ...visible.value, isFileLockEnabled: false } }, "bucket_lock_required"],
    [{ ...visible, value: { ...visible.value, defaultRetention: { mode: "governance", period: { unit: "years", duration: 1 } } } }, "bucket_lock_required"],
    [{ ...visible, value: { ...visible.value, defaultRetention: { mode: "compliance", period: { unit: "days", duration: 29 } } } }, "bucket_lock_required"],
  ]) {
    reset();
    state.bucket.fileLockConfiguration = value;
    await rejected(code);
    assert.equal(state.urls, 0);
  }
  reset();
  state.bucket.fileLockConfiguration = visible;
  const result = await uploadBackupArchive(options);
  assert.equal(result.status, "verified");
});

test("credentials cannot follow a provider URL outside B2 and metadata is size limited", async () => {
  for (const bad of ["http://api.backblazeb2.com", "https://example.com", "https://api.backblazeb2.com.evil.invalid",
    "https://user@api.backblazeb2.com", "https://api.backblazeb2.com:8765", "https://api.backblazeb2.com?q"]) {
    reset();
    state.storage.apiUrl = bad;
    await rejected("invalid_provider_url");
    assert.deepEqual(state.calls, ["b2_authorize_account"]);
  }
  reset();
  state.uploadUrl = "https://api.evil.invalid/upload";
  await rejected("invalid_provider_url");
  assert.equal(state.calls.includes("upload"), false);
  reset();
  state.largeJson = true;
  await rejected("response_too_large");
});

test("Workback object layout and hashes survive explicit retry with a fresh upload URL", async () => {
  state.statuses = [503];
  state.storage.allowed.namePrefix = "workback/production/";
  const client = await createB2BackupClient({ ...config, prefix: state.storage.allowed.namePrefix }, new AbortController().signal);
  const key = state.storage.allowed.namePrefix + "2026-10-24T04-00-00Z-aabbccee/documents/0123abcd.pdf";
  const data = Buffer.from("%PDF-1.7\n%%EOF\n");
  const result = await client.upload(data, key, "application/octet-stream");
  assert.deepEqual(result, { key, fileId: "v_0", bytes: data.length, sha1: digest("sha1", data), sha256: digest("sha256", data) });
  assert.deepEqual(state.objects.map((x) => [x.fileName, x.body]), [[key, data]]);
  assert.equal(state.urls, 2);
  assert.deepEqual(state.errors, []);
  assert.equal(state.calls.at(-1), "b2_download_file_by_id");
  await assert.rejects(client.upload(data, prefix + "test", "application/pdf"), { code: "invalid_upload" });
});

test("the object client verifies a legacy empty document and rejects a false zero-byte receipt", async () => {
  const client = await createB2BackupClient(config, new AbortController().signal);
  const key = prefix + "legacy/documents/empty.pdf";
  const data = Buffer.alloc(0);
  const result = await client.upload(data, key, "application/pdf").catch((error) => error.code);
  assert.deepEqual(result, { key, fileId: "v_0", bytes: 0, sha1: digest("sha1", data), sha256: digest("sha256", data) });
  assert.deepEqual(state.objects.map((o) => o.body), [data]);
  assert.equal(state.calls.at(-1), "b2_download_file_by_id");
  state.metadata = "forged";
  await assert.rejects(client.upload(data, key, "application/pdf"), { code: "download_integrity_mismatch" });
  state.receipt = { contentLength: 1 };
  await assert.rejects(client.upload(data, key, "application/pdf"), { code: "upload_receipt_mismatch" });
  assert.deepEqual(state.errors, []);
});

test("an unknown write outcome or an excessive retry delay is never replayed", async () => {
  for (const [failure, code] of [
    [{ drop: true }, "transport_failed_or_timed_out"],
    [{ badReceipt: true }, "invalid_provider_json"],
    [{ statuses: [429], after: "31" }, "provider_retry_deferred"],
    [{ statuses: [400] }, "upload_rejected"],
  ]) {
    reset();
    Object.assign(state, failure);
    await rejected(code);
    assert.equal(state.calls.filter((call) => call === "upload").length, 1);
  }
});

test("bad receipt, wrong version, short body, excess bytes and equal-length corruption all suppress the ping", async () => {
  for (const [failure, code] of [
    [{ receipt: { serverSideEncryption: { mode: "none", algorithm: "AES256" } } }, "upload_receipt_mismatch"],
    [{ receipt: { contentSha1: "forged" } }, "upload_receipt_mismatch"],
    [{ receipt: { fileInfo: { sha256: "bad" } } }, "upload_receipt_mismatch"],
    [{ metadata: "forged" }, "download_integrity_mismatch"],
    [{ receipt: { fileName: "cross-prefix" } }, "upload_receipt_mismatch"],
    [{ downloadId: "other" }, "download_integrity_mismatch"],
    [{ downloadName: "%invalid" }, "download_integrity_mismatch"],
    [{ short: true }, "download_integrity_mismatch"],
    [{ extra: "x" }, "response_too_large"],
    [{ corrupt: part.path }, "download_integrity_mismatch"],
    [{ corrupt: manifest }, "download_integrity_mismatch"],
  ]) {
    reset();
    Object.assign(state, failure);
    await rejected(code);
    assert.equal(state.objects.length, failure.corrupt === manifest ? 2 : 1);
  }
});

test("an aborted read cannot finish the archive or propagate the caller's reason", async () => {
  state.abort = new AbortController();
  await rejected("cancelled", { signal: state.abort.signal });
  assert.equal(state.objects.length, 1);
});

test("unsafe, oversized, duplicate, empty or interrupted inventories cannot publish a manifest", async () => {
  for (const [files, code] of [
    [[], "empty_backup"], [[{ ...part, bytes: Buffer.alloc(0) }], "invalid_upload"],
    [[{ ...part, bytes: Buffer.alloc(16 * 1024 * 1024 + 1) }], "invalid_upload"],
    [[part, part], "invalid_backup_path"],
    [backupFileParts("test", (async function* () { throw new Error("credential"); })()), "local_backup_unreadable"],
    ...["../evil", "dir/../evil", "a//b", "a\\b", "/x", manifest].map((path) => [[{ ...part, path }], "invalid_backup_path"]),
  ]) {
    reset();
    await rejected(code, { files });
    assert.equal(state.objects.some((entry) => entry.fileName.endsWith(manifest)), false);
  }
  reset();
  await rejected("backup_too_large", { env: { ...env, TEST_APP_B2_MAX_BYTES: "1" } });
  assert.equal(state.objects.length, 0);
  await rejected("backup_too_large", { env: { ...env, TEST_APP_B2_MAX_BYTES: String(part.bytes.length) } });
  assert.equal(state.objects.length, 1);
});

test("the exact stored version of every part and final manifest is hashed before a single heartbeat", async (t) => {
  const events = [];
  t.mock.method(console, "log", line => events.push([JSON.parse(line), state.calls.at(-1)]));
  const pdf = Buffer.from("%PDF-1.7\n%%EOF\n");
  async function* inventory() {
    yield part;
    yield* backupFileParts("docs/01.pdf", Readable.from([pdf]));
  }
  const result = await uploadBackupArchive({ ...options, files: inventory() });
  assert.equal(result.status, "verified");
  assert.match(result.runId, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{16}$/);
  assert.equal(result.files, 2);
  assert.equal(result.bytes, part.bytes.length + pdf.length);
  const root = prefix + result.runId + "/";
  assert.deepEqual(state.objects.map((o) => o.fileName), [root + part.path, root + "docs/01.pdf.part-000001", root + manifest]);
  const last = state.objects.at(-1);
  assert.equal(events.length, 1);
  const [[event, lastRequest]] = events;
  assert.equal(lastRequest, "b2_download_file_by_id");
  assert.equal(event.event, "offsite_archive_verified");
  assert.equal(event.run_id, result.runId);
  assert.equal(event.manifest_sha256, digest("sha256", last.body));
  assert.doesNotMatch(JSON.stringify(event), /credential|test-token|database\.db|https:/);
  assert.deepEqual(result.manifest, { fileId: last.fileId, sha256: digest("sha256", last.body) });
  assert.deepEqual(JSON.parse(last.body), {
    schema: 1, app, runId: result.runId,
    objects: [part, { path: "docs/01.pdf.part-000001", bytes: pdf }].map(({ path, bytes }, i) => ({
      path, fileId: "v_" + i, sha1: digest("sha1", bytes), sha256: digest("sha256", bytes), bytes: bytes.length,
    })),
  });
  assert.deepEqual(state.calls, ["b2_authorize_account", "b2_list_buckets", "b2_get_upload_url",
    "upload", "b2_download_file_by_id", "upload", "b2_download_file_by_id", "upload", "b2_download_file_by_id", "test-token"]);
  assert.deepEqual(state.errors, []);
});
