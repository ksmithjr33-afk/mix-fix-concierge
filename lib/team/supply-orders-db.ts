// Order receipts from the database and storage. Server only.
//
// Tables from supabase/migrations/20270109_supply_orders.sql. Until that runs,
// every read comes back empty with ready false and saving says the migration
// is needed, so every page still loads.
//
// Who can do what, all checked here and never only in the browser:
//   admins and managers: add orders, add files, read, match, split, save, delete before Confirm
//   admins only: Confirm, Confirm anyway, reopen, Item costs, paid prices on
//     the Shopping list, the actual supplies on Business
//   staff and clients: nothing (every function refuses or returns empty)
//
// Files live in the private order-receipts bucket under orders/<order>/...
// and are only shown through short lived signed links made after the check.
// Paid prices are never written to order_sheet_lines, the table the staff
// Shopping list reads, so they cannot reach a staff page.

import crypto from "node:crypto";
import { supabase } from "@/lib/supabase";
import type { SessionRow } from "@/lib/event-updates";
import type { StaffMember } from "@/lib/team/event-view";
import { firstName } from "@/lib/team/event-view";
import { isAdminRole, isFullAdmin } from "@/lib/team/roles";
import { confirmUpload, shortLink, signedUploadUrl } from "@/lib/team/direct-upload";
import { applySheetAction, staffSheet } from "@/lib/order-sheet-db";
import { listStores } from "@/lib/order-sheet-stores";
import { storeKind, type StoreInfo } from "@/lib/order-sheet-shared";
import { itemKey } from "@/lib/order-sheet";
import { eventData } from "@/lib/team/markets";
import { eventSchedule, chicagoToday } from "@/lib/team/time";
import { adminEventTitle } from "@/lib/team/event-list";
import { getTeamSession, teamSessions } from "@/lib/team/team-sessions";
import { readWithClaude, type ReadFile } from "@/lib/team/supply-orders-read";
import {
  ADMINS_CONFIRM,
  addDaysIso,
  checkSplits,
  checkTotals,
  cleanDate,
  cleanPaymentLabel,
  cleanQuantity,
  cleanRead,
  confirmPlan,
  COULD_NOT_READ,
  findDuplicate,
  GENERAL_STOCK,
  isLineKind,
  itemCost,
  LIST_PREFIX,
  listProductId,
  memoryKey,
  moneyCents,
  nameMatch,
  netLines,
  ORDER_BUCKET,
  ORDER_FILE_TYPES,
  ORDER_MAX_BYTES,
  ORDER_MAX_FILES,
  ORDER_SIGNED_SECONDS,
  ORDER_TEXT_MAX,
  ORDER_TEXT_TYPE,
  ORDERS_NOT_READY,
  scrubCard,
  suggestEvents,
  SUGGEST_DAYS,
  UNEXPLAINED,
  usd,
  type EventSuggestion,
  type Fees,
  type ItemCost,
  type LineKind,
  type ListLine,
  type OrderActual,
  type OrderStatus,
  type Product,
  type Purchase,
  type SplitIn,
  type Totals,
} from "@/lib/team/supply-orders";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string; status: number };
const NOT_ALLOWED = { ok: false as const, error: "Admins and managers only.", status: 403 };
const ADMINS_ONLY = { ok: false as const, error: ADMINS_CONFIRM, status: 403 };
const NOT_READY = { ok: false as const, error: ORDERS_NOT_READY, status: 503 };
const NOT_FOUND = { ok: false as const, error: "We could not find that order.", status: 404 };
const bad = (error: string, status = 400) => ({ ok: false as const, error, status });

/** Admins and managers: add, read, match, save. */
export const canUseOrders = (v: { role: unknown } | null | undefined) => !!v && isAdminRole(v.role);
/** Admins only: confirm, reopen, Item costs, paid prices, Business. */
export const canConfirmOrders = (v: { role: unknown } | null | undefined) => !!v && isFullAdmin(v.role);

/** Swapped by the tests; the real one calls Claude. */
export const orderReader: { read: (files: ReadFile[], products: Product[]) => Promise<unknown> } = { read: readWithClaude };

// ----- Rows -----

interface OrderRow {
  id: string;
  store_id: string | null;
  store_name: string;
  order_date: string | null;
  placed_by: string | null;
  placed_by_name: string;
  payment_label: string;
  subtotal_cents: number | null;
  tax_cents: number;
  delivery_cents: number;
  tip_cents: number;
  bag_cents: number;
  other_fee_cents: number;
  total_cents: number | null;
  status: OrderStatus;
  needs_look_cents: number;
  confirm_note: string;
  duplicate_of: string | null;
  read_note: string;
  read_at: string | null;
  event_hint: string | null;
  created_by: string | null;
  created_by_name: string | null;
  created_at: string;
  confirmed_by_name: string | null;
  confirmed_at: string | null;
  deleted_at: string | null;
}

interface FileRow {
  id: string;
  order_id: string;
  path: string;
  file_type: string;
  size_bytes: number;
  status: "pending" | "stored";
  position: number;
}

interface LineRow {
  id: string;
  order_id: string;
  position: number;
  kind: LineKind;
  raw_text: string;
  brand: string;
  size: string;
  quantity: number;
  unit_cents: number | null;
  line_cents: number | null;
  catalog_id: string | null;
  not_item: boolean;
  list_item: string | null;
  match_from: string | null;
  spread: boolean;
  attached: boolean;
  share_cents: number;
}

interface SplitRow {
  id: string;
  line_id: string;
  order_id: string;
  session_id: string | null;
  line_ref: string | null;
  quantity: number;
  cents: number;
}

interface CatalogLite {
  id: string;
  product: string;
  brand: string;
  size: string;
  store: string;
  aliases: string[];
  cost_cents: number;
  last_paid_cents?: number | null;
}

const feesOf = (o: OrderRow): Fees => ({ delivery: o.delivery_cents ?? 0, tip: o.tip_cents ?? 0, bag: o.bag_cents ?? 0, other: o.other_fee_cents ?? 0 });
const num = (v: unknown) => Number(v ?? 0);
const totalsLines = (lines: LineRow[]) => lines.map((l) => ({ kind: l.kind, lineCents: l.line_cents }));

async function orderRow(id: unknown): Promise<OrderRow | null> {
  if (typeof id !== "string" || !id) return null;
  const { data, error } = await supabase.from("supply_orders").select("*").eq("id", id).maybeSingle();
  if (error || !data) return null;
  const o = data as OrderRow;
  return o.deleted_at ? null : o;
}

async function linesOf(orderId: string): Promise<LineRow[]> {
  const { data } = await supabase.from("supply_order_lines").select("*").eq("order_id", orderId).order("position", { ascending: true });
  return ((data as LineRow[]) ?? []).map((l) => ({ ...l, quantity: num(l.quantity) }));
}

