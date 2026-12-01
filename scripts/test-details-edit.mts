// Every detail on the manager view's Details tab has an Edit: the fields that
// had none before (Event type, the client's name, email and phone, Arrive by,
// Team notes, the Drinks link). Runs the real save path (saveAdminEdit) against
// the in-memory database with fetch stubbed: the event type rules (price,
// Arrive by, Bartender Only is not for weddings), Arrive by set by hand, the
// client's details never reaching staff or the client, and the staff privacy scan.
// Run: node --no-warnings scripts/test-details-edit.mts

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
const edit = await import("../lib/team/admin-edit.ts");
const cards = await import("../lib/team/edit-cards.ts");
const diff = await import("../lib/event-diff.ts");
const view = await import("../lib/team/event-view.ts");
const time = await import("../lib/team/time.ts");
const delivery = await import("../lib/update-delivery.ts");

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
const updateHooks = () => calls.filter((c) => c.url === "https://hooks.test/update");
const built = () => cards.editCards(view.buildStaffEventView(session() as never, {}), session().event_data, session() as never);
const rowOf = (field: string) => built().flatMap((c) => c.rows).find((r) => r.field === field);

// ===== Every field on the cards has an Edit =====
reset();
{
  const all = built();
  const readOnly = all.flatMap((c) => c.rows.filter((r) => !r.field).map((r) => r.label));
  check("Only The Mix Fix line is read only (Also working shows only with teammates, from the Team tab)", readOnly.join() === "The Mix Fix", readOnly.join());
  check("Event type, Arrive by, the client's first name, last name, email, phone, and Team notes each have an Edit", ["event_type", "arrival_time", "client_first_name", "client_last_name", "email", "client_phone", "team_notes"].every((f) => !!rowOf(f)));
  check("A Client card with the four client fields", all.find((c) => c.id === "client")?.rows.map((r) => r.label).join() === "First name,Last name,Email,Phone");
  check("Special requests and Team notes are separate rows on the manager view", rowOf("special_requests")?.display === "Please bring a tip jar sign" && rowOf("team_notes")?.display === "Gate code at the side door");
  check("Every newly editable field is an admin edit field", ["event_type", "arrival_time", "client_first_name", "client_last_name", "email", "client_phone", "team_notes"].every((f) => edit.isAdminEditField(f)));
  const page = src("app/team/admin/e/[id]/page.tsx");
  check("The Drinks card has an Edit that opens the Shopping list recipes", page.includes("editHref={`/team/admin/e/${encodeURIComponent(id)}?tab=order`}") && src("app/team/e/[id]/event-details.tsx").includes('aria-label="Edit drink recipes on the Shopping list"'));
  check("The bartender view's drinks have no Edit", !src("app/team/e/[id]/event-tabs.tsx").includes("editHref"));
}

// ===== Team notes =====
reset();
{
  const r = await one("team_notes", "Gate code at the side door\nPark on the street", { who: manager });
  check("A manager edits Team notes", r.ok && session().event_data.team_notes === "Gate code at the side door\nPark on the street");
  check("Team notes are staff visible: held for Notify the team", lastRow().staff_notice === "held");
  check("Special requests stay as they were", session().event_data.special_requests === "Please bring a tip jar sign");
}

// ===== Event type =====
reset();
{
  const choices = rowOf("event_type")?.choices ?? [];
  check("Event type is a pick list of the usual types", choices.includes("Birthday Party") && choices.includes("Wedding or Reception") && choices.includes("Corporate or Work Event"));
  check("Event type starts from the stored type", rowOf("event_type")?.value === "Birthday Party" && rowOf("event_type")?.kind === "eventtype");
  check("An empty type is refused in plain words", (await one("event_type", "  ")).ok === false && session().version === 1);

  const pv = await preview("event_type", "Graduation Party");
  check("Birthday to Graduation: no price change, no Arrive by change", pv.ok && !pv.preview.priced && !pv.preview.arrivalNote, JSON.stringify(pv));
  const g = await one("event_type", "Graduation Party");
  check("It saves, with the old and new value and who", g.ok && session().event_data.event_type === "Graduation Party" && lastRow().changes[0].field === "event_type" && lastRow().changes[0].old === "Birthday Party" && lastRow().updated_by_name === "Kenneth");
  check("The booking's event_type column follows", session().event_type === "Graduation Party");
  check("A type change is held for the team like other edits", lastRow().staff_notice === "held" && staffTexts().length === 0);

  const other = await one("event_type", "Quinceañera");
  check("Other: a typed type saves as typed", other.ok && session().event_data.event_type === "Quinceañera");
  check("A typed type shows as Other with its text (not in the list)", !(rowOf("event_type")?.choices ?? []).includes("Quinceañera") && rowOf("event_type")?.value === "Quinceañera");
}

