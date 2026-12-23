// B2 Native v4. The app supplies an already-sanitized object and owns its
// name. The caller holds the run open until the exact version verifies.
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const AUTHORIZE = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account";
const REQUIRED = ["listBuckets", "readFiles", "writeFiles"];
const MAX_JSON = 64 * 1024;
const MAX_OBJECT = 64 * 1024 * 1024; // Workback documents and snapshots
const ID = /^[A-Za-z0-9]{1,100}$/;

export interface B2BackupConfig {
  accountId: string;
  bucketId: string;
  keyId: string;
  applicationKey: string;
  prefix: string;
}

export interface VerifiedBackupObject {
  key: string;
  fileId: string;
  bytes: number;
  sha1: string;
  sha256: string;
}

export interface B2BackupClient {
  /** Uploads on a client must be sequential. Each accepted POST creates a version. */
  upload(bytes: Buffer, key: string, contentType: string): Promise<VerifiedBackupObject>;
}

export class BackupUploadError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BackupUploadError";
  }
}

export function fail(code: string): never {
  throw new BackupUploadError(code);
}

export function checkSignal(signal: AbortSignal): void {
  if (signal.aborted)
    fail(signal.reason?.name === "TimeoutError" ? "run_deadline_exceeded" : "cancelled");
}

/** On Node 20 a memory clean-up drops a timeout that only a combined signal
 * refers to, so the limit is never reached. A listener holds it. Call the
 * result when the work ends. */
export function hold(timeout: AbortSignal): () => void {
  const listener = () => {};
  timeout.addEventListener("abort", listener);
  return () => timeout.removeEventListener("abort", listener);
}

export function validPath(path: string): boolean {
  return typeof path === "string" && path.length <= 1024
    && path.split("/").every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part));
}

function token(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(value)) fail("invalid_provider_token");
  return value;
}

// No ambient credentials, endpoint overrides or cross-host redirects. B2
// returns API/download origins and a path-form, short-lived upload URL.
function endpoint(value: unknown, base = true): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(value) || /[\\?#]/.test(value))
    fail("invalid_provider_url");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail("invalid_provider_url");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:backblazeb2\.com|backblaze\.com)$/.test(url.hostname) ||
      (base && url.pathname !== "/")) fail("invalid_provider_url");
  return base ? url.origin : url.href;
}

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid_provider_json");
  return value as Fields;
}

function checkLock(value: unknown): void {
  // A restricted key cannot read bucket retention. An explicit refusal is
  // allowed; provisioning must independently verify the real lock policy.
  const lock = fields(value);
  if (lock.isClientAuthorizedToRead === false && lock.value == null) return;
  const policy = fields(lock.value);
  const retention = fields(policy.defaultRetention);
  const period = fields(retention.period);
  const duration = period.duration;
  if (lock.isClientAuthorizedToRead !== true || policy.isFileLockEnabled !== true ||
      retention.mode !== "compliance" || typeof duration !== "number" || !Number.isSafeInteger(duration) ||
      !(period.unit === "days" && duration >= 30 || period.unit === "years" && duration >= 1))
    fail("bucket_lock_required");
}

type Transfer = {
  signal: AbortSignal;
  size?: number;
  upload?: boolean;
  onChunk?: (chunk: Uint8Array) => void;
};

