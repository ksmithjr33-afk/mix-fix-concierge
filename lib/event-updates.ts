// Database side of update mode: record the intake submission as version 1 and
// apply post submission changes as versioned event_updates rows.

import { tipJarAnswer } from "@/lib/tip-jar";
import { supabase } from "@/lib/supabase";
import { isServiceFeeBartenderOnlyBooking, withPricingModel } from "@/lib/bartender-only";
import {
  applyChanges,
  computeDeadlines,
  isDrinkField,
  ARRIVE_BY_NOTE,
  isPricedChange,
  UPDATABLE_FIELDS,
  planUpdate,
  snapshotChanges,
  summarizeChanges,
  summarizeRow,
  topField,
  type Deadlines,
  type EventData,
  type FieldChange,
  type PlannedRow,
} from "@/lib/event-diff";
import {
  barbackOnIn,
  basisFromEvent,
  bookedAfter,
  buildPriceChange,
  computeBaseline,
  priceText,
  isServiceFeeEvent,
  serviceFeePriceText,
  withImpliedChanges,
  toCount,
  withHoursBooked,
  money,
  DEFAULT_DEPOSIT,
  type BookedPrice,
  type PendingChange,
  type PriceChange,
} from "@/lib/price-change";
import { eventTimeZone } from "@/lib/team/markets";
import { eventSchedule, formatClock } from "@/lib/team/time";
import { withLog } from "@/lib/team/staffing-fix";
import { addPending, unpriced, unpricedReason, type PricePendingInfo } from "@/lib/price-pending";
import { packageKey, staffingFor } from "@/lib/pricing";
import { bookedGuestCount } from "@/lib/booked-facts";
import { autoSendOn, holdChange, listWouldChange } from "@/lib/client-list-db";
import { bookingFill } from "@/lib/booking-webhook";
import { syncDiveMenuPickup } from "@/lib/dive-menu-pickup-db";
import { diveMenuSetMessage } from "@/lib/dive-menu";
import { present, withBlankBookingFields } from "@/lib/blank";
import { ACCEPT_EXTRA_DRINKS, EXTRA_DRINK_PRICE, clearUnconfirmed, hasRecipe, notFinalizedNote, unconfirmedDrinks, withTeamNotes } from "@/lib/team-notes";

export const SESSION_COLUMNS =
  "id, name, email, event_date, package_type, guest_count, event_name, hours_booked, status, event_data, version, submitted_at, updated_at";

export interface SessionRow {
  id: string;
  name: string | null;
  email: string | null;
  event_date: string | null;
  package_type: string | null;
  guest_count: string | null;
  event_name: string | null;
  hours_booked: string | null;
  status: "in_progress" | "submitted";
  event_data: EventData | null;
  version: number;
  submitted_at: string | null;
  updated_at: string | null;
  // Read with select("*"). pending_change is only set by change orders from
  // before every update applied right away, read by /api/manager-update.
  pending_change?: PendingChange | null;
  booked_price?: BookedPrice | null;
  // Set while a saved change could not be priced (supabase/migrations/20261203_price_pending.sql).
  price_pending?: boolean | null;
  price_pending_info?: PricePendingInfo | null;
  // "Already confirmed, add to our calendar only": nothing to GHL or the client (supabase/migrations/20261207_calendar_only.sql).
  calendar_only?: boolean | null;
  // As booked through GHL (supabase/migrations/20261215_booking_webhook_fields.sql).
  ghl_contact_id?: string | null;
  phone?: string | null;
  event_type?: string | null;
  bar_service_start?: string | null;
  bartender_count?: number | null;
  tip_jar?: boolean | null;
  promo_code?: string | null;
  package_summary?: string | null;
  event_city?: string | null;
  event_state?: string | null;
  // Which pricing model, and "Price needs a check" (supabase/migrations/20270103_service_fee_model.sql).
  pricing_model?: "gratuity" | "service_fee" | null;
  price_check?: { reason: string; at: string } | null;
  price_check_at?: string | null;
  // The day the client booked, set on events added by hand (supabase/migrations/20270104_booked_on.sql).
  booked_on?: string | null;
  created_at?: string | null;
}

export interface EventUpdateRow {
  id: string;
  session_id: string;
  version: number;
  created_at: string;
  source: "concierge" | "manager";
  changes: FieldChange[];
  summary: string | null;
  within_deadline: boolean | null;
  applied: boolean;
  change_order?: PriceChange | null; // the update's price change, when it changed a priced field
  change_approval_needed?: boolean | null; // the bot passed something to management
  updated_by?: "client" | "admin" | null; // who made the change; null on rows from before this column
  updated_by_name?: string | null; // the admin's first name, for admin edits
  updated_by_staff_id?: string | null;
}

/** An admin who edited the event from the team portal. */
export interface AdminEditor {
  name: string; // first name
  staffId: string;
}

export async function getSession(sessionId: string): Promise<SessionRow | null> {
  const { data, error } = await supabase
    .from("sessions")
    .select("*")
    .eq("id", sessionId)
    .maybeSingle();
  if (error) {
    console.error("sessions lookup error:", error);
    return null;
  }
  // A booking column holding the text "null" (how GHL sent an empty field) reads as missing.
  return data ? (withBlankBookingFields(data as Record<string, unknown>) as unknown as SessionRow) : null;
}

