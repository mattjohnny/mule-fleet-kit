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
export type BackupArchiveResult = {
    status: "disabled";
} | {
    status: "verified";
    runId: string;
    /** Object count and data bytes, excluding the final manifest. */
    files: number;
    bytes: number;
    manifest?: {
        fileId: string;
        sha256: string;
    };
};
/** Split arbitrary stream chunks into numbered 8 MiB objects, including a
 * suffix on a one-part file. Consume in order, keeping only one part ahead.
 * The caller owns source IO and passes its shutdown signal to the source. */
export declare function backupFileParts(path: string, source: AsyncIterable<Uint8Array>): AsyncGenerator<BackupPart>;
/** A run completes only after all objects and the final manifest have been
 * uploaded and read back by version. A failure never sends a heartbeat. */
export declare function uploadBackupArchive(options: BackupArchiveOptions): Promise<BackupArchiveResult>;
