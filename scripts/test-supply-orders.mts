// Order receipts: reading (never guessing), adding up, "Needs a look",
// Confirm anyway, card numbers, duplicates, spreading tax and fees, splitting
// a line across events, remembered matches, Item costs, the Business rule
// (actual versus estimate, never counted twice), and that staff and clients
// never see any of it. Every receipt here is made up.
// Run: node --no-warnings scripts/test-supply-orders.mts

import { readdirSync, statSync } from "node:fs";
import { addDays, check, done, event, src } from "./team-harness.mts";

const { db, objects, putObject, missingTables } = await import("./fake-supabase.mts");
const time = await import("../lib/team/time.ts");
const so = await import("../lib/team/supply-orders.ts");
const sodb = await import("../lib/team/supply-orders-db.ts");
const biz = await import("../lib/team/business.ts");
const bizDb = await import("../lib/team/business-db.ts");
const sheetDb = await import("../lib/order-sheet-db.ts");
const scDb = await import("../lib/team/supply-costs-db.ts");
const staffList = await import("../lib/team/staff-list-db.ts");

const fees0 = { delivery: 0, tip: 0, bag: 0, other: 0 };

// ----- Money, card numbers, cleaning what the AI read -----
check("Prices read with $, commas, minus and brackets", so.moneyCents("$1,299.50") === 129950 && so.moneyCents("-3.00") === -300 && so.moneyCents("(2.50)") === -250 && so.moneyCents("4.00-") === -400 && so.moneyCents("abc") === null && so.moneyCents("") === null && so.moneyCents(12.5) === 1250);
check("A full card number keeps only its last four", so.scrubCard("Paid with 4111 1111 1111 1234") === "Paid with 1234" && so.scrubCard("4111-1111-1111-9876") === "9876" && so.scrubCard("4111111111119999") === "9999");
check("Short numbers are left alone", so.scrubCard("Visa ending 1234, 12 ct") === "Visa ending 1234, 12 ct");
check("Payment label: nickname and last four only", so.cleanPaymentLabel("Business Visa 4111111111111234") === "Business Visa 1234");
const fixture = {
  store: "Corner Market",
  date: "11/28/2026",
  payment: "MC 5500 0000 0000 0004",
  subtotal: 30.0,
  tax: 2.48,
  fees: { delivery: 5, tip: null, bag: 0.1, other: null },
  total: 37.58,
  lines: [
    { text: "LIME JCE 32OZ", readable: true, kind: "item", brand: "", size: "32 oz", quantity: 2, unit_price: 6, line_total: 12, applies_to_previous: false, order_wide: false, product_id: "nope" },
    { text: "INST SAVINGS", readable: true, kind: "discount", brand: "", size: "", quantity: 1, unit_price: null, line_total: 2, applies_to_previous: true, order_wide: false, product_id: null },
    { text: "", readable: false, kind: "item", brand: "", size: "", quantity: 1, unit_price: null, line_total: 9.99, applies_to_previous: false, order_wide: false, product_id: null },
    { text: "PACKING TAPE card 4111111111111111", readable: true, kind: "item", brand: "", size: "", quantity: 1, unit_price: 20, line_total: 20, applies_to_previous: false, order_wide: false, product_id: null },
  ],
};
const read = so.cleanRead(fixture, new Set(["p1"]));
check("Header read: store, date, fees, total", read.storeName === "Corner Market" && read.orderDate === "2026-11-28" && read.taxCents === 248 && read.fees.delivery === 500 && read.fees.bag === 10 && read.fees.tip === 0 && read.totalCents === 3758);
check("Card number in the payment is cut to the last four", read.paymentLabel === "MC 0004");
check("Never guess: an unreadable line is Could not read with a blank price", read.lines[2].kind === "unreadable" && read.lines[2].rawText === so.COULD_NOT_READ && read.lines[2].lineCents === null && read.lines[2].unitCents === null);
check("Discounts turn negative and follow the item above when printed under it", read.lines[1].lineCents === -200 && read.lines[1].attached && !read.lines[1].spread);
check("Card numbers are scrubbed from line text too", read.lines[3].rawText === "PACKING TAPE card 1111");
check("A product id not on the list is dropped", read.lines[0].suggestion === null && so.cleanRead({ lines: [{ text: "x", readable: true, line_total: 1, product_id: "p1" }] }, new Set(["p1"])).lines[0].suggestion === "p1");
check("Dates: ISO, US, and two digit years; nonsense is null", so.cleanDate("2026-11-30") === "2026-11-30" && so.cleanDate("11/30/26") === "2026-11-30" && so.cleanDate("13/40/2026") === null && so.cleanDate("soon") === null);

