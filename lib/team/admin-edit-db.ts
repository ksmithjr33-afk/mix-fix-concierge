// Admin edits of event details from the team portal. Saves through the same
// path as a client update (applyEventUpdate, then deliverEventUpdates), so the
// version bumps, an event_updates row is written, the lists and the needed
// bartender count follow the new event data, the GHL note and update webhook go
// out. Assigned staff are not texted: the edit is held as "changes not sent to
// the team" (lib/team/held-changes-db.ts). Differences: no six day cutoff, the
// admin's price choice instead of a quote, and the row is marked with the
// admin. Nothing here messages the client directly: the update payload says
// whether GHL sends the client their updated shopping list, which only happens
// when the list changed and the admin left Send updated list to client on.
// Server only.

import { applyEventUpdate, getSession, quoteEventUpdate, VersionConflictError } from "@/lib/event-updates";
import { eventTimeZone } from "@/lib/team/markets";
import { honoreeRefusal, isHonoree, surpriseActive, type SurpriseColumns } from "@/lib/partners/surprise";
import { deliverClientDetailsEdit, deliverEventUpdates } from "@/lib/update-delivery";
import { applyChanges, ARRIVE_BY_NOTE, CLIENT_CONTACT_FIELDS, isPricedChange, type EventData } from "@/lib/event-diff";
import { eventSchedule, formatClock } from "@/lib/team/time";
import { isServiceFeeEvent, serviceFeeBreakdown, withHoursBooked } from "@/lib/price-change";
import { recordedPayments } from "@/lib/team/business-db";
import { knownBalance } from "@/lib/balance";
import { autoSendOn, listWouldChange } from "@/lib/client-list-db";
import { firstName, type StaffMember } from "@/lib/team/event-view";
import { adminPrice, arrivalByHand, cleanAdminEdit, cleanPriceChoice, type CleanEdit } from "@/lib/team/admin-edit";
import { cleanAdminDrinks, DRINKS_FIELD } from "@/lib/team/admin-drinks";
import { ACCEPT_EXTRA_DRINKS, withTeamNotes } from "@/lib/team-notes";
import { unpriced } from "@/lib/price-pending";
import { barbackStatus } from "@/lib/package-extras";
import { BO_NO_WEDDINGS, isServiceFeeBartenderOnlyBooking, isWeddingType } from "@/lib/bartender-only";
import { textPricePending } from "@/lib/price-pending-db";
import { holdForTeam } from "@/lib/team/held-changes-db";

export interface AdminPreview {
  priced: boolean; // a priced field changes, so the price choice matters
  bookedTotal: number | null;
  engineAmount: number | null;
  engineNewTotal: number | null;
  engineText: string;
  listChanges: string; // what the edit would change on the client's shopping list, empty when nothing
  autoSend: boolean; // the team setting, so the form can say the list will not go out while it is off
  // Service fee model events: the fee as its own line, before and after.
  serviceFee?: boolean;
  bookedBreakdown?: string | null;
  engineBreakdown?: string | null;
  // The remaining balance: the total less payments recorded. Null when nothing is recorded.
  paidCents?: number | null;
  balanceNow?: number | null;
  balanceAfter?: number | null;
  // Arrive by: "Arrive by moves from 4:00 PM to 3:00 PM." when the edit moves it,
  // or "Arrive by was set by hand and did not move." when it would have moved on automatic.
  arrivalNote?: string;
}

/**
 * Bartender Only on the service fee model is not for weddings or receptions.
 * Checked when the edit changes the package or the event name, so a booking
 * the webhook saved and flagged can still have its other details edited.
 */
export function bartenderOnlyWedding(partial: Record<string, unknown>, session: NonNullable<Awaited<ReturnType<typeof getSession>>>): string | null {
  if (!("package" in partial) && !("event_name" in partial) && !("event_type" in partial)) return null;
  const ed = (session.event_data ?? {}) as Record<string, unknown>;
  const row = session as typeof session & { event_type?: string | null; event_name?: string | null };
  const pkg = "package" in partial ? partial.package : ed.package ?? session.package_type;
  const name = "event_name" in partial ? partial.event_name : ed.event_name ?? row.event_name;
  const type = "event_type" in partial ? partial.event_type : ed.event_type ?? row.event_type;
  const kind = [type, name].filter(Boolean).join(" ");
  if (!isServiceFeeBartenderOnlyBooking(pkg, session) || !isWeddingType(kind)) return null;
  // Changing the type (or the name) on a Bartender Only event: the package has to change first.
  return "package" in partial ? BO_NO_WEDDINGS : `${BO_NO_WEDDINGS} Change the package first.`;
}

