// Drinks editing on the manager view, moved Shopping list lines, client buys
// hand edits reaching the client's list, the Client tab's requests list
// (extra drinks, management requests, decline reasons, Mark handled, the admin
// text with quiet hours, the events page line), and team mode in the concierge
// (only a signed in admin or manager; never the plain link). Runs the real save
// paths against the in-memory database with fetch stubbed.
// Run: node --no-warnings scripts/test-requests-drinks.mts

import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/lib/supabase") return nextResolve(new URL("./fake-supabase.mts", import.meta.url).href, context);
    if (specifier === "next/headers" || specifier === "next/navigation") return nextResolve(new URL("./stub-next.mts", import.meta.url).href, context);
    if (specifier === "next/server") return nextResolve("next/server.js", context);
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
const stub = await import("./stub-next.mts");
const codes = await import("../lib/team/codes.ts");
const editDb = await import("../lib/team/admin-edit-db.ts");
const drinks = await import("../lib/team/admin-drinks.ts");
const sheet = await import("../lib/order-sheet.ts");
const clientListLib = await import("../lib/client-list.ts");
const req = await import("../lib/client-requests.ts");
const reqDb = await import("../lib/client-requests-db.ts");
const changeReq = await import("../lib/change-requests.ts");
const actions = await import("../lib/client-list-actions.ts");
const home = await import("../lib/event-home-db.ts");
const team = await import("../lib/team/team-chat.ts");
const time = await import("../lib/team/time.ts");
const diveMenu = await import("../lib/dive-menu.ts");
const diff = await import("../lib/event-diff.ts");
const updates = await import("../lib/event-updates.ts");
const updatePrompt = await import("../lib/update-prompt.ts");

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

const admin = { id: "admin-1", name: "Kenneth Smith", phone: "+12145550100", role: "admin" as const, active: true, alerts: true };
const manager = { id: "admin-2", name: "Isabel Jones", phone: "+12145550102", role: "manager" as const, active: true };
const bartender = { id: "bart-1", name: "Jordan Lee", phone: "+12145550101", role: "bartender" as const, active: true };
const barback = { id: "bb-1", name: "Casey Moore", phone: "+12145550103", role: "bar_back" as const, active: true };
const GRATUITY_PRICE = { total: 1900, package_price: 1700, gratuity: 200, bartenders: 2, promo_code: null, custom_price: null, discount_amount: null, tip_jar: true, deposit_paid: 150, source: "create-session" };
const MULE = { name: "Pomegranate Mule", base_spirit: "vodka", ingredients: ["2 oz vodka", "1 oz pomegranate juice", "Top with ginger beer"], garnish: "lime wheel" };

function reset(extra: Record<string, unknown> = {}) {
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
      event_data: {
        client_name: "Alex Butler",
        email: "alex@example.com",
        event_type: "Birthday Party",
        event_date: DATE,
        bar_service_start: "6:00pm",
        bar_service_end: "10:00pm",
        hours_booked: 4,
        guest_count: 100,
        package: "Full Bar",
        bartenders: 2,
        event_address: "123 Elm St, Dallas, TX 75201",
        signature_drinks: [MULE],
        ...extra,
      },
      version: 1,
      submitted_at: "2026-10-01T00:00:00Z",
      updated_at: "2026-10-01T00:00:00Z",
      booked_price: GRATUITY_PRICE,
      pricing_model: "gratuity",
    },
  ];
  db.event_updates = [];
  db.client_list_holds = [];
  db.conversation_logs = [];
  db.staff = [admin, manager, bartender, barback];
  db.staff_sessions = [];
  db.event_assignments = [{ id: "as-1", session_id: "s1", staff_id: bartender.id, status: "accepted" }];
  db.app_settings = [];
  calls.length = 0;
  stub.stubCookies.clear();
}
const session = () => db.sessions[0] as Record<string, unknown> & { event_data: Record<string, unknown>; version: number; booked_price: Record<string, unknown> | null };
const origin = "https://plan.test";
const saveDrinks = (list: unknown[], price: Record<string, unknown>, note = "", who = admin) =>
  editDb.saveAdminEdit({ sessionId: "s1", admin: who, changes: { signature_drinks: { drinks: list, note } }, price, expectedVersion: session().version, origin });
const adminTexts = () => calls.filter((c) => c.url === "https://hooks.test/staff-sms" && c.body.phone === admin.phone);
const signIn = (staffId: string, token: string) => {
  db.staff_sessions.push({ token_hash: codes.hashToken(token), staff_id: staffId, expires_at: new Date(Date.now() + 86_400_000).toISOString() });
  stub.stubCookies.clear();
  stub.stubCookies.set(codes.SESSION_COOKIE, token);
};

// ===== Drinks on the manager view: three price choices =====
for (const [mode, expect] of [["engine", 1950], ["keep", 1900], ["manual", 1975]] as const) {
  reset();
  const r = await saveDrinks([{ keep: 0 }, { key: "craft:Poison Apple" }, { key: "craft:Pomegranate Mule" }, { key: "craft:Poison Apple" }].slice(0, 3).concat([{ name: "House Spritz", ingredients: "2 oz prosecco, 1 oz aperol, Top with soda" }]), { mode, total: mode === "manual" ? 1975 : undefined }, "");
  const total = Number(session().booked_price?.total);
  check(`Adding drinks past the package count, price "${mode}": total ${expect}`, r.ok && total === expect, JSON.stringify(r) + " total " + total);
  check(`  gratuity stays on gratuity (${mode})`, Number(session().booked_price?.gratuity) === 200 && session().pricing_model === "gratuity");
}

