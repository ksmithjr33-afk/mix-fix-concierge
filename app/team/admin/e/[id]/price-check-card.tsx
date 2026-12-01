"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// Manager view, top of Details, admins and managers only: a booking whose
// money did not line up ("Price needs a check"). Only about the numbers: why
// it was flagged, then Confirm (the price as saved is right) or Edit price
// (enter the correct total and the add ons inside it). Either clears the flag.
// Staff pay on this event is not final while it shows.
export default function PriceCheckCard({
  sessionId,
  reason,
  since,
  total,
  addons,
  serviceFee,
}: {
  sessionId: string;
  reason: string;
  since: string | null;
  total: number | null; // dollars, as saved
  addons: number | null; // dollars, as saved
  serviceFee: boolean; // false only on a saved gratuity event: no add ons or fee line
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [t, setT] = useState(total !== null ? String(total) : "");
  const [a, setA] = useState(addons ? String(addons) : "");
  const send = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/team/admin/price-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, ...body }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error || "Could not save. Try again.");
        return;
      }
      router.refresh();
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const input = "block w-full rounded-lg border border-[#DDD5CC] bg-white px-3 py-2 text-[16px] text-[#2C2420]";
  return (
    <section className="rounded-2xl border-2 border-[#B3261E] bg-[#FDECEA] p-4 space-y-3" role="alert" aria-label="Price needs a check">
      <h2 className="font-heading text-base font-bold text-[#8C1D18]">Price needs a check</h2>
      <p className="text-sm text-[#2C2420]">{reason}</p>
      <p className="text-sm text-[#2C2420]">
        The price as booked is in Booking summary below{since ? `. Flagged ${since}` : ""}. Confirm it if it is right, or Edit price to fix the total.
      </p>
      <p className="text-sm text-[#6B5D52]">Staff pay on this event is not final until this is cleared.</p>
      {editing ? (
        <div className="space-y-2" data-edit-price>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm text-[#6B5D52] space-y-1">
              <span>Total</span>
              <input className={input} inputMode="decimal" value={t} onChange={(e) => setT(e.target.value)} />
            </label>
            {serviceFee && (
              <label className="block text-sm text-[#6B5D52] space-y-1">
                <span>Add ons inside the total</span>
                <input className={input} inputMode="decimal" value={a} onChange={(e) => setA(e.target.value)} />
              </label>
            )}
          </div>
          {serviceFee && <p className="text-xs text-[#6B5D52]">The service fee (20%, 10% on Premium) is carved out of the total less add ons.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => send({ action: "edit", total: t, addons_total: serviceFee ? a : "" })} disabled={busy || !t.trim()} className="rounded-lg bg-[#2C2420] text-white px-4 py-2 text-sm font-medium disabled:opacity-50">
              {busy ? "Saving" : "Save price"}
            </button>
            <button type="button" onClick={() => setEditing(false)} disabled={busy} className="rounded-lg border border-[#2C2420] bg-white text-[#2C2420] px-4 py-2 text-sm font-medium disabled:opacity-50">
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => send({ action: "confirm" })} disabled={busy} className="rounded-lg bg-[#2C2420] text-white px-4 py-2 text-sm font-medium disabled:opacity-50">
            {busy ? "Saving" : "Confirm"}
          </button>
          <button type="button" onClick={() => setEditing(true)} disabled={busy} className="rounded-lg border border-[#2C2420] bg-white text-[#2C2420] px-4 py-2 text-sm font-medium disabled:opacity-50">
            Edit price
          </button>
        </div>
      )}
      {error && <p className="text-sm text-[#8C1D18]">{error}</p>}
    </section>
  );
}
