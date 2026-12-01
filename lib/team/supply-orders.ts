// Order receipts: what supply orders really cost. Pure, no database, so the
// tests can check every rule. The database side is supply-orders-db.ts.
//
// Separate from staff receipts (receipts.ts), which are not changed.
// Admins see everything. Managers add orders and do the matching; only admins
// confirm, see Item costs, the paid price on the Shopping list, or Business.
// Staff and clients never see any of it.
//
// The rules:
//   Never guess: a line the AI could not read is saved as "Could not read" with
//     a blank price for a person to fill in.
//   The lines plus tax plus fees must add up to the total; when they do not,
//     the order "Needs a look" and shows the difference. An admin can still
//     "Confirm anyway" with a note: the difference becomes its own line,
//     "Unexplained difference", in General stock, and the label stays.
//   Never a full card number: any run of 5 or more digits keeps its last four.
//   A likely duplicate: the same store, date and total as an order already saved.
//   Tax, fees, and order wide discounts are spread across the lines in
//     proportion to their price, rounded so the shares add up to the cent.
//   A line is split across events by quantity; what is left goes to General
//     stock. Each split carries its part of the line and of its share.

// No imports, so the review page (a client component) can use it too.

/** The same normalizing as the order sheet's itemKey: lower case, words only. */
export function itemKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export const ORDER_BUCKET = "order-receipts";
export const ORDER_FILE_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"] as const;
export const ORDER_TEXT_TYPE = "text/plain";
export const ORDER_MAX_BYTES = 10 * 1024 * 1024;
export const ORDER_MAX_FILES = 12;
export const ORDER_TEXT_MAX = 60_000;
export const ORDER_SIGNED_SECONDS = 10 * 60;
export const ORDERS_PATH = "/team/admin/orders";
export const ITEM_COSTS_PATH = "/team/admin/item-costs";
/** Days after the order date an event can still be suggested for its lines. */
export const SUGGEST_DAYS = 14;
/** The last price this much over the average gets a note on Item costs. */
export const PRICE_ALERT_PCT = 15;