export async function getEventUpdates(sessionId: string): Promise<EventUpdateRow[]> {
  const { data, error } = await supabase
    .from("event_updates")
    .select("*")
    .eq("session_id", sessionId)
    .order("version", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) {
    console.error("event_updates lookup error:", error);
    return [];
  }
  return (data as EventUpdateRow[]) ?? [];
}

/** Drop the old intake fields save-event already strips before storing. */
export function stripLegacyFields(eventData: EventData): EventData {
  const { age_range: _age, menu_style: _ms, menu_notes: _mn, menu_design_preference: _mdp, ...rest } =
    eventData;
  return rest;
}

/**
 * Save the full submit_event_data payload on the session row as version 1 and
 * write the version 1 history row. Does nothing if the session row does not
 * exist (chats started without a /s link) or was already submitted.
 */
export async function recordSubmission(sessionId: string, eventData: EventData, opts: { addedByAdmin?: boolean } = {}): Promise<boolean> {
  // select("*"): the booking columns from 20261215 may not exist yet.
  const { data: bookedRow } = await supabase.from("sessions").select("*").eq("id", sessionId).maybeSingle();
  const stripped = stripLegacyFields(eventData);
  // What GHL booked fills only what the chatbot left blank: its answers win.
  const filled = { ...stripped, ...bookingFill(stripped, (bookedRow ?? {}) as Record<string, unknown>) } as EventData;
  // The pricing model rides on event_data for the shopping lists (lib/bartender-only.ts).
  const clean = withPricingModel(withHoursBooked(filled, { hours_booked: bookedRow?.hours_booked ?? null }), bookedRow as { pricing_model?: unknown } | null);
  const nowIso = new Date().toISOString();

  const { data, error } = await supabase
    .from("sessions")
    .update({ event_data: clean, status: "submitted", submitted_at: nowIso, updated_at: nowIso, version: 1 })
    .eq("id", sessionId)
    .neq("status", "submitted")
    .select("id");
  if (error) {
    console.error("sessions submission update error:", error);
    return false;
  }
  if (!data || data.length === 0) return false;
  // Dive Bar: no printed menu unless the client asked for a menu card.
  await syncDiveMenuPickup(sessionId, clean);

  const { error: insertError } = await supabase.from("event_updates").insert({
    session_id: sessionId,
    version: 1,
    source: "concierge",
    changes: snapshotChanges(clean),
    summary: "Initial submission",
    within_deadline: true,
    applied: true,
  });
  if (insertError) console.error("event_updates version 1 insert error:", insertError);
  // A management request flagged during first planning: parked on the Client tab, and the admins are texted.
  if (!opts.addedByAdmin) {
    const { parkFromIntake } = await import("@/lib/client-requests-db");
    await parkFromIntake(sessionId, clean as Record<string, unknown>);
  }
  // A booking that was showing as "Planning not finished": tell the assigned staff, work out mileage (lib/planning-db.ts).
  // Not for an event an admin adds as confirmed, which was never shown unfinished.
  if (!opts.addedByAdmin && bookedRow && (bookedRow as { status?: unknown }).status === "in_progress") {
    const { afterPlanningFinished } = await import("@/lib/planning-db");
    await afterPlanningFinished(bookedRow as Record<string, unknown> & { id: string }, clean);
  }
  return true;
}

export type FinalSaveOutcome = "saved" | "already_submitted" | "failed";

/**
 * The concierge's final save: recordSubmission, tried a second time after a
 * short pause when it fails, and a loud [FINAL SAVE FAILED] log line when it
 * still does. A session that ends up here shows on the admin Staffing page
 * under "Finished but not saved" (lib/unsaved-sessions-db.ts).
 */
export async function saveFinalSubmission(
  sessionId: string,
  eventData: EventData,
  opts: { retryDelayMs?: number } = {}
): Promise<FinalSaveOutcome> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ok = await recordSubmission(sessionId, eventData).catch((err) => {
      console.error(`final save attempt ${attempt} threw for session ${sessionId}:`, err);
      return false;
    });
    if (ok) return "saved";
    // false also means the row was already submitted (a repeat call), which is not a failure.
    const { data } = await supabase.from("sessions").select("status, event_data").eq("id", sessionId).maybeSingle();
    if (data?.status === "submitted" && data.event_data) return "already_submitted";
    if (attempt === 1) await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 1500));
  }
  const ed = eventData as Record<string, unknown>;
  console.error(
    `[FINAL SAVE FAILED] session=${sessionId} client=${String(ed.client_name ?? "")} event_date=${String(ed.event_date ?? "")}: ` +
      "the client finished the concierge but the session was not marked submitted. It is listed on the admin Staffing page."
  );
  return "failed";
}

