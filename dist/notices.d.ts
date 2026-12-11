export interface NoticeClientOptions {
    /**
     * Mule Notify's base URL (`MULE_NOTIFY_URL`); notices go to `<url>/v1/notices`.
     * `https:` only, or `http:` for `localhost`, `127.0.0.1` or `::1`.
     */
    url: string;
    /** This app's Mule Notify key. Read it from the environment; never log it. */
    key: string;
    /** Whole request, headers and body, in milliseconds. Default 15000. */
    timeoutMs?: number;
    /** Defaults to the global `fetch` at the time of each send. */
    fetch?: typeof fetch;
}
export interface NoticeLink {
    /** 1 to 80 characters, not only whitespace; no control characters, `\n` included. */
    label: string;
    /** An `https:` URL of at most 2000 characters, with no whitespace or control characters. */
    url: string;
}
export interface Notice {
    /** A named audience Mule Notify maps to a channel: `^[a-z][a-z0-9-]{0,39}$`. */
    audience: string;
    /** Dotted, at most 100 characters: `operations.signoff-waiting`. */
    kind: string;
    /** 1 to 3000 characters after trimming, and no control characters but `\n` once trimmed. */
    text: string;
    link?: NoticeLink | undefined;
    /** `^[A-Za-z0-9:._-]{1,200}$`, scoped to the calling app. Reuse it on retry. */
    idempotencyKey: string;
}
export type NoticeFailureReason = "invalid" | "unauthorized" | "forbidden" | "conflict" | "too_large" | "rate_limited" | "unavailable" | "timeout" | "network" | "unexpected";
export type NoticeResult = {
    ok: true;
    status: "queued" | "duplicate";
    noticeId: string;
} | {
    ok: false;
    reason: NoticeFailureReason;
    httpStatus?: number;
    retryAfterSeconds?: number;
};
export interface NoticeClient {
    /** Never rejects. Local refusals make no request. */
    send(notice: Notice): Promise<NoticeResult>;
}
/**
 * A client for Mule Notify. Throws `TypeError` on bad options, at startup,
 * where a misconfigured app should fail; `send` itself never throws.
 */
export declare function createNoticeClient(options: NoticeClientOptions): NoticeClient;