// ===== Drinks: hard refusals and warnings =====
{
  const bo = drinks.cleanAdminDrinks({ drinks: [{ key: "craft:Poison Apple" }] }, "Bartender Only", { pricingModel: "service_fee" }, []);
  check("Bartender Only (service fee) is classics only: a craft drink is refused", !bo.ok);
  const mock = drinks.cleanAdminDrinks({ drinks: [{ name: "Virgin Sparkler", ingredients: "lemonade", is_mocktail: true }] }, "Full Bar", {}, []);
  check("No mocktail recipes: a custom mocktail is refused", !mock.ok && /mocktail/i.test(mock.ok ? "" : mock.error));
  const many = [1, 2, 3, 4, 5, 6, 7].map((i) => ({ name: `Drink ${i}`, ingredients: "2 oz vodka, Top with soda" }));
  const noNote = drinks.cleanAdminDrinks({ drinks: many }, "Essentials", {}, []);
  check("More than 3 past the package count needs a note (a warning, not a refusal)", !noNote.ok && (noNote.ok ? "" : noNote.error).includes(drinks.NOTE_NEEDED));
  const withNote = drinks.cleanAdminDrinks({ drinks: many, note: "Client paid for 5" }, "Essentials", {}, []);
  check("  with a note it saves, with the warning kept", withNote.ok && withNote.warnings.includes(drinks.OVER_EXTRA_LIMIT));
  const choices = drinks.drinkChoices("Essentials");
  check("Classics on Essentials are offered with a warning", choices.some((c) => c.warn === drinks.CLASSIC_ON_ESSENTIALS));
}

// ===== Moved lines and client buys hand edits =====
{
  const ed = { package: "Full Bar", guest_count: 100, hours_booked: 4, bartenders: 2, signature_drinks: [MULE], event_date: DATE } as never;
  const calc = sheet.calculatedLines(ed);
  const line = calc.find((c) => !c.clientBuys) ?? calc[0];
  const other = (["liquor", "mixers", "garnish", "supplies", "ice"] as const).find((s) => s !== line.section) ?? "supplies";
  const saved = [{ id: "x1", session_id: "s1", line_key: line.key, section: line.section, kind: "calc", name: null, quantity: null, size: null, detail: null, removed: false, section_override: other }] as never[];
  const built = sheet.buildSheet(calc, saved);
  const found = built.sections.flatMap((s) => s.lines.map((l) => ({ s: s.id, l }))).find((x) => x.l.ref === `k:${line.key}`);
  check("A moved calculated line shows in its new section, marked moved", !!found && found.s === other && found.l.moved === true, JSON.stringify(found?.s));
  const reset2 = sheet.buildSheet(calc, [{ ...(saved[0] as object), section_override: null }] as never[]);
  const back = reset2.sections.flatMap((s) => s.lines.map((l) => ({ s: s.id, l }))).find((x) => x.l.ref === `k:${line.key}`);
  check("Reset to calculated puts it back", !!back && back.s === line.section && !back.l.moved);
  const buys = calc.find((c) => c.clientBuys);
  if (buys) {
    const list = clientListLib.clientList(ed);
    const edited = sheet.withClientEdits(list as never, [{ id: "x2", session_id: "s1", line_key: buys.key, section: buys.section, kind: "calc", name: "Hand Edited Thing", quantity: "7", size: null, detail: null, removed: false }] as never[]);
    check("A hand edit to a client buys line reaches the client's list", JSON.stringify(edited).includes("Hand Edited Thing"), JSON.stringify(edited).slice(0, 300));
    check("  and is flagged as hand edited", sheet.clientListHandEdited([{ id: "x2", session_id: "s1", line_key: buys.key, section: buys.section, kind: "calc", name: "Hand Edited Thing", quantity: "7", size: null, detail: null, removed: false }] as never[], calc));
  }
  check("The client page reads only the item fields of the Shopping list (never who edited)", src("app/s/page.tsx").includes('select("line_key, kind, name, quantity, size, detail, removed")'));
}

// ===== Client words and the admin text =====
{
  const msgs = [
    { role: "user", content: "Hey! I just booked with The Mix Fix and I am ready to plan my bar service." },
    { role: "assistant", content: "Great!" },
    { role: "user", content: "Can we add a fourth drink, a spicy margarita?" },
    { role: "user", content: "+1 214 555 0199" },
    { role: "assistant", content: "I have passed that along to our management team." },
    { role: "user", content: "Yes" },
  ];
  check("Client words: what they asked, never the opener, a phone number or a bare Yes", req.clientWords(msgs as never) === "Can we add a fourth drink, a spicy margarita?", req.clientWords(msgs as never));
  check("wordsFor picks the message that matches the note", req.wordsFor(msgs as never, "Client wants a spicy margarita as a fourth drink") === "Can we add a fourth drink, a spicy margarita?");
  check("addedText keeps only the new sentences", req.addedText("You will bring cups.", "You will bring cups. Client wants a rock menu sign.") === "Client wants a rock menu sign.");
  const t = req.parkedText({ kind: "management", title: "Alex's 40th", date: "Dec 27", asked: "Can I get a menu sign out of a rock", link: "https://plan.test/team/admin/e/s1?tab=client" });
  check("The admin text says what was asked, the event, and the link", t.includes("Can I get a menu sign out of a rock") && t.includes("Alex's 40th") && t.includes("?tab=client"));
  check("Events page line", req.waitingLine(3) === "Client requests waiting: 3" && req.waitingLine(0) === "");
  check("Extra drinks vs management from the manager_request text", req.managerRequestKind("Client wants to add a fourth signature drink beyond their package count") === "extra_drinks" && req.managerRequestKind("Client asked for a rock sign") === "management");
}

