// Classification consumes structured records and semantic test-runner events.
// A failing compiler or test harness is never evidence that a test caught a bug.
function processProblem(record, label) {
  if (!record || typeof record !== "object") return `${label} record is missing`;
  if (record.signal != null) return `${label} ended with signal ${record.signal}`;
  if (record.errorCode != null || record.error != null) return `${label} had a spawn or execution error`;
  if (!Number.isInteger(record.status)) return `${label} has no exit status`;
  return undefined;
}

function bodyAssertion(event) {
  const details = event.data?.details;
  const error = details?.error;
  const cause = error?.cause;
  return details?.type === "test"
    && error?.code === "ERR_TEST_FAILURE"
    && error.failureType === "testCodeFailure"
    && cause?.name === "AssertionError"
    && cause.code === "ERR_ASSERTION"
    && typeof cause.operator === "string";
}

/** A file wrapper's name is the path the runner was given: the file, or its tail. */
function namesFile(name, file) {
  const [n, f] = [name, file].map((value) => value.replaceAll("\\", "/"));
  return f === n || f.endsWith(`/${n}`);
}

function structuralParent(event) {
  const details = event.data?.details;
  const error = details?.error;
  return error?.code === "ERR_TEST_FAILURE" && error.failureType === "subtestsFailed"
    && ["test", "suite"].includes(details.type);
}

/**
 * Node's runner (internal/test_runner/runner.js, Node 22) decides whether a
 * failed test file failed "through its subtests" from the child's messages it
 * has parsed when the child exits, and parses any still buffered only later.
 * When the child's last messages are still buffered at exit, a file that failed
 * only through its own tests gets a file wrapper typed testCodeFailure instead
 * of subtestsFailed, and that wrapper is reported and counted as one more
 * failed test in the run summary, though in no file's summary. CI run
 * 48868593402 (mutant 25, warn routed to stdout) hit exactly this.
 *
 * Such a wrapper is structural, never a kill and never a harness failure, only
 * when it is exactly that shape: the file's own top-level wrapper (the file's
 * name, line 1, column 1, nesting 0), "test failed" with exit code 1 and no
 * signal, for a file whose own summary failed and whose own top-level events
 * already include a failure that is a body assertion or a structural parent.
 */
function racedFileWrappers(events, fileSummaries) {
  const wrappers = [];
  for (const event of events) {
    const data = event.data;
    const error = data.details?.error;
    if (event.type !== "test:fail" || data.nesting !== 0 || data.details?.type !== "test"
        || error?.code !== "ERR_TEST_FAILURE" || error.failureType !== "testCodeFailure"
        || error.message !== "test failed" || error.exitCode !== 1 || error.signal !== null
        || data.line !== 1 || data.column !== 1
        || typeof data.file !== "string" || typeof data.name !== "string" || data.name === ""
        || !namesFile(data.name, data.file)) continue;
    const own = fileSummaries.filter((summary) => summary.data.file === data.file);
    const failedThroughTests = events.some((other) => other !== event && other.type === "test:fail"
      && other.data.file === data.file && other.data.nesting === 0
      && (bodyAssertion(other) || structuralParent(other)));
    if (own.length !== 1 || own[0].data.success !== false || !(own[0].data.counts.failed > 0)
        || !failedThroughTests) continue;
    wrappers.push(event);
  }
  // One per file at most; a second is not Node's race.
  const files = new Set(wrappers.map((event) => event.data.file));
  return files.size === wrappers.length ? wrappers : null;
}

/**
 * Records: { status: number|null, signal?: string|null, errorCode?: string|null,
 *            error?: unknown }. Events are parsed mutation-events.mjs JSONL.
 * Unknown, incomplete, or mixed harness failures are invalid, never kills.
 */
export function classifyMutation(buildRecord, testRecord, events) {
  const invalid = (reason) => ({ outcome: "invalid", reason });
  const buildProblem = processProblem(buildRecord, "build");
  if (buildProblem) return invalid(buildProblem);
  if (buildRecord.status !== 0) return invalid("build did not succeed");
  const testProblem = processProblem(testRecord, "test process");
  if (testProblem) return invalid(testProblem);
  if (testRecord.status !== 0 && testRecord.status !== 1) {
    return invalid(`test process exited ${testRecord.status}, expected 0 or 1`);
  }
  if (!Array.isArray(events) || events.some((event) =>
    !event || !["test:fail", "test:summary"].includes(event.type)
      || !event.data || typeof event.data !== "object" || Array.isArray(event.data))) {
    return invalid("test event stream is missing or malformed");
  }
  const summaries = events.filter((event) => event.type === "test:summary");
  if (summaries.some((event) => event.data.file !== undefined && typeof event.data.file !== "string")) {
    return invalid("summary file identity is malformed");
  }
  const globalSummaries = summaries.filter((event) => !event.data.file);
  if (globalSummaries.length !== 1) return invalid("one completed run summary is required");
  const summary = globalSummaries[0].data;
  const countKeys = ["tests", "failed", "passed", "cancelled", "skipped", "todo"];
  if (summaries.some(({ data }) => !data.counts || countKeys.some((key) =>
    !Number.isInteger(data.counts[key]) || data.counts[key] < 0)
      || typeof data.success !== "boolean")) {
    return invalid("run summary is malformed");
  }
  const fileSummaries = summaries.filter((event) => typeof event.data.file === "string");
  if (fileSummaries.length < 1) return invalid("completed per-file summaries are required");
  // The runner counts an empty/filtered file wrapper as one passing test.
  // Its per-file summary exposes that no test body actually ran.
  const executed = fileSummaries.reduce((total, event) =>
    total + event.data.counts.passed + event.data.counts.failed, 0);
  if (summary.counts.tests < 1 || executed < 1) {
    return invalid("run summary does not prove any tests completed");
  }
  const raced = racedFileWrappers(events, fileSummaries);
  if (raced === null) return invalid("more than one file wrapper failure for one file");
  for (const key of countKeys) {
    const fileTotal = fileSummaries.reduce((total, event) => total + event.data.counts[key], 0);
    const wrappers = key === "tests" || key === "failed" ? raced.length : 0;
    if (fileTotal + wrappers !== summary.counts[key]) return invalid("file summaries disagree with run counts");
  }
  if (events.at(-1) !== globalSummaries[0]) return invalid("run summary is not the final event");
  if (summaries.some((event) => event.data.counts?.cancelled > 0)) {
    return invalid("test run includes cancellation");
  }
  const failures = events.filter((event) => event.type === "test:fail");
  for (const event of failures) {
    const error = event.data.details?.error;
    if (structuralParent(event) || raced.includes(event)) continue;
    if (!bodyAssertion(event)) {
      return invalid(`non-assertion or harness failure: ${error?.failureType ?? "unknown"}`);
    }
  }
  const failedTests = failures.filter((event) => event.data.details?.type === "test").length;
  if (failedTests !== summary.counts.failed) return invalid("failure events disagree with run counts");
  if (testRecord.status === 0) {
    if (!summary.success || failures.length !== 0 || summary.counts.failed !== 0) {
      return invalid("successful exit disagrees with test events");
    }
    return { outcome: "survived", reason: "build and test suite passed" };
  }
  if (summary.success || !(summary.counts.failed > 0)) {
    return invalid("failing exit disagrees with test events");
  }
  if (!failures.some(bodyAssertion)) return invalid("no test-body assertion failed");
  return { outcome: "killed", reason: "test-body assertion failed after a successful build" };
}