async function splitsOf(orderIds: string[]): Promise<SplitRow[]> {
  if (!orderIds.length) return [];
  const { data } = await supabase.from("supply_order_splits").select("*").in("order_id", orderIds);
  return ((data as SplitRow[]) ?? []).map((s) => ({ ...s, quantity: num(s.quantity), cents: num(s.cents) }));
}

async function filesOf(orderId: string): Promise<FileRow[]> {
  const { data } = await supabase.from("supply_order_files").select("*").eq("order_id", orderId).order("position", { ascending: true });
  return (data as FileRow[]) ?? [];
}

async function catalog(): Promise<CatalogLite[]> {
  const { data, error } = await supabase.from("supply_catalog").select("*").order("product", { ascending: true });
  if (error || !data) return [];
  return (data as CatalogLite[]).map((r) => ({ ...r, brand: r.brand ?? "", size: r.size ?? "", store: r.store ?? "", aliases: r.aliases ?? [] }));
}

async function touch(id: string, patch: Record<string, unknown>): Promise<boolean> {
  const { error } = await supabase.from("supply_orders").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) console.error("[orders] update failed:", error.message);
  return !error;
}

/** Whether the migration has run. */
export async function ordersReady(): Promise<boolean> {
  const { error } = await supabase.from("supply_orders").select("id").limit(1);
  return !error;
}

// ----- Products and events -----

interface WindowEvent {
  sessionId: string;
  title: string;
  day: string;
  lines: ListLine[];
}