export interface ApplyResult {
  eventData: EventData;
  version: number;
  updatedAt: string | null;
  rows: EventUpdateRow[];
  priceChange: PriceChange | null; // the price change saved with this update
  // Set when the update changed the price but the bot had not quoted this new
  // total. Nothing was saved: the bot states the price and asks for a yes first.
  needsQuote: PriceChange | null;
  // A drink change inside the six day cutoff that could not be saved as a
  // request (the database refused it). Nothing was saved.
  requestFailed: boolean;
  diveMenuSet: boolean; // drink changes on Dive Bar, which has a set menu, dropped
  diveMenuMessage: string; // what the client hears when diveMenuSet: the set menu, or drinks our team set by hand
  diveCardRefused: string[]; // Dive Bar menu card picks that are not a classic Dive Bar allows, dropped
  diveCardOverMax: string[]; // Dive Bar menu card classics past the sixth, dropped
  classicsRefused: string[]; // the new Bartender Only: drinks sent that are not classics, left off
  withinSixDays: boolean;
  paymentPreference: string | null;
  // Inside six days a client drink change, and (auto send on) a client change
  // that would change their shopping list, is not saved: it is a request for an
  // admin to approve or decline. fresh is false when the same request was
  // already waiting, so the admins are only texted once.
  held: { id: string; listChanges: string; fresh: boolean } | null;
  // A saved change the engine could not price: the event is now price pending.
  // fresh is true when this call added it (text the admins), false when nothing new was saved.
  pricePending: { info: PricePendingInfo; fresh: boolean; marked: boolean } | null;
}

function toInsert(
  sessionId: string,
  row: PlannedRow,
  version: number,
  source: "concierge" | "manager",
  extra: { price?: PriceChange | null; change_approval_needed?: boolean; editor?: AdminEditor | null } = {}
) {
  const insert: Record<string, unknown> = {
    session_id: sessionId,
    version,
    source,
    changes: row.changes,
    summary: row.summary,
    within_deadline: row.within_deadline,
    applied: row.applied,
  };
  // The change_order column holds the update's price change. Only written when set.
  if (extra.price) insert.change_order = extra.price;
  if (extra.change_approval_needed) insert.change_approval_needed = true;
  // Admin edits are marked with the admin. Client rows keep the column default.
  if (extra.editor) {
    insert.updated_by = "admin";
    insert.updated_by_name = extra.editor.name;
    insert.updated_by_staff_id = extra.editor.staffId;
  }
  return insert;
}

/**
 * What the client booked. Sessions created before booked prices were stored get
 * one computed from the event as it stands with the engine.
 */
function resolveBookedPrice(session: SessionRow, current: EventData): { booked: BookedPrice | null; computed: boolean } {
  if (session.booked_price && session.booked_price.total !== null && session.booked_price.total !== undefined) {
    return { booked: session.booked_price, computed: false };
  }
  const computed = computeBaseline(current, session, {
    promoCode: session.booked_price?.promo_code ?? null,
    tipJar: session.booked_price?.tip_jar ?? true,
  });
  if (computed && session.booked_price?.deposit_paid) computed.deposit_paid = session.booked_price.deposit_paid;
  return { booked: computed, computed: computed !== null };
}

interface PreparedUpdate {
  current: EventData;
  deadlines: Deadlines;
  applied: PlannedRow | null; // what applies now, implied hours and bartenders included
  requests: PlannedRow | null;
  next: EventData;
  price: PriceChange | null;
  booked: BookedPrice | null;
  bookedComputed: boolean;
  cutoffChanges: FieldChange[]; // drink changes inside the cutoff, for a request
  diveMenuSet: boolean;
  diveMenuMessage: string;
  diveCardRefused: string[];
  diveCardOverMax: string[];
  classicsRefused: string[];
}