// ===== Parking: the text goes now in the day, at 8 AM in quiet hours =====
reset();
{
  db.conversation_logs = [{ session_id: "s1", update_messages: [{ role: "user", content: "Can I get a menu sign out of a rock?" }, { role: "assistant", content: "I passed that along to our management team." }] }];
  const id = await reqDb.parkRequest({ sessionId: "s1", kind: "management", asked: "Client wants a rock menu sign.", clientWords: "Can I get a menu sign out of a rock?", source: "update", updateId: "u1", announce: false });
  check("A management request is parked as a card", !!id && db.client_list_holds.length === 1 && db.client_list_holds[0].kind === "management");
  const noon = new Date(`${time.chicagoToday()}T18:00:00Z`);
  await changeReq.announceRequest(id!, noon);
  check("In the day: the admins with alerts on get one text with the client's words", adminTexts().length === 1 && String(adminTexts()[0].body.message ?? JSON.stringify(adminTexts()[0].body)).includes("rock"), JSON.stringify(adminTexts()[0]?.body ?? {}));
  check("No GHL change request flag for a management request (GHL stays as it was)", !calls.some((c) => JSON.stringify(c.body).includes("change_request_pending")));
  calls.length = 0;
  const id2 = await reqDb.parkRequest({ sessionId: "s1", kind: "extra_drinks", asked: "Client wants to add a fourth signature drink beyond the package count.", source: "update", updateId: "u2", announce: false });
  const night = new Date(`${time.chicagoToday()}T08:00:00Z`); // 2 AM in Dallas
  await changeReq.announceRequest(id2!, night);
  const held = db.client_list_holds.find((h) => h.id === id2)!;
  check("In quiet hours: no text, held for 8 AM", adminTexts().length === 0 && !!held.admin_text_after);
  const sent = await changeReq.sendRequestTexts(new Date(String(held.admin_text_after)));
  check("  and the cron sends it at 8 AM", sent >= 1 && adminTexts().length === 1);
  const dup = await reqDb.parkRequest({ sessionId: "s1", kind: "management", asked: "again", source: "update", updateId: "u1", announce: false });
  check("Waiting counts every kind for the events page", (await reqDb.waitingByEvent(["s1"])).get("s1") === (dup ? 3 : 2));
}

// ===== Decline with a reason, shown to the client; Mark handled =====
reset();
{
  const id = await reqDb.parkRequest({ sessionId: "s1", kind: "management", asked: "Rock sign", clientWords: "Can I get a menu sign out of a rock?", source: "update", announce: false });
  const noReason = await reqDb.declineRequest(admin as never, "s1", id, "  ");
  check("Decline needs a short reason", !noReason.ok && noReason.status === 400);
  const bart = await reqDb.declineRequest(bartender as never, "s1", id, "No");
  check("A bartender cannot decline", !bart.ok && bart.status === 403);
  const ok = await reqDb.declineRequest(admin as never, "s1", id, "We do not carve signs from rock");
  const h = db.client_list_holds[0];
  check("Declined with the reason saved", ok.ok && h.status === "declined" && h.decline_reason === "We do not carve signs from rock");
  const page = await home.eventHome(session() as never, { total: false, balance: false, agreement: false } as never);
  const shown = JSON.stringify(page.requests ?? []);
  check("The client's page shows the request in their words and the reason", shown.includes("menu sign out of a rock") && shown.includes("We do not carve signs from rock"), shown);
  check("  and never the team's note", !shown.includes("Rock sign\""));

  const id2 = await reqDb.parkRequest({ sessionId: "s1", kind: "management", asked: "Dual bar", source: "intake", announce: false });
  const noNote = await reqDb.markHandled(admin as never, "s1", id2, "");
  check("Mark handled needs a note of what was agreed", !noNote.ok);
  const done = await reqDb.markHandled(manager as never, "s1", id2, "Agreed on a second bar for $150, added by Edit price");
  check("A manager marks it handled with the note", done.ok && db.client_list_holds.find((x) => x.id === id2)?.status === "handled");
  check("The client sees Handled by our team", JSON.stringify((await home.eventHome(session() as never, { total: false, balance: false, agreement: false } as never)).requests).includes("Handled by our team"));
}

// ===== Change request decline keeps GHL's flag and needs a reason =====
reset();
{
  db.client_list_holds.push({ id: "h1", session_id: "s1", kind: "change", status: "pending", partial: { guest_count: 110 }, changes: [{ field: "guest_count", old: 100, new: 110 }], summary: "Guests 110", created_at: new Date().toISOString() });
  const none = await actions.declineHold(admin as never, "s1", "h1");
  check("Declining a change request also needs a reason", !none.ok && none.status === 400);
  const ok = await actions.declineHold(admin as never, "s1", "h1", "Too close to the event");
  check("  with the reason it declines, and GHL still hears change_request_declined", ok.ok && calls.some((c) => JSON.stringify(c.body).includes("change_request_declined")) && db.client_list_holds[0].decline_reason === "Too close to the event");
}

