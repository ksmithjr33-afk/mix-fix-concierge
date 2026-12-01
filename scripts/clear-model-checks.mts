// "Price needs a check" flags that exist only because an older booking said
// no pricing model, or left out standard_price, with no real money problem
// beside it (lib/pricing-model.ts isModelOnlyCheck). Lists them by client first name and event date and writes
// nothing, unless --apply is given: then each listed event is set to the
// service fee model (the fee carved out of the total less add ons, the same as
// the Business tab's Change link; one already on it keeps its money) and its
// flag cleared. Real money flags and
// every other event are never touched. Messages nobody.
//
//   node --no-warnings --env-file=.env.local scripts/clear-model-checks.mts           (list only)
//   node --no-warnings --env-file=.env.local scripts/clear-model-checks.mts --apply   (change them)

import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
    return nextResolve(specifier, context);
  },
});
process.env.TIMING_LOG = "0";

const { listModelOnlyChecks, clearModelOnlyChecks } = await import("../lib/model-check-cleanup-db.ts");
const list = await listModelOnlyChecks();
console.log(`${list.length} event${list.length === 1 ? "" : "s"} flagged only because the pricing model was unknown or standard_price was left out.`);
for (const c of list) {
  console.log([c.firstName, c.eventDay ?? "no date", c.model === "gratuity" ? "saved on gratuity" : "already service fee", c.total === null ? "no total" : `total $${c.total}`, c.sessionId].join(" | "));
}
if (process.argv.includes("--apply") && list.length) {
  const results = await clearModelOnlyChecks(list.map((c) => c.sessionId), { id: "cleanup", name: "Cleanup script" });
  for (const r of results) console.log(r.ok ? `set to service fee, flag cleared: ${r.sessionId}` : `NOT changed ${r.sessionId}: ${r.error}`);
}
