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

// ===== Screen text and privacy =====
{
  const files = ["app/team/admin/e/[id]/request-card.tsx", "app/team/admin/e/[id]/drinks-editor.tsx", "lib/client-requests.ts", "lib/team/team-chat.ts", "lib/team/admin-drinks.ts"];
  const strings = files.flatMap((f) => (src(f).match(/>[^<>{}]*[A-Za-z][^<>{}]*</g) ?? []).concat(src(f).match(/"[A-Z][^"]{8,}"/g) ?? []));
  const hyph = strings.filter((s) => /[A-Za-z]-[A-Za-z]/.test(s) && !/https?:|data-|aria-|-\[|text-|bg-|px-|py-|Content-Type/.test(s));
  check("No hyphens in screen text", hyph.length === 0, hyph.slice(0, 5).join(" | "));
  const bartenderPages = ["app/team/e/[id]/event-tabs.tsx"].map(src).join("\n");
  check("The bartender view never gets the drinks editor or request cards", !bartenderPages.includes("DrinksEditor") && !bartenderPages.includes("RequestCard"));
  check("The request cards live on the admin view only", src("app/team/admin/e/[id]/client-list-panel.tsx").includes("RequestCard") && src("app/api/team/admin/client-list/route.ts").includes("isAdminRole(staff.role)"));
}

quiet(`\n${total - failed} of ${total} passed`);
process.exit(failed ? 1 : 0);
