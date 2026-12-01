"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { NewHireView } from "@/lib/team/pay-db";

/**
 * The New hire box on a staff profile. Full admins only: the page renders it
 * only when newHireView returned something, which it never does for managers.
 */
export default function NewHireBox({ staffId, view }: { staffId: string; view: NewHireView }) {
  const router = useRouter();
  const [on, setOn] = useState(view.on);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const events = view.events;

  const save = async (next: boolean) => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/team/admin/new-hire", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ staffId, on: next }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error ?? "Could not save.");
      setOn(next);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 pt-3 border-t border-[#DDD5CC]" data-new-hire>
      <label className="flex items-center gap-2 text-[15px] text-[#2C2420] min-h-[44px]">
        <input type="checkbox" checked={on} disabled={busy || !view.ready} onChange={(e) => save(e.target.checked)} className="h-5 w-5" />
        New hire
      </label>
      {!view.ready ? (
        <p className="text-sm text-[#6B5D52]">Run the new hire migration (20270111_new_hire.sql) to use this.</p>
      ) : events === 0 ? (
        <p className="text-sm text-[#6B5D52]">The new hire event count in Business settings is 0, so this box does nothing.</p>
      ) : (
        <p className="text-sm text-[#6B5D52]">
          {on
            ? `Paid the new hire rate on service fee events. Turns itself off after ${events} approved ${events === 1 ? "event" : "events"} worked as Bartender (${view.done} so far), then their tier rate applies.`
            : `Off: paid their tier rate. Tick it to pay the new hire rate for their first ${events} approved ${events === 1 ? "event" : "events"} worked as Bartender on service fee events.`}
        </p>
      )}
      <p className="text-xs text-[#A39585] mt-1">Admins only. Staff and managers never see this.</p>
      {error && <p className="text-sm text-[#A0412D]">{error}</p>}
    </div>
  );
}
