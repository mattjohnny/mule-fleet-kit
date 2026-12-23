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
export declare class BackupUploadError extends Error {
    readonly code: string;
    constructor(code: string);
}
export declare function fail(code: string): never;
export declare function checkSignal(signal: AbortSignal): void;
/** On Node 20 a memory clean-up drops a timeout that only a combined signal
 * refers to, so the limit is never reached. A listener holds it. Call the
 * result when the work ends. */
export declare function hold(timeout: AbortSignal): () => void;
export declare function validPath(path: string): boolean;
export declare function createB2BackupClient(config: B2BackupConfig, signal: AbortSignal): Promise<B2BackupClient>;