/** What the confirm step says about Arrive by, or "" when it does not move and is not set by hand. */
export function arrivalNote(current: EventData, next: EventData, changes: { field: string; old: unknown; new: unknown }[], partial: Record<string, unknown>): string {
  const moved = changes.find((c) => c.field === ARRIVE_BY_NOTE);
  if (moved && "arrival_time" in partial) return partial.arrival_time === null && moved.new ? `Back on automatic, Arrive by is ${moved.new}.` : "";
  if (moved) return `Arrive by moves from ${moved.old ?? "not set"} to ${moved.new ?? "not set"}.`;
  if (!arrivalByHand(next) || "arrival_time" in partial) return "";
  // Set by hand: would the edit have moved it on automatic?
  const auto = (ed: EventData) => {
    const m = eventSchedule({ ...ed, arrival_time: null }).arrivalMin;
    return m === null ? null : formatClock(m);
  };
  return auto(current) !== auto(next) ? "Arrive by was set by hand and did not move." : "";
}

type FullSession = NonNullable<Awaited<ReturnType<typeof getSession>>>;
const sessionNames = (session: FullSession) => session as FullSession & { name?: string | null; email?: string | null; phone?: string | null };

/**
 * The edit cleaned against the event as it stands. Drinks (lib/team/admin-drinks.ts)
 * are checked on their own; a warning's note is saved as a team note.
 */
function cleanEdit(session: FullSession, raw: unknown): CleanEdit {
  const ed = session.event_data as Record<string, unknown>;
  const input = raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>) } : null;
  if (!input || !(DRINKS_FIELD in input)) return cleanAdminEdit(raw, ed.package, session.pricing_model, ed, sessionNames(session));
  const drinksRaw = input[DRINKS_FIELD];
  delete input[DRINKS_FIELD];
  const pkg = "package" in input ? input.package : ed.package;
  const drinks = cleanAdminDrinks(drinksRaw, pkg, { pricingModel: session.pricing_model }, ed.signature_drinks);
  if (!drinks.ok) return { ok: false, error: drinks.error };
  const base: CleanEdit = Object.keys(input).length ? cleanAdminEdit(input, ed.package, session.pricing_model, ed, sessionNames(session)) : { ok: true, partial: {} };
  if (!base.ok) return base;
  const partial = { ...base.partial, ...drinks.partial };
  if (drinks.note) partial.team_notes = withTeamNotes({ team_notes: partial.team_notes ?? ed.team_notes }, [`Drinks: ${drinks.note}`]).team_notes;
  return { ok: true, partial };
}

export type PreviewResult = { ok: true; preview: AdminPreview } | { ok: false; error: string; status: number };

/** The engine's price for the edit, shown next to "apply the pricing engine's difference". Saves nothing. */
export async function previewAdminEdit(sessionId: string, rawChanges: unknown): Promise<PreviewResult> {
  const session = await getSession(sessionId);
  if (!session || session.status !== "submitted" || !session.event_data) return { ok: false, error: "We could not find that event.", status: 404 };
  const clean = cleanEdit(session, rawChanges);
  if (!clean.ok) return { ok: false, error: clean.error, status: 400 };
  const noWedding = bartenderOnlyWedding(clean.partial, session);
  if (noWedding) return { ok: false, error: noWedding, status: 400 };
  const quote = await quoteEventUpdate(sessionId, clean.partial, undefined, { ignoreCutoff: true, adminFields: true });
  const p = quote?.price ?? null;
  const current = withHoursBooked(session.event_data, session);
  const next = applyChanges(current, quote?.changes ?? []);
  const list = listWouldChange(current, next);
  const bp = session.booked_price ?? null;
  const serviceFee = isServiceFeeEvent(bp, session);
  const recorded = await recordedPayments(sessionId);
  const bookedTotal = p?.booked_total ?? (typeof bp?.total === "number" ? bp.total : null);
  return {
    ok: true,
    preview: {
      // Drinks past what the event has are $50 each: priced, so the confirm shows the price choice.
      priced: !!quote?.changes.some((c) => isPricedChange(c)) || (clean.partial[ACCEPT_EXTRA_DRINKS] === true && !!quote?.changes.some((c) => c.field.startsWith("signature_drinks"))),
      // The booked total even when nothing priced changes, so a date change can show it on its confirm.
      bookedTotal: p?.booked_total ?? (typeof session.booked_price?.total === "number" ? session.booked_price.total : null),
      engineAmount: p?.amount ?? null,
      engineNewTotal: p?.new_total ?? null,
      engineText: p?.price_text ?? "",
      listChanges: list.changed ? list.changes || "The list changes." : "",
      autoSend: await autoSendOn(),
      serviceFee,
      bookedBreakdown: serviceFee && bp ? serviceFeeBreakdown(bp) : null,
      engineBreakdown: serviceFee && p ? serviceFeeBreakdown(p) : null,
      paidCents: recorded?.any ? recorded.cents : null,
      balanceNow: knownBalance(bookedTotal, recorded),
      balanceAfter: p?.new_total != null ? knownBalance(p.new_total, recorded) : null,
      arrivalNote: arrivalNote(current, next, quote?.changes ?? [], clean.partial),
    },
  };
}