// Birthday to Wedding on Full Bar: the wedding price, the wedding setup, the barback.
reset();
{
  check("Before: Arrive by is 2 hours before a 6 PM start, automatic", rowOf("arrival_time")?.display === "4:00 PM" && rowOf("arrival_time")?.tag === "Automatic" && !rowOf("arrival_time")?.reset);
  const pv = await preview("event_type", "Wedding or Reception");
  check("Becoming a wedding is priced: the confirm shows the difference and the new total", pv.ok && pv.preview.priced && (pv.preview.engineAmount ?? 0) > 0 && pv.preview.engineNewTotal === 1900 + (pv.preview.engineAmount ?? 0), JSON.stringify(pv.ok && pv.preview));
  check("And says Arrive by moves to the wedding setup", pv.ok && pv.preview.arrivalNote === "Arrive by moves from 4:00 PM to 3:00 PM.", pv.ok ? pv.preview.arrivalNote : "");
  check("Nothing saved by the preview", session().version === 1);
  check("A priced type change with no price choice is refused", !(await one("event_type", "Wedding or Reception", { price: {} })).ok && session().version === 1);
  const w = await one("event_type", "Wedding or Reception", { price: { mode: "engine" } });
  check("Saved with the engine's difference: the total moves", w.ok && session().booked_price?.total === (pv.ok ? pv.preview.engineNewTotal : -1), JSON.stringify(session().booked_price));
  check("Saved gratuity events stay on the gratuity model", session().pricing_model === "gratuity" && typeof session().booked_price?.gratuity === "number" && session().booked_price?.service_fee == null);
  check("Arrive by reruns: 3 hours before service for a wedding", time.eventSchedule(session().event_data).arrivalMin === 15 * 60 && rowOf("arrival_time")?.display === "3:00 PM");
  check("The row says Arrive by moved, never stored on the event", lastRow().changes.some((c) => c.field === "arrive_by" && c.old === "4:00 PM" && c.new === "3:00 PM") && !("arrive_by" in session().event_data));
  const sum = await heldDb.heldSummary(admin, "s1");
  check("The team's held change lists Arrive by, and counts as a time change", !!sum && sum.timePlace && sum.lines.some((l) => l === "Arrive by: from 4:00 PM to 3:00 PM") && sum.lines.some((l) => l.startsWith("Event type")), JSON.stringify(sum));
  const sent = await heldDb.notifyTeam(admin, "s1", origin);
  check("Notify the team: the one text names the new Arrive by", sent.ok && staffTexts().length === 1 && String(staffTexts()[0].body.message).includes("Arrive by: from 4:00 PM to 3:00 PM"));
  const pkg = await import("../lib/package-extras.ts");
  check("A Full Bar wedding now has its barback", pkg.barbackStatus(session() as never).on && pkg.barbackStatus(session() as never).applies);
  check("Replaying the history rebuilds the event without the Arrive by note", !("arrive_by" in (diff.replayHistory(db.event_updates as never, session().version) ?? {})));
}

// Wedding back to a birthday prices back down; a type change that keeps it a wedding is not priced.
reset({}, { event_type: "Wedding" });
{
  const pv = await preview("event_type", "Wedding or Reception");
  check("Wedding to Wedding or Reception: not priced, Arrive by stays", pv.ok && !pv.preview.priced && !pv.preview.arrivalNote);
  const down = await preview("event_type", "Birthday Party");
  check("Wedding to Birthday: priced lower, Arrive by moves to 2 hours", down.ok && down.preview.priced && (down.preview.engineAmount ?? 0) < 0 && down.preview.arrivalNote === "Arrive by moves from 3:00 PM to 4:00 PM.");
}