export const ORDER_STATUSES = ["draft", "waiting", "confirmed"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export const ORDER_STATUS_LABEL: Record<OrderStatus, string> = { draft: "Adding files", waiting: "Waiting for review", confirmed: "Confirmed" };

export const LINE_KINDS = ["item", "discount", "return", "unreadable", "difference"] as const;
export type LineKind = (typeof LINE_KINDS)[number];

export const NEEDS_LOOK = "Needs a look";
export const COULD_NOT_READ = "Could not read";
export const GENERAL_STOCK = "General stock";
export const NOT_ITEM = "Not a shopping list item";
export const UNEXPLAINED = "Unexplained difference";
export const POSSIBLE_DUPLICATE = "Possible duplicate";
export const ORDERS_NOT_READY = "Order receipts need a database update first. Ask an admin to run the order receipts migration.";
export const ADMINS_CONFIRM = "Only an admin can confirm an order.";

export const isOrderStatus = (v: unknown): v is OrderStatus => typeof v === "string" && (ORDER_STATUSES as readonly string[]).includes(v);
export const isLineKind = (v: unknown): v is LineKind => typeof v === "string" && (LINE_KINDS as readonly string[]).includes(v);

// ----- Money and text -----

export const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toFixed(2)}`;

/** "$12.99", "12.99", "-3.00", "(3.00)" as cents. Null when blank or not a price. */
export function moneyCents(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && Math.abs(raw) <= 1_000_000 ? Math.round(raw * 100) : null;
  let s = String(raw ?? "").trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/[$,\s]/g, "").replace(/^USD/i, "");
  if (s.startsWith("-")) {
    neg = !neg;
    s = s.slice(1);
  }
  if (s.endsWith("-")) {
    neg = !neg;
    s = s.slice(0, -1);
  }
  if (!/^(\d+(\.\d{0,2})?|\.\d{1,2})$/.test(s)) return null;
  const c = Math.round(Number(s) * 100);
  return c <= 100_000_000 ? (neg ? -c : c) : null;
}

/**
 * Card numbers out of any text: every run of 5 or more digits (spaces and
 * dashes between them count as part of the run) keeps only its last four.
 * "4111 1111 1111 1234" reads "1234"; "Visa ending 1234" is unchanged.
 */
export function scrubCard(text: string): string {
  return text.replace(/\d(?:[ -]?\d){4,}/g, (run) => {
    const digits = run.replace(/\D/g, "");
    return digits.length >= 5 ? digits.slice(-4) : run;
  });
}

const clip = (v: unknown, n: number) => scrubCard(String(v ?? "").replace(/\s+/g, " ").trim()).slice(0, n);

/** How it was paid: a card nickname or the last four only. "Visa 4111111111111234" saves as "Visa 1234". */
export function cleanPaymentLabel(raw: unknown): string {
  return clip(raw, 40);
}

/** A quantity: a positive number up to 10000, else 1. */
export function cleanQuantity(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 && n <= 10000 ? Math.round(n * 1000) / 1000 : 1;
}

/** YYYY-MM-DD from what a receipt prints, or null. Accepts 2026-11-30, 11/30/2026, 11/30/26. */
export function cleanDate(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  let y: number, mo: number, d: number;
  if (m) [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else {
    m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
    if (!m) return null;
    [mo, d, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (y < 100) y += 2000;
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2020 || y > 2100) return null;
  const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return Number.isNaN(Date.parse(`${iso}T12:00:00Z`)) ? null : iso;
}

// ----- What the AI read, cleaned -----

export interface ReadLine {
  kind: LineKind; // never "difference" from the AI
  rawText: string; // exactly as written; "Could not read" when unreadable and blank
  brand: string;
  size: string;
  quantity: number;
  unitCents: number | null;
  lineCents: number | null; // null only for "Could not read"
  attached: boolean; // a discount printed under the item above it
  spread: boolean; // an order wide discount: spread like tax
  suggestion: string | null; // a product id from the list the AI was given
}

export interface ReadOrder {
  storeName: string;
  orderDate: string | null;
  paymentLabel: string;
  subtotalCents: number | null;
  taxCents: number;
  fees: Fees;
  totalCents: number | null;
  lines: ReadLine[];
}

export interface Fees {
  delivery: number;
  tip: number;
  bag: number;
  other: number;
}
export const FEE_LABEL: Record<keyof Fees, string> = { delivery: "Delivery", tip: "Tip", bag: "Bag fees", other: "Other fees" };
export const feesTotal = (f: Fees) => f.delivery + f.tip + f.bag + f.other;

/**
 * The AI's answer, checked. Never guesses: a line marked unreadable, or with
 * no readable line total, is saved as "Could not read" with a blank price.
 * Discounts and returns are made negative. Every text field loses card numbers.
 */
export function cleanRead(raw: unknown, productIds: Set<string> = new Set()): ReadOrder {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const f = (r.fees && typeof r.fees === "object" ? r.fees : {}) as Record<string, unknown>;
  const fee = (v: unknown) => moneyCents(v) ?? 0;
  const lines: ReadLine[] = (Array.isArray(r.lines) ? r.lines : []).slice(0, 300).map((x) => {
    const l = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    let kind: LineKind = l.kind === "discount" || l.kind === "coupon" ? "discount" : l.kind === "return" ? "return" : "item";
    let lineCents = moneyCents(l.line_total);
    let unitCents = moneyCents(l.unit_price);
    const rawText = clip(l.text, 200);
    if (l.readable === false || lineCents === null) {
      kind = "unreadable";
      lineCents = null;
      unitCents = null;
    } else if (kind !== "item") {
      lineCents = -Math.abs(lineCents);
      if (unitCents !== null) unitCents = -Math.abs(unitCents);
    }
    const suggestion = typeof l.product_id === "string" && productIds.has(l.product_id) ? l.product_id : null;
    return {
      kind,
      rawText: rawText || (kind === "unreadable" ? COULD_NOT_READ : ""),
      brand: clip(l.brand, 80),
      size: clip(l.size, 60),
      quantity: cleanQuantity(l.quantity),
      unitCents,
      lineCents,
      attached: kind === "discount" && l.applies_to_previous === true,
      spread: kind === "discount" && l.applies_to_previous !== true && l.order_wide === true,
      suggestion: kind === "unreadable" ? null : suggestion,
    };
  });
  return {
    storeName: clip(r.store, 80),
    orderDate: cleanDate(r.date),
    paymentLabel: cleanPaymentLabel(r.payment),
    subtotalCents: moneyCents(r.subtotal),
    taxCents: fee(r.tax),
    fees: { delivery: fee(f.delivery), tip: fee(f.tip), bag: fee(f.bag), other: fee(f.other) },
    totalCents: moneyCents(r.total),
    lines,
  };
}

// ----- Adding up -----

export interface TotalsLine {
  kind: LineKind;
  lineCents: number | null;
}

export interface Totals {
  linesCents: number; // every line with a price, discounts and returns included
  extraCents: number; // tax plus fees
  expectedCents: number; // lines plus tax plus fees
  totalCents: number | null;
  differenceCents: number; // total less expected; 0 when it adds up
  unreadable: number; // lines with a blank price
  addsUp: boolean;
  needsLook: boolean;
  reason: string; // why it needs a look, for the label
}

/** Do the lines plus tax plus fees add up to the total, to the cent? */
export function checkTotals(o: { taxCents: number; fees: Fees; totalCents: number | null }, lines: TotalsLine[]): Totals {
  const linesCents = lines.reduce((n, l) => n + (l.lineCents ?? 0), 0);
  const extraCents = o.taxCents + feesTotal(o.fees);
  const expectedCents = linesCents + extraCents;
  const unreadable = lines.filter((l) => l.lineCents === null).length;
  const differenceCents = o.totalCents === null ? 0 : o.totalCents - expectedCents;
  const addsUp = o.totalCents !== null && unreadable === 0 && differenceCents === 0;
  let reason = "";
  if (o.totalCents === null) reason = "No total";
  else if (unreadable) reason = `${unreadable} ${unreadable === 1 ? "line" : "lines"} ${COULD_NOT_READ.toLowerCase()}`;
  else if (differenceCents !== 0) reason = `Off by ${usd(differenceCents)}`;
  if (lines.length === 0 && !reason) reason = "No lines";
  return { linesCents, extraCents, expectedCents, totalCents: o.totalCents, differenceCents, unreadable, addsUp: addsUp && lines.length > 0, needsLook: !addsUp || lines.length === 0, reason };
}

// ----- Spreading and splitting -----

/**
 * amount split across the weights in proportion, whole cents, adding up to
 * amount exactly (largest remainder; ties go to the earlier one). Zero or
 * negative weights get nothing. With no positive weight, all of it goes to
 * the first entry.
 */
export function proportional(weights: number[], amount: number): number[] {
  if (weights.length === 0) return [];
  const w = weights.map((x) => (x > 0 ? x : 0));
  const sum = w.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map((_, i) => (i === 0 ? amount : 0));
  const sign = amount < 0 ? -1 : 1;
  const abs = Math.abs(amount);
  const exact = w.map((x) => (abs * x) / sum);
  const out = exact.map(Math.floor);
  let left = abs - out.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).filter(([, i]) => w[i] > 0).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) out[order[k][1]]++;
  return out.map((x) => x * sign);
}

export interface SpreadLine {
  id: string;
  kind: LineKind;
  lineCents: number | null;
  attached: boolean;
  spread: boolean;
}

/**
 * Each line's share of tax, fees and order wide discounts, in proportion to its
 * price. Only lines that carry cost to a product take a share: not order wide
 * discounts, not attached discounts (they follow their item), and not the
 * Unexplained difference. A line's price for the spread is its own plus any
 * discounts attached under it.
 */
export function spreadShares(lines: SpreadLine[], o: { taxCents: number; fees: Fees }): Map<string, number> {
  const amount = o.taxCents + feesTotal(o.fees) + lines.filter((l) => l.spread).reduce((n, l) => n + (l.lineCents ?? 0), 0);
  const net = netLines(lines);
  const shares = proportional(net.map((n) => n.cents), amount);
  const out = new Map<string, number>(lines.map((l) => [l.id, 0]));
  net.forEach((n, i) => out.set(n.id, shares[i]));
  return out;
}

/** The lines that carry cost, each with its attached discounts folded in, in order. */
export function netLines(lines: SpreadLine[]): { id: string; cents: number; attachedIds: string[] }[] {
  const out: { id: string; cents: number; attachedIds: string[] }[] = [];
  for (const l of lines) {
    if (l.spread || l.kind === "difference") continue;
    if (l.attached && out.length) {
      out[out.length - 1].cents += l.lineCents ?? 0;
      out[out.length - 1].attachedIds.push(l.id);
      continue;
    }
    out.push({ id: l.id, cents: l.lineCents ?? 0, attachedIds: [] });
  }
  return out;
}

export interface SplitIn {
  sessionId: string | null; // null: General stock
  lineRef: string | null; // the Shopping list line it covers
  quantity: number;
}

export interface SplitOut extends SplitIn {
  cents: number;
}

/** Splits as typed, checked: positive quantities that add up to no more than the line. */
export function checkSplits(quantity: number, splits: SplitIn[]): string | null {
  if (splits.some((s) => !(s.quantity > 0))) return "Each split needs a quantity above 0.";
  const used = splits.reduce((n, s) => n + s.quantity, 0);
  if (used > quantity + 1e-9) return `The splits add up to ${fmtQty(used)}, more than the ${fmtQty(quantity)} on the line.`;
  return null;
}

export const fmtQty = (q: number) => (Number.isInteger(q) ? String(q) : String(Math.round(q * 1000) / 1000));

/**
 * One line's cost (its price plus its share) split by quantity across events.
 * What the splits leave goes to General stock as its own split. The cents add
 * up to the line's cost exactly.
 */
export function allocateLine(quantity: number, cents: number, splits: SplitIn[]): SplitOut[] {
  const merged: SplitIn[] = [];
  for (const s of splits) {
    const same = merged.find((m) => m.sessionId === s.sessionId && m.lineRef === s.lineRef);
    if (same) same.quantity += s.quantity;
    else merged.push({ ...s });
  }
  const events = merged.filter((s) => s.sessionId !== null);
  const used = events.reduce((n, s) => n + s.quantity, 0);
  const stockQty = Math.max(0, Math.round((quantity - used) * 1000) / 1000);
  const all: SplitIn[] = [...events];
  if (all.length === 0) all.push({ sessionId: null, lineRef: null, quantity });
  else if (stockQty > 0) all.push({ sessionId: null, lineRef: null, quantity: stockQty });
  const amounts = proportional(all.map((s) => s.quantity), cents);
  return all.map((s, i) => ({ ...s, cents: amounts[i] }));
}

export interface ConfirmLine extends SpreadLine {
  quantity: number;
  splits: SplitIn[];
}

/**
 * Everything Confirm saves: each line's share, and every split with its cents.
 * The splits add up to the lines plus tax plus fees: the order total once it
 * adds up, or once the Unexplained difference line is there.
 */
export function confirmPlan(lines: ConfirmLine[], o: { taxCents: number; fees: Fees }): { shares: Map<string, number>; splits: (SplitOut & { lineId: string })[] } {
  const shares = spreadShares(lines, o);
  const byId = new Map(lines.map((l) => [l.id, l]));
  const splits: (SplitOut & { lineId: string })[] = [];
  for (const n of netLines(lines)) {
    const l = byId.get(n.id)!;
    for (const s of allocateLine(l.quantity, n.cents + (shares.get(n.id) ?? 0), l.splits)) splits.push({ ...s, lineId: l.id });
  }
  for (const l of lines.filter((x) => x.kind === "difference")) splits.push({ lineId: l.id, sessionId: null, lineRef: null, quantity: 1, cents: l.lineCents ?? 0 });
  // Order wide discounts with no line to spread onto (an order of only discounts) stay in General stock.
  if (netLines(lines).length === 0) {
    const amount = o.taxCents + feesTotal(o.fees) + lines.filter((l) => l.spread).reduce((n, l) => n + (l.lineCents ?? 0), 0);
    const first = lines.find((l) => l.spread);
    if (first && amount) splits.push({ lineId: first.id, sessionId: null, lineRef: null, quantity: 1, cents: amount });
  }
  return { shares, splits };
}

// ----- Duplicates -----

export interface DupeOrder {
  id: string;
  storeId: string | null;
  storeName: string;
  orderDate: string | null;
  totalCents: number | null;
}

const storeKeyOf = (o: { storeId: string | null; storeName: string }) => (o.storeId ? `id:${o.storeId}` : `name:${itemKey(o.storeName)}`);

/** An order already saved with the same store, date and total. Needs all three. */
export function findDuplicate(o: DupeOrder, others: DupeOrder[]): DupeOrder | null {
  if (!o.orderDate || o.totalCents === null || (!o.storeId && !itemKey(o.storeName))) return null;
  return others.find((x) => x.id !== o.id && x.orderDate === o.orderDate && x.totalCents === o.totalCents && (storeKeyOf(x) === storeKeyOf(o) || (!!x.storeName && itemKey(x.storeName) === itemKey(o.storeName)))) ?? null;
}

// ----- Matching -----

/** One product a line can be matched to: a catalog row, or a Shopping list item with no catalog row yet ("list:<key>"). */
export interface Product {
  id: string;
  name: string;
  brand: string;
  size: string;
  store: string;
  aliases: string[];
}

export const LIST_PREFIX = "list:";
export const listProductId = (name: string) => `${LIST_PREFIX}${itemKey(name)}`;

export function memoryKey(store: { storeId: string | null; storeName: string }, rawText: string): { store_key: string; wording_key: string } {
  return { store_key: storeKeyOf(store), wording_key: itemKey(rawText) };
}

const singular = (w: string) => (w.length > 3 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const words = (s: string) => itemKey(s).split(" ").filter(Boolean).map(singular);

/**
 * The product a receipt line most likely is, by name: every word of a
 * product's name (or one alias) is in the line, the most words winning, a
 * brand match breaking ties. Null when nothing fits.
 */
export function nameMatch(rawText: string, brand: string, products: Product[]): Product | null {
  const have = new Set([...words(rawText), ...words(brand)]);
  let best: { p: Product; score: number } | null = null;
  for (const p of products) {
    for (const n of [p.name, ...p.aliases]) {
      const need = words(n);
      if (!need.length || !need.every((w) => have.has(w))) continue;
      const score = need.length * 10 + (p.brand && words(p.brand).every((w) => have.has(w)) ? 5 : 0);
      if (!best || score > best.score) best = { p, score };
    }
  }
  return best?.p ?? null;
}

// ----- Which event -----

export interface ListLine {
  sessionId: string;
  eventTitle: string;
  eventDay: string; // YYYY-MM-DD
  ref: string;
  name: string;
  quantity: string;
  store: string | null; // store id
  ordered: boolean;
  fromSupply: boolean; // a "Bring from your supply" store
}

export interface EventSuggestion {
  sessionId: string;
  eventTitle: string;
  eventDay: string;
  lineRef: string;
  lineName: string;
  listQuantity: string;
  ordered: boolean;
  quantity: number; // suggested from this receipt line
}

/** The leading number of a Shopping list quantity ("5 bottles", "2 to 3 bags" reads 3). Null when there is none. */
export function listQty(q: string): number | null {
  const s = q.replace(/½/g, ".5").replace(/¼/g, ".25");
  const range = s.match(/^\s*(\d+(?:\.\d+)?)\s*(?:to|-|–)\s*(\d+(?:\.\d+)?)/i);
  if (range) return Number(range[2]);
  const m = s.match(/^\s*(\d+(?:\.\d+)?|\.\d+)/);
  return m ? Number(m[1]) : null;
}

const productKeys = (p: Product) => new Set([p.name, ...p.aliases].map((n) => words(n).join(" ")).filter(Boolean));

/**
 * Events a matched line was probably for: Shopping list lines for the same
 * product, assigned to the order's store, on events from the order date
 * through SUGGEST_DAYS after, ordered or still to order, soonest first. The
 * suggested quantities fill the receipt quantity in that order.
 */
export function suggestEvents(p: Product, receiptQty: number, o: { storeId: string | null; orderDate: string | null; today: string }, lines: ListLine[]): EventSuggestion[] {
  const keys = productKeys(p);
  const from = o.orderDate ?? o.today;
  const to = addDaysIso(from, SUGGEST_DAYS);
  const hits = lines
    .filter((l) => !l.fromSupply && l.eventDay >= from && l.eventDay <= to && keys.has(words(l.name).join(" ")) && (!o.storeId || l.store === o.storeId))
    .sort((a, b) => a.eventDay.localeCompare(b.eventDay) || a.sessionId.localeCompare(b.sessionId));
  let left = receiptQty;
  return hits.map((l) => {
    const want = listQty(l.quantity) ?? 0;
    const q = Math.max(0, Math.min(left, want));
    left -= q;
    return { sessionId: l.sessionId, eventTitle: l.eventTitle, eventDay: l.eventDay, lineRef: l.ref, lineName: l.name, listQuantity: l.quantity, ordered: l.ordered, quantity: q };
  });
}

export function addDaysIso(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ----- Item costs -----

export interface Purchase {
  orderId: string;
  orderDate: string; // YYYY-MM-DD
  confirmedAt: string;
  store: string;
  quantity: number;
  cents: number; // the line before tax and fees, attached discounts in
  size: string; // as the receipt or the catalog says
}

/** A size as an amount of one unit: ounces (fluid or weight) or a count. Null when it cannot be read. */
export function sizeAmount(size: string): { amount: number; unit: "oz" | "count" } | null {
  const s = size.toLowerCase().replace(/,/g, "");
  const m = s.match(/(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|oz|ounces?|ml|milliliters?|l|liters?|litres?|gal|gallons?|lb|lbs|pounds?|g|grams?|kg|ct|count|pk|pack|pcs?|pieces?)\b/);
  if (!m) return null;
  const n = Number(m[1]);
  const u = m[2].replace(/\s|\./g, "");
  const oz: Record<string, number> = { floz: 1, oz: 1, ounce: 1, ounces: 1, ml: 1 / 29.5735, milliliter: 1 / 29.5735, milliliters: 1 / 29.5735, l: 33.814, liter: 33.814, liters: 33.814, litre: 33.814, litres: 33.814, gal: 128, gallon: 128, gallons: 128, lb: 16, lbs: 16, pound: 16, pounds: 16, g: 1 / 28.3495, gram: 1 / 28.3495, grams: 1 / 28.3495, kg: 35.274 };
  if (u in oz) return n > 0 ? { amount: n * oz[u], unit: "oz" } : null;
  return n > 0 ? { amount: n, unit: "count" } : null;
}

export interface ItemCost {
  times: number;
  lastCents: number; // unit price, before tax and fees
  lastOn: string;
  averageCents: number;
  perUnit: string | null; // "$0.41 per oz", "$0.10 each"
  alert: string | null; // last price 15% or more over the average
}

/** Last, average and per unit price from confirmed purchases. Null when there are none. */
export function itemCost(purchases: Purchase[], catalogSize = ""): ItemCost | null {
  const list = purchases.filter((p) => p.quantity > 0 && p.cents > 0).sort((a, b) => a.orderDate.localeCompare(b.orderDate) || a.confirmedAt.localeCompare(b.confirmedAt));
  if (!list.length) return null;
  const units = list.map((p) => p.cents / p.quantity);
  const last = list[list.length - 1];
  const lastCents = Math.round(units[units.length - 1]);
  const averageCents = Math.round(units.reduce((a, b) => a + b, 0) / units.length);
  const size = sizeAmount(catalogSize) ?? sizeAmount(last.size);
  const perUnit = size ? `$${(lastCents / 100 / size.amount).toFixed(2)} ${size.unit === "oz" ? "per oz" : "each"}` : null;
  const alert = list.length >= 2 && lastCents >= averageCents * (1 + PRICE_ALERT_PCT / 100) ? `Last price is ${Math.round((lastCents / averageCents - 1) * 100)}% over the average` : null;
  return { times: list.length, lastCents, lastOn: last.orderDate, averageCents, perUnit, alert };
}

// ----- Business: actual versus estimate -----

export interface CostedLine {
  ref: string;
  estimateCents: number | null; // last price paid, else the typed catalog cost, times quantity; null when neither
  fromSupply: boolean; // a "Bring from your supply" store: not needed for "covers the list"
}

export interface OrderActual {
  cents: number; // every confirmed split on this event, tax and fees in
  byRef: Record<string, number>; // the splits tied to each Shopping list line
}

export type SuppliesBasis = "actual" | "partly_actual" | "estimate";
export const SUPPLIES_BASIS_LABEL: Record<SuppliesBasis, string> = { actual: "Actual", partly_actual: "Partly actual", estimate: "Estimate" };

export interface SuppliesSplit {
  basis: SuppliesBasis;
  actualCents: number; // confirmed orders on this event
  restCents: number | null; // the estimate for the lines orders do not cover; null when it needs the per guest figure and that is blank
  covered: number; // list lines an order covers
  needed: number; // list lines that need covering (not from supply)
  uncovered: number; // lines estimated
}

/**
 * Supplies from confirmed orders: actual for the lines they cover plus the
 * estimate for the rest. A covered line's estimate is never added, so nothing
 * counts twice. Lines with no cost of their own take the per guest share, as
 * the plain estimate does. Lines from a staff supply store are estimated and
 * do not stop the label from reading Actual.
 */
export function suppliesFromOrders(lines: CostedLine[], actual: OrderActual, perGuestTotal: number | null): SuppliesSplit {
  const covered = lines.filter((l) => l.ref in actual.byRef);
  const rest = lines.filter((l) => !(l.ref in actual.byRef));
  const needed = lines.filter((l) => !l.fromSupply).length;
  const neededCovered = covered.filter((l) => !l.fromSupply).length;
  let restCents: number | null;
  const noCost = rest.filter((l) => l.estimateCents === null).length;
  restCents = rest.reduce((n, l) => n + (l.estimateCents ?? 0), 0);
  if (noCost) restCents = perGuestTotal === null ? null : restCents + Math.round((perGuestTotal * noCost) / Math.max(1, lines.length));
  const basis: SuppliesBasis = neededCovered === needed ? "actual" : "partly_actual";
  return { basis, actualCents: actual.cents, restCents, covered: neededCovered, needed, uncovered: rest.length };
}