/** Submitted events dated in [from, to], with their "we buy" Shopping list lines. */
async function windowEvents(from: string, to: string): Promise<WindowEvent[]> {
  const sessions = (await teamSessions().catch(() => [] as SessionRow[])).filter((s) => {
    if (s.status !== "submitted") return false;
    const day = eventSchedule(eventData(s)).day;
    return !!day && day >= from && day <= to;
  });
  // Several at a time: reading must finish well inside the 60 second limit.
  const one = async (s: SessionRow): Promise<WindowEvent> => {
    const ed = eventData(s);
    const day = eventSchedule(ed).day!;
    const view = await staffSheet(s).catch(() => null);
    const stores = new Map((view?.stores ?? []).map((x) => [x.id, x]));
    const title = adminEventTitle(ed);
    const lines: ListLine[] = (view?.sheet.sections ?? [])
      .flatMap((sec) => sec.lines)
      .filter((l) => !l.clientBuys && !l.gone)
      .map((l) => ({
        sessionId: s.id,
        eventTitle: title,
        eventDay: day,
        ref: l.ref,
        name: l.fields.name,
        quantity: l.fields.quantity,
        store: l.store,
        ordered: l.ordered,
        fromSupply: !!l.store && stores.has(l.store) && storeKind(stores.get(l.store)!) === "supply",
      }));
    return { sessionId: s.id, title, day, lines };
  };
  const out: WindowEvent[] = [];
  for (let i = 0; i < sessions.length; i += 8) out.push(...(await Promise.all(sessions.slice(i, i + 8).map(one))));
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

/** Every product a line can be matched to: the catalog, then Shopping list items with no catalog row. */
function productsFrom(cat: CatalogLite[], events: WindowEvent[], stores: StoreInfo[]): Product[] {
  const out: Product[] = cat.map((c) => ({ id: c.id, name: c.product, brand: c.brand, size: c.size, store: c.store, aliases: c.aliases }));
  const known = new Set(cat.flatMap((c) => [c.product, ...c.aliases].map(itemKey)));
  const storeName = new Map(stores.map((s) => [s.id, s.name]));
  for (const l of events.flatMap((e) => e.lines)) {
    const k = itemKey(l.name);
    if (!k || known.has(k)) continue;
    known.add(k);
    out.push({ id: listProductId(l.name), name: l.name, brand: "", size: "", store: l.store ? (storeName.get(l.store) ?? "") : "", aliases: [] });
  }
  return out;
}

// ----- Views -----

export interface SplitView {
  sessionId: string | null; // null: General stock
  lineRef: string | null;
  quantity: number;
  cents: number; // 0 until confirmed
}

export interface LineView {
  id: string;
  kind: LineKind;
  rawText: string;
  brand: string;
  size: string;
  quantity: number;
  unitCents: number | null;
  lineCents: number | null;
  productId: string | null; // a catalog id or "list:<key>"
  productLabel: string;
  notItem: boolean;
  matchFrom: string | null;
  spread: boolean;
  attached: boolean;
  shareCents: number;
  splits: SplitView[];
  suggestions: EventSuggestion[];
}

export interface OrderView {
  id: string;
  status: OrderStatus;
  storeId: string | null;
  storeName: string;
  orderDate: string | null;
  placedById: string | null;
  placedByName: string;
  paymentLabel: string;
  subtotalCents: number | null;
  taxCents: number;
  fees: Fees;
  totalCents: number | null;
  needsLook: boolean;
  needsLookText: string;
  confirmNote: string;
  duplicate: { id: string; label: string } | null;
  readNote: string;
  readAt: string | null;
  eventHint: string | null;
  createdByName: string;
  createdAt: string;
  confirmedByName: string | null;
  confirmedAt: string | null;
  files: { id: string; type: string; href: string }[];
  lines: LineView[];
  totals: Totals;
}

export interface OrderPage {
  order: OrderView;
  products: Product[];
  stores: { id: string; name: string }[];
  placers: { id: string; name: string }[];
  events: { sessionId: string; title: string; day: string; lines: { ref: string; name: string; quantity: string; ordered: boolean; store: string | null }[] }[];
  canConfirm: boolean;
}

export interface OrderListItem {
  id: string;
  status: OrderStatus;
  storeName: string;
  orderDate: string | null;
  totalCents: number | null;
  needsLook: boolean;
  duplicate: boolean;
  files: number;
  lines: number;
  createdByName: string;
  createdAt: string;
}

export const fileHref = (orderId: string, fileId: string) => `/api/team/admin/orders/file?order=${encodeURIComponent(orderId)}&file=${encodeURIComponent(fileId)}`;

function storeLabel(o: OrderRow, stores: StoreInfo[]): string {
  return (o.store_id ? stores.find((s) => s.id === o.store_id)?.name : null) ?? o.store_name ?? "";
}

function needsLookOf(o: OrderRow, totals: Totals): { on: boolean; text: string } {
  if (o.status === "confirmed") return o.needs_look_cents !== 0 ? { on: true, text: `${UNEXPLAINED} ${usd(o.needs_look_cents)}` } : { on: false, text: "" };
  return { on: totals.needsLook, text: totals.reason };
}

function toLineView(l: LineRow, splits: SplitRow[], cat: Map<string, CatalogLite>): LineView {
  const productId = l.catalog_id ?? (l.list_item ? listProductId(l.list_item) : null);
  const c = l.catalog_id ? cat.get(l.catalog_id) : null;
  return {
    id: l.id,
    kind: l.kind,
    rawText: l.raw_text,
    brand: l.brand,
    size: l.size,
    quantity: l.quantity,
    unitCents: l.unit_cents,
    lineCents: l.line_cents,
    productId,
    productLabel: c ? [c.product, c.brand, c.size].filter(Boolean).join(", ") : (l.list_item ?? ""),
    notItem: l.not_item,
    matchFrom: l.match_from,
    spread: l.spread,
    attached: l.attached,
    shareCents: l.share_cents ?? 0,
    splits: splits.filter((s) => s.line_id === l.id).map((s) => ({ sessionId: s.session_id, lineRef: s.line_ref, quantity: s.quantity, cents: s.cents })),
    suggestions: [],
  };
}

/** The list on the Orders page. Admins and managers. */
export async function listOrders(viewer: StaffMember): Promise<{ ready: boolean; orders: OrderListItem[] }> {
  if (!canUseOrders(viewer)) return { ready: true, orders: [] };
  const { data, error } = await supabase.from("supply_orders").select("*").is("deleted_at", null).order("created_at", { ascending: false }).limit(200);
  if (error) return { ready: false, orders: [] };
  const rows = (data as OrderRow[]) ?? [];
  const ids = rows.map((r) => r.id);
  const [linesRes, filesRes, stores] = await Promise.all([
    ids.length ? supabase.from("supply_order_lines").select("order_id, kind, line_cents").in("order_id", ids) : Promise.resolve({ data: [] }),
    ids.length ? supabase.from("supply_order_files").select("order_id, status").in("order_id", ids) : Promise.resolve({ data: [] }),
    listStores(),
  ]);
  const lines = ((linesRes.data as { order_id: string; kind: LineKind; line_cents: number | null }[]) ?? []);
  const files = ((filesRes.data as { order_id: string; status: string }[]) ?? []);
  return {
    ready: true,
    orders: rows.map((o) => {
      const mine = lines.filter((l) => l.order_id === o.id);
      const totals = checkTotals({ taxCents: o.tax_cents, fees: feesOf(o), totalCents: o.total_cents }, mine.map((l) => ({ kind: l.kind, lineCents: l.line_cents })));
      return {
        id: o.id,
        status: o.status,
        storeName: storeLabel(o, stores),
        orderDate: o.order_date,
        totalCents: o.total_cents,
        needsLook: o.status !== "draft" && needsLookOf(o, totals).on,
        duplicate: !!o.duplicate_of,
        files: files.filter((f) => f.order_id === o.id && f.status === "stored").length,
        lines: mine.length,
        createdByName: o.created_by_name ?? "",
        createdAt: o.created_at,
      };
    }),
  };
}

/** One order with everything the review page needs. Admins and managers. */
export async function orderPage(viewer: StaffMember, id: string, now: Date = new Date()): Promise<OrderPage | null> {
  if (!canUseOrders(viewer)) return null;
  const o = await orderRow(id);
  if (!o) return null;
  const today = chicagoToday(now);
  const from = o.order_date ?? today;
  const [lines, splits, files, cat, stores, events, dupe, placers] = await Promise.all([
    linesOf(o.id),
    splitsOf([o.id]),
    filesOf(o.id),
    catalog(),
    listStores(),
    windowEvents(addDaysIso(from, -1), addDaysIso(from, SUGGEST_DAYS)),
    o.duplicate_of ? orderRow(o.duplicate_of) : Promise.resolve(null),
    supabase.from("staff").select("id, name, role, active").in("role", ["admin", "manager"]),
  ]);
  const catMap = new Map(cat.map((c) => [c.id, c]));
  const products = productsFrom(cat, events, stores);
  const byId = new Map(products.map((p) => [p.id, p]));
  const allLines = events.flatMap((e) => e.lines);
  const totals = checkTotals({ taxCents: o.tax_cents, fees: feesOf(o), totalCents: o.total_cents }, totalsLines(lines));
  const look = needsLookOf(o, totals);
  const lineViews = lines.map((l) => {
    const v = toLineView(l, splits, catMap);
    const p = v.productId ? byId.get(v.productId) : null;
    if (p && !l.not_item && o.status !== "confirmed") v.suggestions = suggestEvents(p, l.quantity, { storeId: o.store_id, orderDate: o.order_date, today }, allLines);
    return v;
  });
  return {
    order: {
      id: o.id,
      status: o.status,
      storeId: o.store_id,
      storeName: storeLabel(o, stores),
      orderDate: o.order_date,
      placedById: o.placed_by,
      placedByName: o.placed_by_name,
      paymentLabel: o.payment_label,
      subtotalCents: o.subtotal_cents,
      taxCents: o.tax_cents,
      fees: feesOf(o),
      totalCents: o.total_cents,
      needsLook: o.status !== "draft" && look.on,
      needsLookText: look.text,
      confirmNote: o.confirm_note,
      duplicate: dupe ? { id: dupe.id, label: [storeLabel(dupe, stores), dupe.order_date, dupe.total_cents === null ? "" : usd(dupe.total_cents)].filter(Boolean).join(", ") } : null,
      readNote: o.read_note,
      readAt: o.read_at,
      eventHint: o.event_hint,
      createdByName: o.created_by_name ?? "",
      createdAt: o.created_at,
      confirmedByName: o.confirmed_by_name,
      confirmedAt: o.confirmed_at,
      files: files.filter((f) => f.status === "stored").map((f) => ({ id: f.id, type: f.file_type, href: fileHref(o.id, f.id) })),
      lines: lineViews,
      totals,
    },
    products,
    stores: stores.filter((s) => !s.retired || s.id === o.store_id).map((s) => ({ id: s.id, name: s.name })),
    placers: (((placers as { data: { id: string; name: string; active: boolean }[] | null }).data) ?? []).filter((s) => s.active !== false).map((s) => ({ id: s.id, name: s.name })),
    events: events.map((e) => ({ sessionId: e.sessionId, title: e.title, day: e.day, lines: e.lines.filter((l) => !l.fromSupply).map((l) => ({ ref: l.ref, name: l.name, quantity: l.quantity, ordered: l.ordered, store: l.store })) })),
    canConfirm: canConfirmOrders(viewer),
  };
}

// ----- Files -----

/** A short lived link to one file of an order. Admins and managers only. */
export async function orderFileUrl(viewer: StaffMember | null, orderId: unknown, fileId: unknown): Promise<string | null> {
  if (!canUseOrders(viewer) || typeof fileId !== "string") return null;
  const o = await orderRow(orderId);
  if (!o) return null;
  const { data } = await supabase.from("supply_order_files").select("*").eq("id", fileId).maybeSingle();
  const f = data as FileRow | null;
  if (!f || f.order_id !== o.id || f.status !== "stored") return null;
  return shortLink(ORDER_BUCKET, f.path, ORDER_SIGNED_SECONDS);
}

const extOf = (type: string) => ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf", "text/plain": "txt" })[type] ?? "bin";
const filePath = (orderId: string, type: string) => `orders/${orderId}/${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${extOf(type)}`;

async function storedFileCount(orderId: string): Promise<number> {
  return (await filesOf(orderId)).length;
}

// ----- Actions -----

function editable(o: OrderRow): string | null {
  return o.status === "confirmed" ? "This order is confirmed. An admin can reopen it to make changes." : null;
}

/**
 * Every order action, from the Orders pages:
 *   create      { eventId? }                        a new order (files come next)
 *   startFile   { orderId, type, size }             a one time upload link
 *   doneFile    { orderId, fileId }                 checks the stored file
 *   removeFile  { orderId, fileId }
 *   pasteText   { orderId, text }                   pasted email text, saved as a file
 *   read        { orderId }                         the AI reads every file
 *   save        { orderId, header, lines }          the review screen
 *   confirm     { orderId }                         admins only
 *   confirmAnyway { orderId, note }                 admins only, note required
 *   reopen      { orderId }                         admins only
 *   delete      { orderId }                         before Confirm
 */
export async function orderAction(viewer: StaffMember, body: Record<string, unknown>, now: Date = new Date()): Promise<Result<{ id?: string; fileId?: string; uploadUrl?: string }>> {
  if (!canUseOrders(viewer)) return NOT_ALLOWED;
  if (!(await ordersReady())) return NOT_READY;
  const who = firstName(viewer.name) || viewer.name || "Admin";
  if (body.action === "create") {
    const hint = typeof body.eventId === "string" && body.eventId ? await getTeamSession(body.eventId) : null;
    const { data, error } = await supabase
      .from("supply_orders")
      .insert({ status: "draft", created_by: viewer.id, created_by_name: who, placed_by: viewer.id, placed_by_name: viewer.name ?? who, event_hint: hint?.id ?? null, created_at: now.toISOString(), updated_at: now.toISOString() })
      .select("id")
      .single();
    if (error || !data) return bad("Could not start the order. Try again.", 500);
    return { ok: true, id: (data as { id: string }).id };
  }
  const o = await orderRow(body.orderId);
  if (!o) return NOT_FOUND;
  switch (body.action) {
    case "startFile": {
      const lock = editable(o);
      if (lock) return bad(lock, 409);
      const type = String(body.type ?? "").toLowerCase();
      const size = Number(body.size ?? 0);
      if (!(ORDER_FILE_TYPES as readonly string[]).includes(type)) return bad("Add a photo (JPG, PNG, WEBP) or a PDF.");
      if (!(size > 0) || size > ORDER_MAX_BYTES) return bad("That file is too large. The limit is 10 MB.");
      if ((await storedFileCount(o.id)) >= ORDER_MAX_FILES) return bad(`An order holds up to ${ORDER_MAX_FILES} files.`);
      const path = filePath(o.id, type);
      const uploadUrl = await signedUploadUrl(ORDER_BUCKET, path);
      if (!uploadUrl) return bad("Could not start the upload. Try again.", 500);
      const position = (await filesOf(o.id)).length;
      const { data, error } = await supabase.from("supply_order_files").insert({ order_id: o.id, path, file_type: type, size_bytes: Math.round(size), status: "pending", position }).select("id").single();
      if (error || !data) return bad("Could not start the upload. Try again.", 500);
      return { ok: true, fileId: (data as { id: string }).id, uploadUrl };
    }
    case "doneFile": {
      const { data } = await supabase.from("supply_order_files").select("*").eq("id", String(body.fileId ?? "")).maybeSingle();
      const f = data as FileRow | null;
      if (!f || f.order_id !== o.id) return bad("That file is not on this order.", 404);
      const stored = await confirmUpload(ORDER_BUCKET, f.path, { types: [...ORDER_FILE_TYPES], maxBytes: ORDER_MAX_BYTES });
      if (!stored.ok) {
        await supabase.from("supply_order_files").delete().eq("id", f.id);
        return bad(stored.error);
      }
      await supabase.from("supply_order_files").update({ status: "stored", size_bytes: stored.size, file_type: stored.type }).eq("id", f.id);
      await touch(o.id, {});
      return { ok: true, fileId: f.id };
    }
    case "removeFile": {
      const lock = editable(o);
      if (lock) return bad(lock, 409);
      const { data } = await supabase.from("supply_order_files").select("*").eq("id", String(body.fileId ?? "")).maybeSingle();
      const f = data as FileRow | null;
      if (!f || f.order_id !== o.id) return bad("That file is not on this order.", 404);
      await supabase.storage.from(ORDER_BUCKET).remove([f.path]);
      await supabase.from("supply_order_files").delete().eq("id", f.id);
      return { ok: true };
    }
    case "pasteText": {
      const lock = editable(o);
      if (lock) return bad(lock, 409);
      const text = String(body.text ?? "").trim();
      if (text.length < 10) return bad("Paste the order confirmation text first.");
      if (text.length > ORDER_TEXT_MAX) return bad("That text is too long. Paste just the order part of the email.");
      if ((await storedFileCount(o.id)) >= ORDER_MAX_FILES) return bad(`An order holds up to ${ORDER_MAX_FILES} files.`);
      // Card numbers never reach storage, even in pasted text.
      const clean = scrubCard(text);
      const path = filePath(o.id, ORDER_TEXT_TYPE);
      const { error: upErr } = await supabase.storage.from(ORDER_BUCKET).upload(path, new Blob([clean], { type: ORDER_TEXT_TYPE }), { contentType: ORDER_TEXT_TYPE, upsert: false });
      if (upErr) return bad("Could not save the text. Try again.", 500);
      const position = (await filesOf(o.id)).length;
      const { data, error } = await supabase.from("supply_order_files").insert({ order_id: o.id, path, file_type: ORDER_TEXT_TYPE, size_bytes: clean.length, status: "stored", position }).select("id").single();
      if (error || !data) return bad("Could not save the text. Try again.", 500);
      return { ok: true, fileId: (data as { id: string }).id };
    }
    case "read":
      return readOrder(o, now);
    case "save":
      return saveOrder(o, body);
    case "confirm":
    case "confirmAnyway":
      if (!canConfirmOrders(viewer)) return ADMINS_ONLY;
      return confirmOrder(o, viewer, body.action === "confirmAnyway" ? String(body.note ?? "") : null, now);
    case "reopen":
      if (!canConfirmOrders(viewer)) return ADMINS_ONLY;
      return reopenOrder(o);
    case "delete": {
      const lock = editable(o);
      if (lock) return bad(lock, 409);
      await touch(o.id, { deleted_at: now.toISOString() });
      return { ok: true };
    }
    default:
      return bad("Unknown action.");
  }
}

// ----- Reading -----

async function downloadFile(f: FileRow): Promise<ReadFile | null> {
  const { data, error } = await supabase.storage.from(ORDER_BUCKET).download(f.path);
  if (error || !data) return null;
  return { type: f.file_type, data: Buffer.from(await (data as Blob).arrayBuffer()) };
}

async function memoryFor(store: { storeId: string | null; storeName: string }, texts: string[]): Promise<Map<string, { catalog_id: string | null; not_item: boolean }>> {
  const keys = [...new Set(texts.map((t) => memoryKey(store, t).wording_key).filter(Boolean))];
  if (!keys.length) return new Map();
  const { data } = await supabase.from("supply_match_memory").select("*").eq("store_key", memoryKey(store, "").store_key).in("wording_key", keys);
  return new Map(((data as { wording_key: string; catalog_id: string | null; not_item: boolean }[]) ?? []).map((m) => [m.wording_key, m]));
}

/** The store id the receipt's store name points to, if any ("Sam's Club" finds "Sam's Club delivery"). */
export function storeFromName(name: string, stores: StoreInfo[]): string | null {
  const k = itemKey(name);
  if (!k) return null;
  const first = k.split(" ")[0];
  const hit = stores.filter((s) => !s.retired).find((s) => itemKey(s.name).startsWith(k) || k.startsWith(itemKey(s.name)) || itemKey(s.name).split(" ")[0] === first);
  return hit?.id ?? null;
}

async function readOrder(o: OrderRow, now: Date): Promise<Result<{ id: string }>> {
  const lock = editable(o);
  if (lock) return bad(lock, 409);
  const files = (await filesOf(o.id)).filter((f) => f.status === "stored");
  if (!files.length) return bad("Add a photo, PDF, or pasted text first.");
  // The AI takes up to 32 MB a request, and files grow by a third when sent.
  if (files.reduce((n, f) => n + (f.size_bytes || 0), 0) > 22 * 1024 * 1024) return bad("These files are too large to read together. Split the order, or use smaller photos.");
  const loaded = (await Promise.all(files.map(downloadFile))).filter((f): f is ReadFile => !!f);
  if (loaded.length !== files.length) return bad("Could not open every file. Try again.", 500);
  const today = chicagoToday(now);
  const [cat, stores] = await Promise.all([catalog(), listStores()]);
  const events = await windowEvents(addDaysIso(today, -7), addDaysIso(today, SUGGEST_DAYS + 7));
  const products = productsFrom(cat, events, stores);
  let raw: unknown;
  try {
    raw = await orderReader.read(loaded, products);
  } catch (err) {
    console.error("[orders] read failed:", err instanceof Error ? err.message : err);
    await touch(o.id, { read_note: "The receipt could not be read. Try again, or type the lines in." });
    return bad("The receipt could not be read. Try again, or type the lines in.", 502);
  }
  const read = cleanRead(raw, new Set(products.map((p) => p.id)));
  const storeId = o.store_id ?? storeFromName(read.storeName, stores);
  const store = { storeId, storeName: read.storeName || o.store_name };
  const memory = await memoryFor(store, read.lines.map((l) => l.rawText));
  const byId = new Map(products.map((p) => [p.id, p]));
  const orderDate = read.orderDate ?? o.order_date;
  const allLines = events.flatMap((e) => e.lines);

  // Replace the lines (a re-read starts over).
  await supabase.from("supply_order_lines").delete().eq("order_id", o.id);
  const rows = read.lines.map((l, i) => {
    const mem = l.kind === "unreadable" ? undefined : memory.get(memoryKey(store, l.rawText).wording_key);
    let productId: string | null = null;
    let notItem = false;
    let from: string | null = null;
    if (mem?.not_item) [notItem, from] = [true, "memory"];
    else if (mem?.catalog_id && byId.has(mem.catalog_id)) [productId, from] = [mem.catalog_id, "memory"];
    else if (l.suggestion) [productId, from] = [l.suggestion, "ai"];
    else if (l.kind === "item") {
      const hit = nameMatch(l.rawText, l.brand, products);
      if (hit) [productId, from] = [hit.id, "name"];
    }
    return {
      order_id: o.id,
      position: i,
      kind: l.kind,
      raw_text: l.rawText,
      brand: l.brand,
      size: l.size,
      quantity: l.quantity,
      unit_cents: l.unitCents,
      line_cents: l.lineCents,
      catalog_id: productId && !productId.startsWith(LIST_PREFIX) ? productId : null,
      list_item: productId?.startsWith(LIST_PREFIX) ? byId.get(productId)!.name : null,
      not_item: notItem,
      match_from: from,
      spread: l.spread,
      attached: l.attached,
      share_cents: 0,
    };
  });
  const inserted = rows.length ? ((await supabase.from("supply_order_lines").insert(rows).select("*")).data as LineRow[] | null) ?? [] : [];
  // Suggested splits, so the common case is one tap.
  const splitRows: Record<string, unknown>[] = [];
  for (const l of inserted) {
    const pid = l.catalog_id ?? (l.list_item ? listProductId(l.list_item) : null);
    const p = pid ? byId.get(pid) : null;
    if (!p || l.not_item || l.kind !== "item") continue;
    for (const s of suggestEvents(p, num(l.quantity), { storeId, orderDate, today }, allLines)) {
      if (s.quantity > 0) splitRows.push({ line_id: l.id, order_id: o.id, session_id: s.sessionId, line_ref: s.lineRef, quantity: s.quantity, cents: 0 });
    }
  }
  if (splitRows.length) await supabase.from("supply_order_splits").insert(splitRows);

  const others = await dupeCandidates(o.id, orderDate);
  const dupe = findDuplicate({ id: o.id, storeId, storeName: store.storeName, orderDate, totalCents: read.totalCents }, others);
  await touch(o.id, {
    status: "waiting",
    store_id: storeId,
    store_name: store.storeName,
    order_date: orderDate,
    payment_label: read.paymentLabel || o.payment_label,
    subtotal_cents: read.subtotalCents,
    tax_cents: read.taxCents,
    delivery_cents: read.fees.delivery,
    tip_cents: read.fees.tip,
    bag_cents: read.fees.bag,
    other_fee_cents: read.fees.other,
    total_cents: read.totalCents,
    duplicate_of: dupe?.id ?? null,
    read_note: read.lines.length ? "" : "No lines were found. Type them in, or try clearer photos.",
    read_at: now.toISOString(),
  });
  return { ok: true, id: o.id };
}

async function dupeCandidates(selfId: string, date: string | null) {
  if (!date) return [];
  const { data } = await supabase.from("supply_orders").select("id, store_id, store_name, order_date, total_cents, deleted_at").eq("order_date", date);
  return ((data as (OrderRow & { deleted_at: string | null })[]) ?? []).filter((r) => !r.deleted_at && r.id !== selfId).map((r) => ({ id: r.id, storeId: r.store_id, storeName: r.store_name ?? "", orderDate: r.order_date, totalCents: r.total_cents }));
}

// ----- Saving the review -----

interface LineIn {
  kind: LineKind;
  rawText: string;
  brand: string;
  size: string;
  quantity: number;
  unitCents: number | null;
  lineCents: number | null;
  productId: string | null;
  notItem: boolean;
  matchFrom: string | null;
  spread: boolean;
  attached: boolean;
  splits: SplitIn[];
}

function cleanLineIn(raw: unknown): { ok: true; value: LineIn } | { ok: false; error: string } {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawText = scrubCard(String(r.rawText ?? "").replace(/\s+/g, " ").trim()).slice(0, 200);
  let kind: LineKind = isLineKind(r.kind) && r.kind !== "difference" ? r.kind : "item";
  const lineCents = r.lineCents === null || r.lineCents === "" || r.lineCents === undefined ? null : typeof r.lineCents === "number" ? Math.round(r.lineCents) : moneyCents(r.lineCents);
  if (r.lineCents !== null && r.lineCents !== "" && r.lineCents !== undefined && lineCents === null) return { ok: false, error: `"${rawText || COULD_NOT_READ}": enter the price in dollars, like 12.99.` };
  if (kind === "unreadable" && lineCents !== null) kind = "item"; // filled in by a person
  if (kind !== "unreadable" && lineCents === null) kind = "unreadable";
  const signed = lineCents === null ? null : kind === "discount" || kind === "return" ? -Math.abs(lineCents) : kind === "item" ? Math.abs(lineCents) : lineCents;
  const quantity = cleanQuantity(r.quantity);
  const unitCents = typeof r.unitCents === "number" ? Math.round(r.unitCents) : moneyCents(r.unitCents);
  const productId = typeof r.productId === "string" && r.productId ? r.productId.slice(0, 200) : null;
  const notItem = r.notItem === true;
  const splits: SplitIn[] = (Array.isArray(r.splits) ? r.splits : []).slice(0, 30).map((s) => {
    const x = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
    return { sessionId: typeof x.sessionId === "string" && x.sessionId ? x.sessionId : null, lineRef: typeof x.lineRef === "string" && x.lineRef ? x.lineRef.slice(0, 200) : null, quantity: Number(x.quantity) };
  });
  const err = checkSplits(quantity, splits.filter((s) => s.sessionId !== null));
  if (err) return { ok: false, error: `"${rawText || COULD_NOT_READ}": ${err}` };
  return {
    ok: true,
    value: {
      kind,
      rawText: rawText || (kind === "unreadable" ? COULD_NOT_READ : ""),
      brand: scrubCard(String(r.brand ?? "")).trim().slice(0, 80),
      size: scrubCard(String(r.size ?? "")).trim().slice(0, 60),
      quantity,
      unitCents: unitCents === null ? null : kind === "discount" || kind === "return" ? -Math.abs(unitCents) : unitCents,
      lineCents: signed,
      productId: notItem ? null : productId,
      notItem,
      matchFrom: typeof r.matchFrom === "string" && ["memory", "ai", "name", "person"].includes(r.matchFrom) ? r.matchFrom : null,
      spread: (kind === "discount" || kind === "return") && r.spread === true,
      attached: (kind === "discount" || kind === "return") && r.attached === true && r.spread !== true,
      splits: splits.filter((s) => s.sessionId !== null),
    },
  };
}

const optCents = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : typeof v === "number" ? Math.round(v) : moneyCents(v));

