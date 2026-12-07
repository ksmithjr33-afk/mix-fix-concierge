// The tip jar answer everywhere, and the simpler manager view: the tip jar in
// five places with all three states, editing it never moves a price on either
// model, the Client tab (renamed from Client list) holds the moved cards in
// order, Who we are working with keeps every event's settings, the one who is
// who line, Changed tags that clear on Notify the team, See all changes with
// each change once, old links, and the staff privacy scan. Runs the real save
// path against the in-memory database with fetch stubbed.
// Run: node --no-warnings scripts/test-tip-jar.mts

import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/lib/supabase") return nextResolve(new URL("./fake-supabase.mts", import.meta.url).href, context);
    if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
    return nextResolve(specifier, context);
  },
});

process.env.GHL_API_TOKEN = "test";
process.env.GHL_LOCATION_ID = "test";
process.env.GHL_UPDATE_WEBHOOK_URL = "https://hooks.test/update";
process.env.GHL_STAFF_SMS_WEBHOOK = "https://hooks.test/staff-sms";
process.env.TEAM_BASE_URL = "https://plan.test";

const calls: { url: string; body: Record<string, unknown> }[] = [];
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  let body: Record<string, unknown> = {};
  try {
    body = init?.body ? JSON.parse(String(init.body)) : {};
  } catch {
    body = {};
  }
  calls.push({ url, body });
  const json = url.includes("/contacts") && !url.includes("/notes") ? { contacts: [{ id: "contact-1" }], contact: { id: "contact-1" } } : { ok: true };
  return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

const quiet = console.log;
console.log = () => {};
console.warn = () => {};
console.error = () => {};

const { db } = await import("./fake-supabase.mts");
const editDb = await import("../lib/team/admin-edit-db.ts");
const heldDb = await import("../lib/team/held-changes-db.ts");
const cards = await import("../lib/team/edit-cards.ts");
const diff = await import("../lib/event-diff.ts");
const view = await import("../lib/team/event-view.ts");
const time = await import("../lib/team/time.ts");