// ----- Adding up and Needs a look -----
const T = (lines: (number | null)[], tax: number, total: number | null, f = fees0) => so.checkTotals({ taxCents: tax, fees: f, totalCents: total }, lines.map((c) => ({ kind: "item" as const, lineCents: c })));
check("Lines plus tax plus fees equal the total: it adds up", T([1000, 2000], 248, 3248).addsUp && !T([1000, 2000], 248, 3248).needsLook);
check("Fees count toward the total", T([1000], 0, 1510, { delivery: 500, tip: 0, bag: 10, other: 0 }).addsUp);
const off = T([1000, 2000], 248, 3300);
check("Off by any amount: Needs a look, with the difference shown", off.needsLook && off.differenceCents === 52 && off.reason === "Off by $0.52");
const unread = T([1000, null], 0, 1000);
check("A line that could not be read: Needs a look", unread.needsLook && unread.unreadable === 1 && unread.reason === "1 line could not read");
check("No total: Needs a look", T([1000], 0, null).needsLook && T([1000], 0, null).reason === "No total");
check("Discounts count as negative lines", so.checkTotals({ taxCents: 0, fees: fees0, totalCents: 800 }, [{ kind: "item", lineCents: 1000 }, { kind: "discount", lineCents: -200 }]).addsUp);

// ----- Spreading tax and fees -----
check("Proportional shares add up exactly", so.proportional([1, 1, 1], 100).join() === "34,33,33" && so.proportional([300, 100], -40).join() === "-30,-10" && so.proportional([0, 0], 7).join() === "7,0");
const sp = so.spreadShares(
  [
    { id: "a", kind: "item", lineCents: 1200, attached: false, spread: false },
    { id: "a2", kind: "discount", lineCents: -200, attached: true, spread: false },
    { id: "b", kind: "item", lineCents: 3000, attached: false, spread: false },
    { id: "c", kind: "discount", lineCents: -400, attached: false, spread: true },
  ],
  { taxCents: 300, fees: { delivery: 500, tip: 0, bag: 0, other: 0 } }
);
check("Tax and fees spread by price, attached discounts folded into their item", sp.get("a") === 100 && sp.get("b") === 300 && sp.get("a2") === 0 && sp.get("c") === 0, JSON.stringify([...sp]));
check("The shares add up to tax plus fees less the order wide discount", [...sp.values()].reduce((a, b) => a + b, 0) === 400);

// ----- Splitting a line across events -----
const al = so.allocateLine(6, 6000, [
  { sessionId: "e1", lineRef: "k:vodka", quantity: 4 },
  { sessionId: "e2", lineRef: "k:vodka", quantity: 2 },
]);
check("6 bottles: 4 to one event, 2 to another, cost by quantity", al.length === 2 && al[0].cents === 4000 && al[1].cents === 2000);
const left = so.allocateLine(6, 1000, [{ sessionId: "e1", lineRef: null, quantity: 4 }]);
check("What is left over goes to General stock", left.length === 2 && left[1].sessionId === null && left[1].quantity === 2 && left[0].cents + left[1].cents === 1000 && left[0].cents === 667);
check("No splits at all: the whole line is General stock", so.allocateLine(3, 999, []).map((s) => `${s.sessionId}:${s.cents}`).join() === "null:999");
check("Splits over the quantity are refused", so.checkSplits(6, [{ sessionId: "e1", lineRef: null, quantity: 5 }, { sessionId: "e2", lineRef: null, quantity: 2 }])!.includes("more than"));
const plan = so.confirmPlan(
  [
    { id: "a", kind: "item", lineCents: 1200, attached: false, spread: false, quantity: 2, splits: [{ sessionId: "e1", lineRef: "k:lime", quantity: 2 }] },
    { id: "a2", kind: "discount", lineCents: -200, attached: true, spread: false, quantity: 1, splits: [] },
    { id: "b", kind: "item", lineCents: 3000, attached: false, spread: false, quantity: 3, splits: [{ sessionId: "e1", lineRef: null, quantity: 1 }, { sessionId: "e2", lineRef: null, quantity: 1 }] },
    { id: "d", kind: "difference", lineCents: 52, attached: false, spread: false, quantity: 1, splits: [] },
  ],
  { taxCents: 300, fees: { delivery: 500, tip: 0, bag: 0, other: 0 } }
);
check("Confirm: every split adds up to the lines plus tax plus fees plus the difference", plan.splits.reduce((n, s) => n + s.cents, 0) === 1200 - 200 + 3000 + 300 + 500 + 52);
check("Each event carries its share of tax and fees", plan.splits.find((s) => s.lineId === "a")!.cents === 1000 + 200 && plan.splits.filter((s) => s.lineId === "b").map((s) => s.cents).join() === "1200,1200,1200");
check("The Unexplained difference sits in General stock", plan.splits.find((s) => s.lineId === "d")!.sessionId === null);