async function saveOrder(o: OrderRow, body: Record<string, unknown>): Promise<Result<{ id: string }>> {
  const lock = editable(o);
  if (lock) return bad(lock, 409);
  const h = (body.header && typeof body.header === "object" ? body.header : {}) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  if ("storeId" in h) patch.store_id = typeof h.storeId === "string" && h.storeId ? h.storeId : null;
  if ("storeName" in h) patch.store_name = scrubCard(String(h.storeName ?? "")).trim().slice(0, 80);
  if ("orderDate" in h) patch.order_date = cleanDate(h.orderDate);
  if ("placedById" in h && typeof h.placedById === "string") {
    const { data } = await supabase.from("staff").select("id, name, role").eq("id", h.placedById).maybeSingle();
    const s = data as { id: string; name: string; role: string } | null;
    if (s && isAdminRole(s.role)) [patch.placed_by, patch.placed_by_name] = [s.id, s.name];
  }
  if ("paymentLabel" in h) patch.payment_label = cleanPaymentLabel(h.paymentLabel);
  for (const [k, col] of [["subtotalCents", "subtotal_cents"], ["totalCents", "total_cents"]] as const) {
    if (!(k in h)) continue;
    const c = optCents(h[k]);
    if (h[k] !== null && h[k] !== "" && c === null) return bad("Enter amounts in dollars, like 12.99.");
    patch[col] = c;
  }
  for (const [k, col] of [["taxCents", "tax_cents"], ["delivery", "delivery_cents"], ["tip", "tip_cents"], ["bag", "bag_cents"], ["other", "other_fee_cents"]] as const) {
    if (!(k in h)) continue;
    const c = optCents(h[k]);
    if (h[k] !== null && h[k] !== "" && c === null) return bad("Enter amounts in dollars, like 12.99.");
    patch[col] = c ?? 0;
  }

  if (Array.isArray(body.lines)) {
    if (body.lines.length > 300) return bad("An order holds up to 300 lines.");
    const lines: LineIn[] = [];
    for (const raw of body.lines) {
      const c = cleanLineIn(raw);
      if (!c.ok) return bad(c.error);
      lines.push(c.value);
    }
    await supabase.from("supply_order_lines").delete().eq("order_id", o.id);
    const rows = lines.map((l, i) => ({
      order_id: o.id,
      position: i,
      kind: l.kind,
      raw_text: l.rawText,
      brand: l.brand,
      size: l.size,
      quantity: l.quantity,
      unit_cents: l.unitCents,
      line_cents: l.lineCents,
      catalog_id: l.productId && !l.productId.startsWith(LIST_PREFIX) ? l.productId : null,
      list_item: l.productId?.startsWith(LIST_PREFIX) ? (typeof (body.listNames as Record<string, unknown> | undefined)?.[l.productId] === "string" ? String((body.listNames as Record<string, string>)[l.productId]).slice(0, 120) : l.productId.slice(LIST_PREFIX.length)) : null,
      not_item: l.notItem,
      match_from: l.matchFrom,
      spread: l.spread,
      attached: l.attached,
      share_cents: 0,
    }));
    const inserted = rows.length ? (((await supabase.from("supply_order_lines").insert(rows).select("*")).data as LineRow[] | null) ?? []) : [];
    const byPos = new Map(inserted.map((r) => [Number(r.position), r]));
    const splitRows = lines.flatMap((l, i) => (l.splits.map((s) => ({ line_id: byPos.get(i)?.id, order_id: o.id, session_id: s.sessionId, line_ref: s.lineRef, quantity: s.quantity, cents: 0 })))).filter((s) => s.line_id);
    if (splitRows.length) await supabase.from("supply_order_splits").insert(splitRows);
  }
  if (o.status === "draft" && Array.isArray(body.lines) && body.lines.length) patch.status = "waiting";
  const merged = { ...o, ...patch } as OrderRow;
  const dupe = findDuplicate({ id: o.id, storeId: merged.store_id, storeName: merged.store_name, orderDate: merged.order_date, totalCents: merged.total_cents }, await dupeCandidates(o.id, merged.order_date));
  patch.duplicate_of = dupe?.id ?? null;
  if (!(await touch(o.id, patch))) return bad("Could not save. Try again.", 500);
  return { ok: true, id: o.id };
}