/** Plan and price an update without saving anything. */
function prepareUpdate(
  session: SessionRow & { event_data: EventData },
  partial: EventData,
  options: { managerRequest?: string | null; now?: Date; ignoreCutoff?: boolean; adminFields?: boolean }
): PreparedUpdate {
  // Sessions submitted before hours_booked was saved get it filled in here.
  const withHours = withHoursBooked(session.event_data, session);
  // A tip jar edit compares with the answer the booking gave (sessions.tip_jar, the booked price), so the change reads
  // "from Allowed to Not allowed" and picking the same answer changes nothing (lib/tip-jar.ts).
  const bookedJar = options.adminFields && "tip_jar" in partial && typeof withHours.tip_jar !== "boolean" ? tipJarAnswer(session as never) : null;
  const current = typeof bookedJar === "boolean" ? { ...withHours, tip_jar: bookedJar } : withHours;
  // Days are counted in the event's market time zone.
  const deadlines = computeDeadlines(current.event_date ?? session.event_date, options.now, eventTimeZone(session));
  // Admins are not bound by the six day cutoff.
  const planDeadlines = options.ignoreCutoff ? { ...deadlines, withinSixDays: false } : deadlines;
  // The new Bartender Only (service fee model) is the classics only, before and after a package change.
  const nextPkg = "package" in partial && partial.package !== undefined ? partial.package : current.package;
  const plan = planUpdate(current, partial, {
    managerRequest: options.managerRequest,
    deadlines: planDeadlines,
    classicsOnly: isServiceFeeBartenderOnlyBooking(nextPkg, session),
    wasClassicsOnly: isServiceFeeBartenderOnlyBooking(current.package ?? session.package_type, session),
    adminFields: options.adminFields,
  });

  let applied = plan.applied;
  let next = plan.next;
  let price: PriceChange | null = null;
  let booked: BookedPrice | null = null;
  let bookedComputed = false;

  const asked = applied?.changes ?? [];
  // An admin's event type change is priced only when it makes the event a wedding or stops it being one.
  const priced = asked.filter((c) => isPricedChange(c));
  if (priced.length > 0) {
    ({ booked, computed: bookedComputed } = resolveBookedPrice(session, current));
    const original =
      booked?.basis ??
      (booked ? basisFromEvent(current, session, { tipJar: booked.tip_jar, bartenders: booked.bartenders }) : null);
    price = buildPriceChange({
      booked: booked ?? {
        package_price: null, gratuity: null, total: null, bartenders: null, promo_code: null,
        custom_price: null, discount_amount: null, tip_jar: true, deposit_paid: 150, source: "computed",
      },
      original,
      stored: current,
      nextEvent: next,
      session,
      changes: priced,
      baseVersion: session.version,
      now: options.now,
    });
    // While an earlier change waits for its price, the total this would build on is unknown.
    if (session.price_pending && price.new_total !== null) {
      price = { ...price, amount: null, new_total: null, package_price: null, gratuity: null, service_fee: null, price_text: priceText(null, null) };
    }
    // Hours follow new times, and bartenders follow what the change was priced with.
    const all = withImpliedChanges(current, { changes: asked, basis: price.basis }, booked?.bartenders ?? original?.bartenders ?? null);
    if (all.length > asked.length) {
      next = applyChanges(current, all);
      applied = { changes: all, applied: true, within_deadline: true, summary: summarizeRow({ changes: all, applied: true, within_deadline: true }) };
    }
  }

  // Drinks past the package count the client said yes to on their page: $50 each, on top of any other price change.
  if (plan.acceptedExtras.length > 0 && applied) {
    if (!booked) ({ booked, computed: bookedComputed } = resolveBookedPrice(session, current));
    price = extraDrinksPrice(plan.acceptedExtras, price, booked, { pending: !!session.price_pending, version: session.version, now: options.now });
  }

  // Admin edits: when Arrive by as staff see it moves (a new start time, the
  // event type becoming a wedding, Arrive by set by hand or put back on
  // automatic), the row says so, so the team's change text names it.
  if (options.adminFields && applied) {
    const note = arriveByNote(current, next);
    if (note) {
      const changes = [...applied.changes.filter((c) => c.field !== ARRIVE_BY_NOTE), note];
      applied = { ...applied, changes, summary: summarizeRow({ ...applied, changes }) };
    }
  }

  return { current, deadlines, applied, requests: plan.requests, next, price, booked, bookedComputed, cutoffChanges: plan.cutoffChanges, diveMenuSet: plan.diveMenuSet, diveMenuMessage: diveMenuSetMessage(current), diveCardRefused: plan.diveCardRefused, diveCardOverMax: plan.diveCardOverMax, classicsRefused: plan.classicsRefused };
}

/** Arrive by before and after, as staff see it, when it moved. Null when it did not. */
export function arriveByNote(before: EventData, after: EventData): FieldChange | null {
  const a = eventSchedule(before).arrivalMin;
  const b = eventSchedule(after).arrivalMin;
  const show = (m: number | null) => (m === null ? null : formatClock(m));
  return show(a) === show(b) ? null : { field: ARRIVE_BY_NOTE, old: show(a), new: show(b) };
}

/**
 * The price of the extra drinks the client said yes to, added to the price of
 * anything else in the same update. Unpriced (our team confirms it) when the
 * booked total is unknown or an earlier change is still waiting for its price.
 */
export function extraDrinksPrice(
  drinks: { name?: string }[],
  other: PriceChange | null,
  booked: BookedPrice | null,
  o: { pending: boolean; version?: number; now?: Date }
): PriceChange {
  const add = EXTRA_DRINK_PRICE * drinks.length;
  const names = drinks.map((d) => d.name || "Drink").join(", ");
  const change: FieldChange = { field: "additional_drinks", old: null, new: names };
  const label = `Additional drink${drinks.length === 1 ? "" : "s"}: ${names} ($${EXTRA_DRINK_PRICE} each)`;
  const baseTotal = other ? other.new_total : (booked?.total ?? null);
  const baseAmount = other ? other.amount : 0;
  const known = !o.pending && baseTotal !== null && baseAmount !== null;
  const amount = known ? baseAmount! + add : null;
  const newTotal = known ? baseTotal! + add : null;
  const pkg = other ? other.package_price : (booked?.package_price ?? null);
  // Service fee events: extra drinks are add ons, outside the package and the fee.
  if (isServiceFeeEvent(booked)) {
    const baseAddons = other?.addons_total ?? booked?.addons_total ?? 0;
    const split = {
      package_price: pkg,
      service_fee: other ? (other.service_fee ?? booked?.service_fee ?? null) : (booked?.service_fee ?? null),
      service_fee_rate: other ? (other.service_fee_rate ?? booked?.service_fee_rate ?? null) : (booked?.service_fee_rate ?? null),
      addons_total: known ? baseAddons + add : null,
    };
    return {
      changes: [...(other?.changes ?? []), change],
      ...(other?.implied ? { implied: other.implied } : {}),
      requested_at: other?.requested_at ?? (o.now ?? new Date()).toISOString(),
      base_version: other?.base_version ?? o.version,
      amount,
      new_total: newTotal,
      package_price: known ? pkg : null,
      gratuity: null,
      service_fee: known ? split.service_fee : null,
      service_fee_rate: split.service_fee_rate,
      addons_total: split.addons_total,
      price_text: serviceFeePriceText(amount, newTotal, split),
      summary: [other?.summary, label].filter(Boolean).join("; "),
      basis: other?.basis ?? booked?.basis ?? null,
      class49_applied: other?.class49_applied ?? false,
      booked_total: other?.booked_total ?? booked?.total ?? null,
      deposit_paid: other?.deposit_paid ?? booked?.deposit_paid ?? DEFAULT_DEPOSIT,
    };
  }
  return {
    changes: [...(other?.changes ?? []), change],
    ...(other?.implied ? { implied: other.implied } : {}),
    requested_at: other?.requested_at ?? (o.now ?? new Date()).toISOString(),
    base_version: other?.base_version ?? o.version,
    amount,
    new_total: newTotal,
    package_price: known && pkg !== null ? pkg + add : null,
    gratuity: known ? (other ? other.gratuity : (booked?.gratuity ?? null)) : null,
    price_text: priceText(amount, newTotal),
    summary: [other?.summary, label].filter(Boolean).join("; "),
    basis: other?.basis ?? booked?.basis ?? null,
    class49_applied: other?.class49_applied ?? false,
    booked_total: other?.booked_total ?? booked?.total ?? null,
    deposit_paid: other?.deposit_paid ?? booked?.deposit_paid ?? DEFAULT_DEPOSIT,
  };
}