// Hold the deadline through the body. Stream downloads directly into the
// hashes. Buffer only bounded metadata. Never read a provider's error text.
// Before Node 24, when fetch refuses redirects, a memory clean-up can cut its
// link between the deadline and the body. So the body is read through a stream
// that carries the deadline itself (nodejs/undici#4627).
async function request(
  target: (attempt: number) => Promise<{ url: string; init: RequestInit }>,
  { signal, size = 0, upload, onChunk }: Transfer
): Promise<{ response: Response; body: Buffer }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    checkSignal(signal);
    const { url, init } = await target(attempt);
    checkSignal(signal);
    const timeoutMs = 30_000 + Math.ceil(size / (256 * 1024)) * 1000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const release = hold(timeout);
    const deadline = AbortSignal.any([signal, timeout]);
    let pause = 1000 * 2 ** attempt;
    try {
      const response = await fetch(url, { ...init, redirect: "error", signal: deadline });
      if (response.status === 200) {
        if (!response.body) fail("missing_response_body");
        const chunks: Uint8Array[] = [];
        let count = 0;
        const limited = response.body.pipeThrough(new TransformStream(), { signal: deadline });
        for await (const chunk of limited as unknown as AsyncIterable<Uint8Array>) {
          count += chunk.byteLength;
          if (count > (onChunk ? size : MAX_JSON)) fail("response_too_large");
          if (onChunk) onChunk(chunk);
          else chunks.push(chunk);
        }
        deadline.throwIfAborted();
        return { response, body: Buffer.concat(chunks) };
      }
      const retryable = attempt < 2 &&
        (response.status === 429 || response.status === 503 || (upload && response.status === 408));
      const after = response.headers.get("retry-after");
      const deferred = after !== null && (!/^\d+$/.test(after) || Number(after) > 30);
      // Another try needs nothing from this body, so it may have arrived cut off.
      await response.body?.cancel().catch((error) => {
        if (!retryable || deferred) throw error;
      });
      deadline.throwIfAborted();
      if (!retryable) fail(upload ? "upload_rejected" : "provider_request_failed");
      if (deferred) fail("provider_retry_deferred");
      if (after !== null) pause = Number(after) * 1000;
    } catch (error) {
      // Connection loss, timeout or a malformed success is ambiguous. Never
      // replay it, even if verification did not finish.
      checkSignal(signal);
      if (error instanceof BackupUploadError) throw error;
      fail("transport_failed_or_timed_out");
    } finally {
      release();
    }
    await delay(pause, undefined, { signal }).catch(() => checkSignal(signal));
  }
  fail("retry_exhausted");
}