// ----- Confirm and reopen -----

async function confirmOrder(o: OrderRow, admin: StaffMember, anywayNote: string | null, now: Date): Promise<Result<{ id: string }>> {
  if (o.status !== "waiting") return bad(o.status === "confirmed" ? "This order is already confirmed." : "Read the receipt or add the lines first.", 409);
  let lines = await linesOf(o.id);
  if (!lines.length) return bad("This order has no lines.");
  const unread = lines.filter((l) => l.line_cents === null);
  if (unread.length) return bad(`Fill in the price on every line marked ${COULD_NOT_READ}.`);
  const open = lines.filter((l) => l.kind !== "difference" && !l.spread && !l.attached && !l.not_item && !l.catalog_id && !l.list_item);
  if (open.length) return bad(`Match every line to a product or pick "Not a shopping list item". ${open.length} still open.`);
  const fees = feesOf(o);
  const totals = checkTotals({ taxCents: o.tax_cents, fees, totalCents: o.total_cents }, totalsLines(lines));
  let needsLookCents = 0;
  let note = "";
  if (!totals.addsUp) {
    if (anywayNote === null) return bad(`This order ${totals.reason.toLowerCase()}. Fix the lines, or use Confirm anyway with a note.`, 409);
    note = anywayNote.replace(/\s+/g, " ").trim().slice(0, 300);
    if (note.length < 3) return bad("Add a note saying why it is confirmed anyway.");
    if (o.total_cents === null) return bad("Enter the order total first.");
    needsLookCents = totals.differenceCents;
    const { data } = await supabase
      .from("supply_order_lines")
      .insert({ order_id: o.id, position: lines.length, kind: "difference", raw_text: UNEXPLAINED, quantity: 1, line_cents: needsLookCents, unit_cents: needsLookCents, not_item: true, match_from: "person", share_cents: 0 })
      .select("*")
      .single();
    if (!data) return bad("Could not save. Try again.", 500);
    lines = [...lines, { ...(data as LineRow), quantity: 1 }];
  }

  // Shopping list items picked as the match become catalog rows now.
  const storeName = o.store_id ? ((await listStores()).find((s) => s.id === o.store_id)?.name ?? o.store_name) : o.store_name;
  const cat = await catalog();
  for (const l of lines.filter((x) => x.list_item && !x.catalog_id)) {
    const existing = cat.find((c) => [c.product, ...c.aliases].some((n) => itemKey(n) === itemKey(l.list_item!)));
    let id = existing?.id ?? null;
    if (!id) {
      const unit = l.line_cents !== null && l.quantity > 0 ? Math.max(0, Math.round(l.line_cents / l.quantity)) : 0;
      const { data } = await supabase
        .from("supply_catalog")
        .insert({ product: l.list_item!.trim().length >= 2 ? l.list_item!.trim().slice(0, 120) : `Item ${l.list_item!.trim()}`.trim(), brand: l.brand, size: l.size, cost_cents: unit, store: storeName.slice(0, 80), aliases: [], created_by: admin.id, updated_by: admin.id })
        .select("*")
        .single();
      id = (data as { id: string } | null)?.id ?? null;
      if (data) cat.push({ ...(data as CatalogLite), aliases: [] });
    }
    if (!id) return bad("Could not add the product. Try again.", 500);
    await supabase.from("supply_order_lines").update({ catalog_id: id }).eq("id", l.id);
    l.catalog_id = id;
  }
  // An attached discount takes the product of the item above it.
  for (let i = 1; i < lines.length; i++) if (lines[i].attached && !lines[i].catalog_id) lines[i].catalog_id = lines[i - 1].catalog_id;

  const splits = await splitsOf([o.id]);
  const plan = confirmPlan(
    lines.map((l) => ({ id: l.id, kind: l.kind, lineCents: l.line_cents, attached: l.attached, spread: l.spread, quantity: l.quantity, splits: splits.filter((s) => s.line_id === l.id && s.session_id).map((s) => ({ sessionId: s.session_id, lineRef: s.line_ref, quantity: s.quantity })) })),
    { taxCents: o.tax_cents, fees }
  );
  for (const l of lines) await supabase.from("supply_order_lines").update({ share_cents: plan.shares.get(l.id) ?? 0, catalog_id: l.catalog_id }).eq("id", l.id);
  await supabase.from("supply_order_splits").delete().eq("order_id", o.id);
  if (plan.splits.length) {
    const { error } = await supabase.from("supply_order_splits").insert(plan.splits.map((s) => ({ line_id: s.lineId, order_id: o.id, session_id: s.sessionId, line_ref: s.lineRef, quantity: s.quantity, cents: s.cents })));
    if (error) return bad("Could not save the splits. Try again.", 500);
  }

  // Remember the matches for next time.
  const store = { storeId: o.store_id, storeName: o.store_name };
  const memory = new Map<string, Record<string, unknown>>();
  for (const l of lines) {
    if (l.kind === "difference" || l.kind === "unreadable" || l.spread || l.attached || l.raw_text === COULD_NOT_READ) continue;
    const k = memoryKey(store, l.raw_text);
    if (!k.wording_key) continue;
    memory.set(k.wording_key, { ...k, catalog_id: l.not_item ? null : l.catalog_id, not_item: l.not_item, updated_at: now.toISOString() });
  }
  if (memory.size) {
    const { data: prev } = await supabase.from("supply_match_memory").select("*").eq("store_key", memoryKey(store, "").store_key).in("wording_key", [...memory.keys()]);
    const times = new Map(((prev as { wording_key: string; times: number }[]) ?? []).map((p) => [p.wording_key, p.times]));
    await supabase.from("supply_match_memory").upsert([...memory.values()].map((m) => ({ ...m, times: (times.get(String(m.wording_key)) ?? 0) + 1 })), { onConflict: "store_key,wording_key" });
  }

  const ok = await touch(o.id, { status: "confirmed", needs_look_cents: needsLookCents, confirm_note: note, confirmed_by: admin.id, confirmed_by_name: firstName(admin.name) || admin.name, confirmed_at: now.toISOString() });
  if (!ok) return bad("Could not save. Try again.", 500);

  await markOrdered(plan.splits, admin);
  await refreshLastPaid([...new Set(lines.map((l) => l.catalog_id).filter((x): x is string => !!x))]);
  return { ok: true, id: o.id };
}