// ----- Duplicates -----
const base = { id: "o1", storeId: "sams", storeName: "Sam's Club", orderDate: "2026-11-28", totalCents: 12345 };
check("Same store, date and total: a likely duplicate", so.findDuplicate({ ...base, id: "o2" }, [base])?.id === "o1");
check("A different total, date or store is not", !so.findDuplicate({ ...base, id: "o2", totalCents: 12346 }, [base]) && !so.findDuplicate({ ...base, id: "o2", orderDate: "2026-11-29" }, [base]) && !so.findDuplicate({ ...base, id: "o2", storeId: "amazon", storeName: "Amazon" }, [base]));
check("An order is never its own duplicate; missing facts never match", !so.findDuplicate(base, [base]) && !so.findDuplicate({ ...base, id: "o2", totalCents: null }, [{ ...base, totalCents: null }]));
check("Store names match when neither has a store picked", so.findDuplicate({ ...base, id: "o2", storeId: null, storeName: "corner market!" }, [{ ...base, storeId: null, storeName: "Corner Market" }])?.id === "o1");

// ----- Matching and suggestions -----
const products = [
  { id: "p1", name: "Lime juice", brand: "", size: "32 oz", store: "", aliases: [] },
  { id: "p2", name: "Vodka", brand: "Tito's", size: "1.75 L", store: "", aliases: [] },
];
check("Name match: every word of the product in the line", so.nameMatch("LIME JUICE 32OZ", "", products)?.id === "p1" && so.nameMatch("TITOS VODKA 1.75L", "", products)?.id === "p2" && so.nameMatch("PAPER TOWELS", "", products) === null);
const lines = [
  { sessionId: "e2", eventTitle: "B", eventDay: "2026-12-05", ref: "k:lj", name: "Lime juice", quantity: "3 bottles", store: "sams", ordered: false, fromSupply: false },
  { sessionId: "e1", eventTitle: "A", eventDay: "2026-12-02", ref: "k:lj", name: "Lime Juice", quantity: "4 bottles", store: "sams", ordered: true, fromSupply: false },
  { sessionId: "e3", eventTitle: "C", eventDay: "2026-12-30", ref: "k:lj", name: "Lime juice", quantity: "4", store: "sams", ordered: false, fromSupply: false },
  { sessionId: "e4", eventTitle: "D", eventDay: "2026-12-03", ref: "k:lj", name: "Lime juice", quantity: "4", store: "walmart", ordered: false, fromSupply: false },
];
const sug = so.suggestEvents(products[0], 6, { storeId: "sams", orderDate: "2026-11-30", today: "2026-11-30" }, lines);
check("Events suggested: same product, same store, within two weeks, soonest first", sug.map((s) => `${s.sessionId}:${s.quantity}`).join() === "e1:4,e2:2");

// ----- Item costs -----
check("Sizes read as ounces or a count", Math.round(so.sizeAmount("1.75 L")!.amount) === 59 && so.sizeAmount("32 oz")!.amount === 32 && so.sizeAmount("50 ct")!.unit === "count" && so.sizeAmount("each") === null);
const ic = so.itemCost([
  { orderId: "a", orderDate: "2026-10-01", confirmedAt: "1", store: "Sam's", quantity: 2, cents: 1000, size: "32 oz" },
  { orderId: "b", orderDate: "2026-11-01", confirmedAt: "2", store: "Sam's", quantity: 1, cents: 500, size: "32 oz" },
  { orderId: "c", orderDate: "2026-11-20", confirmedAt: "3", store: "Sam's", quantity: 1, cents: 650, size: "32 oz" },
])!;
check("Last, average, times bought, last date", ic.lastCents === 650 && ic.averageCents === 550 && ic.times === 3 && ic.lastOn === "2026-11-20");
check("Cost per ounce where the size is known", ic.perUnit === "$0.20 per oz");
check("15% or more over the average gets a note", ic.alert === "Last price is 18% over the average" && so.itemCost([{ orderId: "a", orderDate: "2026-10-01", confirmedAt: "1", store: "", quantity: 1, cents: 500, size: "" }, { orderId: "b", orderDate: "2026-11-01", confirmedAt: "2", store: "", quantity: 1, cents: 540, size: "" }])!.alert === null);