let failed = 0;
let total = 0;
function check(label: string, ok: boolean, detail = "") {
  total++;
  if (!ok) failed++;
  quiet(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? `\n      ${detail}` : ""}`);
}
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const [ty, tm, td] = time.chicagoToday().split("-").map(Number);
const later = new Date(Date.UTC(ty, tm - 1, td + 20));
const DATE = `${MONTHS[later.getUTCMonth()]} ${later.getUTCDate()}, ${later.getUTCFullYear()}`;

const admin = { id: "admin-1", name: "Kenneth Smith", phone: "+12145550100", role: "admin" as const, active: true };
const manager = { id: "admin-2", name: "Isabel Jones", phone: "+12145550102", role: "manager" as const, active: true };
const bartender = { id: "bart-1", name: "Jordan Lee", phone: "+12145550101", role: "bartender" as const, active: true };

const GRATUITY_PRICE = { total: 1900, package_price: 1700, gratuity: 200, bartenders: 2, promo_code: null, custom_price: null, discount_amount: null, tip_jar: true, deposit_paid: 150, source: "create-session" };

function baseEvent(extra: Record<string, unknown> = {}) {
  return {
    client_name: "Alex Butler",
    email: "alex@example.com",
    client_phone: "+12145550199",
    event_type: "Birthday Party",
    event_name: "Alex's 40th",
    event_date: DATE,
    venue_type: "venue",
    bar_service_start: "6:00pm",
    bar_service_end: "10:00pm",
    hours_booked: 4,
    guest_count: 100,
    package: "Full Bar",
    bartenders: 2,
    event_address: "123 Elm St, Dallas, TX 75201",
    day_of_contact_name: "Sam",
    day_of_contact_phone: "469-555-0123",
    special_requests: "Please bring a tip jar sign",
    team_notes: "Gate code at the side door",
    allergies: [],
    signature_drinks: [{ name: "Mule", base_spirit: "vodka", ingredients: ["2 oz vodka", "0.5 oz lime juice", "Top with ginger beer"], garnish: "lime wheel" }],
    ...extra,
  };
}

function reset(top: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  for (const k of Object.keys(db)) delete db[k];
  db.sessions = [
    {
      id: "s1",
      name: "Alex Butler",
      email: "alex@example.com",
      phone: "+12145550199",
      event_type: "Birthday Party",
      event_date: DATE,
      package_type: String(extra.package ?? "Full Bar"),
      guest_count: "100",
      hours_booked: "4",
      status: "submitted",
      event_data: baseEvent(extra),
      version: 1,
      submitted_at: "2026-10-01T00:00:00Z",
      updated_at: "2026-10-01T00:00:00Z",
      booked_price: GRATUITY_PRICE,
      pricing_model: "gratuity",
      ...top,
    },
  ];
  db.event_updates = [];
  db.staff = [admin, manager, bartender];
  db.event_assignments = [{ id: "as-1", session_id: "s1", staff_id: bartender.id, status: "accepted" }];
  calls.length = 0;
}
type Row = Record<string, unknown> & { changes: { field: string; old: unknown; new: unknown }[] };
const session = () => db.sessions[0] as Record<string, unknown> & { event_data: Record<string, unknown>; version: number; booked_price: Record<string, unknown> | null };
const lastRow = () => db.event_updates.at(-1) as Row;
const origin = "https://plan.test";
const one = (field: string, value: string, o: { price?: Record<string, unknown>; who?: typeof admin | typeof manager } = {}) =>
  editDb.saveAdminEdit({ sessionId: "s1", admin: o.who ?? admin, changes: { [field]: value }, price: o.price ?? { mode: "keep" }, expectedVersion: session().version, origin });
const preview = (field: string, value: string) => editDb.previewAdminEdit("s1", { [field]: value });
const staffTexts = () => calls.filter((c) => c.url === "https://hooks.test/staff-sms" && c.body.phone === bartender.phone);
const built = () => cards.editCards(view.buildStaffEventView(session() as never, {}), session().event_data, session() as never);

const tj = await import("../lib/tip-jar.ts");
const shifts = await import("../lib/team/shifts.ts");
const offers = await import("../lib/team/offers.ts");
const tabs = await import("../lib/team/manager-tabs.ts");
const ww = await import("../lib/team/working-with.ts");
const hist = await import("../lib/team/change-history.ts");
const heldPure = await import("../lib/team/held-changes.ts");
const SF_PRICE = { total: 1500, package_price: 1250, service_fee: 250, bartenders: 2, tip_jar: true, source: "create-session" };
const STATES = [
  ["Allowed", { tip_jar: true }],
  ["Not allowed", { tip_jar: false }],
  ["Not answered", { tip_jar: null, booked_price: { total: 1900, gratuity: 200 } }],
] as const;

// ===== Where the answer comes from =====
{
  check("A Details edit wins over the booking", tj.tipJarAnswer({ event_data: { tip_jar: false }, tip_jar: true, booked_price: { tip_jar: true } }) === false);
  check("Then the booking's column", tj.tipJarAnswer({ event_data: {}, tip_jar: true, booked_price: { tip_jar: false } }) === true);
  check("Then the booked price", tj.tipJarAnswer({ event_data: {}, tip_jar: null, booked_price: { tip_jar: false } }) === false);
  check("Nothing anywhere: not answered", tj.tipJarAnswer({ event_data: {}, tip_jar: null, booked_price: { total: 1900 } }) === null);
  check("The three values", tj.tipJarLine(true) === "Tip jar: Allowed" && tj.tipJarLine(false) === "Tip jar: Not allowed" && tj.tipJarLine(null) === "Tip jar: Not answered");
  check("Staff see Ask the team instead of Not answered", tj.staffTipJarLine(null) === "Tip jar: Ask the team" && tj.staffTipJarLine(true) === "Tip jar: Allowed" && tj.staffTipJarLine(false) === "Tip jar: Not allowed");
}

// ===== Five places, three states =====
for (const model of ["gratuity", "service_fee"] as const) {
  for (const [label, top] of STATES) {
    reset({ pricing_model: model, booked_price: model === "service_fee" ? SF_PRICE : GRATUITY_PRICE, ...top });
    const staffVal = label === "Not answered" ? "Ask the team" : label;
    // 1. Manager view: its own row on the Event card, right under Bartenders, highlighted when not answered.
    const ev = built().find((c) => c.id === "event")!;
    const i = ev.rows.findIndex((r) => r.field === "tip_jar");
    const row = ev.rows[i];
    check(`${model} ${label}: manager row under Bartenders`, i > 0 && ev.rows[i - 1].field === "bartenders" && row.display === label && row.label === "Tip jar", JSON.stringify(row));
    check(`${model} ${label}: highlighted only when not answered`, !!row.highlight === (label === "Not answered"));
    // 2. Staff view: near the top.
    const sv = view.buildStaffEventView(session() as never, {});
    check(`${model} ${label}: staff top line`, sv.tipJarTop === `Tip jar: ${staffVal}`, sv.tipJarTop);
    // 3 and 4. The client page and the planner page read the same line.
    check(`${model} ${label}: client and planner line, nothing until answered`, tj.clientTipJarLine(tj.tipJarAnswer(session() as never)) === (label === "Not answered" ? "" : `Tip jar: ${label}`));
    // 5. Shift text, offer text and open shift details.
    const sum = shifts.shiftSummary(session() as never, { id: "p1", kind: "open", market: "dallas" }, 1);
    const post = shifts.postText(sum, "https://plan.test/team/shifts/p1");
    const offer = offers.offerText({ shortDate: sum.shortDate, city: sum.city, arrive: sum.arrival, service: "6 to 10", tipJar: sum.tipJar, link: "https://plan.test/team/offer/r1" });
    check(`${model} ${label}: one short line in the shift and offer texts`, sum.tipJar === `Tip jar: ${staffVal}` && post.includes(` Tip jar: ${staffVal}. `) && offer.includes(` Tip jar: ${staffVal}. `), post);
    check(`${model} ${label}: no suggested amount and no price in a shift text`, !/\$|\d+%|1500|1900|gratuity|fee/i.test(post + offer), post + offer);
  }
}
{
  const staffPage = src("app/team/e/[id]/event-tabs.tsx");
  const details = src("app/team/e/[id]/event-details.tsx");
  check("Staff: the line sits in the top block with the date and arrive by", staffPage.indexOf("view.tipJarTop") > staffPage.indexOf("arrive ${view.arrival}") && staffPage.indexOf("view.tipJarTop") < staffPage.indexOf("<nav"));
  check("Staff Details: the tip jar row is right under Arrive by", details.indexOf('label="Tip jar"') > details.indexOf('label="Arrive by"') && details.indexOf('label="Tip jar"') < details.indexOf('label="Bar service"'));
  check("Client page: Your day carries the tip jar", src("app/s/page.tsx").includes("tipJar={clientTipJarLine(tipJarAnswer(data))}") && src("app/s/update-mode.tsx").includes("tipJar={tipJar}") && src("app/_event-home/sections.tsx").includes("{tipJar && <TipJarRow line={tipJar} />}"));
  check("Planner page: the same place as the client page", src("app/partners/e/[key]/page.tsx").includes("<YourDay lines={dayLines(ed)} tipJar={v.tipJar} />") && src("lib/partners/event-page.ts").includes("tipJar: clientTipJarLine(tipJarAnswer(s))"));
  check("Open shift details show it", src("app/team/shifts/shift-card.tsx").includes('<Row label="Tip jar"'));
  check("Tips: optional and all to the bar team, and the rule shows only when allowed", tj.TIP_JAR_RULE === "Tips are optional and go entirely to the bar team." && src("app/_event-home/sections.tsx").includes('value === "Allowed" && <p'));
}

// ===== Not answered goes on the alerts list =====
{
  const today = "2026-12-07";
  check("Upcoming, finished, nobody answered: on the alerts list", tj.tipJarAlert({ event_data: {}, status: "submitted" }, "2026-12-20", today));
  check("Answered: no alert", !tj.tipJarAlert({ event_data: {}, tip_jar: false, status: "submitted" }, "2026-12-20", today));
  check("Past, unfinished or calendar only: no alert", !tj.tipJarAlert({ event_data: {}, status: "submitted" }, "2026-12-01", today) && !tj.tipJarAlert({ event_data: {}, status: "in_progress" }, "2026-12-20", today) && !tj.tipJarAlert({ event_data: {}, status: "submitted", calendar_only: true }, "2026-12-20", today));
  const list = src("app/team/admin/events/page.tsx");
  check("The events list badge and tag", list.includes("tipJarAlert(s, item.day ?? null, today) ? TIP_JAR_ALERT") && list.includes("{ noTipJar: true }") && src("app/team/events/event-list.tsx").includes("Tip jar not answered") && src("app/team/calendar-view.tsx").includes("Tip jar not answered"));
}

// ===== Editing it never moves a price =====
for (const model of ["gratuity", "service_fee"] as const) {
  const price = model === "service_fee" ? SF_PRICE : GRATUITY_PRICE;
  reset({ pricing_model: model, booked_price: price, tip_jar: true });
  const p = await preview("tip_jar", "no");
  check(`${model}: the preview is not priced`, p.ok && !p.preview.priced, JSON.stringify(p));
  const r = built().flatMap((c) => c.rows).find((x) => x.field === "tip_jar")!;
  check(`${model}: the confirm step says so`, r.confirmNote === (model === "service_fee" ? "Changing the tip jar does not change the price." : "Changing the tip jar does not change the price or the gratuity."));
  const before = JSON.stringify(session().booked_price);
  const saved = await one("tip_jar", "no", { who: manager });
  check(`${model}: saved`, saved.ok && session().event_data.tip_jar === false && session().tip_jar === false, JSON.stringify(saved));
  check(`${model}: booked price and gratuity untouched`, JSON.stringify(session().booked_price) === before && !session().price_pending, JSON.stringify(session().booked_price));
  check(`${model}: still on its own model`, session().pricing_model === model);
  check(`${model}: the change reads from Allowed to Not allowed`, lastRow().changes.some((c) => c.field === "tip_jar" && c.old === true && c.new === false) && diff.recapLines(lastRow().changes, { team: true }).includes("Tip jar: from Allowed to Not allowed"), JSON.stringify(lastRow().changes));
  check(`${model}: held for the team, not texted yet`, lastRow().staff_notice === "held" && staffTexts().length === 0 && view.staffChange("tip_jar"));
  const sum = await heldDb.heldSummary(admin, "s1");
  check(`${model}: the changes not sent bar counts it`, !!sum && sum.count === 1 && sum.fields.includes("tip_jar") && !sum.timePlace, JSON.stringify(sum));
  check(`${model}: picking the same answer again changes nothing`, (await one("tip_jar", "no")).ok === false || lastRow().changes.every((c) => c.field !== "tip_jar" || c.old !== c.new));
  check(`${model}: a made up answer is refused`, !(await preview("tip_jar", "maybe")).ok);
}
{
  const ui = src("app/team/admin/e/[id]/editable-details.tsx");
  check("Allowed and Not allowed buttons, and the confirm note", ui.includes('case "tipjar":') && ui.includes('"Allowed" : "Not allowed"') && ui.includes("r.confirmNote"));
  check("The concierge's update tool never offers it", !(diff.UPDATABLE_FIELDS as readonly string[]).includes("tip_jar") && (diff.ADMIN_ONLY_FIELDS as readonly string[]).includes("tip_jar"));
  check("Pricing never reads the Details answer: only the booked price", !src("lib/pricing.ts").includes("tipJarAnswer") && !src("lib/event-updates.ts").includes("tip_jar: tipJarAnswer"));
}

// ===== Changed tags, and Notify the team clears them =====
reset({ tip_jar: true });
{
  await one("guest_count", "120");
  await one("tip_jar", "no");
  await one("parking_info", "Park in the back lot");
  const sum = await heldDb.heldSummary(admin, "s1");
  const withTags = () => cards.editCards(view.buildStaffEventView(session() as never, {}), session().event_data, session() as never, { changed: sum?.fields ?? [] }).flatMap((c) => c.rows);
  const tagged = withTags().filter((r) => r.changed).map((r) => r.field).sort();
  check("Each changed field gets the tag, and only those", JSON.stringify(tagged) === JSON.stringify(["guest_count", "parking_info", "tip_jar"]), JSON.stringify(tagged));
  check("Hours tag the end time, a by hand Arrive by tags Arrive by", cards.changedRows(["hours_booked"]).has("bar_service_end") && cards.changedRows(["arrive_by"]).has("arrival_time"));
  check("Changed drinks tag the Drinks card", cards.drinksChanged(["signature_drinks[0]"]) && !cards.drinksChanged(["guest_count"]));
  await heldDb.notifyTeam(admin, "s1", origin);
  const after = await heldDb.heldSummary(admin, "s1");
  const cleared = cards.editCards(view.buildStaffEventView(session() as never, {}), session().event_data, session() as never, { changed: after?.fields ?? [] }).flatMap((c) => c.rows);
  check("After Notify the team no tag is left", after === null && cleared.every((r) => !r.changed));
  const page = src("app/team/admin/e/[id]/page.tsx");
  check("The yellow What changed block is gone from the manager Details", !page.includes("<WhatChanged") && page.includes("<Details v={v} locationExtra={venuePhotos} manager />") && src("app/team/e/[id]/event-details.tsx").includes("{!manager && <WhatChanged v={v} />}"));
  check("The red bar for time or place stays", page.includes("<HeldChangesBar") && heldPure.TIME_PLACE_LINE === "The team has not been told about a time or location change.");
  check("Tags come from the held changes", page.includes("changed: held?.fields ?? []") && page.includes("changed={drinksChanged(held?.fields ?? [])}"));
}

// ===== See all changes =====
{
  const rows = [
    { id: "u1", created_at: "2026-12-01T10:00:00Z", version: 2, updated_by_name: "Kenneth", changes: [{ field: "guest_count", old: 100, new: 110 }, { field: "guest_count", old: 110, new: 120 }] },
    { id: "u2", created_at: "2026-12-02T10:00:00Z", version: 3, updated_by_name: "Isabel", changes: [{ field: "team_notes", old: "Gate code 1234.\nFollow up with mocktail options.", new: "Gate code 1234.\nFollow up with mocktail options.\nClient wants a champagne tower." }] },
    { id: "u3", created_at: "2026-12-03T10:00:00Z", version: 4, updated_by_name: "Isabel", changes: [{ field: "arrival_time", old: null, new: "4:30pm" }, { field: "arrive_by", old: "5:00 PM", new: "4:30 PM" }] },
  ];
  const e = hist.historyEntries(rows as never);
  check("Newest first", e.map((x) => x.id).join() === "u3,u2,u1");
  check("One short line per change: repeat edits of one field merge", e[2].lines.length === 1 && e[2].lines[0] === "Guest count: from 100 to 120", JSON.stringify(e[2].lines));
  check("The same team note text never repeats inside one change", e[1].lines.length === 1 && e[1].lines[0] === 'Team notes: added "Client wants a champagne tower."' && (e[1].lines[0].match(/Gate code/g) ?? []).length === 0, JSON.stringify(e[1].lines));
  check("Arrive by set by hand shows once", e[0].lines.length === 1, JSON.stringify(e[0].lines));
  const block = diff.changeBlocks([rows[1].changes[0]] as never).join("\n");
  check("The change block for the team note shows only what was added", !block.includes("Gate code") && block.includes("champagne tower"), block);
  const page = src("app/team/admin/e/[id]/page.tsx");
  const comp = src("app/team/admin/e/[id]/change-history.tsx");
  check("One quiet link at the bottom of Details", comp.includes("See all changes") && page.indexOf("<ChangeHistory") > page.indexOf("<CalendarOnlyCard") && page.indexOf("<ChangeHistory") < page.indexOf("    pickups: "));
}

// ===== The Client tab =====
{
  check("Client list is now Client", tabs.MANAGER_TABS.some(([k, l]) => k === "client" && l === "Client") && !tabs.MANAGER_TABS.some(([, l]) => l === "Client list"));
  check("Old links land on Client", tabs.allowedTab("manager", "client") === "client" && tabs.allowedTab("admin", "client_list") === "client" && tabs.allowedTab("admin", "Client-List") === "client" && tabs.eventLanding({ role: "manager" }, "s1", { tab: "clientlist" }) === "/team/admin/e/s1?tab=client");
  const page = src("app/team/admin/e/[id]/page.tsx");
  const details = page.slice(page.indexOf("    details: "), page.indexOf("    pickups: "));
  const client = page.slice(page.indexOf("    client: "), page.indexOf("    dayof: "));
  const moved = ["<BookingCard", "<ClientLinksCard", "<ClientHistoryCard", "<BookingSummaryCard"];
  check("The moved cards are not on Details", moved.every((m) => !details.includes(m)), moved.filter((m) => details.includes(m)).join());
  check("They are on the Client tab, in order", moved.every((m, i) => client.indexOf(m) > 0 && (i === 0 || client.indexOf(m) > client.indexOf(moved[i - 1]))));
  const panel = src("app/team/admin/e/[id]/client-list-panel.tsx");
  check("Requests waiting at the top, the client's list last", panel.indexOf("data-client-requests") < panel.indexOf("{middle}") && panel.indexOf("{middle}") < panel.indexOf("data-client-list"));
  check("Price needs a check, Price needed, the time clock and Planning stay on Details", ["<PriceCheckCard", "<PriceNeededCard", "<ClockStatus", "<PlanningCard"].every((m) => details.includes(m)));
  check("Who we are working with loads for the Client tab and the Details line", page.includes('(on("details") || clientTab) && isAdminRole(me.role)'));
}

// ===== Who we are working with keeps every event's settings =====
{
  const base = { ready: true, holder: "client" as const, host: null, planners: [] as { name: string; phone: string }[], surprise: { on: false } };
  check("A plain client booking opens on The client", ww.workingWith(base) === "client");
  check("A planner on a client held event opens on A planner", ww.workingWith({ ...base, planners: [{ name: "Dana", phone: "+1" }] }) === "planner");
  check("A planner held event opens on A planner", ww.workingWith({ ...base, holder: "planner" }) === "planner");
  check("A host only event opens on A host", ww.workingWith({ ...base, host: { name: "Sam" } }) === "host");
  const card = src("app/team/admin/e/[id]/booking-card.tsx");
  const select = card.slice(card.indexOf('aria-label="Who we are working with"\n      >') - 600, card.indexOf('aria-label="Who we are working with"\n      >'));
  check("Picking an option saves nothing: no action runs from the dropdown", select.includes("setWho(") && !select.includes("act("), select);
  check("The three choices", ww.WORKING_WITH_CHOICES.map((c) => c.label).join() === "The client,A planner,A host");
  check("More, closed by default, holds pricing and Surprise", card.includes("const [more, setMore] = useState(false)") && card.indexOf("{more && (") < card.lastIndexOf("Planner can see pricing (total and balance only)") && card.indexOf("{more && (") < card.lastIndexOf("Surprise event") && card.lastIndexOf("Surprise event") < card.indexOf("data.approvals.length > 0"));
  check("More than one planner: Add another", card.includes('"Add another"'));
  check("The holder, host, Lead and switches still save as before", ['action: "holder"', 'action: "host"', 'action: "lead"', 'action: "remove"', 'action: "switch"', 'action: "surprise"'].every((a) => card.includes(a)));
}

// ===== The one who is who line on Details =====
{
  const base = { ready: true, holder: "client" as const, host: null, planners: [] as { name: string; phone: string }[], surprise: { on: false } };
  check("Nothing applies: nothing shows", ww.whoLinesFor(base).length === 0 && ww.whoLinesFor(null).length === 0);
  reset();
  const none = cards.editCards(view.buildStaffEventView(session() as never, {}), session().event_data, session() as never, { who: ww.whoLinesFor(base), clientHref: "/team/admin/e/s1?tab=client" });
  check("No line on a plain booking", none.flatMap((c) => c.rows).every((r) => !r.who));
  const d = { ...base, holder: "planner" as const, host: { name: "Sam Rivera" }, planners: [{ name: "Dana Cole", phone: "+1" }], surprise: { on: true } };
  const parts = ww.whoLinesFor(d);
  check("Planner, host, booked by the planner, surprise", parts.join(" · ") === "Planner: Dana Cole · Host: Sam Rivera · Booked by the planner · Surprise event", parts.join(" · "));
  const c = cards.editCards(view.buildStaffEventView(session() as never, {}), session().event_data, session() as never, { who: parts, clientHref: "/team/admin/e/s1?tab=client" }).find((x) => x.id === "client")!;
  const at = c.rows.findIndex((r) => r.who);
  check("One line, under the client's name, linked to the Client tab, no Edit", at > 0 && c.rows[at - 1].field === "client_last_name" && c.rows[at].href === "/team/admin/e/s1?tab=client" && !c.rows[at].field && c.rows.filter((r) => r.who).length === 1);
  check("Only the parts that apply", ww.whoLinesFor({ ...base, host: { name: "Sam" } }).join() === "Host: Sam");
}

// ===== Staff privacy scan =====
reset({ pricing_model: "service_fee", booked_price: SF_PRICE, tip_jar: false });
{
  await one("tip_jar", "yes");
  const sv = view.buildStaffEventView(session() as never, { latestUpdate: { changes: (db.event_updates as Row[]).flatMap((r) => r.changes), created_at: new Date().toISOString() } });
  const text = JSON.stringify(sv);
  check("Staff view: the tip jar but no price, fee or contact", sv.tipJarTop === "Tip jar: Allowed" && !/1500|1250|250|service_fee|alex@example|2145550199|Butler/.test(text), text.slice(0, 300));
  await heldDb.notifyTeam(admin, "s1", origin);
  const texts = staffTexts().map((t) => String(t.body.message)).join(" ");
  check("The team's text says the tip jar changed, with no price or contact", staffTexts().length === 1 && texts.includes("Tip jar") && !/\$|1500|alex@example|2145550199|Butler/.test(texts), texts);
  const sum = shifts.shiftSummary(session() as never, { id: "p1", kind: "open", market: "dallas" }, 1);
  check("Shift details: no price, fee or contact", !/1500|1250|250|alex@example|2145550199|Butler/.test(JSON.stringify(sum)));
}

// ===== Screen text =====
{
  const lines = [tj.tipJarLine(true), tj.tipJarLine(false), tj.tipJarLine(null), tj.staffTipJarLine(null), tj.tipJarConfirmNote("gratuity"), tj.tipJarConfirmNote("service_fee"), view.TIP_JAR_ASK, "Who we are working with", "Add another", "See all changes", "Changed", "Booked by the planner (the Lead is billed)", "Client requests waiting", "Tip jar not answered"];
  check("No hyphens in the new screen text", lines.every((l) => !l.includes("-")), lines.filter((l) => l.includes("-")).join(" | "));
  check("No suggested tip amount anywhere new", !/suggest|\d+\s*%|\$\d/i.test(src("lib/tip-jar.ts").replace(/\/\/.*$/gm, "")));
}

quiet(failed ? `\n${failed} of ${total} tip jar and Client tab checks FAILED.` : `\nAll ${total} tip jar and Client tab checks pass.`);
process.exit(failed ? 1 : 0);