/**
 * The event as booked, before the concierge saved anything: package, guests
 * (a range is its higher end), hours, bartenders, type, and date from the
 * session. What an intake change is priced from.
 */
export function bookedEventFrom(session: SessionRow): EventData {
  const ed: EventData = {
    package: present(session.package_type) ?? undefined,
    guest_count: bookedGuestCount(session.guest_count) ?? undefined,
    hours_booked: toCount(session.hours_booked) ?? undefined,
    event_type: present(session.event_type) ?? present(session.event_name) ?? undefined,
    event_date: present(session.event_date) ?? undefined,
  };
  const bartenders = session.booked_price?.bartenders ?? session.bartender_count ?? null;
  if (bartenders) ed.bartenders = bartenders;
  return ed;
}

/**
 * Price a change against an event that is not saved yet, with exactly the
 * engine and rules update mode uses (prepareUpdate). For the intake concierge,
 * where the session is still in progress. Saves nothing.
 */
export function quoteOnEvent(session: SessionRow, eventData: EventData, partial: EventData, now?: Date): { price: PriceChange | null; changes: FieldChange[] } {
  const prep = prepareUpdate({ ...session, status: "submitted", event_data: eventData } as SessionRow & { event_data: EventData }, partial, { now, ignoreCutoff: true });
  return { price: prep.price, changes: prep.applied?.changes ?? [] };
}

/** "Needs 2 bartenders for 100 guests, booked with 1." when a new guest count needs more than the event has. */
export function bartenderNote(guests: number | null, bartenders: number | null): string | null {
  if (!guests || !bartenders) return null;
  const needed = staffingFor(guests);
  return needed > bartenders ? `Needs ${needed} bartenders for ${guests} guests, booked with ${bartenders}.` : null;
}

export interface QuoteResult {
  price: PriceChange | null; // null when nothing priced changes
  listHold: boolean; // saving it will send it to an admin as a request: it changes the shopping list inside six days
  diveMenuSet: boolean;
  diveMenuMessage: string;
  diveCardRefused: string[];
  diveCardOverMax: string[];
  classicsRefused: string[];
  withinSixDays: boolean;
  changes: FieldChange[]; // what would apply, implied changes included
}

/** Price a proposed update for the bot to quote. Saves nothing. Null if the session is not submitted. */
export async function quoteEventUpdate(
  sessionId: string,
  partial: EventData,
  now?: Date,
  opts: { ignoreCutoff?: boolean; adminFields?: boolean } = {}
): Promise<QuoteResult | null> {
  const session = await getSession(sessionId);
  if (!session || session.status !== "submitted" || !session.event_data) return null;
  const prep = prepareUpdate(session as SessionRow & { event_data: EventData }, partial, { now, ignoreCutoff: opts.ignoreCutoff, adminFields: opts.adminFields });
  const listHold =
    !opts.ignoreCutoff && prep.deadlines.withinSixDays && !!prep.applied && listWouldChange(prep.current, prep.next).changed && (await autoSendOn());
  return {
    price: prep.price,
    listHold,
    diveMenuSet: prep.diveMenuSet,
    diveMenuMessage: prep.diveMenuMessage,
    diveCardRefused: prep.diveCardRefused,
    diveCardOverMax: prep.diveCardOverMax,
    classicsRefused: prep.classicsRefused,
    withinSixDays: prep.deadlines.withinSixDays,
    changes: prep.applied?.changes ?? [],
  };
}

/** True when the bot quoted this price change's new total before saving. */
export function quoteMatches(price: PriceChange, quotedNewTotal: unknown): boolean {
  if (price.new_total === null) return true; // nothing to quote, our team confirms the price
  const n = typeof quotedNewTotal === "number" ? quotedNewTotal : toCount(quotedNewTotal);
  return n !== null && Math.round(n) === Math.round(price.new_total);
}

/**
 * Apply a confirmed update right away: merge it into event_data and bump the
 * version, price any priced field against what the client booked and move the
 * booked price to the new total, and record extra drink requests as unapplied
 * rows. Inside the six day cutoff a client drink change (and, with auto send
 * on, a client change to their shopping list) is saved as a request for an
 * admin instead (see requestParts). With
 * requireQuote, an update that changes the price saves nothing unless
 * quotedNewTotal matches. Returns null if the session is not submitted.
 */
