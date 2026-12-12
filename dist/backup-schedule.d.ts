export interface DailyBackupOptions {
    hourUTC: number;
    minuteUTC?: number;
    /** A dedicated file beside the database. Do not share across jobs or modes. */
    receiptPath: string;
    /** Return true only after this job's entire success path. Throw or return false to retry. */
    run: (signal: AbortSignal, nowEpochMs: number) => Promise<boolean>;
}
export interface DailyBackupSchedule {
    start(): void;
    stop(): void;
    drain(): Promise<void>;
    /** Check the most recent due slot. Safe to call again during a running job. */
    tick(nowEpochMs?: number): Promise<void>;
}
/**
 * Single-process daily duty for a service with a persistent disk. The first
 * check is deferred past boot. After downtime take one current snapshot for
 * the latest due UTC slot, never fabricate historical ones. At-least-once:
 * a crash before the receipt is recorded may produce an extra archive.
 */
export declare function createDailyBackupSchedule(options: DailyBackupOptions): DailyBackupSchedule;
