// Every new booking is on the service fee model, and nobody is asked: a saved
// gratuity event stays exactly as it was (its row, its price and gratuity, its
// staff pay at the old rates, its Business numbers) after new bookings come
// in through the webhook (including the same payload firing again for it),
// events are added by hand with an old booked on date, other flags are
// confirmed or edited, and the one time cleanup runs. Also the cleanup itself:
// only flags that exist because the model was unknown or standard_price was
// left out are cleared; real money flags are left alone.
// Run: node --no-warnings scripts/test-model-default.mts

import { registerHooks } from "node:module";
import { addDays, check, done, event, src, texts } from "./team-harness.mts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/headers" || specifier === "next/navigation") return nextResolve(new URL("./stub-next.mts", import.meta.url).href, context);
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    return nextResolve(specifier, context);
  },
});

const { db } = await import("./fake-supabase.mts");
const route = await import("../app/api/create-session/route.ts");
const bwdb = await import("../lib/booking-webhook-db.ts");
const manualDb = await import("../lib/manual-event-db.ts");
const pcdb = await import("../lib/price-check-db.ts");
const cleanup = await import("../lib/model-check-cleanup-db.ts");
const bizDb = await import("../lib/team/business-db.ts");
const bset = await import("../lib/team/business-settings.ts");
const pay = await import("../lib/team/pay.ts");
const pm = await import("../lib/pricing-model.ts");
const card = await import("../lib/booking-summary.ts");
const time = await import("../lib/team/time.ts");

const today = time.chicagoToday();
const far = addDays(today, 45);
const admin = { id: "a1", name: "Kenneth Smith", phone: "+12145550100", role: "admin" as const, active: true, alerts: true };
const b1 = { id: "b1", name: "Jordan Lee", phone: "+12145550111", role: "bartender" as const, active: true };

// The payload that made the saved gratuity event, the older shape: no pricing_model, no standard_price, no addons_total.
const OLD_PAYLOAD = { contact_id: "c-1", name: "Maya Brooks", email: "maya@example.com", event_date: far, package_type: "Full Bar", guest_count: "18", hours_booked: "4", bartender_count: "1", total_price: "$984", gratuity: "$164", package_price: "$820" };

function reset() {
  for (const k of Object.keys(db)) delete db[k];
  db.sessions = [
    // A gratuity event saved before the switch: submitted, a bartender accepted, gratuity on file.
    event("grat", far, "1 Elm St, Dallas, TX", { guest_count: 18, bartenders: 1, pricing_model: "gratuity" }, {
      team_market: "dallas",
      guest_count: "18",
      pricing_model: "gratuity",
      booked_on: "2026-10-02",
      created_at: new Date().toISOString(),
      booking_payload_hash: bwdb.payloadHash(OLD_PAYLOAD),
      booked_price: { total: 984, package_price: 820, gratuity: 164, bartenders: 1, deposit_paid: 150, tip_jar: true, source: "create-session" },
    }),
  ];
  db.staff = [admin, b1].map((s) => ({ ...s, markets: ["dallas"] }));
  db.event_assignments = [{ id: "x1", session_id: "grat", staff_id: "b1", status: "accepted" }];
  for (const t of ["staff_pay_rates", "staff_profiles", "assignment_mileage", "time_punches", "time_approvals", "time_edits", "time_reopens", "team_hidden_events", "event_finance", "event_other_costs", "event_payments", "event_updates", "supply_catalog", "staff_sessions"]) db[t] = [];
  db.team_settings = [{ key: bset.SUPPLIES_KEY, value: { full: 300 } }];
  texts.length = 0;
}

const grat = () => db.sessions.find((s) => s.id === "grat") as Record<string, unknown>;
const business = async () => JSON.stringify((await bizDb.eventBusinessFor(admin as never, grat() as never))?.business);
const post = async (body: Record<string, unknown>) => {
  const res = await route.POST(new Request("http://plan.test/api/create-session", { method: "POST", headers: { host: "plan.test", "content-type": "application/json" }, body: JSON.stringify(body) }) as never);
  return (await res.json()) as Record<string, unknown>;
};

// ===== 1. A saved gratuity event is unchanged =====
reset();
const bizBefore = await business();
// Taken after the first Business read, which caches the address's map location (geo_*) on the row.
const rowBefore = JSON.stringify(grat());
const rateBefore = pay.lineRate(null, "Full Bar", undefined, { model: "gratuity", role: "bartender" } as never);
const tipsBefore = pay.tipsShare(164, 1, true, "gratuity");
check("Before: the saved event is on the gratuity model, with its gratuity on the Business numbers", pm.sessionPricingModel(grat()) === "gratuity" && bizBefore.includes('"gratuityCents":16400'), bizBefore.slice(0, 300));