export async function applyEventUpdate(
  sessionId: string,
  partial: EventData,
  options: {
    managerRequest?: string | null;
    changeApprovalNeeded?: boolean;
    source?: "concierge" | "manager";
    requireQuote?: boolean;
    quotedNewTotal?: unknown;
    now?: Date;
    // Admin edits from the team portal: no six day cutoff, the admin's price
    // choice replaces the engine's price, and the row is marked with the admin.
    ignoreCutoff?: boolean;
    priceOverride?: (engine: PriceChange) => PriceChange;
    customTotal?: boolean; // the admin typed the new total
    editor?: AdminEditor | null;
    // Admin edits only: the event type, the client's details, and Arrive by set by hand (ADMIN_ONLY_FIELDS).
    adminFields?: boolean;
    // Refuse to save when someone else changed the event since this version was read.
    expectedVersion?: number;
    // A price the client says they were quoted, for the price pending summary.
    clientQuoted?: string | null;
  } = {}
): Promise<ApplyResult | null> {
  const source = options.source ?? "concierge";

  for (let attempt = 0; attempt < 3; attempt++) {
    const session = await getSession(sessionId);
    if (!session || session.status !== "submitted" || !session.event_data) return null;

    if (options.expectedVersion !== undefined && session.version !== options.expectedVersion) {
      throw new VersionConflictError();
    }
    const prep = prepareUpdate(session as SessionRow & { event_data: EventData }, partial, options);
    const { current, requests, booked } = prep;
    let { applied, next } = prep;
    const price = prep.price && options.priceOverride ? options.priceOverride(prep.price) : prep.price;
    let version = session.version;
    let updatedAt = session.updated_at ?? session.submitted_at;
    const base = {
      priceChange: null,
      needsQuote: null,
      requestFailed: false,
      diveMenuSet: prep.diveMenuSet,
      diveMenuMessage: prep.diveMenuMessage,
      diveCardRefused: prep.diveCardRefused,
      diveCardOverMax: prep.diveCardOverMax,
      classicsRefused: prep.classicsRefused,
      withinSixDays: prep.deadlines.withinSixDays,
      paymentPreference: (current.payment_preference as string | undefined) || null,
      held: null as ApplyResult["held"],
      pricePending: (session.price_pending && session.price_pending_info
        ? { info: session.price_pending_info, fresh: false, marked: true }
        : null) as ApplyResult["pricePending"],
    };

    if (price && options.requireQuote && !quoteMatches(price, options.quotedNewTotal)) {
      return { ...base, eventData: current, version, updatedAt, rows: [], needsQuote: price };
    }

    // Inside six days a client change can become a request for an admin: drink
    // changes always, and with auto send on anything that changes the client's
    // shopping list. Manager requests in the same update are still recorded
    // below. Admin edits (ignoreCutoff) are never held.
    const cutoff = prep.cutoffChanges;
    if (source === "concierge" && !options.ignoreCutoff && prep.deadlines.withinSixDays) {
      const listHold = !!applied && listWouldChange(current, next).changed && (await autoSendOn());
      if (listHold || cutoff.length > 0) {
        const parts = requestParts(current, partial, listHold ? applied!.changes : [], cutoff);
        const would = listWouldChange(current, applyChanges(current, parts.changes));
        const hold = await holdChange({
          sessionId,
          partial: parts.partial,
          changes: parts.changes,
          summary: summarizeChanges(parts.changes),
          listChanges: would.changes,
          price: listHold ? price : null,
          baseVersion: version,
        });
        if (hold) {
          base.held = { id: hold.id, listChanges: would.changes, fresh: hold.fresh === true };
          if (listHold) {
            applied = null;
            next = current;
          }
        } else if (cutoff.length > 0) {
          // Nothing is saved when the request could not be recorded.
          base.requestFailed = true;
          applied = null;
          next = current;
        }
      }
    }

    const nowIso = new Date().toISOString();
    const sessionUpdate: Record<string, unknown> = {};
    if (applied) {
      sessionUpdate.event_data = next;
      sessionUpdate.version = version + 1;
      // Keep the summary columns in step with the event.
      const touched = new Set(applied.changes.map((c) => c.field));
      if (touched.has("event_date")) sessionUpdate.event_date = next.event_date;
      if (touched.has("guest_count")) sessionUpdate.guest_count = String(next.guest_count ?? "");
      if (touched.has("package")) sessionUpdate.package_type = next.package;
      if (touched.has("hours_booked")) sessionUpdate.hours_booked = String(next.hours_booked ?? "");
      // Admin edits of the event type and the client's details (ADMIN_ONLY_FIELDS).
      if (touched.has("event_type")) sessionUpdate.event_type = next.event_type ?? null;
      if (touched.has("client_name")) sessionUpdate.name = next.client_name ?? null;
      if (touched.has("email")) sessionUpdate.email = next.email ?? null;
      if (touched.has("client_phone")) sessionUpdate.phone = next.client_phone ?? null;
      // The tip jar answer: the column the booking webhook and Add event write. Never booked_price (no price moves).
      if (touched.has("tip_jar")) sessionUpdate.tip_jar = typeof next.tip_jar === "boolean" ? next.tip_jar : null;
      if (price && booked) {
        sessionUpdate.booked_price =
          price.new_total !== null
            ? {
                ...bookedAfter(booked, price, toCount(next.bartenders), nowIso),
                ...(options.customTotal ? { custom_price: price.new_total } : {}),
              }
            : booked;
      }
    } else if (requests && current !== session.event_data) {
      sessionUpdate.event_data = current;
    }

    if (Object.keys(sessionUpdate).length > 0) {
      sessionUpdate.updated_at = nowIso;
      // Only succeeds if nobody bumped the version since we read it.
      const { data, error } = await supabase
        .from("sessions")
        .update(sessionUpdate)
        .eq("id", sessionId)
        .eq("version", version)
        .select("id");
      if (error) throw new Error(`sessions update failed: ${error.message}`);
      if (!data || data.length === 0) continue;
      if (applied) version += 1;
      updatedAt = nowIso;
    }

    const approval = { change_approval_needed: options.changeApprovalNeeded === true, editor: options.editor ?? null };
    const inserts = [
      applied ? toInsert(sessionId, applied, version, source, { ...approval, price }) : null,
      requests ? toInsert(sessionId, requests, version, source, approval) : null,
    ].filter((r): r is Record<string, unknown> => r !== null);

    let rows: EventUpdateRow[] = [];
    if (inserts.length > 0) {
      const { data, error } = await supabase.from("event_updates").insert(inserts).select("*");
      if (error) throw new Error(`event_updates insert failed: ${error.message}`);
      rows = (data as EventUpdateRow[]) ?? [];
    }

    // Dive Bar: a menu card added or removed (or a switch to or from Dive Bar) moves "No printed menu".
    if (applied?.changes.some((c) => c.field === "package" || c.field === "dive_menu_card" || c.field === "dive_set_menu")) {
      await syncDiveMenuPickup(sessionId, next, { previousPackage: current.package });
    }

    // The Full Bar wedding barback removed or added back: who and when, for the Team tab.
    // Before supabase/migrations/20261227_package_extras.sql this fails quietly.
    if (applied?.changes.some((c) => c.field === "barback")) {
      const by = options.editor?.name || (source === "manager" ? "an admin" : "client");
      const extras = ((session as { package_extras?: unknown }).package_extras ?? {}) as Record<string, unknown>;
      // A priced change ends "not part of this booking", and goes in the Team tab's staffing log.
      const on = barbackOnIn(next);
      const priceNote = price && typeof price.amount === "number" && price.amount !== 0 ? ` (${price.amount < 0 ? "credit" : "charge"} ${money(price.amount)})` : "";
      const log = withLog(session, { at: nowIso, by, text: `${on ? "Barback added back" : "Barback removed"}${priceNote}` });
      const rest = { ...extras };
      delete rest.barback_not_booked;
      const { error: xErr } = await supabase.from("sessions").update({ package_extras: { ...rest, barback_by: by, barback_at: nowIso, staffing_log: log } }).eq("id", sessionId);
      if (xErr) console.warn(`[barback] ${sessionId}: who changed the barback was not saved: ${xErr.message}`);
    }

    // Saved but not priced (rule: save it anyway, price later): mark the event
    // price pending. The admin's own total (priceOverride) is never pending.
    if (applied && rows.length > 0 && unpriced(price) && !options.priceOverride) {
      const pkgChange = applied.changes.find((c) => c.field === "package");
      const oldPackage = String(pkgChange?.old ?? current.package ?? session.package_type ?? "") || null;
      const info = addPending(session.price_pending ? session.price_pending_info : null, {
        changes: price!.changes,
        oldPackage,
        newPackage: pkgChange ? String(pkgChange.new ?? "") || null : null,
        oldTotal: booked?.total ?? null,
        clientQuoted: options.clientQuoted ?? null,
        reason: unpricedReason(oldPackage, packageKey(oldPackage) !== null, booked?.total ?? null),
        at: nowIso,
        // No price means no staffing worked out either, so a guest count that needs more bartenders is said here.
        note: applied.changes.some((c) => c.field === "guest_count")
          ? bartenderNote(toCount(next.guest_count), toCount(next.bartenders) ?? booked?.bartenders ?? null)
          : null,
      });
      const { error: markErr } = await supabase
        .from("sessions")
        .update({ price_pending: true, price_pending_info: info, ...(session.price_pending ? {} : { price_pending_at: nowIso }) })
        .eq("id", sessionId);
      if (markErr) console.error(`[PRICE PENDING NOT MARKED] session=${sessionId}: ${markErr.message}. The change is saved; the admins are still texted.`);
      base.pricePending = { info, fresh: true, marked: !markErr };
    }

    const eventData = applied ? next : current;
    return {
      ...base,
      eventData,
      version,
      updatedAt,
      rows,
      priceChange: applied ? price : null,
      paymentPreference: (eventData.payment_preference as string | undefined) || null,
    };
  }

  throw new Error("event update kept conflicting with a concurrent update");
}