// ----- Business: actual versus estimate, never twice -----
const costed = [
  { ref: "k:a", estimateCents: 1000, fromSupply: false },
  { ref: "k:b", estimateCents: 2000, fromSupply: false },
  { ref: "k:c", estimateCents: null, fromSupply: false },
  { ref: "k:s", estimateCents: 300, fromSupply: true },
];
check("No confirmed orders: the plain estimate rule", biz.suppliesWithOrders({ cents: 0, byRef: {} }, costed, 100, 50, null) === null && biz.suppliesWithOrders(null, costed, 100, 50, null) === null);
const part = biz.suppliesWithOrders({ cents: 1500, byRef: { "k:a": 1500 } }, costed, 100, 40, null)!;
check("Partly covered: actual for the covered line plus the estimate for the rest, labeled Partly actual", part.method === "partly_actual" && part.cents === 1500 + 2000 + 300 + Math.round((100 * 40) / 4), JSON.stringify(part));
check("The covered line's estimate is not added as well", part.cents! - 1500 === 2000 + 300 + 1000 - 0 - 0);
const full = biz.suppliesWithOrders({ cents: 4800, byRef: { "k:a": 1500, "k:b": 2100, "k:c": 1200 } }, costed, 100, 40, null)!;
check("Covered (supply store lines aside): Actual, with only the supply line estimated", full.method === "actual" && full.cents === 4800 + 300);
const withReceipt = biz.suppliesWithOrders({ cents: 4800, byRef: { "k:a": 1500, "k:b": 2100, "k:c": 1200 } }, costed, 100, 40, { cents: 900, count: 1 })!;
check("Approved Supplies receipts add on top, with the note to check they do not repeat an order", withReceipt.cents === 4800 + 300 + 900 && withReceipt.note.includes(biz.REPEAT_NOTE));
check("General stock spend (not tied to an event) never reaches an event", full.cents === 4800 + 300);
const noPerGuest = biz.suppliesWithOrders({ cents: 1500, byRef: { "k:a": 1500 } }, costed, null, 40, null)!;
check("An uncovered line with no cost and no per guest estimate asks for one", noPerGuest.cents === null && noPerGuest.method === "missing");

// ----- From the database -----
const today = time.todayIn("America/Chicago");
const admin = { id: "a1", name: "Kenneth Smith", phone: "+12145550100", role: "admin" as const, active: true };
const mgr = { id: "m1", name: "Pat Manager", phone: "+12145550101", role: "manager" as const, active: true };
const bar = { id: "b1", name: "Jordan Lee", phone: "+12145550111", role: "bartender" as const, active: true };
for (const k of Object.keys(db)) delete db[k];
objects.clear();
db.sessions = [event("f1", addDays(today, 5), "1 Elm St, Dallas, TX", { signature_drinks: ["Margarita"] }, { team_market: "dallas", booked_price: { total: 1800, gratuity: 180, deposit_paid: 150 } })];
db.staff = [admin, mgr, bar].map((s) => ({ ...s }));
for (const k of ["supply_catalog", "supply_orders", "supply_order_files", "supply_order_lines", "supply_order_splits", "supply_match_memory", "event_assignments", "staff_pay_rates", "staff_profiles", "assignment_mileage", "time_punches", "time_approvals", "time_edits", "time_reopens", "team_hidden_events", "team_settings", "event_finance", "event_other_costs", "event_receipts", "payroll_reimbursements", "order_sheet_lines", "order_sheet_meta", "staff_list_answers"]) db[k] = [];
db.event_assignments = [{ id: "x1", session_id: "f1", staff_id: "b1", status: "accepted" }];
const s = db.sessions[0] as never;
const view = await sheetDb.getSheetView(s);
const buy = scDb.buyLines(view).filter((l) => /^\d/.test(l.quantity));
const target = buy[0];
check("The test event has a Shopping list line to match", !!target, JSON.stringify(buy.slice(0, 3)));

check("A bartender cannot add an order", !(await sodb.orderAction(bar as never, { action: "create" })).ok);
check("A bartender sees no orders and no files", (await sodb.listOrders(bar as never)).orders.length === 0 && (await sodb.orderFileUrl(bar as never, "x", "y")) === null);

missingTables.add("supply_orders");
const early = await sodb.orderAction(mgr as never, { action: "create" });
check("Before the migration: a plain message, nothing breaks", !early.ok && early.status === 503 && (await sodb.listOrders(admin as never)).ready === false);
missingTables.delete("supply_orders");