// ===== Approve extra drinks with the price choice =====
reset();
{
  const id = await reqDb.parkRequest({ sessionId: "s1", kind: "extra_drinks", asked: "Client wants to add a fourth signature drink beyond the package count.", source: "update", partial: { signature_drinks: [MULE, { name: "Poison Apple" }, { name: "Spicy Margarita", ingredients: ["2 oz tequila", "1 oz lime juice", "0.5 oz jalapeno syrup"] }, { name: "Garden Spritz", ingredients: ["2 oz gin", "Top with soda"] }] }, announce: false });
  const input = reqDb.extraDrinksInput(session().event_data.signature_drinks, db.client_list_holds[0].partial?.signature_drinks, "");
  check("Approve keeps the saved drinks and adds the ones asked for", input.length === 4 && "keep" in input[0], JSON.stringify(input));
  const p = await reqDb.previewExtraDrinks("s1", id, "");
  check("The approve step shows the standard price", p.ok && Number(p.preview.engineAmount) > 0, JSON.stringify(p));
  const r = await reqDb.approveExtraDrinks(admin as never, "s1", id, { price: { mode: "keep" }, note: "", version: session().version, origin });
  const noRecipe = reqDb.extraDrinksInput([], [{ name: "Mystery Drink" }], "");
  check("A drink asked for without a recipe comes through as a custom drink to fill in", noRecipe.length === 1 && noRecipe[0].name === "Mystery Drink");
  check("Approved with Keep the total: drinks added, total unchanged", r.ok && (session().event_data.signature_drinks as unknown[]).length === 4 && Number(session().booked_price?.total) === 1900, JSON.stringify(r));
  check("  the card is approved with the price choice", db.client_list_holds[0].status === "approved" && (db.client_list_holds[0].price_choice as { mode?: string })?.mode === "keep");
  check("  nothing was texted to the client", !calls.some((c) => c.body.phone === "+12145550199"));
}

// ===== Team mode =====
reset();
{
  check("No team session: no team mode", (await team.teamChatStaff({})) === null);
  signIn(bartender.id, "tok-bart");
  check("A bartender never gets team mode", (await team.teamChatStaff({})) === null);
  signIn(barback.id, "tok-bb");
  check("A barback never gets team mode", (await team.teamChatStaff({})) === null);
  signIn(manager.id, "tok-mgr");
  check("A signed in manager gets team mode", (await team.teamChatStaff({}))?.id === manager.id);
  check("  Switch to client view turns it off", (await team.teamChatStaff({ clientView: true })) === null);
  stub.stubCookies.set("mf_team_view", "bartender");
  check("  Bartender view turns it off", (await team.teamChatStaff({})) === null);
  stub.stubCookies.clear();
  check("The plain link (no team cookie) never gets it", (await team.teamChatStaff({ clientView: false })) === null);
  const route = src("app/api/chat/route.ts");
  check("The chat route checks the team session on every turn and only lets the body turn it off", route.includes("teamChatStaff({ clientView: clientView === true, partner })") && !/teamChatStaff\([^)]*message/i.test(route));
  check("Nothing typed turns it on: the management phrase is not checked anywhere", !src("lib/team/team-chat.ts").match(/messages|content\.includes|team mode please/i));
  check("Banner", team.teamBanner(manager) === "Team mode: Isabel");
  check("A team mode chat is never saved as the client's chat", route.includes("} else if (!team) {"));

  const ask = await team.teamApplyUpdate({ session: session() as never, partial: { guest_count: 150 }, staff: manager as never, priceChoice: undefined, teamNote: "", origin });
  check("Team mode asks for the price choice when the price changes", ask.kind === "ask_price" && ask.standard > 0, JSON.stringify(ask));
  check("  nothing saved yet", session().event_data.guest_count === 100);
  const saved = await team.teamApplyUpdate({ session: session() as never, partial: { guest_count: 150 }, staff: manager as never, priceChoice: { mode: "keep" }, teamNote: "", origin });
  check("Team mode applies the change as an admin edit", saved.kind === "saved" && Number(session().event_data.guest_count) === 150 && Number(session().booked_price?.total) === 1900, JSON.stringify(saved));
  const row = db.event_updates.at(-1)!;
  check("  source manager, held for the team, no card parked", row.source === "manager" && row.staff_notice === "held" && db.client_list_holds.length === 0);
  check("  GHL hears an admin update, not a client update", calls.filter((c) => c.url === "https://hooks.test/update").every((c) => JSON.stringify(c.body).includes("admin")));
  check("  nothing to the client", !calls.some((c) => c.body.phone === "+12145550199"));
  const many = [MULE, ...[1, 2, 3, 4, 5, 6, 7].map((i) => ({ name: `Drink ${i}`, ingredients: ["2 oz vodka", "Top with soda"] }))];
  const refused = await team.teamApplyUpdate({ session: session() as never, partial: { signature_drinks: many }, staff: manager as never, priceChoice: { mode: "keep" }, teamNote: "", origin });
  check("Team mode: more than 3 extra drinks needs a reason", refused.kind === "refused");
}