/**
 * What goes into a request inside the six day cutoff: the field changes the
 * admin sees (before and after), and the partial update that Approve applies
 * through the normal update path. Non drink fields come from what the client
 * asked for, so Approve prices and works out hours exactly as a normal update
 * would. Drink fields come from the event with the drink changes applied.
 */
export function requestParts(
  current: EventData,
  partial: EventData,
  heldApplied: FieldChange[],
  cutoff: FieldChange[]
): { partial: EventData; changes: FieldChange[] } {
  const out: EventData = {};
  if (heldApplied.length > 0) {
    for (const [k, v] of Object.entries(partial)) {
      if ((UPDATABLE_FIELDS as readonly string[]).includes(k) && v !== undefined && !isDrinkField(k)) out[k] = v;
    }
  }
  if (cutoff.length > 0) {
    const after = applyChanges(current, cutoff);
    for (const key of new Set(cutoff.map((c) => topField(c.field)))) {
      if ((UPDATABLE_FIELDS as readonly string[]).includes(key)) out[key] = after[key];
    }
  }
  // A yes to the extra drink question stays a yes when an admin approves the request.
  if (partial[ACCEPT_EXTRA_DRINKS] === true && "signature_drinks" in out) out[ACCEPT_EXTRA_DRINKS] = true;
  return { partial: out, changes: [...heldApplied, ...cutoff] };
}

