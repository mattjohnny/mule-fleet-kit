// Exercise the resolved browser entry in a JS realm without Node globals.
// Keep file, parse and VM setup failures distinct from wrong location results.
import { readFileSync } from "node:fs";
import { SourceTextModule, createContext } from "node:vm";

const location = new SourceTextModule(readFileSync(process.argv[2], "utf8"), { context: createContext() });
await location.link(() => { throw new Error("unexpected import"); });
await location.evaluate();
const {
  canonicalLocationKey,
  locationsMatch,
  findLocationGrant,
  hasLocationAccess,
  filterGrantedLocations,
} = location.namespace;

let result;
try {
  result = {
    canonical: [
      canonicalLocationKey("The Mule — Hamilton"),
      canonicalLocationKey("Hamiltón"),
      canonicalLocationKey("St. Catharines"),
      canonicalLocationKey("stcath"),
      canonicalLocationKey("The Mule To Go — Westdale"),
      canonicalLocationKey("The Mule"),
      canonicalLocationKey(new String("hamilton")),
    ],
    matches: [
      locationsMatch("The Mule — Hamilton", "HAMILTON"),
      locationsMatch("hamilton", "milton"),
      locationsMatch("oakville", "oakville east"),
      locationsMatch("The Mule", "mule"),
    ],
    grants: [
      findLocationGrant("all", "The Mule"),
      findLocationGrant(["hamilton", "hamilton"], "hamilton"),
      findLocationGrant(["constructor", "toString"], "hamilton"),
      findLocationGrant("all", "hamilton"),
      findLocationGrant(["hamilton", "milton"], "The Mule — Hamilton"),
    ],
    access: [
      hasLocationAccess(["hamilton"], "HAMILTON"),
      hasLocationAccess(["all"], "hamilton"),
      hasLocationAccess("all", ""),
    ],
    filteredDirect: filterGrantedLocations(["hamilton"], ["milton", "The Mule — Hamilton", "constructor"]),
    filteredWithGetKey: filterGrantedLocations(
      ["burlington"],
      [{ store: "The Mule — Burlington" }, { store: "milton" }, { store: "The Mule" }],
      (row) => row.store,
    ),
    filteredAll: filterGrantedLocations("all", ["", "The Mule", "hamilton"]),
  };
} catch (error) {
  result = { threwUnexpectedly: error.message };
}
console.log(JSON.stringify(result));