// Bartender Only on the service fee model is not for weddings.
const SF_BO = { total: 900, package_price: 750, service_fee: 150, service_fee_rate: 0.2, addons_total: 0, gratuity: null, bartenders: 1, promo_code: null, custom_price: null, discount_amount: null, tip_jar: true, deposit_paid: 150, source: "webhook", pricing_model: "service_fee" };
reset({ pricing_model: "service_fee", booked_price: SF_BO }, { package: "Bartender Only", bartenders: 1 });
{
  const want = "Bartender Only is not available for weddings. Change the package first.";
  const pv = await preview("event_type", "Wedding or Reception");
  check("Bartender Only to a wedding is refused on the preview, in plain words", !pv.ok && pv.error === want, JSON.stringify(pv));
  const sv = await one("event_type", "Wedding or Reception", { price: { mode: "engine" } });
  check("...and on save, with nothing saved", !sv.ok && sv.error === want && session().version === 1 && session().event_data.event_type === "Birthday Party");
  check("A reception counts too", !(await one("event_type", "Reception")).ok);
  check("Bartender Only can still change to another type", (await one("event_type", "Holiday Party")).ok && session().event_data.event_type === "Holiday Party");
  check("Picking Bartender Only on a wedding still says the package rule", editDb.bartenderOnlyWedding({ package: "Bartender Only" }, { ...session(), event_data: { ...session().event_data, event_type: "Wedding" } } as never) === "Bartender Only is not available for weddings.");
}
reset({}, { package: "Bartender Only" });
check("Legacy Bartender Only on the gratuity model can become a wedding", (await preview("event_type", "Wedding")).ok);

// ===== Arrive by set by hand =====
reset();
{
  const r0 = rowOf("arrival_time");
  check("Automatic: the input starts at the time it works out to", r0?.value === "16:00" && r0?.kind === "arrival");
  check("Arrive by after the start is refused", (await one("arrival_time", "19:00")).error === edit.ARRIVAL_RULE);
  check("Arrive by more than 6 hours early is refused", (await one("arrival_time", "11:00")).error === edit.ARRIVAL_RULE);
  check("A bad time is refused", (await one("arrival_time", "25:00")).ok === false && session().version === 1);

  const pv = await preview("arrival_time", "16:30");
  check("Typing a time: no price, no extra note (the confirm shows from and to)", pv.ok && !pv.preview.priced && !pv.preview.arrivalNote);
  const h = await one("arrival_time", "16:30", { who: manager });
  check("A manager sets Arrive by by hand", h.ok && session().event_data.arrival_time === "4:30pm" && time.eventSchedule(session().event_data).arrivalMin === 16 * 60 + 30);
  const r1 = rowOf("arrival_time");
  check("The card says Set by hand, with Use automatic", r1?.display === "4:30 PM" && r1?.tag === "Set by hand" && r1?.reset?.label === "Use automatic" && r1?.value === "16:30");
  check("The row has the hand set time and the Arrive by move", lastRow().changes.some((c) => c.field === "arrival_time" && c.new === "4:30pm") && lastRow().changes.some((c) => c.field === "arrive_by" && c.old === "4:00 PM" && c.new === "4:30 PM"));
  const sum = await heldDb.heldSummary(admin, "s1");
  check("Held for the team as a time change, worded as staff see it", !!sum && sum.timePlace && sum.lines.join() === "Arrive by: from 4:00 PM to 4:30 PM", JSON.stringify(sum));

  // The start moves; the hand set time does not.
  const sp = await preview("bar_service_start", "19:00");
  check("Moving the start: the confirm warns Arrive by was set by hand and did not move", sp.ok && sp.preview.arrivalNote === "Arrive by was set by hand and did not move.", sp.ok ? String(sp.preview.arrivalNote) : sp.error);
  const moved = await one("bar_service_start", "19:00", { price: { mode: "keep" } });
  check("After saving, Arrive by is still 4:30 PM", moved.ok && session().event_data.arrival_time === "4:30pm" && rowOf("arrival_time")?.display === "4:30 PM" && !lastRow().changes.some((c) => c.field === "arrive_by"));
  check("A start at or before the hand set time is refused", (await one("bar_service_start", "16:00", { price: { mode: "keep" } })).error === "Arrive by was set by hand and would be after the new start. Change Arrive by first, or put it back on automatic.");
  const tp = await preview("event_type", "Wedding");
  check("Becoming a wedding with Arrive by set by hand: it does not move, and the confirm says so", tp.ok && tp.preview.arrivalNote === "Arrive by was set by hand and did not move.");

  // Use automatic.
  const ap = await preview("arrival_time", "");
  check("Use automatic: the confirm says the time it goes back to", ap.ok && ap.preview.arrivalNote === "Back on automatic, Arrive by is 5:00 PM.", ap.ok ? String(ap.preview.arrivalNote) : ap.error);
  const auto = await one("arrival_time", "");
  check("Use automatic saves it back on automatic", auto.ok && session().event_data.arrival_time === null && rowOf("arrival_time")?.tag === "Automatic" && rowOf("arrival_time")?.display === "5:00 PM" && !rowOf("arrival_time")?.reset);
  const back = await preview("bar_service_start", "18:00");
  check("On automatic it follows the start again", back.ok && back.preview.arrivalNote === "Arrive by moves from 5:00 PM to 4:00 PM.");
}
reset({}, { arrival_time: "4:30pm" });
check("An event added by hand with a typed arrival shows as Set by hand", rowOf("arrival_time")?.tag === "Set by hand" && rowOf("arrival_time")?.display === "4:30 PM");