/** The Shopping list lines an order covers are marked ordered, by the admin who confirmed, unless they already are. */
async function markOrdered(splits: { sessionId: string | null; lineRef: string | null }[], admin: StaffMember): Promise<void> {
  const bySession = new Map<string, Set<string>>();
  for (const s of splits) if (s.sessionId && s.lineRef) bySession.set(s.sessionId, (bySession.get(s.sessionId) ?? new Set()).add(s.lineRef));
  for (const [sessionId, refs] of bySession) {
    const session = await getTeamSession(sessionId);
    if (!session || session.status !== "submitted") continue;
    const view = await staffSheet(session).catch(() => null);
    const lines = view?.sheet.sections.flatMap((s) => s.lines) ?? [];
    for (const ref of refs) {
      const line = lines.find((l) => l.ref === ref);
      if (!line || line.ordered) continue;
      await applySheetAction(session, { id: admin.id, name: firstName(admin.name) || admin.name }, { action: "ordered", ref, on: true }).catch((e) => console.error("[orders] marking ordered failed:", e));
    }
  }
}

async function reopenOrder(o: OrderRow): Promise<Result<{ id: string }>> {
  if (o.status !== "confirmed") return bad("Only a confirmed order can be reopened.", 409);
  const lines = await linesOf(o.id);
  const diff = lines.filter((l) => l.kind === "difference").map((l) => l.id);
  if (diff.length) await supabase.from("supply_order_lines").delete().in("id", diff);
  // Back to the splits as a person set them: events only, no cents, no General stock remainder.
  const splits = await splitsOf([o.id]);
  await supabase.from("supply_order_splits").delete().eq("order_id", o.id);
  const keep = splits.filter((s) => s.session_id && !diff.includes(s.line_id)).map((s) => ({ line_id: s.line_id, order_id: o.id, session_id: s.session_id, line_ref: s.line_ref, quantity: s.quantity, cents: 0 }));
  if (keep.length) await supabase.from("supply_order_splits").insert(keep);
  for (const l of lines.filter((x) => !diff.includes(x.id))) await supabase.from("supply_order_lines").update({ share_cents: 0 }).eq("id", l.id);
  await touch(o.id, { status: "waiting", needs_look_cents: 0, confirm_note: "", confirmed_by: null, confirmed_by_name: null, confirmed_at: null });
  await refreshLastPaid([...new Set(lines.map((l) => l.catalog_id).filter((x): x is string => !!x))]);
  return { ok: true, id: o.id };
}