// The same payload fires again for it: the duplicate guard returns that session and touches nothing.
const again = await post(OLD_PAYLOAD);
check("The webhook firing again for an existing session returns it and keeps its saved model", again.id === "grat" && again.duplicate === true && grat().pricing_model === "gratuity");

// New bookings of every shape, all service fee.
const fresh = [
  await post({ ...OLD_PAYLOAD, contact_id: "c-2", email: "new1@example.com" }),
  await post({ ...OLD_PAYLOAD, contact_id: "c-3", email: "new2@example.com", pricing_model: "Gratuity model" }),
  await post({ name: "Plain", email: "plain@example.com", package_type: "Full Bar", total: "$1,200" }),
];
const freshRows = fresh.map((r) => db.sessions.find((s) => s.id === r.id) as Record<string, unknown>);
check("New bookings, whatever they send for the model, are all on the service fee model and not flagged", freshRows.length === 3 && freshRows.every((r) => r && r.pricing_model === "service_fee" && r.price_check === null), JSON.stringify(freshRows.map((r) => [r?.pricing_model, (r?.price_check as { reason?: string } | null)?.reason])));
check("No admin text for any of them", texts.length === 0, JSON.stringify(texts));

// An event added by hand, booked on before November 24, 2026: service fee too.
const hand = await manualDb.addManualEvent(admin as never, {
  first_name: "Lee", last_name: "Park", email: "lee@example.com", phone: "(214) 555-0188", event_type: "Birthday", event_date: addDays(today, 50),
  bar_service_start: "18:00", bar_service_end: "22:00", arrival_time: "16:30", event_address: "2 Oak St, Dallas, TX 75201", guest_count: "40", package: "Full Bar", bartenders: "1",
  booked_on: "2026-10-15", pricing_model: "gratuity", tip_jar: "no", total: "1200", drinks: [], mode: "confirmed",
});
const handRow = hand.ok ? (db.sessions.find((s) => s.id === hand.id) as Record<string, unknown>) : undefined;
check("Add event with Booked on October 15, 2026 (and a gratuity model sent): saved on the service fee model, the date and the tip jar No kept", handRow?.pricing_model === "service_fee" && handRow?.booked_on === "2026-10-15" && handRow?.tip_jar === false, JSON.stringify(hand));

// Another event's real money flag is confirmed and edited.
const flagged = await post({ contact_id: "c-9", name: "Rosa", email: "rosa@example.com", event_date: far, package_key: "full", guest_count: "100", service_hours: "4", number_of_bartenders: "2", standard_price: "1990", addons_total: "0", build_a_bar_price: "2037" });
check("A real money problem on another booking is still flagged", !!(db.sessions.find((s) => s.id === flagged.id) as Record<string, unknown>).price_check);
await pcdb.editCheckedPrice(String(flagged.id), { total: "2037" }, { id: "a1", name: "Kenneth" });
await pcdb.confirmPriceCheck(String(flagged.id), { id: "a1", name: "Kenneth" });

// The cleanup runs.
await cleanup.clearModelOnlyChecks((await cleanup.listModelOnlyChecks()).map((c) => c.sessionId), { id: "cleanup", name: "Cleanup" });

check("After all of it: the saved gratuity event's row is exactly as it was", JSON.stringify(grat()) === rowBefore);
check("...its price and gratuity unchanged ($984 with $164 gratuity, no service fee)", (grat().booked_price as Record<string, unknown>).total === 984 && (grat().booked_price as Record<string, unknown>).gratuity === 164 && !("service_fee" in (grat().booked_price as Record<string, unknown>)));
check("...its Business numbers unchanged", (await business()) === bizBefore);
check("...bartender pay at the old package rate and the gratuity split unchanged", JSON.stringify(pay.lineRate(null, "Full Bar", undefined, { model: "gratuity", role: "bartender" } as never)) === JSON.stringify(rateBefore) && rateBefore.source === "package" && !rateBefore.serviceFee && JSON.stringify(pay.tipsShare(164, 1, true, "gratuity")) === JSON.stringify(tipsBefore) && tipsBefore.state === "on_file");
check("...and the Booking summary still reads Gratuity model", card.bookingSummary(grat() as never)?.pricing === "Gratuity model");