// ===== Remove a drink, right on Cocktail Recipes (no replacement, down to zero) =====
{
  const SOUR = { name: "Whiskey Sour", base_spirit: "whiskey", ingredients: ["2 oz whiskey", "1 oz lemon juice", "0.75 oz simple syrup"], garnish: "cherry" };
  const PALOMA = { name: "Paloma", base_spirit: "tequila", ingredients: ["2 oz tequila", "0.5 oz lime juice", "Top with grapefruit soda"], garnish: "lime" };
  reset({ signature_drinks: [MULE, SOUR, PALOMA] });
  const before = sheet.calculatedLines(session().event_data as never).map((l) => JSON.stringify(l).toLowerCase()).join(" ");
  const one = await saveDrinks([{ keep: 0 }, { keep: 2 }], { mode: "keep" });
  const names = (session().event_data.signature_drinks as { name: string }[]).map((d) => d.name);
  check("Remove takes one drink off with no replacement", one.ok && names.join(",") === "Pomegranate Mule,Paloma", JSON.stringify(one) + " " + names.join(","));
  check("  the total does not change", Number(session().booked_price?.total) === 1900);
  const after = sheet.calculatedLines(session().event_data as never).map((l) => JSON.stringify(l).toLowerCase()).join(" ");
  check("  the shopping list recalculates: the Whiskey Sour's whiskey is gone", before.includes("whiskey") && !after.includes("whiskey"));
  check("  the bartender recipes follow", sheet.recipes(session().event_data as never).map((r) => r.name).join(",") === "Pomegranate Mule,Paloma");
  await saveDrinks([{ keep: 1 }], { mode: "keep" });
  const zero = await saveDrinks([], { mode: "keep" });
  check("Removing is allowed down to zero drinks", zero.ok && Array.isArray(session().event_data.signature_drinks) && (session().event_data.signature_drinks as unknown[]).length === 0, JSON.stringify(zero) + JSON.stringify(session().event_data.signature_drinks));
  check("  no recipes left on the sheet", sheet.recipes(session().event_data as never).length === 0);
  check("  the client list follows (no ginger beer, no tequila)", !sheet.calculatedLines(session().event_data as never).some((l) => /ginger beer|tequila/i.test(JSON.stringify(l))));
  check("  nothing texted to the client", !calls.some((c) => c.body.phone === "+12145550199"));
  const empty = drinks.cleanAdminDrinks({ drinks: [] }, "Full Bar", {}, [MULE]);
  check("The drinks check never asks for a replacement on Remove", empty.ok);
  const editor = src("app/team/admin/e/[id]/drinks-editor.tsx");
  check("The drinks editor's Remove only filters the list (no replacement row)", editor.includes("onClick={() => setItems((l) => l.filter((_, j) => j !== i))}"));
  const sheetSrc = src("app/team/admin/e/[id]/order/order-sheet.tsx");
  check("Cocktail Recipes: Remove sits next to Edit recipe on every drink", /Edit recipe[\s\S]{0,200}<RemoveDrink /.test(sheetSrc));
  check("  one confirm: Remove [drink] from this event?", editor.includes("Remove {name} from this event?"));
  check("  Add a drink at the bottom opens the drinks editor's picker", sheetSrc.includes("{drinkTools.add}") && editor.includes('trigger === "add"') && editor.includes("Add a drink"));
  check("  the section shows with no drinks, so Add a drink is there at zero", sheetSrc.includes("view.recipes.length === 0 && !drinkTools"));
  const page = src("app/team/admin/e/[id]/page.tsx");
  check("  the sheet reloads after a save (keyed by version)", page.includes("key={`sheet-${session.version}`}") && page.includes("drinkTools={drinkTools}"));
}

