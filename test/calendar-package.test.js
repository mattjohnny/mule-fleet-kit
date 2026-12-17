import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = new URL("..", import.meta.url);
const browser = { moduleResolution: ts.ModuleResolutionKind.Bundler, customConditions: ["browser"] };

function resolveCalendar(options) {
  const { resolvedModule } = ts.resolveModuleName(
    "@mule/fleet-kit/calendar", fileURLToPath(import.meta.url), options,
    ts.sys, undefined, undefined, ts.ModuleKind.ESNext,
  );
  assert.ok(resolvedModule, "the public calendar subpath must resolve");
  return resolvedModule.resolvedFileName;
}

test("the public calendar exports only the five calendar functions, shared with the root", async () => {
  const kit = await import("@mule/fleet-kit");
  const calendar = await import("@mule/fleet-kit/calendar").catch((error) => {
    if (error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    assert.fail("the package must export ./calendar");
  });
  const names = ["addWeek53", "businessDayBounds", "businessDayOf", "periodOf", "prefillFiscalYear"];
  assert.deepEqual(Object.keys(calendar), names);
  for (const name of names) {
    assert.equal(typeof calendar[name], "function", name);
    assert.equal(calendar[name], kit[name], name);
  }
});

test("npm ships the calendar module and its declarations", () => {
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    cwd: root, encoding: "utf8", shell: process.platform === "win32",
  }));
  const paths = pack.files.map(({ path }) => path);
  assert.ok(paths.includes("dist/calendar.js"), "npm pack omitted calendar.js");
  assert.ok(paths.includes("dist/calendar.d.ts"), "npm pack omitted calendar.d.ts");
});

test("TypeScript resolves the calendar declarations for browser and server imports", () => {
  for (const options of [browser, { moduleResolution: ts.ModuleResolutionKind.NodeNext }]) {
    assert.match(resolveCalendar(options), /[/\\]calendar\.d\.ts$/);
  }
});

test("the standalone calendar changes day at 04:00 Toronto on a non-Toronto host", () => {
  // Resolve without Node's 'node' condition or TypeScript's 'types' condition.
  const entry = resolveCalendar({ ...browser, noDtsResolution: true });
  const output = execFileSync(process.execPath, [
    "--experimental-vm-modules", "test/fixtures/standalone-calendar.mjs", entry,
  ], { cwd: root, env: { ...process.env, TZ: "Asia/Tokyo" }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), {
    days: [
      ["2024-02-29", "2024-03-01"],
      ["2026-03-07", "2026-03-08"],
      ["2026-10-31", "2026-11-01"],
      ["2026-12-31", "2027-01-01"],
    ],
    fromDate: "2026-11-01",
    extraWeekPeriod: 13,
  });
});