function parse(body: Buffer): Fields {
  try {
    return fields(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
  } catch {
    fail("invalid_provider_json");
  }
}

function post(authorization: string, payload: Fields): RequestInit {
  return {
    method: "POST",
    headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  };
}

export async function createB2BackupClient(
  config: B2BackupConfig,
  signal: AbortSignal
): Promise<B2BackupClient> {
  const { accountId, bucketId, keyId, applicationKey, prefix } = config;
  if (![accountId, bucketId, keyId].every((v) => typeof v === "string" && ID.test(v)) ||
      typeof applicationKey !== "string" || !/^[A-Za-z0-9/+_-]{1,200}$/.test(applicationKey) ||
      typeof prefix !== "string" || !/^(?:[A-Za-z0-9_-]{1,100}\/){2,9}$/.test(prefix))
    fail("invalid_configuration");
  if (keyId === accountId) fail("credential_scope_mismatch");

  async function json(url: string, init: RequestInit): Promise<Fields> {
    return parse((await request(async () => ({ url, init }), { signal })).body);
  }
  const auth = await json(AUTHORIZE, {
    headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${applicationKey}`).toString("base64")}` },
  });
  const storage = fields(fields(auth.apiInfo).storageApi);
  const allowed = fields(storage.allowed);
  const caps = allowed.capabilities;
  const buckets = allowed.buckets;
  // Exact membership also rejects master, bypassGovernance and deleteFiles.
  if (auth.accountId !== accountId || !Array.isArray(buckets) || buckets.length !== 1 ||
      buckets[0]?.id !== bucketId || allowed.namePrefix !== prefix ||
      !Array.isArray(caps) || caps.length !== REQUIRED.length || !REQUIRED.every((cap) => caps.includes(cap)))
    fail("credential_scope_mismatch");
  const access = token(auth.authorizationToken);
  const api = endpoint(storage.apiUrl);
  const download = endpoint(storage.downloadUrl);
  const listed = await json(`${api}/b2api/v4/b2_list_buckets`, post(access, { accountId, bucketId }));
  const bucket = Array.isArray(listed.buckets) && listed.buckets.length === 1 ? listed.buckets[0] : null;
  if (!bucket || bucket.bucketId !== bucketId || bucket.accountId !== accountId || bucket.bucketType !== "allPrivate")
    fail("private_bucket_required");
  checkLock(bucket.fileLockConfiguration);

  let target: { url: string; authorization: string } | undefined;
  async function upload(input: Buffer, key: string, contentType: string): Promise<VerifiedBackupObject> {
    // Legacy archives can contain zero-byte documents. Verify those too.
    // The archive writer separately refuses empty snapshots and stream parts.
    if (!Buffer.isBuffer(input) || input.length > MAX_OBJECT ||
        !validPath(key) || !key.startsWith(prefix) || !/^[\x20-\x7e]{1,128}$/.test(contentType))
      fail("invalid_upload");
    checkSignal(signal);
    // Own the bytes while the upload URL is being fetched.
    const bytes = Buffer.from(input);
    const sha1 = createHash("sha1").update(bytes).digest("hex");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const sent = await request(async (attempt) => {
      if (!target || attempt > 0) {
        const fresh = await json(`${api}/b2api/v4/b2_get_upload_url`, post(access, { bucketId }));
        if (fresh.bucketId !== bucketId) fail("upload_bucket_mismatch");
        target = { url: endpoint(fresh.uploadUrl, false), authorization: token(fresh.authorizationToken) };
      }
      const { url, authorization } = target;
      return {
        url,
        init: {
          method: "POST",
          headers: {
            Authorization: authorization,
            "X-Bz-File-Name": encodeURIComponent(key),
            "X-Bz-Content-Sha1": sha1,
            "X-Bz-Info-sha256": sha256,
            "Content-Type": contentType,
            "Content-Length": String(bytes.length),
            "X-Bz-Server-Side-Encryption": "AES256",
          },
          body: bytes,
        },
      };
    }, { signal, upload: true, size: bytes.length });
    const receipt = parse(sent.body);
    const fileId = receipt.fileId;
    const encryption = fields(receipt.serverSideEncryption);
    const info = fields(receipt.fileInfo);
    if (receipt.action !== "upload" || receipt.accountId !== accountId || receipt.bucketId !== bucketId ||
        receipt.fileName !== key || receipt.contentLength !== bytes.length || receipt.contentSha1 !== sha1 ||
        info.sha256 !== sha256 || encryption.mode !== "SSE-B2" || encryption.algorithm !== "AES256" ||
        typeof fileId !== "string" || !/^[A-Za-z0-9_-]{1,300}$/.test(fileId))
      fail("upload_receipt_mismatch");

    const h1 = createHash("sha1");
    const h256 = createHash("sha256");
    let count = 0;
    const { response } = await request(async () => ({
      url: `${download}/b2api/v4/b2_download_file_by_id`,
      init: post(access, { fileId }),
    }), {
      signal,
      size: bytes.length,
      onChunk(chunk) {
        count += chunk.byteLength;
        h1.update(chunk);
        h256.update(chunk);
      },
    });
    let downloadedName: string;
    try {
      downloadedName = decodeURIComponent(response.headers.get("x-bz-file-name") ?? "");
    } catch {
      fail("download_integrity_mismatch");
    }
    if (response.headers.get("x-bz-file-id") !== fileId || downloadedName !== key ||
        response.headers.get("x-bz-content-sha1") !== sha1 || count !== bytes.length ||
        response.headers.get("x-bz-info-sha256") !== sha256 ||
        h256.digest("hex") !== sha256 || h1.digest("hex") !== sha1)
      fail("download_integrity_mismatch");
    return { key, fileId, bytes: bytes.length, sha1, sha256 };
  }
  return { upload };
}