// A manager adds a receipt: a photo and pasted text.
const created = await sodb.orderAction(mgr as never, { action: "create", eventId: "f1" });
check("A manager starts an order", created.ok && !!created.id);
const orderId = created.ok ? created.id! : "";
check("Only photos and PDFs upload", !(await sodb.orderAction(mgr as never, { action: "startFile", orderId, type: "text/html", size: 10 })).ok && !(await sodb.orderAction(mgr as never, { action: "startFile", orderId, type: "image/jpeg", size: 11 * 1024 * 1024 })).ok);
const st = await sodb.orderAction(mgr as never, { action: "startFile", orderId, type: "image/jpeg", size: 2000 });
check("A photo gets a one time upload link to the private bucket", st.ok && !!st.uploadUrl && st.uploadUrl.includes("order-receipts/orders/"));
const fileRow = db.supply_order_files.find((f) => f.id === (st.ok ? st.fileId : "")) as { path: string; id: string };
putObject("order-receipts", fileRow.path, 2000, "image/jpeg");
check("The stored file is checked", (await sodb.orderAction(mgr as never, { action: "doneFile", orderId, fileId: fileRow.id })).ok && (db.supply_order_files[0] as { status: string }).status === "stored");
check("Pasted text is saved as a file", (await sodb.orderAction(mgr as never, { action: "pasteText", orderId, text: "Order 123 confirmation from Corner Market" })).ok && db.supply_order_files.length === 2);
check("Signed links only for admins and managers", (await sodb.orderFileUrl(mgr as never, orderId, fileRow.id))?.startsWith("https://signed.test/orders/") && (await sodb.orderFileUrl(bar as never, orderId, fileRow.id)) === null);

// The AI reads it (made up answer).
const reply = (total: number, extra: Record<string, unknown>[] = []) => ({
  store: "Corner Market",
  date: today,
  payment: "Visa 4111111111111234",
  subtotal: null,
  tax: 1.0,
  fees: { delivery: 2, tip: null, bag: null, other: null },
  total,
  lines: [
    { text: target.name.toUpperCase(), readable: true, kind: "item", brand: "", size: "", quantity: 6, unit_price: 2, line_total: 12, applies_to_previous: false, order_wide: false, product_id: null },
    { text: "PACKING TAPE", readable: true, kind: "item", brand: "", size: "", quantity: 1, unit_price: 5, line_total: 5, applies_to_previous: false, order_wide: false, product_id: null },
    ...extra,
  ],
});
let sent: { files: number; products: number } | null = null;
sodb.orderReader.read = async (files, prods) => ((sent = { files: files.length, products: prods.length }), reply(21));
const r1 = await sodb.orderAction(mgr as never, { action: "read", orderId });
const o1 = () => db.supply_orders.find((o) => o.id === orderId) as Record<string, unknown>;
check("Reading sends every file and the product list", r1.ok && sent!.files === 2 && sent!.products > 0, JSON.stringify(r1));
check("Read: Waiting for review, header saved, card cut to last four", o1().status === "waiting" && o1().total_cents === 2100 && o1().payment_label === "Visa 1234" && o1().tax_cents === 100 && o1().delivery_cents === 200);
const l1 = () => (db.supply_order_lines as Record<string, unknown>[]).filter((l) => l.order_id === orderId).sort((a, b) => Number(a.position) - Number(b.position));
check("The Shopping list item is suggested by name", l1()[0].list_item === target.name && l1()[0].match_from === "name");
const autoSplit = (db.supply_order_splits as Record<string, unknown>[]).filter((x) => x.order_id === orderId);
check("The event is suggested for the line, from its Shopping list", autoSplit.length === 1 && autoSplit[0].session_id === "f1" && autoSplit[0].line_ref === target.ref);

let page = (await sodb.orderPage(mgr as never, orderId))!;
check("The review page loads for a manager, without catalog costs", !!page && !page.canConfirm && !JSON.stringify(page.products).includes("cost"));
check("Nothing counts before Confirm", (await sodb.orderActualFor(admin as never, "f1"))!.cents === 0);

// The manager matches the tape and saves.
const linesIn = page.order.lines.map((l) => ({ ...l, lineCents: l.lineCents === null ? null : (l.lineCents / 100).toFixed(2), notItem: l.rawText === "PACKING TAPE" ? true : l.notItem, splits: l.splits.map((x) => ({ sessionId: x.sessionId, lineRef: x.lineRef, quantity: x.quantity })) }));
const listNames = Object.fromEntries(page.products.filter((p) => p.id.startsWith(so.LIST_PREFIX)).map((p) => [p.id, p.name]));
check("A manager saves the matching", (await sodb.orderAction(mgr as never, { action: "save", orderId, listNames, lines: linesIn })).ok && l1()[1].not_item === true);
check("A manager cannot confirm", !(await sodb.orderAction(mgr as never, { action: "confirm", orderId })).ok);

