import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

test("the public calendar exports only the five calendar functions, shared with the root", async () => {
  const kit = await import("@mule/fleet-kit");
  const calendar = await import("@mule/fleet-kit/calendar").catch((error) => {
    assert.fail(`The public calendar import failed: ${error.message}`);
  });
  const names = ["addWeek53", "businessDayBounds", "businessDayOf", "periodOf", "prefillFiscalYear"];
  assert.deepEqual(Object.keys(calendar), names);
  for (const name of names) {
    assert.equal(typeof calendar[name], "function", name);
    assert.equal(calendar[name], kit[name], name);
  }
});

test("TypeScript resolves the calendar declarations in browser and server projects", () => {
  for (const moduleResolution of [ts.ModuleResolutionKind.Bundler, ts.ModuleResolutionKind.NodeNext]) {
    const { resolvedModule } = ts.resolveModuleName(
      "@mule/fleet-kit/calendar", fileURLToPath(import.meta.url), { moduleResolution },
      ts.sys, undefined, undefined, ts.ModuleKind.ESNext,
    );
    assert.equal(resolvedModule?.extension, ".d.ts");
    assert.match(resolvedModule.resolvedFileName, /[/\\]calendar\.d\.ts$/);
  }
});

// Load the browser entry in an empty JS realm. No Node globals, imports or shims.
// Only this child needs Node's experimental flag for ESM in a VM.
test("the standalone calendar changes day at 04:00 Toronto on a non-Toronto host", () => {
  const output = execFileSync(process.execPath, [
    "--conditions=browser", "--experimental-vm-modules", "--input-type=module", "-e", `
      import { readFileSync } from "node:fs";
      import { SourceTextModule, createContext } from "node:vm";
      try {
        const url = new URL(import.meta.resolve("@mule/fleet-kit/calendar"));
        const module = new SourceTextModule(readFileSync(url, "utf8"), { context: createContext() });
        await module.link(name => { throw new Error("Unexpected dependency: " + name); });
        await module.evaluate();
        const { businessDayOf } = module.namespace;
        const starts = ["2024-03-01T09:00Z", "2026-03-08T08:00Z", "2026-11-01T09:00Z", "2027-01-01T09:00Z"];
        console.log(JSON.stringify(starts.map(Date.parse).map(ms => [businessDayOf(ms - 1), businessDayOf(ms)])));
      } catch (error) {
        console.log(JSON.stringify({ error: error.message }));
      }
    `,
  ], { cwd: new URL("..", import.meta.url), env: { ...process.env, TZ: "Asia/Tokyo" }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), [
    ["2024-02-29", "2024-03-01"],
    ["2026-03-07", "2026-03-08"],
    ["2026-10-31", "2026-11-01"],
    ["2026-12-31", "2027-01-01"],
  ]);
});
