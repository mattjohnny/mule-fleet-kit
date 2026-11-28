// Type-level checks on the published declarations (dist/index.d.ts), compiled
// the way a TypeScript consumer compiles them. A digest from auditHash must be
// assignable inside detail without a cast (review of 4ce5978: TS2322).

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import ts from "typescript";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function diagnosticsFor(source, extra = {}) {
  const file = path.join(root, "test", "__consumer__.ts");
  const options = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    skipLibCheck: true,
    types: [],
    ...extra,
  };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (name) => (path.resolve(name) === file ? source : readFile(name));
  host.fileExists = (name) => path.resolve(name) === file || fileExists(name);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, ...rest) =>
    path.resolve(name) === file ? ts.createSourceFile(name, source, languageVersion, true) : getSourceFile(name, languageVersion, ...rest);
  const program = ts.createProgram([file], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

describe("the published types", () => {
  it("lets a digest sit in detail without a cast", () => {
    const errors = diagnosticsFor(`
      import { auditHash, auditValue, createAuditEvent, type AuditDigest, type AuditEventInput } from "../dist/index.js";
      const digest: AuditDigest = auditHash({ source: "toast", rows: [{ item: "tacos" }] });
      const detail: AuditEventInput["detail"] = { payload: digest, overrideRowId: 41 };
      createAuditEvent({
        at: new Date(0),
        actor: { kind: "person", id: "p" },
        action: "x.set",
        subject: { kind: "report", id: "1" },
        before: auditValue(1),
        after: auditValue({ cents: 2, count: null }),
        correlationId: "c",
        detail,
      });
    `);
    assert.deepEqual(errors, []);
  });

  it("accepts explicit undefined optional fields under exactOptionalPropertyTypes", () => {
    const errors = diagnosticsFor(`
      import { auditValue, createAuditEvent } from "../dist/index.js";
      createAuditEvent({
        at: new Date(0),
        actor: { kind: "person", id: "p" },
        action: "x.set",
        subject: { kind: "report", id: "1", location: undefined },
        before: auditValue(1),
        after: auditValue(2),
        correlationId: "c",
        reason: undefined,
        detail: undefined,
      });
    `, { exactOptionalPropertyTypes: true });
    assert.deepEqual(errors, []);
  });

  it("still rejects a non-figure in a value, so the check above is not vacuous", () => {
    const errors = diagnosticsFor(`
      import { auditValue } from "../dist/index.js";
      auditValue({ cents: true });
    `);
    assert.ok(errors.length > 0, "expected a type error");
  });
});