// ===== Dive Bar: admins and managers edit the set menu, with a note =====
{
  const SET = diveMenu.diveSetMenuDrinks();
  const resetDive = () => {
    reset({ package: "Dive Bar", signature_drinks: SET, dive_set_menu: true });
  };
  resetDive();
  const noNote = await saveDrinks([{ keep: 0 }, { keep: 1 }, { keep: 2 }], { mode: "keep" }, "", manager);
  check("Dive Bar: changing the set menu without a note is refused (a warning, not a hard refusal)", !noNote.ok && (noNote.ok ? "" : noNote.error).includes(drinks.NOTE_NEEDED), JSON.stringify(noNote));
  const off = await saveDrinks([{ keep: 0 }, { keep: 1 }, { keep: 2 }], { mode: "keep" }, "Client does not want the Lemon Drop or the Mule", manager);
  const ed = session().event_data;
  check("  a manager removes set menu drinks with a note", off.ok && (ed.signature_drinks as unknown[]).length === 3, JSON.stringify(off));
  check("  marked set by hand, no longer the set menu", ed.dive_drinks_by_hand === true && ed.dive_set_menu === false, JSON.stringify({ h: ed.dive_drinks_by_hand, s: ed.dive_set_menu }));
  check("  the note is saved as a team note", String(ed.team_notes ?? "").includes("Drinks: Client does not want the Lemon Drop or the Mule"));

  for (const [mode, expect] of [["engine", 1950], ["keep", 1900], ["manual", 1960]] as const) {
    resetDive();
    const r = await saveDrinks([0, 1, 2, 3, 4].map((keep) => ({ keep })).concat([{ key: "craft:Poison Apple" } as never]), { mode, total: mode === "manual" ? 1960 : undefined }, "Agreed by phone", admin);
    check(`Dive Bar: a craft drink added, price "${mode}": total ${expect}`, r.ok && Number(session().booked_price?.total) === expect, JSON.stringify(r) + " total " + session().booked_price?.total);
  }
  const prev = await editDb.previewAdminEdit("s1", { signature_drinks: { drinks: [0, 1, 2, 3, 4, 5].map((keep) => ({ keep })).concat([{ key: "classic:Paloma" } as never]), note: "x" } });
  check("  adding a drink shows the price choice (priced)", prev.ok && prev.preview.priced, JSON.stringify(prev));

  resetDive();
  const classic = await saveDrinks([{ keep: 0 }, { key: "classic:Paloma" }], { mode: "keep" }, "Swap for a Paloma", admin);
  check("Dive Bar: a classic can go on too", classic.ok && (session().event_data.signature_drinks as { name: string }[]).map((d) => d.name).join(",") === "Margarita,Paloma", JSON.stringify(classic));
  check("  the shopping list follows the drinks, not the well", sheet.recipes(session().event_data as never).map((r) => r.name).join(",") === "Margarita,Paloma");
  const custom = drinks.cleanAdminDrinks({ drinks: [{ name: "House Thing", ingredients: "2 oz vodka" }], note: "x" }, "Dive Bar", {}, SET);
  const mocktail = drinks.cleanAdminDrinks({ drinks: [{ key: drinks.MOCKTAIL_KEY }], note: "x" }, "Dive Bar", {}, SET);
  check("  a custom drink is allowed for admins (with the note); the mocktail spot is not", custom.ok && !mocktail.ok);
  const choices = drinks.drinkChoices("Dive Bar");
  check("  the picker offers the craft menu and the classics, each with the note warning", choices.some((c) => c.key.startsWith("craft:")) && choices.some((c) => c.key.startsWith("classic:")) && choices.every((c) => c.warn === drinks.DIVE_SET_MENU_CHANGE));

  // A later recalculation never puts the set menu back.
  const far = diff.computeDeadlines(DATE, new Date());
  const handEd = session().event_data as never;
  const guests = diff.planUpdate(handEd, { guest_count: 150 }, { deadlines: far });
  check("Set by hand: a later change keeps the drinks (no set menu back)", !(guests.applied?.changes ?? []).some((c) => diff.isDrinkField(c.field)) && (guests.next.signature_drinks as { name: string }[]).map((d) => d.name).join(",") === "Margarita,Paloma");
  const cardOff = diff.planUpdate(handEd, { dive_menu_card: false }, { deadlines: far });
  check("  turning a menu card off does not bring the set menu back", !(cardOff.applied?.changes ?? []).some((c) => diff.isDrinkField(c.field)));
  const clientSwap = diff.planUpdate(handEd, { signature_drinks: SET }, { deadlines: far });
  check("  the client still cannot change the drinks themselves", clientSwap.diveMenuSet && !(clientSwap.applied?.changes ?? []).some((c) => diff.isDrinkField(c.field)));
  const clientCard = diff.planUpdate(handEd, { dive_menu_card: true, signature_drinks: [SET[0]] }, { deadlines: far });
  check("  or ask for a menu card over them", clientCard.diveMenuSet && !(clientCard.applied?.changes ?? []).some((c) => diff.isDrinkField(c.field)));
  const sneak = diff.planUpdate({ package: "Dive Bar", dive_set_menu: true, event_date: DATE, signature_drinks: SET } as never, { signature_drinks: [SET[0]], dive_drinks_by_hand: true }, { deadlines: far });
  check("  a client update cannot send the by hand mark", sneak.diveMenuSet && !(sneak.applied?.changes ?? []).length);
  const q = await updates.quoteEventUpdate("s1", { signature_drinks: SET });
  check("  the concierge tells the client our team set the menu", !!q?.diveMenuSet && q.diveMenuMessage === diveMenu.DIVE_MENU_BY_TEAM_MESSAGE, JSON.stringify(q?.diveMenuMessage));
  check("  update mode prompt: menu set by our team, no menu card offered", src("lib/update-prompt.ts").includes("DIVE BAR MENU SET BY OUR TEAM") && src("lib/update-prompt.ts").includes("diveDrinksByHand(eventData)"));
  check("  a set menu event still hears the set menu line", diveMenu.diveMenuSetMessage({ package: "Dive Bar", dive_set_menu: true }) === diveMenu.DIVE_MENU_SET_MESSAGE);
  const again = await saveDrinks([{ keep: 0 }, { keep: 1 }, { key: "craft:Poison Apple" }], { mode: "keep" }, "One more", admin);
  check("  an admin can edit it again", again.ok && (session().event_data.signature_drinks as unknown[]).length === 3, JSON.stringify(again));
  const leave = diff.planUpdate(session().event_data as never, { package: "Full Bar" }, { deadlines: far });
  check("  leaving Dive Bar keeps the drinks and takes the mark off", leave.next.dive_drinks_by_hand === false && (leave.next.signature_drinks as unknown[]).length === 3);
  void updatePrompt;
}

