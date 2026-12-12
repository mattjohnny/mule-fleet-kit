import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDailyBackupSchedule } from "../dist/backup-schedule.js";

const DUE = Date.parse("2026-12-12T09:15:00.000Z");
const MINUTE = 60_000;

function setup(t, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-test-"));
  const receiptPath = path.join(dir, "last-run");
  const create = () => {
    const schedule = createDailyBackupSchedule({ hourUTC: 9, minuteUTC: 15, receiptPath, run });
    t.after(() => schedule.stop());
    return schedule;
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { receiptPath, create };
}

test("start is deferred, retry is timed, and a successful check sleeps to the next UTC slot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: DUE });
  const checks = [];
  const { create } = setup(t, async (_signal, now) => checks.push(now) > 1);
  const schedule = create();
  await schedule.tick();
  schedule.start();
  schedule.start();
  t.mock.timers.tick(5 * MINUTE - 1);
  await schedule.drain();
  assert.deepEqual(checks, []);
  t.mock.timers.tick(1);
  await schedule.drain();
  assert.deepEqual(checks, [DUE + 5 * MINUTE]);
  t.mock.timers.tick(15 * MINUTE - 1);
  await schedule.drain();
  assert.equal(checks.length, 1);
  t.mock.timers.tick(1);
  await schedule.drain();
  assert.equal(checks.length, 2);
  t.mock.timers.tick((24 * 60 - 20) * MINUTE);
  await schedule.drain();
  assert.equal(checks[2], DUE + 24 * 60 * MINUTE);
  schedule.stop();
  t.mock.timers.tick(24 * 60 * MINUTE);
  await schedule.drain();
  assert.equal(checks.length, 3);
});

test("catch up once before today's boundary, persist at the exact minute, skip on restart", async (t) => {
  const checks = [];
  const { create, receiptPath } = setup(t, async (_signal, now) => {
    checks.push(now);
    return true;
  });
  fs.writeFileSync(receiptPath, "corruption");
  const first = create();
  first.start();
  await first.tick(DUE - 2);
  assert.equal(fs.readFileSync(receiptPath, "utf8"), "2026-12-11");
  await first.tick(DUE - 1);
  await first.tick(DUE);
  assert.equal(fs.readFileSync(receiptPath, "utf8"), "2026-12-12");
  first.stop();
  const next = create();
  next.start();
  await next.tick(DUE + 1);
  assert.deepEqual(checks, [DUE - 2, DUE]);
});

test("throw and false retry without a receipt, error text stays private", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (line) => logs.push(line));
  let runs = 0;
  const { create, receiptPath } = setup(t, async () => {
    if (++runs === 1) throw new Error("secret-url");
    return runs === 3;
  });
  const job = create();
  job.start();
  await job.tick(DUE);
  await job.tick(DUE);
  assert.equal(fs.existsSync(receiptPath), false);
  assert.equal(logs.length, 2);
  assert.ok(logs.every((line) => line.includes("daily_backup_failed") && !line.includes("secret-url")));
  await job.tick(DUE);
  assert.equal(fs.existsSync(receiptPath), true);
});

test("overlap shares ownership, stop aborts and drain awaits settlement without recording", async (t) => {
  let signal;
  let release;
  const { create, receiptPath } = setup(t, (s) => {
    signal = s;
    return new Promise((resolve) => { release = resolve; });
  });
  const job = create();
  job.start();
  const running = job.tick(DUE);
  assert.equal(running === job.tick(DUE), true, "overlap must share the pending job");
  await Promise.resolve();
  job.stop();
  assert.equal(signal.aborted, true);
  let drained = false;
  const drain = job.drain().then(() => { drained = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false);
  release(true);
  await drain;
  assert.equal(drained, true);
  assert.equal(fs.existsSync(receiptPath), false);
});

test("receipt write failure is visible but cannot cause repeated uploads in one process", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (line) => logs.push(line));
  let runs = 0;
  const { create, receiptPath } = setup(t, async () => { runs++; return true; });
  fs.mkdirSync(receiptPath);
  const job = create();
  job.start();
  await job.tick(DUE);
  await job.tick(DUE + 1);
  assert.equal(runs, 1);
  assert.deepEqual(logs.map((line) => JSON.parse(line).stage), ["record"]);
});
