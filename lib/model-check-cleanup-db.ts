// One time cleanup: "Price needs a check" flags that exist only because an
// older booking said no pricing model (NO_MODEL_CHECK) or left out
// standard_price (NO_STANDARD_PRICE_CHECK), nothing else. Server only.
//
// listModelOnlyChecks finds them and writes nothing. clearModelOnlyChecks sets
// each to the service fee model with the same money movement as the Business
// tab's Change link (lib/booking-model-db.ts: the fee is carved out of the total
// less add ons), which also clears the flag. Flags for a real money problem,
// and every other event, are never touched. Run from
// scripts/clear-model-checks.mts.

import { supabase } from "@/lib/supabase";
import { setBookedOnAndModel } from "@/lib/booking-model-db";
import { isModelOnlyCheck, sessionPricingModel } from "@/lib/pricing-model";
import { eventDay, todayIn, TZ } from "@/lib/team/time";

export interface ModelOnlyCheck {
  sessionId: string;
  firstName: string;
  eventDay: string | null; // YYYY-MM-DD
  model: "gratuity" | "service_fee";
  total: number | null;
}

const first = (v: unknown) => String(v ?? "").trim().split(/\s+/)[0] ?? "";

/** Every event flagged only because the model was unknown, soonest event first. Writes nothing. */
export async function listModelOnlyChecks(): Promise<ModelOnlyCheck[]> {
  const { data, error } = await supabase
    .from("sessions")
    .select("id, name, email, event_data, event_date, pricing_model, price_check, price_check_at, booked_price")
    .gt("price_check_at", "2000-01-01T00:00:00Z");
  if (error) throw new Error(`sessions read failed: ${error.message}`);
  return ((data as Record<string, unknown>[]) ?? [])
    .filter((s) => isModelOnlyCheck((s.price_check as { reason?: unknown } | null)?.reason))
    .map((s) => {
      const ed = (s.event_data ?? {}) as Record<string, unknown>;
      const bp = (s.booked_price ?? null) as { total?: unknown } | null;
      return {
        sessionId: String(s.id),
        firstName: first(ed.client_name ?? s.name) || String(s.email ?? "Unknown"),
        eventDay: eventDay(ed.event_date ?? s.event_date),
        model: sessionPricingModel(s as { pricing_model?: unknown }),
        total: typeof bp?.total === "number" ? bp.total : null,
      };
    })
    .sort((a, b) => String(a.eventDay ?? "9999").localeCompare(String(b.eventDay ?? "9999")));
}

export type ClearResult = { sessionId: string; ok: true } | { sessionId: string; ok: false; error: string };

/** Sets each given event to the service fee model and clears the flag, only if it is still flagged for the model alone. */
export async function clearModelOnlyChecks(ids: string[], who: { id: string; name: string }, now: Date = new Date()): Promise<ClearResult[]> {
  const still = new Map((await listModelOnlyChecks()).map((c) => [c.sessionId, c]));
  const out: ClearResult[] = [];
  for (const id of ids) {
    const c = still.get(id);
    if (!c) {
      out.push({ sessionId: id, ok: false, error: "No longer flagged for the model alone. Left as is." });
      continue;
    }
    if (c.model === "service_fee") {
      const { error } = await supabase.from("sessions").update({ price_check: null, price_check_at: null }).eq("id", id);
      out.push(error ? { sessionId: id, ok: false, error: error.message } : { sessionId: id, ok: true });
      continue;
    }
    const r = await setBookedOnAndModel(id, { pricing_model: "service_fee" }, who, todayIn(TZ, now), now);
    out.push(r.ok ? { sessionId: id, ok: true } : { sessionId: id, ok: false, error: r.error });
  }
  return out;
}
