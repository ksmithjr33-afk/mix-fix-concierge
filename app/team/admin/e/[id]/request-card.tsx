"use client";

// One client request at the top of the Client tab: what the client asked in
// their own words, when, and the price effect. The buttons depend on the kind:
//   change        Approve (with the price choice) or Decline (with a reason)
//   extra drinks  Approve (with the price choice; a note when past 3 extra) or Decline
//   management    Mark handled (a note of what was agreed, an optional new
//                 total through Edit price) or Decline
// The decline reason shows on the client's event page.

import { useState } from "react";
import { timeLabel } from "@/lib/team/clock-label";
import type { PanelHold } from "./client-list-panel";
import { editInput, money, type Preview } from "./edit-price";

type Open = null | "approve" | "decline" | "handled";
type Mode = "" | "engine" | "keep" | "manual";

const KIND_TITLE: Record<PanelHold["kind"], string> = {
  change: "Client change request",
  custom_recipe: "First list held",
  extra_drinks: "Extra drinks",
  management: "Management request",
};

export default function RequestCard({
  sessionId,
  hold: h,
  timeZone,
  version,
  bookedTotal,
  onDone,
}: {
  sessionId: string;
  hold: PanelHold;
  timeZone: string;
  version: number;
  bookedTotal: number | null;
  onDone: (message: string) => void;
}) {
  const [open, setOpen] = useState<Open>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [total, setTotal] = useState("");
  const [mode, setMode] = useState<Mode>("");
  const [manual, setManual] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);

  const post = async (body: Record<string, unknown>, url = "/api/team/admin/client-list") => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId, holdId: h.id, kind: h.kind, ...body }) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error ?? "Could not save.");
    return d;
  };
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setError("");
    try {
      onDone(await fn());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };

  const openApprove = async () => {
    setOpen("approve");
    setMode("");
    if (h.kind !== "extra_drinks") return;
    setBusy(true);
    setError("");
    try {
      setPreview((await post({ action: "drinks_preview", note })).preview as Preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not price this.");
    } finally {
      setBusy(false);
    }
  };

  // The standard price: the engine's difference for extra drinks, the price the client said yes to for a change.
  const standard = h.kind === "extra_drinks" ? (preview?.engineAmount ?? null) : h.priceAmount;
  const newTotal = h.kind === "extra_drinks" ? (preview?.engineNewTotal ?? null) : bookedTotal !== null && h.priceAmount !== null ? bookedTotal + h.priceAmount : null;
  const priced = standard !== null && standard !== 0;
  const price = () => (priced ? { mode, total: manual } : { mode: "keep" });
  const ready = !priced || (mode !== "" && (mode !== "manual" || manual.trim() !== ""));
  const needsNote = h.kind === "extra_drinks" && !!error && /note/i.test(error);

  const radio = "mt-1 h-5 w-5 accent-[#B5845A]";
  const row = "flex items-start gap-2 text-[15px] text-[#2C2420] min-h-[44px]";

  return (
    <div className="rounded-xl border border-[#E3C9A0] bg-[#FFF8EC] px-3 py-3 space-y-2" data-request={h.kind}>
      <p className="text-[15px] font-medium text-[#2C2420]">
        {KIND_TITLE[h.kind]}
        {h.source === "intake" ? <span className="ml-2 text-xs font-normal text-[#6B5D52]">during first planning</span> : null}
      </p>
      <p className="text-sm text-[#6B5D52]">
        Asked {timeLabel(h.createdAt, undefined, timeZone)}.{h.kind === "change" ? " Inside 6 days of the event. Not saved until you approve it." : ""}
      </p>
      {h.clientWords && (
        <p className="text-[15px] text-[#2C2420] rounded-lg bg-white border border-[#EDE6DF] px-2.5 py-1.5">
          <span className="text-xs text-[#A39585]">The client said </span>&ldquo;{h.clientWords}&rdquo;
        </p>
      )}
      <div className="space-y-2">
        {(h.kind === "change" ? (h.blocks.length > 0 ? h.blocks : [h.summary]) : [h.asked || h.summary]).filter(Boolean).map((b, i) => (
          <p key={i} className="text-sm text-[#2C2420] whitespace-pre-line rounded-lg bg-white border border-[#EDE6DF] px-2.5 py-1.5">
            {b}
          </p>
        ))}
      </div>
      <p className="text-sm text-[#6B5D52]">
        {h.kind === "management"
          ? "No set price. Change the total with Edit price if one was agreed."
          : h.kind === "extra_drinks"
            ? "Price: $50 for each drink past what the event has, at the standard price."
            : h.price
              ? `Price difference: ${h.price}`
              : h.priceAmount === 0
                ? "Price difference: none."
                : "No price difference."}
      </p>
      {h.listChanges && <p className="text-sm text-[#6B5D52] whitespace-pre-line">Client list changes:{"\n"}{h.listChanges}</p>}

      {open === null && (
        <div className="flex flex-wrap gap-2">
          {h.kind === "management" ? (
            <button type="button" disabled={busy} onClick={() => setOpen("handled")} className="rounded-lg bg-[#B5845A] text-white px-4 py-2 text-sm font-medium disabled:opacity-40">
              Mark handled
            </button>
          ) : (
            <button type="button" disabled={busy} onClick={openApprove} className="rounded-lg bg-[#B5845A] text-white px-4 py-2 text-sm font-medium disabled:opacity-40">
              Approve
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => setOpen("decline")} className="rounded-lg border-2 border-[#B5845A] text-[#9A7049] px-4 py-2 text-sm font-medium disabled:opacity-40">
            Decline
          </button>
        </div>
      )}

      {open === "approve" && (
        <div className="space-y-2 rounded-lg border border-[#DDD5CC] bg-white px-3 py-2">
          {priced ? (
            <fieldset className="space-y-1">
              <legend className="text-sm font-medium text-[#2C2420]">Price</legend>
              <label className={row}>
                <input type="radio" className={radio} checked={mode === "engine"} onChange={() => setMode("engine")} />
                <span>
                  Charge the standard {money(standard)}
                  {newTotal !== null ? `, new total ${money(newTotal)}` : ""}
                </span>
              </label>
              <label className={row}>
                <input type="radio" className={radio} checked={mode === "keep"} onChange={() => setMode("keep")} />
                <span>Keep the total as it is{bookedTotal !== null ? ` (${money(bookedTotal)})` : ""}</span>
              </label>
              <label className={row}>
                <input type="radio" className={radio} checked={mode === "manual"} onChange={() => setMode("manual")} />
                <span>Type the new total</span>
              </label>
              {mode === "manual" && <input className={editInput} inputMode="decimal" placeholder="New total, like 1950" value={manual} onChange={(e) => setManual(e.target.value)} />}
            </fieldset>
          ) : (
            !busy && <p className="text-sm text-[#6B5D52]">No price change.</p>
          )}
          {h.kind === "extra_drinks" && (needsNote || note) && (
            <textarea className={editInput} rows={2} placeholder="Note (required past 3 extra drinks): why, and what was agreed" value={note} onChange={(e) => setNote(e.target.value)} />
          )}
          {h.kind === "extra_drinks" && !preview && (
            <button type="button" disabled={busy} onClick={openApprove} className="text-sm text-[#9A7049] underline">
              Check the price again
            </button>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy || !ready || (h.kind === "extra_drinks" && !preview)}
              onClick={() =>
                run(async () =>
                  h.kind === "extra_drinks"
                    ? (await post({ action: "drinks_approve", price: price(), note, version })).message
                    : (await post({ action: "approve", price: price() })).message
                )
              }
              className="rounded-lg bg-[#B5845A] text-white px-4 py-2 text-sm font-medium disabled:opacity-40"
            >
              {busy ? "Saving..." : "Approve"}
            </button>
            <button type="button" onClick={() => { setOpen(null); setError(""); }} className="text-sm text-[#6B5D52] underline">
              Cancel
            </button>
          </div>
        </div>
      )}

      {open === "handled" && (
        <div className="space-y-2 rounded-lg border border-[#DDD5CC] bg-white px-3 py-2">
          <textarea className={editInput} rows={3} placeholder="What was agreed (required)" value={note} onChange={(e) => setNote(e.target.value)} aria-label="What was agreed" />
          <label className="block text-sm text-[#2C2420]">
            New total, only if the price changed (Edit price)
            <input className={editInput} inputMode="decimal" placeholder={bookedTotal !== null ? `Now ${money(bookedTotal)}` : "Like 1950"} value={total} onChange={(e) => setTotal(e.target.value)} />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy || !note.trim()}
              onClick={() =>
                run(async () => {
                  if (total.trim()) await post({ action: "edit", total }, "/api/team/admin/price-check");
                  return (await post({ action: "handled", note })).message;
                })
              }
              className="rounded-lg bg-[#B5845A] text-white px-4 py-2 text-sm font-medium disabled:opacity-40"
            >
              {busy ? "Saving..." : "Mark handled"}
            </button>
            <button type="button" onClick={() => setOpen(null)} className="text-sm text-[#6B5D52] underline">
              Cancel
            </button>
          </div>
        </div>
      )}

      {open === "decline" && (
        <div className="space-y-2 rounded-lg border border-[#DDD5CC] bg-white px-3 py-2">
          <input className={editInput} placeholder="Short reason (the client sees it)" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason" maxLength={300} />
          <div className="flex gap-2">
            <button type="button" disabled={busy || !reason.trim()} onClick={() => run(async () => (await post({ action: "decline", reason })).message)} className="rounded-lg border-2 border-[#B5845A] text-[#9A7049] px-4 py-2 text-sm font-medium disabled:opacity-40">
              {busy ? "Declining..." : "Decline"}
            </button>
            <button type="button" onClick={() => setOpen(null)} className="text-sm text-[#6B5D52] underline">
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && <p className="text-sm text-[#A0412D]">{error}</p>}
    </div>
  );
}