// Off by $1.00: Needs a look; Confirm refused; Confirm anyway needs a note.
const c1 = await sodb.orderAction(admin as never, { action: "confirm", orderId });
check("Off by $1.00: Confirm is refused, saying why", !c1.ok && c1.error.includes("off by $1.00"), JSON.stringify(c1));
check("Confirm anyway needs a note", !(await sodb.orderAction(admin as never, { action: "confirmAnyway", orderId, note: " " })).ok);
check("A manager cannot Confirm anyway", !(await sodb.orderAction(mgr as never, { action: "confirmAnyway", orderId, note: "Store fee" })).ok);
const c2 = await sodb.orderAction(admin as never, { action: "confirmAnyway", orderId, note: "Store added a fee" });
check("An admin confirms anyway with a note", c2.ok && o1().status === "confirmed" && o1().confirm_note === "Store added a fee", JSON.stringify(c2));
const diff = l1().find((l) => l.kind === "difference")!;
check("The difference is its own line, Unexplained difference, in General stock", diff.raw_text === so.UNEXPLAINED && diff.line_cents === 100 && (db.supply_order_splits as Record<string, unknown>[]).some((x) => x.line_id === diff.id && x.session_id === null && x.cents === 100));
check("The order keeps the Needs a look label after Confirm", o1().needs_look_cents === 100 && (await sodb.listOrders(admin as never)).orders.find((o) => o.id === orderId)!.needsLook);
const splits = (db.supply_order_splits as Record<string, unknown>[]).filter((x) => x.order_id === orderId);
check("The splits add up to what was charged", splits.reduce((n, x) => n + Number(x.cents), 0) === 2100);
const cat = db.supply_catalog.find((c) => c.product === target.name) as Record<string, unknown> | undefined;
check("The Shopping list item became a catalog row, with the price paid", !!cat && cat.cost_cents === 200 && cat.last_paid_cents === 200);
check("The match is remembered for next time", db.supply_match_memory.some((m) => m.catalog_id === cat?.id) && db.supply_match_memory.some((m) => m.not_item === true));
const after = await sheetDb.getSheetView(s);
check("The matching Shopping list line is marked ordered", after.sheet.sections.flatMap((x) => x.lines).find((l) => l.ref === target.ref)!.ordered);

// Business, admins only.
const actual = (await sodb.orderActualFor(admin as never, "f1"))!;
const lineShare = Math.round((12 * 300) / 17);
check("The event carries the line plus its share of tax and fees", actual.byRef[target.ref] === 1200 + lineShare && actual.cents === 1200 + lineShare, JSON.stringify(actual));
check("Managers get no paid prices", (await sodb.orderActualFor(mgr as never, "f1")) === null);
const b = (await bizDb.eventBusinessFor(admin as never, s))!;
check("Business shows Supplies, actual next to Supplies, estimate", b.business.suppliesCompare?.actualCents === actual.cents && b.business.suppliesCompare.estimateCents !== undefined);
const sup = b.business.costs.find((c) => c.key === "supplies")!;
check("Partly actual: the covered line is actual and the rest is estimated, never twice", b.business.supplies === "partly_actual" || b.business.supplies === "missing", `${b.business.supplies} ${sup.note}`);
db.team_settings = [{ key: "business_supplies_per_guest", value: { full: 200 } }];
const b2 = (await bizDb.eventBusinessFor(admin as never, s))!;
const sup2 = b2.business.costs.find((c) => c.key === "supplies")!;
const uncovered = b2.supplies!.lines - 1;
const noCost = Object.entries(b2.supplies!.byRef).filter(([ref, c]) => ref !== target.ref && !c).length;
const restKnown = Object.entries(b2.supplies!.byRef).filter(([ref, c]) => ref !== target.ref && c).reduce((n, [, c]) => n + c!.cents, 0);
check("Supplies = actual + estimate for the uncovered lines", b2.business.supplies === "partly_actual" && sup2.cents === actual.cents + restKnown + Math.round((200 * 80 * noCost) / b2.supplies!.lines) && uncovered > 0, `${sup2.cents} ${sup2.note}`);
check("The estimate uses the last price paid once a product has one", b2.supplies!.byRef[target.ref]?.paid === true && b2.supplies!.byRef[target.ref]!.unitCents === 200);
check("A hand entered amount still wins", (await bizDb.saveEventBusiness(admin as never, "f1", { action: "supplies", amount: "50" })).ok && (await bizDb.eventBusinessFor(admin as never, s))!.business.costs.find((c) => c.key === "supplies")!.cents === 5000);
db.event_finance = [];