// ===== Follow ups to a8c528d: custom drinks on Dive Bar, team mode on Dive Bar, the editor easy to find =====
{
  const SET = diveMenu.diveSetMenuDrinks();
  const resetDive = () => reset({ package: "Dive Bar", signature_drinks: SET, dive_set_menu: true });
  const HOUSE = { name: "House Mule", ingredients: "2 oz vodka\n0.5 oz lime juice\nTop with ginger beer" };

  // The picker on Dive Bar today.
  const diveChoices = drinks.drinkChoices("Dive Bar");
  check("Dive Bar picker offers Dirty Martini (Classics) and Espresso Martini (craft menu)", diveChoices.some((c) => c.name === "Dirty Martini" && c.group.startsWith("Classics")) && diveChoices.some((c) => c.name === "Espresso Martini" && !c.group.startsWith("Classics")));
  check("  the picker shows Custom drink on Dive Bar (not classics only)", !diveChoices.every((c) => c.group.startsWith("Classics")) && src("app/team/admin/e/[id]/drinks-editor.tsx").includes('!choices.every((c) => c.group.startsWith("Classics")) && <option value="custom">'));

  // 1. Custom drinks on Dive Bar, admins and managers only.
  resetDive();
  const noNote = await saveDrinks([0, 1, 2, 3, 4].map((keep) => ({ keep })).concat([HOUSE as never]), { mode: "keep" }, "", manager);
  check("Dive Bar custom drink without a note is refused (the same warning)", !noNote.ok && (noNote.ok ? "" : noNote.error).includes(drinks.DIVE_SET_MENU_CHANGE));
  for (const [mode, expect] of [["engine", 1950], ["keep", 1900], ["manual", 1940]] as const) {
    resetDive();
    const r = await saveDrinks([0, 1, 2, 3, 4].map((keep) => ({ keep })).concat([HOUSE as never]), { mode, total: mode === "manual" ? 1940 : undefined }, "Client's own recipe, agreed", manager);
    const last = (session().event_data.signature_drinks as Record<string, unknown>[]).at(-1)!;
    check(`  custom drink saved on Dive Bar, price "${mode}": total ${expect}`, r.ok && last.name === "House Mule" && last.is_custom === true && Number(session().booked_price?.total) === expect, JSON.stringify(r) + " " + session().booked_price?.total);
  }
  check("  marked set by hand, the recipe kept with its amounts", session().event_data.dive_drinks_by_hand === true && JSON.stringify(session().event_data.signature_drinks).includes("0.5 oz lime juice"));
  check("  the bartender recipes show it", sheet.recipes(session().event_data as never).some((r) => r.name === "House Mule"));
  const mockRecipe = drinks.cleanAdminDrinks({ drinks: [{ name: "Virgin Mule", ingredients: "ginger beer", is_mocktail: true }], note: "x" }, "Dive Bar", {}, SET);
  check("  no mocktail recipes on Dive Bar either", !mockRecipe.ok);
  const farD = diff.computeDeadlines(DATE, new Date());
  const clientCustom = diff.planUpdate({ package: "Dive Bar", dive_set_menu: true, event_date: DATE, signature_drinks: SET } as never, { signature_drinks: [...SET, { name: "House Mule", ingredients: ["2 oz vodka"], is_custom: true }] }, { deadlines: farD });
  check("  clients still cannot add one", clientCustom.diveMenuSet && !(clientCustom.applied?.changes ?? []).length);

  // 2. Team mode on Dive Bar: the admin rule.
  resetDive();
  const teamNoNote = await team.teamApplyUpdate({ session: session() as never, partial: { signature_drinks: SET.slice(0, 4) }, staff: manager as never, priceChoice: undefined, teamNote: "", origin });
  check("Team mode Dive Bar drink change asks for the note first", teamNoNote.kind === "refused" && teamNoNote.reason === team.DIVE_NOTE_NEEDED && (session().event_data.signature_drinks as unknown[]).length === 5, JSON.stringify(teamNoNote));
  const teamOff = await team.teamApplyUpdate({ session: session() as never, partial: { signature_drinks: SET.slice(0, 4) }, staff: manager as never, priceChoice: undefined, teamNote: "No Moscow Mule, client asked", origin });
  check("  with a note it saves: a set menu drink off", teamOff.kind === "saved" && (session().event_data.signature_drinks as unknown[]).length === 4, JSON.stringify(teamOff));
  check("  marked set by hand, the note on the team notes", session().event_data.dive_drinks_by_hand === true && session().event_data.dive_set_menu === false && String(session().event_data.team_notes).includes("Drinks: No Moscow Mule, client asked"));
  check("  nothing to the client", !calls.some((c) => c.body.phone === "+12145550199"));
  const withCustom = [...(session().event_data.signature_drinks as unknown[]), { name: "Espresso Martini", base_spirit: "vodka", ingredients: ["2 oz vodka", "1 oz coffee liqueur", "1 oz fresh espresso"] }, { name: "House Mule", base_spirit: "vodka", ingredients: ["2 oz vodka", "Top with ginger beer"], is_custom: true }];
  const ask = await team.teamApplyUpdate({ session: session() as never, partial: { signature_drinks: withCustom }, staff: manager as never, priceChoice: undefined, teamNote: "Added two for the client", origin });
  check("  drinks past what the event has: the price choice is asked in chat", ask.kind === "ask_price" && ask.standard === 100 && (session().event_data.signature_drinks as unknown[]).length === 4, JSON.stringify(ask));
  const kept = await team.teamApplyUpdate({ session: session() as never, partial: { signature_drinks: withCustom }, staff: manager as never, priceChoice: { mode: "keep" }, teamNote: "Added two for the client", origin });
  check("  then saved with the choice (keep): a craft drink and a custom drink on", kept.kind === "saved" && (session().event_data.signature_drinks as unknown[]).length === 6 && Number(session().booked_price?.total) === 1900, JSON.stringify(kept) + " " + session().booked_price?.total);
  const fullBar = (() => { reset(); return team.teamDrinksPartial(session().event_data, { signature_drinks: [MULE] }, ""); })();
  check("  other packages need no note in team mode", fullBar.ok && !("dive_drinks_by_hand" in (fullBar.ok ? fullBar.partial : {})));
  const diveEd = { package: "Dive Bar", dive_set_menu: true, event_date: DATE, signature_drinks: SET } as never;
  const teamPrompt = updatePrompt.buildUpdatePrompt(diveEd, 1, farD, { teamMode: true });
  const clientPrompt = updatePrompt.buildUpdatePrompt(diveEd, 1, farD, {});
  check("  team mode prompt: the client set menu rule is left out, the team rule applies", !teamPrompt.includes("DIVE BAR SET MENU:") && teamPrompt.includes("DIVE BAR IN TEAM MODE") && team.teamPromptSection(manager).includes("DIVE BAR IN TEAM MODE"));
  check("The plain client link is unchanged: the set menu rule stays", clientPrompt.includes("DIVE BAR SET MENU:") && !clientPrompt.includes("DIVE BAR IN TEAM MODE"));
  const route = src("app/api/chat/route.ts");
  check("  only a signed in admin or manager gets team mode (teamMode from the session check)", route.includes("teamMode: !!team") && route.includes("const team = partner ? null : await teamChatStaff("));
  check("  a client quote stays the client path", route.includes(": quoteEventUpdate(session.id, input)"));

  // 3. The drinks editor easy to find.
  const editor = src("app/team/admin/e/[id]/drinks-editor.tsx");
  const details = src("app/team/e/[id]/event-details.tsx");
  const page = src("app/team/admin/e/[id]/page.tsx");
  check("The editor opens from a clear \"Add or remove drinks\" button (no small Edit)", editor.includes(">\n            Add or remove drinks\n") && !/>\s*Edit\s*</.test(editor) && editor.includes("border-2 border-[#B5845A] bg-white"));
  check("  at the top right of the Details Drinks card (in the heading row)", /justify-between[^\n]*\n\s*<h3[\s\S]{0,900}?\{editor && <div className="contents">\{editor\}<\/div>\}\s*<\/div>/.test(details));
  check("  the same button on the Shopping list's Drinks block heading", /data-drinks-block>\s*<div className="flex flex-wrap items-start justify-between gap-2">\s*<h2[^>]*>Drinks<\/h2>\s*<div className="contents">\{drinksEditor\}<\/div>/.test(page));
  check("  Remove on each drink, on the drink name line, with one confirm", /\{d\.name\}<\/span>\s*\{remove\?\.\(i, d\.name\)\}/.test(details) && page.includes("remove={drinkTools && v.drinks.length === drinkTools.count ? (i, name) => <RemoveDrink") && editor.includes("Remove {name} from this event?"));
  check("  an \"Add a drink\" button under the list", /<\/ul>\s*\{add && <div className="mt-3">\{add\}<\/div>\}/.test(details) && page.includes('trigger="add" addLook="button"') && editor.includes('addLook === "button" ? "min-h-[44px] rounded-lg border-2'));
  check("  the other link reads \"Edit recipe wording\"", details.includes(">\n              Edit recipe wording\n") && !details.includes("Edit a recipe&apos;s wording"));
  check("  the bartender view gets none of it (props only from the manager page)", !src("app/team/e/[id]/event-tabs.tsx").includes("RemoveDrink"));
}

