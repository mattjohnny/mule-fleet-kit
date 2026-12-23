// Archive framing for the fleet bucket. Callers select a complete snapshot,
// sanitize it, and supply fixed logical names and streams of the clean bytes.
// This module never opens files, walks directories, or chooses a retention policy.
import { randomBytes } from "node:crypto";
import { BackupUploadError, checkSignal, createB2BackupClient, fail, hold, validPath } from "./b2-backup.js";
import { logEvent } from "./telemetry.js";
import { pingHeartbeat } from "./jobs.js";

const MIB = 1024 * 1024;
const PART_BYTES = 8 * MIB;
const MAX_OBJECTS = 10_000;
const MAX_PATH = 240;
const MANIFEST = "offsite-manifest.json";

export interface BackupPart {
  path: string;
  bytes: Buffer;
}

export interface BackupArchiveOptions {
  /** Fixed app name, independent of the configured key and prefix. */
  app: string;
  /** Settings prefix, e.g. ROLLOUT. */
  envPrefix: string;
  files: AsyncIterable<BackupPart> | Iterable<BackupPart>;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export type BackupArchiveResult =
  | { status: "disabled" }
  | {
      status: "verified";
      runId: string;
      /** Object count and data bytes, excluding the final manifest. */
      files: number;
      bytes: number;
      manifest?: { fileId: string; sha256: string };
    };

/** Split arbitrary stream chunks into numbered 8 MiB objects, including a
 * suffix on a one-part file. Consume in order, keeping only one part ahead.
 * The caller owns source IO and passes its shutdown signal to the source. */
export async function* backupFileParts(path: string, source: AsyncIterable<Uint8Array>): AsyncGenerator<BackupPart> {
  if (!validPath(path) || path.length + ".part-000001".length > MAX_PATH) fail("invalid_backup_path");
  let part = 0;
  const nextName = () => `${path}.part-${String(++part).padStart(6, "0")}`;
  let buffer: Buffer | undefined;
  let used = 0;
  try {
    for await (const chunk of source) {
      if (!(chunk instanceof Uint8Array)) fail("invalid_backup_chunk");
      let offset = 0;
      while (offset < chunk.length) {
        buffer ??= Buffer.alloc(PART_BYTES);
        const size = Math.min(chunk.length - offset, PART_BYTES - used);
        buffer.set(chunk.subarray(offset, offset + size), used);
        used += size;
        offset += size;
        if (used === PART_BYTES) {
          yield { path: nextName(), bytes: buffer };
          buffer = undefined;
          used = 0;
        }
      }
    }
  } catch (error) {
    if (error instanceof BackupUploadError) throw error;
    fail("local_backup_unreadable");
  }
  if (buffer) yield { path: nextName(), bytes: buffer.subarray(0, used) };
  if (!part) fail("empty_backup_file");
}

function settings(app: string, envPrefix: string, env: NodeJS.ProcessEnv) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(app) || !/^[A-Z][A-Z0-9_]{0,63}$/.test(envPrefix))
    fail("invalid_configuration");
  const get = (name: string) => env[`${envPrefix}_B2_${name}`] ?? "";
  const flag = get("ENABLED");
  if (flag === "" || flag === "false") return null;
  if (flag !== "true") fail("invalid_enabled_flag");
  const prefix = get("PREFIX");
  if (prefix !== `${app}/production/`) fail("invalid_prefix");
  const max = get("MAX_BYTES");
  if (max !== "" && (!/^[1-9][0-9]{0,9}$/.test(max) || Number(max) > 4096 * MIB))
    fail("invalid_max_bytes");
  const heartbeat = env[`${envPrefix}_OFFSITE_HEARTBEAT_URL`];
  if (!heartbeat || !/^https:\/\/[A-Za-z0-9.-]+(?::443)?\/[\x21-\x7e]+$/.test(heartbeat) ||
      /[?#\\]/.test(heartbeat) || !URL.canParse(heartbeat) || new URL(heartbeat).pathname === "/")
    fail("invalid_heartbeat_url");
  return {
    heartbeat,
    maxBytes: max ? Number(max) : 1024 * MIB,
    config: {
      accountId: get("ACCOUNT_ID"),
      bucketId: get("BUCKET_ID"),
      keyId: get("KEY_ID"),
      applicationKey: get("APPLICATION_KEY"),
      prefix,
    },
  };
}

/** A run completes only after all objects and the final manifest have been
 * uploaded and read back by version. A failure never sends a heartbeat. */
export async function uploadBackupArchive(options: BackupArchiveOptions): Promise<BackupArchiveResult> {
  const { app, envPrefix, env = process.env } = options;
  const enabled = settings(app, envPrefix, env);
  if (!enabled) return { status: "disabled" };
  const deadline = AbortSignal.timeout(60 * 60_000);
  const release = hold(deadline);
  try {
    return await sendArchive(options, enabled,
      options.signal ? AbortSignal.any([options.signal, deadline]) : deadline);
  } finally {
    release();
  }
}

async function sendArchive(
  options: Omit<BackupArchiveOptions, "signal">,
  { config, maxBytes, heartbeat }: NonNullable<ReturnType<typeof settings>>,
  signal: AbortSignal
): Promise<BackupArchiveResult> {
  const { app } = options;
  const client = await createB2BackupClient(config, signal);
  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(8).toString("hex")}`;
  const root = `${config.prefix}${runId}/`;
  const seen = new Set<string>();
  const objects = [];
  let total = 0;
  try {
    for await (const { path, bytes } of options.files) {
      checkSignal(signal);
      if (!validPath(path) || path.length > MAX_PATH || path === MANIFEST || seen.has(path))
        fail("invalid_backup_path");
      if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 16 * MIB) fail("invalid_upload");
      if (seen.size >= MAX_OBJECTS || total + bytes.length > maxBytes) fail("backup_too_large");
      seen.add(path);
      const stored = await client.upload(bytes, root + path, "application/octet-stream");
      total += stored.bytes;
      objects.push({ path, fileId: stored.fileId, sha256: stored.sha256, bytes: stored.bytes, sha1: stored.sha1 });
    }
  } catch (error) {
    checkSignal(signal);
    if (error instanceof BackupUploadError) throw error;
    fail("local_backup_unreadable");
  }
  checkSignal(signal);
  if (!objects.length) fail("empty_backup");
  const manifest = Buffer.from(JSON.stringify({ schema: 1, app, runId, objects }) + "\n");
  if (manifest.length > 8 * MIB || total + manifest.length > maxBytes) fail("backup_too_large");
  const { fileId, sha256 } = await client.upload(manifest, root + MANIFEST, "application/json");
  checkSignal(signal);
  // Pin completion outside the bucket. A replacement can carry matching
  // metadata of its own, but cannot reproduce this digest for different bytes.
  logEvent("info", "offsite_archive_verified", { run_id: runId, manifest_sha256: sha256 });
  await pingHeartbeat(heartbeat, "offsite-backup");
  return { status: "verified", runId, files: objects.length, bytes: total, manifest: { fileId, sha256 } };
}