// Item costs, admins only.
check("Managers get no Item costs", (await sodb.itemCosts(mgr as never)) === null);
const ic2 = (await sodb.itemCosts(admin as never))!;
check("Item costs list the product with its purchase and a link to the order", ic2.rows.length === 1 && ic2.rows[0].lastCents === 200 && ic2.rows[0].purchases[0].href === `/team/admin/orders/${orderId}`);

// Staff never see any price from an order: their Shopping list and the saved sheet rows.
const staffView = JSON.stringify(await staffList.staffListFor(s, { ...bar, viewedAs: null } as never, new Date(), "accepted"));
const amounts = [String(actual.cents), (actual.cents / 100).toFixed(2), "12.00", "2.00"];
check("The staff Shopping list carries no paid price", amounts.every((a) => !staffView.includes(`$${a}`)) && !/paid|cents|cost/i.test(staffView.replace(/"(id|ref)":"[^"]*"/g, "")), staffView.slice(0, 300));
check("No price is written to the Shopping list rows staff read", (db.order_sheet_lines as Record<string, unknown>[]).every((r) => !Object.keys(r).some((k) => /cent|price|paid|cost/.test(k))));

// A second receipt: same store, date and total is a likely duplicate; the wording matches by memory.
const o2 = await sodb.orderAction(mgr as never, { action: "create" });
const o2id = o2.ok ? o2.id! : "";
await sodb.orderAction(mgr as never, { action: "pasteText", orderId: o2id, text: "Order 456 confirmation from Corner Market" });
const r2 = await sodb.orderAction(mgr as never, { action: "read", orderId: o2id });
const row2 = db.supply_orders.find((o) => o.id === o2id) as Record<string, unknown>;
check("Same store, date and total: flagged as a likely duplicate", r2.ok && row2.duplicate_of === orderId);
const l2 = (db.supply_order_lines as Record<string, unknown>[]).filter((l) => l.order_id === o2id).sort((a, b) => Number(a.position) - Number(b.position));
check("Remembered wording matches by itself, still shown for a quick confirm", l2[0].catalog_id === cat?.id && l2[0].match_from === "memory" && l2[1].not_item === true && l2[1].match_from === "memory");
page = (await sodb.orderPage(admin as never, o2id))!;
check("The duplicate shows on the review page", page.order.duplicate?.id === orderId);

// Adds up: a plain Confirm; then reopen takes it back out of costs.
sodb.orderReader.read = async () => reply(21, [{ text: "", readable: false, kind: "item", brand: "", size: "", quantity: 1, unit_price: null, line_total: null, applies_to_previous: false, order_wide: false, product_id: null }]);
await sodb.orderAction(mgr as never, { action: "read", orderId: o2id });
const c3 = await sodb.orderAction(admin as never, { action: "confirm", orderId: o2id });
check("A line that could not be read blocks Confirm until a person fills it in", !c3.ok && c3.error.includes(so.COULD_NOT_READ));
const p3 = (await sodb.orderPage(admin as never, o2id))!;
const filled = p3.order.lines.map((l) => ({ ...l, rawText: l.kind === "unreadable" ? "STORE FEE" : l.rawText, lineCents: l.kind === "unreadable" ? "1.00" : (l.lineCents! / 100).toFixed(2), notItem: l.kind === "unreadable" ? true : l.notItem, splits: l.splits }));
check("Filled in, it saves", (await sodb.orderAction(admin as never, { action: "save", orderId: o2id, lines: filled })).ok);
const c4 = await sodb.orderAction(admin as never, { action: "confirm", orderId: o2id });
check("Adds up now: Confirm works with no note and no Needs a look", c4.ok && (db.supply_orders.find((o) => o.id === o2id) as Record<string, unknown>).needs_look_cents === 0, JSON.stringify(c4));
const before = (await sodb.orderActualFor(admin as never, "f1"))!.cents;
check("Reopen is admins only", !(await sodb.orderAction(mgr as never, { action: "reopen", orderId })).ok);
check("Reopening takes the order back out of costs and drops the difference line", (await sodb.orderAction(admin as never, { action: "reopen", orderId })).ok && (await sodb.orderActualFor(admin as never, "f1"))!.cents < before && !l1().some((l) => l.kind === "difference") && o1().status === "waiting" && o1().needs_look_cents === 0);
check("A confirmed order cannot be changed or deleted", !(await sodb.orderAction(admin as never, { action: "save", orderId: o2id, lines: [] })).ok && !(await sodb.orderAction(admin as never, { action: "delete", orderId: o2id })).ok);

// ----- Staff and clients never see any of this (source scan) -----
function files(dir: string): string[] {
  return readdirSync(new URL(`../${dir}`, import.meta.url)).flatMap((f) => {
    const q = `${dir}/${f}`;
    return statSync(new URL(`../${q}`, import.meta.url)).isDirectory() ? files(q) : [q];
  });
}
const code = [...files("app"), ...files("lib")].filter((f) => /\.(ts|tsx)$/.test(f));
const isStaffOrClient = (f: string) => (f.startsWith("app/team/") && !f.startsWith("app/team/admin/")) || (f.startsWith("app/api/team/") && !f.startsWith("app/api/team/admin/")) || f.startsWith("app/s/") || f.startsWith("app/api/") && !f.startsWith("app/api/team/");
const leak = /supply-orders|supply_order|supply_match_memory|order-receipts|orderActualFor|itemCosts|SuppliesCompare|suppliesCompare|last_paid_cents/;
check("No staff page, staff route, or client page reads anything from order receipts", code.filter(isStaffOrClient).filter((f) => f !== "app/team/put-upload.ts").every((f) => !leak.test(src(f))), code.filter(isStaffOrClient).filter((f) => leak.test(src(f))).join());
check("The order tables are read only in the order receipts module", code.filter((f) => /"supply_order(s|_files|_lines|_splits)"|"supply_match_memory"/.test(src(f))).join() === "lib/team/supply-orders-db.ts");
const dbSrc = src("lib/team/supply-orders-db.ts");
check("Every action checks for an admin or manager first", /export async function orderAction\([^\n]*\{\n  if \(!canUseOrders\(viewer\)\) return NOT_ALLOWED;/.test(dbSrc) && /export async function listOrders\([^\n]*\{\n  if \(!canUseOrders\(viewer\)\)/.test(dbSrc) && /export async function orderPage\([^\n]*\{\n  if \(!canUseOrders\(viewer\)\)/.test(dbSrc));
check("Item costs and paid prices check for a real admin first", /export async function itemCosts\([^\n]*\{\n  if \(!canConfirmOrders\(admin\)\) return null;/.test(dbSrc) && /export async function orderActualFor\([^\n]*\{\n  if \(!canConfirmOrders\(viewer\)\) return null;/.test(dbSrc));
check("Confirm, Confirm anyway and reopen are admins only on the server", dbSrc.includes('case "confirmAnyway":\n      if (!canConfirmOrders(viewer)) return ADMINS_ONLY;') && dbSrc.includes('case "reopen":\n      if (!canConfirmOrders(viewer)) return ADMINS_ONLY;'));
check("The Item costs page is admins only", src("app/team/admin/item-costs/page.tsx").includes("await requireFullAdmin(ITEM_COSTS_PATH)"));
check("The Orders pages need an admin or manager", ["app/team/admin/orders/page.tsx", "app/team/admin/orders/new/page.tsx", "app/team/admin/orders/[id]/page.tsx"].every((f) => src(f).includes("await requireAdmin(")));
check("The order routes refuse staff", src("app/api/team/admin/orders/route.ts").includes("if (!isAdminRole(staff.role)) return NextResponse.json") && src("app/api/team/admin/orders/file/route.ts").includes("orderFileUrl(staff,"));
check("The private bucket, never public", src("supabase/migrations/20270109_supply_orders.sql").includes("values ('order-receipts', 'order-receipts', false,"));
check("A full card number cannot be stored as the payment label", src("supabase/migrations/20270109_supply_orders.sql").includes("payment_label !~ '[0-9]{5,}'"));
check("The API key comes from the environment, never the code", !/sk-ant-/.test(src("lib/team/supply-orders-read.ts")) && src("lib/team/supply-orders-read.ts").includes("new Anthropic({"));
const screen = ["app/team/admin/orders/page.tsx", "app/team/admin/orders/new/new-order.tsx", "app/team/admin/orders/new/page.tsx", "app/team/admin/orders/[id]/order-review.tsx", "app/team/admin/item-costs/page.tsx"].map(src).join("\n") + JSON.stringify(Object.values(so).filter((v) => typeof v === "string"));
const words = [...screen.matchAll(/>([^<>{}]*[A-Za-z][^<>{}]*)</g)].map((m) => m[1]).concat([...screen.matchAll(/"([A-Z][a-z][^"]*)"/g)].map((m) => m[1]));
const shown = words.filter((w) => w !== "Content-Type");
check("No hyphens in words a person reads", shown.every((w) => !/[A-Za-z]-[A-Za-z]/.test(w)), shown.filter((w) => /[A-Za-z]-[A-Za-z]/.test(w)).slice(0, 5).join(" | "));

done("supply orders");
