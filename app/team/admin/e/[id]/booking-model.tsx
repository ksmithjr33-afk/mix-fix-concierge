"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { editInput } from "./edit-price";

const label = "block text-xs text-[#A39585] uppercase tracking-wide mb-1";

// Edit everything, admins and managers: the day the client booked. A record
// only, saved on its own, not as a client update. It never changes the pricing
// model (nobody is asked; full admins have the Change link on the Business tab).
export default function BookingModel({
  sessionId,
  bookedOn,
  today,
}: {
  sessionId: string;
  bookedOn: string; // YYYY-MM-DD, or empty when unknown
  today: string;
}) {
  const router = useRouter();
  const [day, setDay] = useState(bookedOn);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const changed = !!day && day !== bookedOn;

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/team/admin/booking-model", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, booked_on: day }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Could not save.");
      setSaved("Saved.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <fieldset className="rounded-xl border border-[#DDD5CC] bg-white/60 p-3 space-y-2" data-booking-model>
      <legend className="px-1 text-sm font-medium text-[#2C2420]">Booked on</legend>
      <div>
        <label className={label} htmlFor="bm-day">Booked on</label>
        <input id="bm-day" type="date" max={today} className={editInput} value={day} onChange={(e) => setDay(e.target.value)} />
      </div>
      {error && <p className="text-sm text-[#A0412D]">{error}</p>}
      {saved && <p className="text-sm text-[#55684A]">{saved}</p>}
      <button type="button" onClick={save} disabled={!changed || busy} className="rounded-lg bg-[#2C2420] text-white px-4 py-2 text-sm font-medium disabled:opacity-40">
        {busy ? "Saving..." : "Save booked on"}
      </button>
    </fieldset>
  );
}