// ----- Purchases, Item costs, and what Business and the Shopping list read -----

async function confirmedOrders(): Promise<OrderRow[]> {
  const { data, error } = await supabase.from("supply_orders").select("*").eq("status", "confirmed").is("deleted_at", null);
  if (error) return [];
  return (data as OrderRow[]) ?? [];
}

/** Every confirmed purchase by product: each line before tax and fees, attached discounts in. */
async function purchasesByProduct(onlyIds?: string[]): Promise<Map<string, Purchase[]>> {
  const orders = await confirmedOrders();
  const out = new Map<string, Purchase[]>();
  if (!orders.length) return out;
  const stores = await listStores();
  const { data } = await supabase.from("supply_order_lines").select("*").in("order_id", orders.map((o) => o.id));
  const lines = ((data as LineRow[]) ?? []).map((l) => ({ ...l, quantity: num(l.quantity) }));
  for (const o of orders) {
    const mine = lines.filter((l) => l.order_id === o.id).sort((a, b) => a.position - b.position);
    const byId = new Map(mine.map((l) => [l.id, l]));
    for (const n of netLines(mine.map((l) => ({ id: l.id, kind: l.kind, lineCents: l.line_cents, attached: l.attached, spread: l.spread })))) {
      const l = byId.get(n.id)!;
      if (!l.catalog_id || l.not_item || l.kind !== "item" || (onlyIds && !onlyIds.includes(l.catalog_id))) continue;
      const list = out.get(l.catalog_id) ?? [];
      list.push({ orderId: o.id, orderDate: o.order_date ?? o.confirmed_at?.slice(0, 10) ?? o.created_at.slice(0, 10), confirmedAt: o.confirmed_at ?? "", store: storeLabel(o, stores), quantity: l.quantity, cents: n.cents, size: l.size });
      out.set(l.catalog_id, list);
    }
  }
  return out;
}