/** The event changed since the admin opened the form. */
export class VersionConflictError extends Error {
  constructor() {
    super("This event changed since you opened it. Reload the page and try again.");
  }
}

/**
 * Every change applied in this chat, oldest first: applied rows after
 * startVersion, with the booked total before the first price change and after
 * the last one.
 */
export async function changesSince(
  sessionId: string,
  startVersion: number
): Promise<{ changes: FieldChange[]; totalBefore: number | null; totalAfter: number | null }> {
  const rows = (await getEventUpdates(sessionId)).filter((r) => r.applied && r.version > startVersion && r.version > 1);
  const priced = rows.map((r) => r.change_order).filter((p): p is PriceChange => !!p && p.new_total !== null);
  return {
    changes: rows.flatMap((r) => r.changes),
    totalBefore: priced[0]?.booked_total ?? null,
    totalAfter: priced.at(-1)?.new_total ?? null,
  };
}

/**
 * Change only the fields our team reads (team notes, the extra drinks waiting
 * for an answer). Not a client change: no version bump, no history row.
 */
export async function setInternal(sessionId: string, fn: (ed: EventData) => EventData): Promise<EventData | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const session = await getSession(sessionId);
    if (!session?.event_data) return null;
    const next = fn(session.event_data);
    if (JSON.stringify(next) === JSON.stringify(session.event_data)) return next;
    const { data, error } = await supabase
      .from("sessions")
      .update({ event_data: next })
      .eq("id", sessionId)
      .eq("version", session.version)
      .select("id");
    if (error) throw new Error(`sessions update failed: ${error.message}`);
    if (data && data.length > 0) return next;
  }
  return null;
}

export type ExtraDrinkAnswer =
  | { ok: true; kind: "declined"; eventData: EventData }
  | { ok: true; kind: "added" | "requested"; eventData: EventData; result: ApplyResult }
  | { ok: false; error: string; status: number };

/**
 * The client answered "Add it for $50?" on their page. Yes adds the drinks
 * the normal way: a priced change ($50 each) that applies now, or inside six
 * days a request for our team to approve. No drops them. Either way the team
 * note says what they answered.
 */
export async function answerExtraDrinks(sessionId: string, accept: boolean, now?: Date): Promise<ExtraDrinkAnswer> {
  const session = await getSession(sessionId);
  if (!session || session.status !== "submitted" || !session.event_data) return { ok: false, error: "We could not find your event.", status: 404 };
  const extras = unconfirmedDrinks(session.event_data);
  if (extras.length === 0) return { ok: false, error: "That question was already answered.", status: 409 };
  const names = extras.map((d) => String(d.name ?? "")).join(", ");

  if (!accept) {
    const saved = await setInternal(sessionId, (ed) => clearUnconfirmed(ed, `Client said no to the additional drink: ${names}.`));
    if (!saved) return { ok: false, error: "Could not save. Try again.", status: 500 };
    return { ok: true, kind: "declined", eventData: saved };
  }

  const current = Array.isArray(session.event_data.signature_drinks) ? (session.event_data.signature_drinks as unknown[]) : [];
  const result = await applyEventUpdate(sessionId, { signature_drinks: [...current, ...extras], [ACCEPT_EXTRA_DRINKS]: true }, { now });
  if (!result || result.requestFailed) return { ok: false, error: "That did not go through. Try again, or text us.", status: 500 };
  const added = result.rows.some((r) => r.applied && r.changes.some((c) => c.field.startsWith("signature_drinks")));
  // Inside six days it waits for an admin; on a Dive Bar menu card a manager handles extra classics.
  const requested = !added && (!!result.held || result.rows.some((r) => !r.applied && r.changes.some((c) => c.field === "manager_request")));
  if (!added && !requested) return { ok: false, error: "That did not go through. Try again, or text us.", status: 500 };
  const unfinished = extras.some((d) => !hasRecipe(d));
  const saved = await setInternal(sessionId, (ed) => {
    let out = clearUnconfirmed(
      ed,
      `Client said yes to the additional drink: ${names} ($${EXTRA_DRINK_PRICE} each).${requested ? " Sent as a change request for approval (inside six days)." : ""}`
    );
    // A drink kept from before its recipe was saved: the menu still needs finishing.
    if (added && unfinished) out = { ...withTeamNotes(out, [notFinalizedNote(names.split(", "))]), drinks_not_finalized: true };
    return out;
  });
  return { ok: true, kind: added ? "added" : "requested", eventData: saved ?? result.eventData, result };
}
