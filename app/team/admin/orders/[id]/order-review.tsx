"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { OrderPage } from "@/lib/team/supply-orders-db";
import {
  checkTotals,
  COULD_NOT_READ,
  fmtQty,
  GENERAL_STOCK,
  LIST_PREFIX,
  moneyCents,
  NEEDS_LOOK,
  NOT_ITEM,
  ORDER_STATUS_LABEL,
  POSSIBLE_DUPLICATE,
  suggestEvents,
  UNEXPLAINED,
  usd,
  type EventSuggestion,
  type LineKind,
  type ListLine,
} from "@/lib/team/supply-orders";
import NewOrder from "../new/new-order";

// The review screen. Each receipt line sits next to its suggested product and
// events; a person confirms, changes, or picks "Not a shopping list item",
// and splits the quantity across events (the rest goes to General stock).
// Prices here are the order's own, which anyone adding it already sees on the
// receipt. Item costs and paid prices elsewhere stay admins only.

const card = "rounded-2xl border border-[#DDD5CC] bg-white px-4 py-3";
const field = "rounded-lg border border-[#DDD5CC] bg-white px-2 py-1.5 text-[16px] text-[#2C2420]";
const small = "rounded-lg border border-[#DDD5CC] bg-white px-2 py-1 text-[15px] text-[#2C2420]";
const btn = "rounded-lg bg-[#2C2420] px-3 py-2 text-[15px] font-semibold text-white disabled:opacity-60";
const ghost = "rounded-lg border border-[#DDD5CC] bg-white px-3 py-2 text-[15px] font-semibold text-[#2C2420] disabled:opacity-60";
const tag = "inline-block rounded-full px-2 py-0.5 text-xs font-semibold";

const dollars = (c: number | null) => (c === null ? "" : (c / 100).toFixed(2));
const MATCH_TAG: Record<string, string> = { memory: "Matched like last time", ai: "Suggested", name: "Suggested", person: "" };

interface SplitState {
  sessionId: string;
  lineRef: string;
  quantity: string;
}

interface LineState {
  key: string;
  kind: LineKind;
  rawText: string;
  brand: string;
  size: string;
  quantity: string;
  line: string; // dollars
  productId: string; // "" none, "not" for Not a shopping list item
  matchFrom: string | null;
  spread: boolean;
  attached: boolean;
  splits: SplitState[];
  confirmedSplits: { sessionId: string | null; lineRef: string | null; quantity: number; cents: number }[];
}

async function post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch("/api/team/admin/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(data.error ?? "Could not save. Try again."));
  return data;
}

