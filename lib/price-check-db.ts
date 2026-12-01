// "Price needs a check": a booking whose money did not line up. It is only
// about the numbers; nobody is asked which pricing model it is on. Server only.
//
//   - Confirm: the price as saved is right. Changes no money, clears the flag.
//   - Edit price: the admin enters the correct total (and the add ons inside
//     it). On the service fee model the fee is carved out of the total less
//     add ons (20%, 10% on Premium); a saved gratuity event keeps its model and
//     just takes the new total. Clears the flag. Nothing is sent to GHL or the
//     client: this corrects what the booking gave us.
// The reason it was flagged stays on booked_price.price_check.
//
// confirmedBooked also moves the money for the Business tab's model change
// (lib/booking-model-db.ts).

import { showsOnTeam } from "@/lib/planning";
import { supabase } from "@/lib/supabase";
import type { BookedPrice } from "@/lib/price-change";
import type { SessionRow } from "@/lib/event-updates";
import { sessionPricingModel, type PricingModel } from "@/lib/pricing-model";
import { toMoney } from "@/lib/price-change";
import { FEE_BP_STANDARD, feeBp, serviceFeePackage, splitFromCustom } from "@/lib/service-fee";

type Who = { id: string; name: string };

/** booked_price after the admin confirms `model`. Pure. Null with a reason when it cannot be switched. */
export function confirmedBooked(
  session: Pick<SessionRow, "package_type" | "booked_price" | "pricing_model">,
  model: PricingModel,
  who: Who,
  nowIso: string
): { ok: true; booked: BookedPrice | null } | { ok: false; error: string } {
  const bp = session.booked_price ?? null;
  const stamp = { price_confirmed: { model, by: who.name, at: nowIso } };
  if (model === sessionPricingModel(session)) return { ok: true, booked: bp ? ({ ...bp, ...stamp } as BookedPrice) : null };
  if (!bp || typeof bp.total !== "number" || bp.total <= 0) return { ok: false, error: "This event has no total yet. Set it with Edit price first." };
  if (model === "service_fee") {
    const key = serviceFeePackage(session.package_type);
    const bpRate = key ? feeBp(key) : FEE_BP_STANDARD;
    const addons = Math.round((bp.addons_total ?? 0) * 100);
    const totalCents = Math.round(bp.total * 100);
    const s = splitFromCustom(Math.max(0, totalCents - addons), bpRate, addons);
    return {
      ok: true,
      booked: {
        ...bp,
        ...stamp,
        pricing_model: "service_fee",
        package_price: s.packageCents / 100,
        service_fee: s.feeCents / 100,
        service_fee_rate: bpRate / 10000,
        addons_total: addons / 100,
        gratuity: null,
        split_method: "carved",
      } as BookedPrice,
    };
  }
  return {
    ok: true,
    booked: {
      ...bp,
      ...stamp,
      pricing_model: "gratuity",
      package_price: null,
      service_fee: null,
      service_fee_rate: null,
      split_method: null,
    } as BookedPrice,
  };
}

/** The total and add ons as saved, in dollars, to prefill Edit price. Pure. */
export function priceCheckAmounts(session: Pick<SessionRow, "booked_price">): { total: number | null; addons: number | null } {
  const bp = session.booked_price ?? null;
  return {
    total: typeof bp?.total === "number" ? bp.total : null,
    addons: typeof bp?.addons_total === "number" ? bp.addons_total : null,
  };
}

type CheckSession = Pick<SessionRow, "id" | "package_type" | "booked_price" | "pricing_model" | "price_check" | "event_data">;

/**
 * booked_price after Edit price: the new total and the add ons inside it.
 * Pure. The event keeps its model. Service fee: the fee is carved out of the
 * total less add ons. Gratuity: only the total changes.
 */
export function editedBooked(
  session: Pick<SessionRow, "package_type" | "booked_price" | "pricing_model">,
  totalCents: number,
  addonsCents: number,
  who: Who,
  nowIso: string
): BookedPrice {
  const bp = (session.booked_price ?? {}) as BookedPrice;
  const model = sessionPricingModel(session);
  const stamp = { price_confirmed: { model, by: who.name, at: nowIso }, updated_at: nowIso };
  if (model === "gratuity") return { ...bp, ...stamp, total: totalCents / 100 } as BookedPrice;
  const key = serviceFeePackage(session.package_type);
  const bpRate = key ? feeBp(key) : FEE_BP_STANDARD;
  const addons = Math.min(Math.max(0, addonsCents), totalCents);
  const s = splitFromCustom(totalCents - addons, bpRate, addons);
  return {
    ...bp,
    ...stamp,
    pricing_model: "service_fee",
    total: totalCents / 100,
    package_price: s.packageCents / 100,
    service_fee: s.feeCents / 100,
    service_fee_rate: bpRate / 10000,
    addons_total: addons / 100,
    gratuity: null,
    split_method: "carved",
  } as BookedPrice;
}

