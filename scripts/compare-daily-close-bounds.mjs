// One-off parity check for 0.7.0 (fleet-kit-to-standard ticket 08): the kit's
// businessDayBounds against Daily Close's pre-delegation standalone
// torontoBusinessDayUtcBounds (commit d8dad1d10a055800c99352fe379c65e0d2827b97,
// before Daily Close delegated to @mule/fleet-kit; see
// mule-fleet-docs/audits/history/cross-fleet/job71-business-day-limits-2026-12-20.md).
// Not part of `npm run verify`: it needs GitHub CLI access to Daily Close. Run
// from a clean checkout after `npm run build` (on Node 24):
//
//   legacy=$(mktemp -d)
//   gh api -H 'Accept: application/vnd.github.raw+json' \
//     'repos/mattjohnny/mule-daily-close/contents/src/business-date.ts?ref=d8dad1d10a055800c99352fe379c65e0d2827b97' \
//     > "$legacy/business-date.mts"
//   node --experimental-strip-types scripts/compare-daily-close-bounds.mjs "$legacy/business-date.mts"
//
// It compares every day from 1883-01-01 (before Toronto adopted standard time)
// to 2100-12-31, and every 97th day across the kit's whole 1000-01-01 to
// 9999-12-30 range, and prints each difference and a summary line.
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { businessDayBounds, businessDayOf } from "../dist/index.js";

const target = process.argv[2];
if (!target) {
  console.error("usage: compare-daily-close-bounds.mjs <daily-close src/business-date.ts>");
  process.exit(2);
}
const dailyClose = await import(pathToFileURL(path.resolve(target)).href);
const DAY_MS = 86_400_000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

function* days() {
  for (let ms = Date.parse("1883-01-01T00:00:00Z"); ms <= Date.parse("2100-12-31T00:00:00Z"); ms += DAY_MS) yield day(ms);
  for (let ms = Date.parse("1000-01-01T00:00:00Z"); ms <= Date.parse("9999-12-30T00:00:00Z"); ms += 97 * DAY_MS) yield day(ms);
  yield "1000-01-01";
  yield "9999-12-30";
}

let compared = 0;
let differences = 0;
let notInverse = 0;
const lengths = new Map();
for (const d of days()) {
  compared += 1;
  const kit = businessDayBounds(d);
  let theirs;
  try {
    const dc = dailyClose.torontoBusinessDayUtcBounds(d);
    theirs = { start: dc.startInclusiveUtc, end: dc.endExclusiveUtc };
  } catch (error) {
    theirs = { error: error.message };
  }
  const ours = { start: kit.start.toISOString(), end: kit.end.toISOString() };
  if (theirs.error || theirs.start !== ours.start || theirs.end !== ours.end) {
    differences += 1;
    console.log(`DIFF ${d} kit=${JSON.stringify(ours)} daily-close=${JSON.stringify(theirs)}`);
  }
  const hours = (kit.end - kit.start) / 3_600_000;
  lengths.set(hours, (lengths.get(hours) ?? 0) + 1);
  const previous = kit.start.getTime() - 1;
  const first = d === "1000-01-01";
  if (first) assert.throws(() => businessDayOf(previous), RangeError);
  if (businessDayOf(kit.start) !== d || businessDayOf(kit.end.getTime() - 1) !== d ||
      (!first && businessDayOf(previous) === d)) {
    notInverse += 1;
    console.log(`NOT-INVERSE ${d}`);
  }
}
console.log(`compared=${compared} differences=${differences} not_inverse=${notInverse} window_hours=${JSON.stringify(Object.fromEntries([...lengths].sort((a, b) => a[0] - b[0])))}`);
process.exitCode = differences === 0 && notInverse === 0 ? 0 : 1;
