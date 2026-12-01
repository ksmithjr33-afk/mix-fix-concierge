"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type Model = "gratuity" | "service_fee";
const NAME: Record<Model, string> = { service_fee: "Service fee", gratuity: "Gratuity" };
export const MODEL_CHANGE_WARNING = "Staff pay and the price breakdown will change.";

// Bottom of the Business tab, full admins only: the one way to change an
// event's pricing model, for an old gratuity booking added by hand. Small and
// quiet: nobody is ever prompted to use it. The money moves the same way the
// old switch did (lib/booking-model-db.ts), after a confirm.
export default function PricingModelLink({ sessionId, model }: { sessionId: string; model: Model }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const other: Model = model === "service_fee" ? "gratuity" : "service_fee";
  const change = async () => {
    if (!window.confirm(`Change this event from ${NAME[model]} to ${NAME[other]}? ${MODEL_CHANGE_WARNING}`)) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/team/admin/booking-model", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, pricing_model: other }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Could not save.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <p className="px-1 text-xs text-[#A39585]" data-pricing-model-link>
      Pricing model: {NAME[model]}.{" "}
      <button type="button" onClick={change} disabled={busy} className="underline disabled:opacity-50">
        {busy ? "Saving" : "Change"}
      </button>
      {error && <span className="block text-[#A0412D]">{error}</span>}
    </p>
  );
}