export type SaveEditResult = { ok: true; version: number; changed: number; pricePending: boolean; held?: boolean } | { ok: false; error: string; status: number };

export async function saveAdminEdit(opts: {
  sessionId: string;
  admin: StaffMember;
  changes: unknown;
  price: unknown;
  expectedVersion: unknown;
  origin: string;
  sendList?: unknown; // "Send updated list to client", on unless the admin unchecked it
}): Promise<SaveEditResult> {
  const session = await getSession(opts.sessionId);
  if (!session || session.status !== "submitted" || !session.event_data) return { ok: false, error: "We could not find that event.", status: 404 };
  const clean = cleanEdit(session, opts.changes);
  if (!clean.ok) return { ok: false, error: clean.error, status: 400 };
  const noWedding = bartenderOnlyWedding(clean.partial, session);
  if (noWedding) return { ok: false, error: noWedding, status: 400 };
  // A surprise event: the guest of honor's number is never the day of contact.
  const sx = session as typeof session & SurpriseColumns;
  if (surpriseActive(sx, new Date(), eventTimeZone(session)) && isHonoree(sx, { phone: clean.partial.day_of_contact_phone })) {
    return { ok: false, error: honoreeRefusal("day of contact"), status: 409 };
  }
  // The barback can only be removed on a Full Bar wedding. The Big Day Bar and Premium always keep theirs.
  if ("barback" in clean.partial && !barbackStatus(session).removable) return { ok: false, error: "The barback is part of this package and cannot be removed.", status: 400 };
  const choice = cleanPriceChoice(opts.price);
  if (!choice.ok) return { ok: false, error: choice.error, status: 400 };
  const expectedVersion = typeof opts.expectedVersion === "number" ? opts.expectedVersion : undefined;
  const editor = { name: firstName(opts.admin.name), staffId: opts.admin.id };

  // "Leave the price pending" is only for a change the engine cannot price:
  // then it saves like a client change would, and the event is price pending.
  if (choice.mode === "pending") {
    const quote = await quoteEventUpdate(opts.sessionId, clean.partial, undefined, { ignoreCutoff: true, adminFields: true });
    if (!unpriced(quote?.price)) return { ok: false, error: "The pricing engine can price this change. Keep the total, apply the engine's difference, or enter one by hand.", status: 400 };
  }

  let result;
  try {
    result = await applyEventUpdate(opts.sessionId, clean.partial, {
      source: "manager",
      ignoreCutoff: true,
      priceOverride: choice.mode === "pending" ? undefined : (engine) => adminPrice(engine, choice.mode, choice.total, editor.name),
      customTotal: choice.mode === "manual",
      editor,
      expectedVersion,
      adminFields: true,
    });
  } catch (err) {
    if (err instanceof VersionConflictError) return { ok: false, error: err.message, status: 409 };
    throw err;
  }
  if (!result) return { ok: false, error: "We could not find that event.", status: 404 };
  if (result.rows.length === 0) return { ok: false, error: "Nothing changed.", status: 400 };

  // The client's name, email or phone (the Client card): a note on the GHL
  // contact under the email it had, and no update webhook, so no GHL workflow
  // runs and nothing reaches the client. Staff never see these fields.
  const contactOnly = result.rows.every((r) => (r.changes ?? []).every((c) => CLIENT_CONTACT_FIELDS.has(c.field)));
  if (contactOnly) {
    const before = sessionNames(session);
    await deliverClientDetailsEdit(session, result.rows, String(session.event_data.email ?? before.email ?? ""), editor.name);
    return { ok: true, version: result.version, changed: result.rows.reduce((n, r) => n + r.changes.length, 0), pricePending: false, held: false };
  }

  // GHL note and update webhook (updated_by "admin"). Staff are not texted:
  // the change is held as "changes not sent to the team" until someone presses
  // Notify the team (one text listing all of them) or Do not notify.
  // The client gets the updated list only if the list changed and the box was left on.
  await deliverEventUpdates(opts.sessionId, result.rows, {
    clientList: { mode: "admin", send: opts.sendList !== false, by: { id: opts.admin.id, name: editor.name } },
  });
  const fresh = (await getSession(opts.sessionId)) ?? session;
  const held = await holdForTeam(fresh, result.rows, opts.origin);
  // Price pending rule: the admins get one text when a change is saved without a price.
  if (result.pricePending?.fresh) await textPricePending(session, result.pricePending.info);
  return { ok: true, version: result.version, changed: result.rows.reduce((n, r) => n + r.changes.length, 0), pricePending: !!result.pricePending?.fresh, held: held === "held" };
}
