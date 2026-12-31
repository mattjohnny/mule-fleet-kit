import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = new URL("..", import.meta.url);
const rootPath = fileURLToPath(root);
const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const browser = { moduleResolution: ts.ModuleResolutionKind.Bundler, customConditions: ["browser"] };

function resolveLocation(options) {
  const { resolvedModule } = ts.resolveModuleName(
    "@mule/fleet-kit/location", fileURLToPath(import.meta.url), options,
    ts.sys, undefined, undefined, ts.ModuleKind.ESNext,
  );
  assert.ok(resolvedModule, "the public location subpath must resolve");
  return resolvedModule.resolvedFileName;
}

function diagnosticsFor(source, compilerOptions) {
  const file = join(rootPath, "test", "__location_consumer__.ts");
  const options = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    skipLibCheck: true,
    types: [],
    ...compilerOptions,
  };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = (name) => (resolve(name) === file ? source : readFile(name));
  host.fileExists = (name) => resolve(name) === file || fileExists(name);
  host.getSourceFile = (name, languageVersion, ...rest) =>
    resolve(name) === file
      ? ts.createSourceFile(name, source, languageVersion, true)
      : getSourceFile(name, languageVersion, ...rest);
  const program = ts.createProgram([file], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

test("the public location exports only the five location functions, shared with the root", async () => {
  const kit = await import("@mule/fleet-kit");
  const location = await import("@mule/fleet-kit/location").catch((error) => {
    if (error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    assert.fail("the package must export ./location");
  });
  const names = [
    "canonicalLocationKey",
    "filterGrantedLocations",
    "findLocationGrant",
    "hasLocationAccess",
    "locationsMatch",
  ];
  assert.deepEqual(Object.keys(location), names);
  for (const name of names) {
    assert.equal(typeof location[name], "function", name);
    assert.equal(location[name], kit[name], name);
  }
});

test("npm ships the location module and keeps every module and declaration used by the root", (t) => {
  // npm 10 can run prepare even with --dry-run --ignore-scripts. Pack a
  // script-free copy so it cannot clean dist while other tests import it.
  const cwd = mkdtempSync(join(tmpdir(), "fleet-kit-location-pack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ ...manifest, scripts: {} }));
  cpSync(new URL("dist/", root), join(cwd, "dist"), { recursive: true });
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    cwd, encoding: "utf8", shell: process.platform === "win32",
  }));
  const paths = pack.files.map(({ path }) => path);
  assert.ok(paths.includes("dist/location.js"), "npm pack omitted dist/location.js");
  assert.ok(paths.includes("dist/location.d.ts"), "npm pack omitted dist/location.d.ts");
  for (const file of readdirSync(new URL("dist/", root))) {
    assert.ok(paths.includes(`dist/${file}`), `npm pack omitted ${file}`);
  }
});

test("TypeScript resolves the location declarations for browser and server imports and checks consumer types", () => {
  assert.equal(manifest.sideEffects, false, "package.json must mark sideEffects: false for tree-shaking");
  for (const options of [browser, { moduleResolution: ts.ModuleResolutionKind.NodeNext }]) {
    const resolved = resolveLocation(options);
    assert.match(resolved, /[/\\]location\.d\.ts$/);
    const { importedFiles } = ts.preProcessFile(readFileSync(resolved, "utf8"), true, true);
    assert.deepEqual(importedFiles.map((file) => file.fileName), [], "location.d.ts must be standalone");
  }

  const validConsumer = `
    import {
      canonicalLocationKey,
      locationsMatch,
      findLocationGrant,
      hasLocationAccess,
      filterGrantedLocations,
      type LocationGrant,
      type LocationGrants,
    } from "@mule/fleet-kit/location";
    import {
      canonicalLocationKey as rootCanonical,
      type LocationGrant as RootLocationGrant,
      type LocationGrants as RootLocationGrants,
    } from "@mule/fleet-kit";

    const key: string = canonicalLocationKey("The Mule — Hamilton");
    const rootKey: string = rootCanonical("hamilton");
    const ok: boolean = locationsMatch(key, rootKey);
    const grant: LocationGrant = { key: "hamilton" };
    const grants: LocationGrants = [grant];
    const rootGrants: RootLocationGrants<RootLocationGrant> = "all";
    const found: { readonly key: string; readonly id: number } | "all" | null =
      findLocationGrant([{ key: "hamilton", id: 1 }], "hamilton");
    const allowed: boolean = hasLocationAccess(grants, "hamilton") && hasLocationAccess(rootGrants, "hamilton");
    const keptStrings: string[] = filterGrantedLocations(grants, ["hamilton", "milton"]);
    const keptCustom: { store: string }[] = filterGrantedLocations(
      grants,
      [{ store: "The Mule — Hamilton" }],
      (item) => item.store,
    );
    void ok; void found; void allowed; void keptStrings; void keptCustom;
  `;
  assert.deepEqual(
    diagnosticsFor(validConsumer, {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      customConditions: ["browser"],
    }),
    [],
  );
  assert.deepEqual(
    diagnosticsFor(validConsumer, {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    }),
    [],
  );

  // Non-vacuous check: non-LocationGrant items without getKey must fail typechecking.
  const invalidConsumer = `
    import { filterGrantedLocations } from "@mule/fleet-kit/location";
    filterGrantedLocations(["hamilton"], [{ store: "hamilton" }]);
  `;
  assert.ok(
    diagnosticsFor(invalidConsumer, {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    }).length > 0,
    "expected a type error when items do not extend LocationGrant and getKey is omitted",
  );
});

test("the standalone location module has zero imports and runs without Node globals", () => {
  // Keep a single runtime entry. TypeScript can silently fall back to another
  // condition when a browser-specific target is missing.
  assert.deepEqual(manifest.exports["./location"], {
    types: "./dist/location.d.ts",
    import: "./dist/location.js",
  });
  const entry = resolveLocation({ ...browser, noDtsResolution: true });
  // Bundlers also follow dynamic imports in branches the VM never takes.
  const { importedFiles } = ts.preProcessFile(readFileSync(entry, "utf8"), true, true);
  assert.deepEqual(importedFiles.map((file) => file.fileName), [], "location must be standalone");
  const output = execFileSync(process.execPath, [
    "--experimental-vm-modules", "test/fixtures/standalone-location.mjs", entry,
  ], { cwd: root, encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), {
    canonical: [
      "hamilton",
      "hamilton",
      "stcatharines",
      "stcath",
      "togowestdale",
      "",
      "",
    ],
    matches: [true, false, false, false],
    grants: [null, null, null, "all", "hamilton"],
    access: [true, false, false],
    filteredDirect: ["The Mule — Hamilton"],
    filteredWithGetKey: [{ store: "The Mule — Burlington" }],
    filteredAll: ["hamilton"],
  });
});