// ===== 2. The cleanup clears only flags that exist because the model was unknown =====
reset();
db.sessions.push(
  event("m1", addDays(today, 10), "1 Elm St, Dallas, TX", { client_name: "Avery Stone" }, { name: "Avery Stone", pricing_model: "gratuity", booked_price: { total: 1200, gratuity: 100 }, price_check: { reason: pm.NO_MODEL_CHECK, at: "t" }, price_check_at: "2026-11-20T00:00:00Z" }),
  event("m2", addDays(today, 5), "1 Elm St, Dallas, TX", { client_name: "Blake Ruiz" }, { name: "Blake Ruiz", pricing_model: "service_fee", booked_price: { pricing_model: "service_fee", total: 1440, package_price: 1200, service_fee: 240 }, price_check: { reason: pm.NO_STANDARD_PRICE_CHECK, at: "t" }, price_check_at: "2026-11-21T00:00:00Z" }),
  event("real", addDays(today, 7), "1 Elm St, Dallas, TX", {}, { pricing_model: "service_fee", booked_price: { total: 2037 }, price_check: { reason: "The engine prices this at $1,986.00, the booking says $1,990.00.", at: "t" }, price_check_at: "2026-11-22T00:00:00Z" }),
  event("both", addDays(today, 8), "1 Elm St, Dallas, TX", {}, { pricing_model: "service_fee", booked_price: { total: 900 }, price_check: { reason: `${pm.NO_STANDARD_PRICE_CHECK} Unknown package key "x".`, at: "t" }, price_check_at: "2026-11-22T00:00:00Z" }),
);
const listed = await cleanup.listModelOnlyChecks();
check("Listed by client first name and event date, soonest first, and nothing written", listed.map((c) => `${c.firstName} ${c.eventDay}`).join() === `Blake ${addDays(today, 5)},Avery ${addDays(today, 10)}` && (db.sessions.find((s) => s.id === "m1") as Record<string, unknown>).pricing_model === "gratuity", JSON.stringify(listed));
const realBefore = JSON.stringify(db.sessions.find((s) => s.id === "real"));
const bothBefore = JSON.stringify(db.sessions.find((s) => s.id === "both"));
const results = await cleanup.clearModelOnlyChecks(listed.map((c) => c.sessionId), { id: "cleanup", name: "Cleanup" });
const m1 = db.sessions.find((s) => s.id === "m1") as Record<string, unknown> & { booked_price: Record<string, unknown> };
const m2 = db.sessions.find((s) => s.id === "m2") as Record<string, unknown> & { booked_price: Record<string, unknown> };
check("Unknown model: set to the service fee model, the fee carved out of the total ($1,200 → $1,000 + $200), flag cleared", results.every((r) => r.ok) && m1.pricing_model === "service_fee" && m1.booked_price.service_fee === 200 && m1.booked_price.package_price === 1000 && m1.booked_price.gratuity === null && m1.price_check === null && (m1.event_data as Record<string, unknown>).pricing_model === "service_fee", JSON.stringify(m1.booked_price));
check("No standard price, already service fee: flag cleared, money kept", m2.pricing_model === "service_fee" && m2.price_check === null && m2.booked_price.service_fee === 240);
check("A real money flag, and one with a real reason beside it, are left exactly as they were", JSON.stringify(db.sessions.find((s) => s.id === "real")) === realBefore && JSON.stringify(db.sessions.find((s) => s.id === "both")) === bothBefore);
check("An id no longer flagged for the model alone is refused, nothing changed", !(await cleanup.clearModelOnlyChecks(["real"], { id: "c", name: "C" }))[0].ok && JSON.stringify(db.sessions.find((s) => s.id === "real")) === realBefore);
check("The script lists by default and writes only with --apply", src("scripts/clear-model-checks.mts").includes('process.argv.includes("--apply")'));

// ===== 3. Nobody is asked =====
const screens = ["app/team/admin/events/new/add-event-form.tsx", "app/team/admin/e/[id]/booking-model.tsx", "app/team/admin/e/[id]/price-check-card.tsx", "app/team/admin/events/save-alerts.tsx"].map(src).join("\n");
check("No screen asks for a pricing model: no picker, no Switch, no \"confirm the model\"", !/label="Pricing model"|<option value="gratuity"|Switch to|confirm the model|Confirm the model|Pick a pricing model/.test(screens));
check("The webhook never writes the unknown model flag any more", !src("lib/booking-webhook.ts").includes("NO_MODEL_CHECK") && !src("lib/booking-webhook-db.ts").includes("modelCheck") && !src("lib/service-fee.ts").includes("No standard price on the booking"));

done("model default");