/** supply_catalog.last_paid_cents and last_paid_on, from the confirmed purchases. */
async function refreshLastPaid(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const purchases = await purchasesByProduct(ids);
  for (const id of ids) {
    const c = itemCost(purchases.get(id) ?? []);
    await supabase.from("supply_catalog").update({ last_paid_cents: c?.lastCents ?? null, last_paid_on: c?.lastOn ?? null }).eq("id", id);
  }
}

export interface ItemCostRow extends ItemCost {
  id: string;
  product: string;
  brand: string;
  size: string;
  store: string;
  purchases: (Purchase & { href: string; unitCents: number })[];
}

/** The Item costs page: admins only. Products with at least one confirmed purchase, most bought first. */
export async function itemCosts(admin: StaffMember): Promise<{ ready: boolean; rows: ItemCostRow[] } | null> {
  if (!canConfirmOrders(admin)) return null;
  if (!(await ordersReady())) return { ready: false, rows: [] };
  const [cat, purchases] = await Promise.all([catalog(), purchasesByProduct()]);
  const rows: ItemCostRow[] = [];
  for (const c of cat) {
    const list = purchases.get(c.id) ?? [];
    const cost = itemCost(list, c.size);
    if (!cost) continue;
    rows.push({
      ...cost,
      id: c.id,
      product: c.product,
      brand: c.brand,
      size: c.size,
      store: c.store,
      purchases: [...list].sort((a, b) => b.orderDate.localeCompare(a.orderDate)).map((p) => ({ ...p, href: `/team/admin/orders/${p.orderId}`, unitCents: Math.round(p.cents / p.quantity) })),
    });
  }
  return { ready: true, rows: rows.sort((a, b) => b.times - a.times || a.product.localeCompare(b.product)) };
}

/** What confirmed orders put on one event: admins only, null for anyone else. Empty when there are none. */
export async function orderActualFor(viewer: StaffMember, sessionId: string): Promise<OrderActual | null> {
  if (!canConfirmOrders(viewer)) return null;
  const { data, error } = await supabase.from("supply_order_splits").select("*").eq("session_id", sessionId);
  if (error || !data?.length) return { cents: 0, byRef: {} };
  const rows = (data as SplitRow[]).map((s) => ({ ...s, cents: num(s.cents) }));
  const orderIds = [...new Set(rows.map((r) => r.order_id))];
  const { data: orders } = await supabase.from("supply_orders").select("id, status, deleted_at").in("id", orderIds);
  const live = new Set(((orders as { id: string; status: string; deleted_at: string | null }[]) ?? []).filter((o) => o.status === "confirmed" && !o.deleted_at).map((o) => o.id));
  const out: OrderActual = { cents: 0, byRef: {} };
  for (const s of rows) {
    if (!live.has(s.order_id)) continue;
    out.cents += s.cents;
    if (s.line_ref) out.byRef[s.line_ref] = (out.byRef[s.line_ref] ?? 0) + s.cents;
  }
  return out;
}

export { GENERAL_STOCK };