// Pay and the time clock: real punches, never Arrive by.
{
  const pay = src("lib/team/payout.ts");
  check("Actual hours on the payout come from the timesheet (clock in and out), the schedule only feeds the estimate", pay.includes("Hours come from scheduledMinutes (the estimate) and the") && pay.includes("timesheet rows (actual)"));
}

// ===== The client's name, email and phone =====
reset({}, { event_type: "Birthday Party" });
{
  check("The client's fields start from the stored values", rowOf("client_first_name")?.value === "Alex" && rowOf("client_last_name")?.value === "Butler" && rowOf("email")?.value === "alex@example.com" && rowOf("client_phone")?.value === "+12145550199");
  const f = await one("client_first_name", "Jamie");
  check("First name saves into the full name, last name kept", f.ok && session().event_data.client_name === "Jamie Butler" && session().name === "Jamie Butler");
  const ghlNote = calls.filter((c) => c.url.includes("/notes"));
  check("No GHL update webhook, so no GHL workflow and no client message", updateHooks().length === 0, calls.map((c) => c.url).join());
  check("A GHL note on the client's contact says what changed and that the client was not told", ghlNote.length === 1 && String(ghlNote[0].body.body).includes("Client name: from Alex Butler to Jamie Butler") && String(ghlNote[0].body.body).includes("Not sent to the client"));
  check("Saved like a client update: version, old and new value, who", session().version === 2 && lastRow().version === 2 && lastRow().changes[0].old === "Alex Butler" && lastRow().changes[0].new === "Jamie Butler" && lastRow().updated_by_name === "Kenneth");
  check("Never held for the team and never texted", lastRow().staff_notice == null && staffTexts().length === 0 && (await heldDb.heldSummary(admin, "s1")) === null);
  check("The row is marked so a retry never sends it", String(lastRow().webhook_error).startsWith(delivery.CLIENT_DETAILS_SKIP) && (await delivery.getUndeliveredUpdates("s1")).length === 0);

  const l = await one("client_last_name", "Butler Reyes");
  check("Last name saves, first name kept, two words fine", l.ok && session().event_data.client_name === "Jamie Butler Reyes");
  check("A space in the first name is refused in plain words", (await one("client_first_name", "Mary Ann")).error === "Put only the first name here. A second word goes in Last name.");
  check("An empty first name is refused", !(await one("client_first_name", "")).ok);

  calls.length = 0;
  const e = await one("email", " Jamie@Example.com ");
  check("Email saves trimmed and lower case, on the booking too", e.ok && session().event_data.email === "jamie@example.com" && session().email === "jamie@example.com");
  const lookups = calls.filter((c) => c.url.includes("/contacts") && !c.url.includes("/notes"));
  check("The GHL note goes to the contact under the email it had", lookups.length > 0 && lookups.every((c) => c.url.includes(encodeURIComponent("alex@example.com")) || JSON.stringify(c.body).includes("alex@example.com")), lookups.map((c) => c.url + JSON.stringify(c.body)).join(" | "));
  check("No GHL update webhook for an email change", updateHooks().length === 0);
  check("A bad email is refused", (await one("email", "jamie at example")).error === "Enter a valid email.");

  const p = await one("client_phone", "(469) 555-0144");
  check("Phone saves as +1 and ten digits, on the booking too", p.ok && session().event_data.client_phone === "+14695550144" && session().phone === "+14695550144");
  check("A short phone is refused", (await one("client_phone", "555-0144")).error === "Enter a phone number with 10 digits.");
  check("An empty phone is allowed", (await one("client_phone", "")).ok && session().event_data.client_phone === "");
  check("Nothing in any of it texted staff or went to the update webhook", staffTexts().length === 0 && updateHooks().length === 0);
}

