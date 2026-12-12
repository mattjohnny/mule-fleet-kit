import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { logEvent } from "./telemetry.js";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
function readReceipt(file) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== 10)
        return;
    return fs.readFileSync(file, "utf8");
}
function recordReceipt(file, day) {
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
        fs.writeFileSync(tmp, day, { flag: "wx", mode: 0o600 });
        fs.renameSync(tmp, file);
    }
    finally {
        fs.rmSync(tmp, { force: true });
    }
}
/**
 * Single-process daily duty for a service with a persistent disk. The first
 * check is deferred past boot. After downtime take one current snapshot for
 * the latest due UTC slot, never fabricate historical ones. At-least-once:
 * a crash before the receipt is recorded may produce an extra archive.
 */
export function createDailyBackupSchedule(options) {
    const { hourUTC, minuteUTC = 0, receiptPath, run } = options;
    if (!Number.isInteger(hourUTC) || hourUTC < 0 || hourUTC > 23 ||
        !Number.isInteger(minuteUTC) || minuteUTC < 0 || minuteUTC > 59) {
        throw new RangeError("Invalid daily backup time");
    }
    const offset = (hourUTC * 60 + minuteUTC) * MINUTE;
    let timer;
    let owner;
    let pending;
    let lastDay;
    async function check(now, signal) {
        if (signal.aborted)
            return;
        const day = new Date(now - offset).toISOString().slice(0, 10);
        if (lastDay === day)
            return;
        try {
            if (readReceipt(receiptPath) === day) {
                lastDay = day;
                return;
            }
        }
        catch {
            // A damaged marker must never suppress a backup.
            logEvent("warn", "daily_backup_failed", { stage: "read" });
        }
        const verified = await run(signal, now);
        if (signal.aborted)
            return;
        if (verified !== true) {
            logEvent("error", "daily_backup_failed", { stage: "run" });
            return;
        }
        // Remember success even on a read-only disk. The next restart can retry.
        lastDay = day;
        try {
            recordReceipt(receiptPath, day);
            logEvent("info", "daily_backup_completed");
        }
        catch {
            logEvent("error", "daily_backup_failed", { stage: "record" });
        }
    }
    function tick(now = Date.now()) {
        if (!owner)
            return Promise.resolve();
        if (pending)
            return pending;
        const signal = owner.signal;
        pending = Promise.resolve()
            .then(() => check(now, signal))
            .catch(() => {
            if (!signal.aborted)
                logEvent("error", "daily_backup_failed", { stage: "run" });
        })
            .finally(() => { pending = undefined; });
        return pending;
    }
    function arm(controller, delay) {
        timer = setTimeout(async () => {
            if (controller.signal.aborted)
                return;
            await tick();
            if (controller.signal.aborted)
                return;
            const now = Date.now();
            const due = Math.floor((now - offset) / DAY) * DAY + offset;
            const complete = lastDay === new Date(due).toISOString().slice(0, 10);
            arm(controller, complete ? due + DAY - now : Math.min(15 * MINUTE, due + DAY - now));
        }, delay);
        timer.unref();
    }
    return {
        start() {
            if (owner)
                return;
            owner = new AbortController();
            arm(owner, 5 * MINUTE);
        },
        stop() {
            clearTimeout(timer);
            owner?.abort();
            owner = undefined;
        },
        async drain() { await pending; },
        tick,
    };
}