// ===== Hard refusals that stay =====
{
  const boCraft = drinks.cleanAdminDrinks({ drinks: [{ key: "craft:Poison Apple" }], note: "client asked" }, "Bartender Only", { pricingModel: "service_fee" }, []);
  check("Bartender Only classics only: still refused, even with a note", !boCraft.ok);
  const boMock = drinks.cleanAdminDrinks({ drinks: [{ key: drinks.MOCKTAIL_KEY }], note: "client asked" }, "Bartender Only", { pricingModel: "service_fee" }, []);
  check("  no mocktails on Bartender Only, even with a note", !boMock.ok);
  const recipe = drinks.cleanAdminDrinks({ drinks: [{ name: "Virgin Mule", ingredients: "ginger beer, lime", is_mocktail: true }], note: "client asked" }, "Full Bar", {}, []);
  check("No mocktail recipes: still refused, even with a note", !recipe.ok);
  reset({ package: "Bartender Only" });
  db.sessions[0].pricing_model = "service_fee";
  const wedding = editDb.bartenderOnlyWedding({ event_type: "Wedding" }, session() as never);
  check("Bartender Only is not for weddings: still refused", !!wedding);
}

// ===== Screen text and privacy =====
{
  const files = ["app/team/admin/e/[id]/request-card.tsx", "app/team/admin/e/[id]/drinks-editor.tsx", "lib/client-requests.ts", "lib/team/team-chat.ts", "lib/team/admin-drinks.ts", "lib/dive-menu.ts", "app/team/e/[id]/event-details.tsx"];
  const strings = files.flatMap((f) => (src(f).match(/>[^<>{}]*[A-Za-z][^<>{}]*</g) ?? []).concat(src(f).match(/"[A-Z][^"]{8,}"/g) ?? []));
  const hyph = strings.filter((s) => /[A-Za-z]-[A-Za-z]/.test(s) && !/https?:|data-|aria-|-\[|text-|bg-|px-|py-|Content-Type/.test(s));
  check("No hyphens in screen text", hyph.length === 0, hyph.slice(0, 5).join(" | "));
  const bartenderPages = ["app/team/e/[id]/event-tabs.tsx"].map(src).join("\n");
  check("The bartender view never gets the drinks editor or request cards", !bartenderPages.includes("DrinksEditor") && !bartenderPages.includes("RequestCard"));
  check("The request cards live on the admin view only", src("app/team/admin/e/[id]/client-list-panel.tsx").includes("RequestCard") && src("app/api/team/admin/client-list/route.ts").includes("isAdminRole(staff.role)"));
}

quiet(`\n${total - failed} of ${total} passed`);
process.exit(failed ? 1 : 0);