export default function OrderReview({ page }: { page: OrderPage }) {
  const router = useRouter();
  const o = page.order;
  const locked = o.status === "confirmed";
  const [header, setHeader] = useState({
    storeId: o.storeId ?? "",
    storeName: o.storeName,
    orderDate: o.orderDate ?? "",
    placedById: o.placedById ?? "",
    paymentLabel: o.paymentLabel,
    subtotal: dollars(o.subtotalCents),
    tax: dollars(o.taxCents),
    delivery: dollars(o.fees.delivery),
    tip: dollars(o.fees.tip),
    bag: dollars(o.fees.bag),
    other: dollars(o.fees.other),
    total: dollars(o.totalCents),
  });
  const [lines, setLines] = useState<LineState[]>(() =>
    o.lines.map((l, i) => ({
      key: `${l.id}-${i}`,
      kind: l.kind,
      rawText: l.rawText,
      brand: l.brand,
      size: l.size,
      quantity: fmtQty(l.quantity),
      line: dollars(l.lineCents),
      productId: l.notItem ? "not" : (l.productId ?? ""),
      matchFrom: l.matchFrom,
      spread: l.spread,
      attached: l.attached,
      splits: l.splits.filter((s) => s.sessionId).map((s) => ({ sessionId: s.sessionId!, lineRef: s.lineRef ?? "", quantity: fmtQty(s.quantity) })),
      confirmedSplits: l.splits,
    }))
  );
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [showAnyway, setShowAnyway] = useState(false);
  const [dirty, setDirty] = useState(false);

  const eventsById = useMemo(() => new Map(page.events.map((e) => [e.sessionId, e])), [page.events]);
  const productsById = useMemo(() => new Map(page.products.map((p) => [p.id, p])), [page.products]);
  const listLines: ListLine[] = useMemo(
    () => page.events.flatMap((e) => e.lines.map((l) => ({ sessionId: e.sessionId, eventTitle: e.title, eventDay: e.day, ref: l.ref, name: l.name, quantity: l.quantity, store: l.store, ordered: l.ordered, fromSupply: false }))),
    [page.events]
  );
  const catalogProducts = page.products.filter((p) => !p.id.startsWith(LIST_PREFIX));
  const listProducts = page.products.filter((p) => p.id.startsWith(LIST_PREFIX));

  const fees = { delivery: moneyCents(header.delivery) ?? 0, tip: moneyCents(header.tip) ?? 0, bag: moneyCents(header.bag) ?? 0, other: moneyCents(header.other) ?? 0 };
  const lineCents = (l: LineState) => {
    const c = moneyCents(l.line);
    if (c === null) return null;
    return l.kind === "discount" || l.kind === "return" ? -Math.abs(c) : l.kind === "difference" ? c : Math.abs(c);
  };
  const totals = checkTotals({ taxCents: moneyCents(header.tax) ?? 0, fees, totalCents: moneyCents(header.total) }, lines.map((l) => ({ kind: l.kind, lineCents: lineCents(l) })));

  const edit = (i: number, patch: Partial<LineState>) => {
    setDirty(true);
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  };
  const setHead = (k: keyof typeof header, v: string) => {
    setDirty(true);
    setHeader((h) => ({ ...h, [k]: v }));
  };

  const suggestionsFor = (l: LineState): EventSuggestion[] => {
    const p = l.productId && l.productId !== "not" ? productsById.get(l.productId) : null;
    if (!p) return [];
    return suggestEvents(p, Number(l.quantity) || 1, { storeId: header.storeId || null, orderDate: header.orderDate || null, today: header.orderDate || new Date().toISOString().slice(0, 10) }, listLines).filter((s) => s.quantity > 0);
  };

  function body() {
    const listNames: Record<string, string> = {};
    for (const p of listProducts) listNames[p.id] = p.name;
    return {
      orderId: o.id,
      listNames,
      header: { ...header, storeId: header.storeId || null, subtotalCents: header.subtotal, totalCents: header.total, taxCents: header.tax },
      lines: lines
        .filter((l) => l.kind !== "difference")
        .map((l) => ({
          kind: l.kind,
          rawText: l.rawText,
          brand: l.brand,
          size: l.size,
          quantity: Number(l.quantity) || 1,
          lineCents: l.line.trim() === "" ? null : l.line,
          productId: l.productId && l.productId !== "not" ? l.productId : null,
          notItem: l.productId === "not",
          matchFrom: l.matchFrom,
          spread: l.spread,
          attached: l.attached,
          splits: l.splits.filter((s) => s.sessionId).map((s) => ({ sessionId: s.sessionId, lineRef: s.lineRef || null, quantity: Number(s.quantity) })),
        })),
    };
  }

  async function run(label: string, fn: () => Promise<unknown>, after: "refresh" | "list" = "refresh") {
    setError("");
    setBusy(label);
    try {
      await fn();
      setDirty(false);
      if (after === "list") router.push("/team/admin/orders");
      else router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Try again.");
    } finally {
      setBusy("");
    }
  }

  const save = () => post({ action: "save", ...body() });

  return (
    <>
      <div className="px-1 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="font-heading text-2xl font-bold text-[#2C2420]">{o.storeName || "Order"}</h1>
          <p className="text-[15px] text-[#6B5D52]">
            {ORDER_STATUS_LABEL[o.status]}
            {o.confirmedByName && o.confirmedAt ? `, by ${o.confirmedByName} on ${new Date(o.confirmedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : ""} · added by {o.createdByName || "someone"}
          </p>
          <div className="mt-1 flex flex-wrap gap-1">
            {(locked ? o.needsLook : totals.needsLook && o.status !== "draft") && <span className={`${tag} bg-[#FBE3D3] text-[#9A3412]`}>{NEEDS_LOOK}{locked ? `: ${o.needsLookText}` : totals.reason ? `: ${totals.reason}` : ""}</span>}
            {o.duplicate && (
              <Link href={`/team/admin/orders/${o.duplicate.id}`} className={`${tag} bg-[#FEF3C7] text-[#92400E] underline`}>
                {POSSIBLE_DUPLICATE} of {o.duplicate.label}
              </Link>
            )}
          </div>
          {locked && o.confirmNote && <p className="mt-1 text-sm text-[#6B5D52]">Confirm note: {o.confirmNote}</p>}
          {o.readNote && <p className="mt-1 text-sm text-[#9A7049]">{o.readNote}</p>}
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <section className={`${card} space-y-2 lg:sticky lg:top-4 lg:self-start`} aria-label="Files">
          <h2 className="font-heading text-base font-bold text-[#2C2420]">Files</h2>
          {o.files.length === 0 && <p className="text-sm text-[#6B5D52]">No files yet.</p>}
          {o.files.map((f, i) =>
            f.type.startsWith("image/") ? (
              <a key={f.id} href={f.href} target="_blank" rel="noreferrer" className="block">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={f.href} alt={`Receipt file ${i + 1}`} className="w-full rounded-lg border border-[#EFE8E0]" />
              </a>
            ) : (
              <a key={f.id} href={f.href} target="_blank" rel="noreferrer" className="block text-[15px] text-[#B5845A] underline">
                {f.type === "application/pdf" ? `PDF ${i + 1}` : `Pasted text ${i + 1}`}
              </a>
            )
          )}
          {!locked && (
            <details className="pt-1">
              <summary className="cursor-pointer text-sm font-semibold text-[#2C2420]">Add files or read again</summary>
              <p className="mt-1 text-xs text-[#9A7049]">Reading again replaces the lines on this order.</p>
              <div className="mt-2">
                <NewOrder eventId={null} orderId={o.id} />
              </div>
              {o.files.length > 0 && (
                <button type="button" className={`${ghost} mt-2`} disabled={!!busy} onClick={() => run("Reading", () => post({ action: "read", orderId: o.id }))}>
                  Read again
                </button>
              )}
            </details>
          )}
        </section>

        <div className="space-y-4">
          <section className={card} aria-label="Order">
            <h2 className="font-heading text-base font-bold text-[#2C2420] mb-2">Order</h2>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <label className="text-sm text-[#2C2420]">
                Store
                <select disabled={locked} value={header.storeId} onChange={(e) => setHead("storeId", e.target.value)} className={`${field} block w-full mt-1`}>
                  <option value="">Other: {header.storeName || "not set"}</option>
                  {page.stores.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-sm text-[#2C2420]">
                Store name on receipt
                <input disabled={locked} value={header.storeName} onChange={(e) => setHead("storeName", e.target.value)} className={`${field} block w-full mt-1`} />
              </label>
              <label className="text-sm text-[#2C2420]">
                Order date
                <input type="date" disabled={locked} value={header.orderDate} onChange={(e) => setHead("orderDate", e.target.value)} className={`${field} block w-full mt-1`} />
              </label>
              <label className="text-sm text-[#2C2420]">
                Placed by
                <select disabled={locked} value={header.placedById} onChange={(e) => setHead("placedById", e.target.value)} className={`${field} block w-full mt-1`}>
                  <option value="">{o.placedByName || "Not set"}</option>
                  {page.placers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-sm text-[#2C2420]">
                Paid with
                <input disabled={locked} value={header.paymentLabel} onChange={(e) => setHead("paymentLabel", e.target.value)} placeholder="Card nickname or last four" maxLength={40} className={`${field} block w-full mt-1`} />
              </label>
            </div>
            <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-7">
              {(
                [
                  ["subtotal", "Subtotal"],
                  ["tax", "Tax"],
                  ["delivery", "Delivery"],
                  ["tip", "Tip"],
                  ["bag", "Bag fees"],
                  ["other", "Other fees"],
                  ["total", "Total"],
                ] as const
              ).map(([k, label]) => (
                <label key={k} className="text-sm text-[#2C2420]">
                  {label}
                  <input inputMode="decimal" disabled={locked} value={header[k]} onChange={(e) => setHead(k, e.target.value)} className={`${field} block w-full mt-1 tabular-nums`} />
                </label>
              ))}
            </div>
            <p className={`mt-2 text-sm tabular-nums ${totals.addsUp ? "text-[#2C5E2E]" : "text-[#9A3412]"}`}>
              Lines {usd(totals.linesCents)} + tax and fees {usd(totals.extraCents)} = {usd(totals.expectedCents)}
              {totals.totalCents === null ? " · no total" : totals.addsUp ? " · adds up" : totals.unreadable ? ` · ${totals.reason}` : ` · total ${usd(totals.totalCents)}, off by ${usd(totals.differenceCents)}`}
            </p>
          </section>

          <section className={card} aria-label="Lines">
            <h2 className="font-heading text-base font-bold text-[#2C2420] mb-1">Lines</h2>
            <ol className="divide-y divide-[#EFE8E0]">
              {lines.map((l, i) => {
                const cents = lineCents(l);
                const qty = Number(l.quantity) || 1;
                const used = l.splits.reduce((n, s) => n + (Number(s.quantity) || 0), 0);
                const sugg = !locked && l.productId && l.productId !== "not" && l.splits.length === 0 ? suggestionsFor(l) : [];
                const isDiscount = l.kind === "discount" || l.kind === "return";
                if (l.kind === "difference")
                  return (
                    <li key={l.key} className="py-2 flex justify-between text-[15px]">
                      <span>
                        {UNEXPLAINED} <span className="text-sm text-[#6B5D52]">· {GENERAL_STOCK}</span>
                      </span>
                      <span className="tabular-nums">{cents === null ? "" : usd(cents)}</span>
                    </li>
                  );
                return (
                  <li key={l.key} className="py-3 space-y-2">
                    <div className="flex flex-wrap items-end gap-2">
                      <label className="min-w-0 flex-1 text-xs text-[#6B5D52]">
                        On the receipt
                        <input disabled={locked} value={l.rawText} onChange={(e) => edit(i, { rawText: e.target.value })} className={`${small} block w-full mt-0.5`} />
                      </label>
                      <label className="w-20 text-xs text-[#6B5D52]">
                        Qty
                        <input inputMode="decimal" disabled={locked} value={l.quantity} onChange={(e) => edit(i, { quantity: e.target.value })} className={`${small} block w-full mt-0.5 tabular-nums`} />
                      </label>
                      <label className="w-24 text-xs text-[#6B5D52]">
                        Price
                        <input inputMode="decimal" disabled={locked} value={l.line} placeholder={COULD_NOT_READ} onChange={(e) => edit(i, { line: e.target.value, kind: l.kind === "unreadable" && e.target.value.trim() ? "item" : l.kind })} className={`${small} block w-full mt-0.5 tabular-nums ${cents === null ? "border-[#C2410C]" : ""}`} />
                      </label>
                      <label className="w-28 text-xs text-[#6B5D52]">
                        Kind
                        <select disabled={locked} value={l.kind === "unreadable" ? "item" : l.kind} onChange={(e) => edit(i, { kind: e.target.value as LineKind })} className={`${small} block w-full mt-0.5`}>
                          <option value="item">Item</option>
                          <option value="discount">Discount</option>
                          <option value="return">Return</option>
                        </select>
                      </label>
                      {!locked && (
                        <button type="button" className="text-sm text-[#9A3412] underline pb-1" onClick={() => (setDirty(true), setLines((ls) => ls.filter((_, j) => j !== i)))}>
                          Remove
                        </button>
                      )}
                    </div>
                    {(l.brand || l.size) && <p className="text-xs text-[#6B5D52]">{[l.brand, l.size].filter(Boolean).join(" · ")}</p>}
                    {cents === null && <span className={`${tag} bg-[#FBE3D3] text-[#9A3412]`}>{COULD_NOT_READ}: fill in the price</span>}

                    {isDiscount && (
                      <div className="flex flex-wrap gap-3 text-sm text-[#2C2420]">
                        <label className="flex items-center gap-1">
                          <input type="radio" disabled={locked} checked={l.attached} onChange={() => edit(i, { attached: true, spread: false })} /> Under the item above
                        </label>
                        <label className="flex items-center gap-1">
                          <input type="radio" disabled={locked} checked={l.spread} onChange={() => edit(i, { spread: true, attached: false })} /> Whole order, spread like tax
                        </label>
                        <label className="flex items-center gap-1">
                          <input type="radio" disabled={locked} checked={!l.attached && !l.spread} onChange={() => edit(i, { spread: false, attached: false })} /> Its own line
                        </label>
                      </div>
                    )}

                    {!(isDiscount && (l.attached || l.spread)) && (
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="min-w-0 flex-1 text-xs text-[#6B5D52]">
                          Product
                          <select
                            disabled={locked}
                            value={l.productId}
                            onChange={(e) => edit(i, { productId: e.target.value, matchFrom: "person", splits: [] })}
                            className={`${small} block w-full mt-0.5 ${!l.productId ? "border-[#C2410C]" : ""}`}
                          >
                            <option value="">Pick a product</option>
                            <option value="not">{NOT_ITEM}</option>
                            {catalogProducts.length > 0 && (
                              <optgroup label="Products">
                                {catalogProducts.map((p) => (
                                  <option key={p.id} value={p.id}>
                                    {[p.name, p.brand, p.size].filter(Boolean).join(", ")}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {listProducts.length > 0 && (
                              <optgroup label="On shopping lists">
                                {listProducts.map((p) => (
                                  <option key={p.id} value={p.id}>
                                    {p.name}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>
                        </label>
                        {l.matchFrom && MATCH_TAG[l.matchFrom] && <span className={`${tag} bg-[#E6F0E6] text-[#2C5E2E]`}>{MATCH_TAG[l.matchFrom]}</span>}
                      </div>
                    )}

                    {!(isDiscount && (l.attached || l.spread)) && l.productId && (
                      <div className="rounded-xl bg-[#F5F0EB] px-3 py-2 space-y-1.5">
                        <p className="text-xs font-semibold text-[#6B5D52]">Which event</p>
                        {locked
                          ? l.confirmedSplits.map((s, k) => (
                              <p key={k} className="flex justify-between text-sm tabular-nums">
                                <span>
                                  {s.sessionId ? (eventsById.get(s.sessionId)?.title ?? "Event") : GENERAL_STOCK} · {fmtQty(s.quantity)}
                                </span>
                                <span>{usd(s.cents)}</span>
                              </p>
                            ))
                          : l.splits.map((s, k) => {
                              const ev = eventsById.get(s.sessionId);
                              return (
                                <div key={k} className="flex flex-wrap items-center gap-1.5">
                                  <select value={s.sessionId} onChange={(e) => edit(i, { splits: l.splits.map((x, m) => (m === k ? { ...x, sessionId: e.target.value, lineRef: "" } : x)) })} className={`${small} min-w-0 flex-1`}>
                                    {!ev && <option value={s.sessionId}>Event outside the dates shown</option>}
                                    {page.events.map((e) => (
                                      <option key={e.sessionId} value={e.sessionId}>
                                        {e.day} {e.title}
                                      </option>
                                    ))}
                                  </select>
                                  <select value={s.lineRef} onChange={(e) => edit(i, { splits: l.splits.map((x, m) => (m === k ? { ...x, lineRef: e.target.value } : x)) })} className={`${small} min-w-0 flex-1`}>
                                    <option value="">No shopping list line</option>
                                    {(ev?.lines ?? []).map((x) => (
                                      <option key={x.ref} value={x.ref}>
                                        {x.name} {x.quantity ? `(${x.quantity})` : ""}
                                        {x.ordered ? " ordered" : ""}
                                      </option>
                                    ))}
                                  </select>
                                  <input inputMode="decimal" value={s.quantity} aria-label="Quantity for this event" onChange={(e) => edit(i, { splits: l.splits.map((x, m) => (m === k ? { ...x, quantity: e.target.value } : x)) })} className={`${small} w-16 tabular-nums`} />
                                  <button type="button" className="text-sm text-[#9A3412] underline" onClick={() => edit(i, { splits: l.splits.filter((_, m) => m !== k) })}>
                                    Remove
                                  </button>
                                </div>
                              );
                            })}
                        {!locked && sugg.length > 0 && (
                          <div className="text-sm text-[#2C2420]">
                            Suggested: {sugg.map((s) => `${s.eventTitle} (${fmtQty(s.quantity)})`).join(", ")}{" "}
                            <button type="button" className="font-semibold text-[#B5845A] underline" onClick={() => edit(i, { splits: sugg.map((s) => ({ sessionId: s.sessionId, lineRef: s.lineRef, quantity: fmtQty(s.quantity) })) })}>
                              Use this
                            </button>
                          </div>
                        )}
                        {!locked && (
                          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                            {page.events.length > 0 ? (
                              <button type="button" className="font-semibold text-[#B5845A] underline" onClick={() => edit(i, { splits: [...l.splits, { sessionId: page.events[0].sessionId, lineRef: "", quantity: fmtQty(Math.max(0, qty - used)) }] })}>
                                Add an event
                              </button>
                            ) : (
                              <span className="text-[#6B5D52]">No events in the two weeks after the order date.</span>
                            )}
                            <span className={used > qty ? "text-[#9A3412]" : "text-[#6B5D52]"}>
                              {used > qty ? `Splits add up to ${fmtQty(used)}, more than ${fmtQty(qty)}` : `${GENERAL_STOCK}: ${fmtQty(Math.max(0, qty - used))}`}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
            {!locked && (
              <button
                type="button"
                className={`${ghost} mt-2`}
                onClick={() => (setDirty(true), setLines((ls) => [...ls, { key: `new-${Date.now()}`, kind: "item", rawText: "", brand: "", size: "", quantity: "1", line: "", productId: "", matchFrom: "person", spread: false, attached: false, splits: [], confirmedSplits: [] }]))}
              >
                Add a line
              </button>
            )}
          </section>

          {error && (
            <p className="text-sm text-[#9A3412]" role="alert">
              {error}
            </p>
          )}

          <section className={`${card} flex flex-wrap items-center gap-2`} aria-label="Actions">
            {!locked && (
              <button type="button" className={ghost} disabled={!!busy} onClick={() => run("Saving", save)}>
                {busy === "Saving" ? "Saving" : dirty ? "Save" : "Saved"}
              </button>
            )}
            {!locked && page.canConfirm && (
              <button type="button" className={btn} disabled={!!busy} onClick={() => run("Confirming", async () => (await save(), await post({ action: "confirm", orderId: o.id })))}>
                {busy === "Confirming" ? "Confirming" : "Confirm"}
              </button>
            )}
            {!locked && page.canConfirm && totals.needsLook && (
              <button type="button" className={ghost} disabled={!!busy} onClick={() => setShowAnyway((v) => !v)}>
                Confirm anyway with a note
              </button>
            )}
            {!locked && !page.canConfirm && <p className="text-sm text-[#6B5D52]">Save your matching. An admin confirms the order.</p>}
            {locked && page.canConfirm && (
              <button type="button" className={ghost} disabled={!!busy} onClick={() => run("Reopening", () => post({ action: "reopen", orderId: o.id }))}>
                Reopen
              </button>
            )}
            {!locked && (
              <button
                type="button"
                className="ml-auto text-sm text-[#9A3412] underline"
                disabled={!!busy}
                onClick={() => window.confirm("Delete this order? Its files stay in storage.") && run("Deleting", () => post({ action: "delete", orderId: o.id }), "list")}
              >
                Delete order
              </button>
            )}
            {showAnyway && !locked && (
              <div className="w-full space-y-2">
                <p className="text-sm text-[#2C2420]">
                  The difference ({usd(totals.differenceCents)}) goes on its own line, {UNEXPLAINED}, in {GENERAL_STOCK}. The order keeps the {NEEDS_LOOK} label.
                </p>
                <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Why it is confirmed anyway" className={`${field} w-full`} />
                <button type="button" className={btn} disabled={!!busy || note.trim().length < 3} onClick={() => run("Confirming", async () => (await save(), await post({ action: "confirmAnyway", orderId: o.id, note })))}>
                  Confirm anyway
                </button>
              </div>
            )}
          </section>
        </div>
      </div>
    </>
  );
}
