import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = new URL("..", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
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

test("npm ships the calendar and keeps every module and declaration used by the root", (t) => {
  // npm 10 can run prepare even with --dry-run --ignore-scripts. Pack a
  // script-free copy so it cannot clean dist while other tests import it.
  const cwd = mkdtempSync(join(tmpdir(), "fleet-kit-pack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ ...manifest, scripts: {} }));
  cpSync(new URL("dist/", root), join(cwd, "dist"), { recursive: true });
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    cwd, encoding: "utf8", shell: process.platform === "win32",
  }));
  const paths = pack.files.map(({ path }) => path);
  for (const file of readdirSync(new URL("dist/", root))) {
    assert.ok(paths.includes(`dist/${file}`), `npm pack omitted ${file}`);
  }
});

test("TypeScript resolves the calendar declarations for browser and server imports", () => {
  for (const options of [browser, { moduleResolution: ts.ModuleResolutionKind.NodeNext }]) {
    assert.match(resolveCalendar(options), /[/\\]calendar\.d\.ts$/);
  }
});

test("the standalone calendar changes day at 04:00 Toronto on a non-Toronto host", () => {
  // Keep a single runtime entry. TypeScript can silently fall back to another
  // condition when a browser-specific target is missing.
  assert.deepEqual(manifest.exports["./calendar"], {
    types: "./dist/calendar.d.ts",
    import: "./dist/calendar.js",
  });
  const entry = resolveCalendar({ ...browser, noDtsResolution: true });
  // Bundlers also follow dynamic imports in branches the VM never takes.
  const { importedFiles } = ts.preProcessFile(readFileSync(entry, "utf8"), true, true);
  assert.deepEqual(importedFiles.map(file => file.fileName), [], "calendar must be standalone");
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
    fractional: ["1969-12-30", "1969-12-31"],
    lastDay: "9999-12-31",
    fromDate: "2026-11-01",
    extraWeekPeriod: 13,
  });
});