// ===== Staff privacy scan =====
reset();
{
  await one("client_first_name", "Jamie");
  await one("client_last_name", "Okafor");
  await one("email", "jamie.okafor@example.com");
  await one("client_phone", "469 555 0177");
  await one("event_type", "Graduation Party");
  const rows = db.event_updates as Row[];
  const secrets = ["Okafor", "Butler", "jamie.okafor", "alex@example", "4695550177", "555 0177", "555-0177", "2145550199"];
  const leaks = (text: string) => secrets.filter((s) => text.includes(s));

  const staffView = view.buildStaffEventView(session() as never, { latestUpdate: { changes: rows.flatMap((r) => r.changes), created_at: new Date().toISOString() } });
  const viewText = JSON.stringify(staffView);
  check("The staff view has the client's first name only", staffView.clientFirstName === "Jamie" && leaks(viewText).length === 0, leaks(viewText).join());
  check("Staff What changed never lists the client's details", staffView.whatChanged.every((l) => !/Client/.test(l)) && staffView.whatChanged.some((l) => l.startsWith("Event type")), JSON.stringify(staffView.whatChanged));
  check("The client's fields are never staff visible", ["client_name", "email", "client_phone", "arrival_time"].every((f) => !view.staffChange(f)) && view.staffChange("arrive_by") && view.staffChange("event_type"));
  const sum = await heldDb.heldSummary(admin, "s1");
  check("The held change for the team has none of it", !!sum && leaks(JSON.stringify(sum)).length === 0 && sum.count === 1, JSON.stringify(sum));
  await heldDb.notifyTeam(admin, "s1", origin);
  const texts = staffTexts().map((t) => String(t.body.message)).join(" ");
  check("The team's text has none of it", staffTexts().length === 1 && leaks(texts).length === 0, texts);
  const list = await import("../lib/team/event-list.ts");
  const staffRow = JSON.stringify(list.eventTitle?.(session().event_data) ?? "");
  check("The staff event title has none of it", leaks(staffRow).length === 0, staffRow);
}

// ===== Screen text =====
{
  const ui = src("app/team/admin/e/[id]/editable-details.tsx");
  const msgs = [edit.ARRIVAL_RULE, "Arrive by was set by hand and would be after the new start. Change Arrive by first, or put it back on automatic.", "Pick an event type, or pick Other and type it.", "Put only the first name here. A second word goes in Last name.", "Enter a phone number with 10 digits.", "Arrive by was set by hand and did not move.", "Bartender Only is not available for weddings. Change the package first.", "A time you type here is Set by hand: it stays put when the service start changes.", "Type the event type", "Use automatic", "Set by hand", "Automatic"];
  check("No hyphens in the new screen text", msgs.every((m) => !m.includes("-")) && ["A time you type here is Set by hand", "Type the event type", "Other event type"].every((m) => ui.includes(m)));
  check("The confirm shows the Arrive by note", ui.includes("preview?.arrivalNote") && ui.includes("p.arrivalNote"));
  check("The route is admins and managers only", src("app/api/team/admin/event-edit/route.ts").includes("isAdminRole(staff.role)"));
  check("The concierge's update tool never offers the admin only fields", diff.ADMIN_ONLY_FIELDS.every((f) => !(diff.UPDATABLE_FIELDS as readonly string[]).includes(f)));
}

quiet(failed ? `\n${failed} of ${total} details edit checks FAILED.` : `\nAll ${total} details edit checks pass.`);
process.exit(failed ? 1 : 0);