type CheckResult = { ok: true } | { ok: false; status: number; error: string };

async function readCheck(sessionId: string): Promise<{ ok: true; session: CheckSession } | { ok: false; status: number; error: string }> {
  const { data, error } = await supabase.from("sessions").select("id, package_type, booked_price, pricing_model, price_check, event_data").eq("id", sessionId).maybeSingle();
  if (error) return { ok: false, status: 500, error: "Could not read the event. Try again." };
  if (!data) return { ok: false, status: 404, error: "Event not found." };
  return { ok: true, session: data as CheckSession };
}

async function clearWith(sessionId: string, booked: BookedPrice | null): Promise<CheckResult> {
  const { error } = await supabase
    .from("sessions")
    .update({ price_check: null, price_check_at: null, ...(booked ? { booked_price: booked } : {}) })
    .eq("id", sessionId);
  return error ? { ok: false, status: 500, error: "Could not save. Try again." } : { ok: true };
}

/** Confirm: the price as saved is right. Keeps the event's model and money, clears the flag. */
export async function confirmPriceCheck(sessionId: string, who: Who, now: Date = new Date()): Promise<CheckResult> {
  const r = await readCheck(sessionId);
  if (!r.ok) return r;
  const s = r.session;
  const bp = s.booked_price ?? null;
  const booked = bp ? ({ ...bp, price_confirmed: { model: sessionPricingModel(s), by: who.name, at: now.toISOString() } } as BookedPrice) : null;
  const done = await clearWith(sessionId, booked);
  if (done.ok) console.log(`[price-check] session ${sessionId}: ${who.name} confirmed the price${s.price_check ? ` (was flagged: ${s.price_check.reason})` : ""}`);
  return done;
}

/** Edit price: the correct total and the add ons inside it. Keeps the event's model, clears the flag. */
export async function editCheckedPrice(sessionId: string, input: { total?: unknown; addons_total?: unknown }, who: Who, now: Date = new Date()): Promise<CheckResult> {
  const total = toMoney(input.total);
  if (total === null || total <= 0) return { ok: false, status: 400, error: "Enter the total, like 1749 or $1,749." };
  const addonsRaw = input.addons_total === undefined || input.addons_total === null || String(input.addons_total).trim() === "" ? 0 : toMoney(input.addons_total);
  if (addonsRaw === null || addonsRaw < 0) return { ok: false, status: 400, error: "Add ons must be an amount, like 150." };
  if (addonsRaw > total) return { ok: false, status: 400, error: "Add ons cannot be more than the total." };
  const r = await readCheck(sessionId);
  if (!r.ok) return r;
  const booked = editedBooked(r.session, Math.round(total * 100), Math.round(addonsRaw * 100), who, now.toISOString());
  const done = await clearWith(sessionId, booked);
  if (done.ok) console.log(`[price-check] session ${sessionId}: ${who.name} set the price to ${total}${r.session.price_check ? ` (was flagged: ${r.session.price_check.reason})` : ""}`);
  return done;
}

export interface PriceCheckAlert {
  sessionId: string;
  name: string;
  reason: string;
  since: string | null;
  submitted: boolean; // false: the client has not finished the concierge, so the event page does not open yet
}

/** Every flagged event, oldest first. Empty before the migration runs. */
export async function priceCheckList(): Promise<PriceCheckAlert[]> {
  const { data, error } = await supabase
    .from("sessions")
    .select("id, name, email, status, event_data, event_date, created_at, price_check, price_check_at")
    .gt("price_check_at", "2000-01-01T00:00:00Z");
  if (error) return [];
  return ((data as (Pick<SessionRow, "id" | "name" | "email" | "status" | "event_data" | "price_check" | "price_check_at">)[]) ?? [])
    .filter((s) => s.price_check)
    .map((s) => ({
      sessionId: s.id,
      name: String(s.event_data?.client_name ?? s.name ?? s.email ?? "Unknown client"),
      reason: s.price_check?.reason ?? "",
      since: s.price_check_at ?? null,
      submitted: s.status === "submitted" || showsOnTeam(s as unknown as { id: string; status: string }),
    }))
    .sort((a, b) => String(a.since).localeCompare(String(b.since)));
}
