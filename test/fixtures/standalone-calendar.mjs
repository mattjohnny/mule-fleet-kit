// Exercise the resolved browser entry in a JS realm without Node globals.
// Keep file, parse and VM setup failures distinct from wrong calendar results.
import { readFileSync } from "node:fs";
import { SourceTextModule, createContext } from "node:vm";

const calendar = new SourceTextModule(readFileSync(process.argv[2], "utf8"), { context: createContext() });
if (calendar.dependencySpecifiers.length) {
  console.log(JSON.stringify({ unexpectedImports: calendar.dependencySpecifiers }));
} else {
  await calendar.link(() => { throw new Error("unexpected import"); });
  await calendar.evaluate();
  const { businessDayOf, businessDayBounds, periodOf, addWeek53, prefillFiscalYear } = calendar.namespace;
  const starts = ["2024-03-01T09:00Z", "2026-03-08T08:00Z", "2026-11-01T09:00Z", "2027-01-01T09:00Z"];
  // Refusing these valid calls is itself a wrong answer (as in calendar.test.js).
  let result;
  try {
    result = {
      days: starts.map(Date.parse).map(ms => [businessDayOf(ms - 1), businessDayOf(ms)]),
      fromDate: businessDayOf(businessDayBounds("2026-11-01").start),
      extraWeekPeriod: periodOf("2027-10-18", addWeek53(prefillFiscalYear("2026-10-13"))).period,
    };
  } catch (error) {
    result = { refusedValidInput: error.message };
  }
  console.log(JSON.stringify(result));
}
