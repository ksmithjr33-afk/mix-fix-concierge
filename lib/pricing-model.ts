// Which pricing model an event is on. Pure, no database.
//
// - gratuity: events saved on it before the switch. Its total, wording and
//   staff pay never change (lib/pricing.ts).
// - service_fee: every new booking (lib/service-fee.ts).
//
// Stored on sessions.pricing_model. Nobody is asked which model a booking is
// on: the booking webhook and Add event always save the service fee model. The
// one way to change it is the admins only "Pricing model: ... Change" link on
// the event's Business tab (lib/booking-model-db.ts), for an old gratuity
// booking added by hand. A saved event keeps its model.

export type PricingModel = "gratuity" | "service_fee";

/** The last day booked on the gratuity model. */
export const LAST_GRATUITY_DAY = "2026-11-23";

export const PRICING_MODEL_LABEL: Record<PricingModel, string> = {
  gratuity: "Gratuity model",
  service_fee: "Service fee model",
};

/**
 * The reason older bookings were flagged with when they said no model. Never
 * written any more; kept so those flags can be found and cleared
 * (scripts/clear-model-checks.mts).
 */
export const NO_MODEL_CHECK =
  "The booking did not say which pricing model it is on (no pricing_model, standard_price or addons_total). Saved on the gratuity model; confirm the model and the price.";

/**
 * The reason service fee bookings were flagged with when they left out
 * standard_price. Never written any more (a missing standard_price is not a
 * money problem: lib/service-fee.ts checks the engine against the total).
 */
export const NO_STANDARD_PRICE_CHECK = "No standard price on the booking to check the engine against.";

/**
 * A price check that exists only because the booking did not say its model or
 * left out standard_price, with no real money problem beside it (the reason is
 * exactly one of the two, nothing joined to it).
 */
export const isModelOnlyCheck = (reason: unknown): boolean => reason === NO_MODEL_CHECK || reason === NO_STANDARD_PRICE_CHECK;

/** "service fee model", "Service Fee", "gratuity model" → the model. Null when it says neither. */
export function parsePricingModel(v: unknown): PricingModel | null {
  const s = String(v ?? "").toLowerCase().replace(/[^a-z]+/g, " ").trim();
  if (!s) return null;
  if (/\bservice ?fee\b/.test(s) || s === "service_fee") return "service_fee";
  if (/\bgratuity\b/.test(s)) return "gratuity";
  return null;
}

/** The model stored on a session. Missing (a row from before the column) is the gratuity model. */
export function sessionPricingModel(session: { pricing_model?: unknown } | null | undefined): PricingModel {
  return session?.pricing_model === "service_fee" ? "service_fee" : "gratuity";
}
