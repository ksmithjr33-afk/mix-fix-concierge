// Ranked shift offers: the database side that runs offers once they are
// planned. Server only.
//
// A run is created by the planning side (admins and the cron), which holds
// the order. This file never reads the order tables: it sends what is due,
// takes requests and passes, and gives admins their controls. Taking an offer
// is a request that holds one spot: an admin or manager approves it (the
// person is on the event) or passes (one neutral text, the spot opens, offers
// carry on). Nobody is placed from an offer without approval. While open
// requests cover every open spot, no further offers go out. Staff facing functions
// (offerForStaff, respondToOffer) never return a group, a place, the order, or
// who else was offered.
//
// Offer texts go out at any hour (never held for quiet hours); the 2 hour
// nudge to admins and the "nobody took it" text still wait for daytime.
// Someone already on another event that day is skipped (status "skipped",
// reason SAME_DAY_REASON) and their step comes back to "planned" the moment
// they come off it, so they are offered again while a spot is still open.
//
// Everything here loads before the migration runs: a missing table reads as
// "no offers" and never breaks posting, assigning, or the cron.

import { showsOnTeam } from "@/lib/planning";
import { supabase } from "@/lib/supabase";
import { upsertAssignment } from "@/lib/team/event-roles-db";
import type { SessionRow } from "@/lib/event-updates";
import { bartendersNeeded, firstName, type StaffMember } from "@/lib/team/event-view";
import { adminEventTitle } from "@/lib/team/event-list";
import { alertAdmins, getTeamSession } from "@/lib/team/events";
import { siteOrigin } from "@/lib/team/clock-db";
import { isHidden } from "@/lib/team/hidden";
import { sendStaffText } from "@/lib/team/sms";
import { eventData, marketLabel, marketTz, sessionMarket, staffMarketsOf, type Market } from "@/lib/team/markets";
import { datesOffOn, eventDayOf } from "@/lib/team/availability-db";
import { certIssues, certsEnforced } from "@/lib/team/certs-db";
import { lockMileage, rateForRequest } from "@/lib/team/pay-db";
import { claimNotice } from "@/lib/team/clock-db";
import { eventSchedule, isWeddingEvent, shortDate, todayIn, zonedInstant } from "@/lib/team/time";
import { gotShiftText, inQuietHours, overlaps, shiftSummary, workWindow, type ShiftSummary } from "@/lib/team/shifts";
import { isAdminRole, isFullAdmin } from "@/lib/team/roles";
import { SAME_DAY_ERROR, sameDayOn } from "@/lib/team/same-day-db";
import { bartendersFix, bookedBartenders } from "@/lib/team/staffing-fix";
import {
  CLOCK_LABEL,
  CLOCKS,
  GROUP_LABEL,
  OFFER_DEFAULTS,
  SAME_DAY_REASON,
  SETTINGS_KEY,
  REQUEST_PASSED_TEXT,
  REQUEST_RED_MIN,
  REQUEST_REMIND_MIN,
  STEP_LABEL,
  daysUntil,
  daytimeBetween,
  inDaytime,
  requestNotes,
  requestReminderText,
  requestText,
  nextUp,
  nobodyReason,
  nobodyText,
  offerClosedText,
  offerFilledText,
  offerText,
  openSpots,
  readOfferSettings,
  sendNow,
  shiftForPause,
  skipReason,
  validateOfferSettings,
  clockFor,
  minutesOnClock,
  type Busy,
  type Clock,
  type EventFit,
  type Group,
  type OfferSettings,
  type Planned,
  type StepStatus,
} from "@/lib/team/offers";

export type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string; status: number };
const fail = (error: string, status = 409) => ({ ok: false as const, error, status });
const FORBIDDEN = fail("Admins only.", 403);

export type RunStatus = "running" | "paused" | "stopped" | "filled" | "exhausted";
export const LIVE: RunStatus[] = ["running", "paused"];

export interface RunRow {
  id: string;
  session_id: string;
  market: Market;
  spots: number;
  status: RunStatus;
  team_approved: boolean;
  started_by: string | null;
  started_by_name: string | null;
  started_how: "admin" | "automatic";
  started_at: string;
  paused_at: string | null;
  ended_at: string | null;
  ended_by_name: string | null;
  alerted_at: string | null;
  alert_reason: string | null;
  clock?: Clock | null; // the clock it started with (20270110_offer_clock.sql); null before the migration
}

export interface StepRow {
  id: string;
  run_id: string;
  staff_id: string;
  grp: Group;
  rank: number;
  due_at: string;
  due_wide_at: string | null;
  status: StepStatus;
  sent_at: string | null;
  responded_at: string | null;
  skip_reason: string | null;
  skipped_by_name: string | null;
  requested_rate_cents?: number | null; // the service fee rate when they requested (20270108_offer_requests.sql)
}

interface ClaimRow {
  run_id: string;
  spot: number;
  staff_id: string | null;
  kind: "accept" | "held" | "hand";
}

type StaffFull = StaffMember & { markets?: unknown; off_weekdays?: unknown; in_offers?: boolean | null };

/** Rows from a query; empty (ok false) when the table is missing or the read failed. Never throws. */
async function rows<T>(q: PromiseLike<{ data: unknown; error: unknown }>): Promise<{ ok: boolean; rows: T[] }> {
  try {
    const { data, error } = await q;
    if (error) return { ok: false, rows: [] };
    return { ok: true, rows: ((data as T[]) ?? []) as T[] };
  } catch {
    return { ok: false, rows: [] };
  }
}

const now0 = () => new Date();
const eventLink = (id: string) => `${siteOrigin()}/team/e/${id}`;
const adminLink = (id: string) => `${siteOrigin()}/team/admin/e/${id}?tab=team`;
export const offerLink = (stepId: string) => `${siteOrigin()}/team/offer/${stepId}`;

// ----- Settings -----

export async function offerSettings(): Promise<OfferSettings> {
  const { rows: r } = await rows<{ value: unknown }>(supabase.from("team_settings").select("value").eq("key", SETTINGS_KEY));
  return r.length ? readOfferSettings(r[0].value) : { ...OFFER_DEFAULTS, modes: { ...OFFER_DEFAULTS.modes }, reviewed: {} };
}

async function writeSettings(admin: StaffMember, value: OfferSettings): Promise<Result> {
  try {
    const { error } = await supabase.from("team_settings").upsert({ key: SETTINGS_KEY, value, updated_by: admin.id, updated_at: new Date().toISOString() }, { onConflict: "key" });
    if (error) return fail("Could not save. Try again.", 500);
    return { ok: true };
  } catch {
    return fail("Could not save. Try again.", 500);
  }
}

/** Head start, window, assign on accept, start days, and each market's mode. Admins only. */
export async function saveOfferSettings(admin: StaffMember, raw: Record<string, unknown>): Promise<Result<{ settings: OfferSettings }>> {
  if (!isFullAdmin(admin.role)) return FORBIDDEN;
  const current = await offerSettings();
  const v = validateOfferSettings(raw, current);
  if (!v.ok) return fail(v.error, 400);
  const w = await writeSettings(admin, v.value);
  return w.ok ? { ok: true, settings: v.value } : w;
}

/** "Order reviewed" for a market: needed before that market can be switched to Automatic. Admins only. */
export async function markOrderReviewed(admin: StaffMember, market: unknown, now: Date = now0()): Promise<Result<{ settings: OfferSettings }>> {
  if (!isFullAdmin(admin.role)) return FORBIDDEN;
  const current = await offerSettings();
  if (typeof market !== "string" || !(market in current.modes)) return fail("Pick a market.", 400);
  const value = { ...current, reviewed: { ...current.reviewed, [market]: { by: admin.name, at: now.toISOString() } } };
  const w = await writeSettings(admin, value);
  return w.ok ? { ok: true, settings: value } : w;
}

// ----- Reads -----

export async function liveRun(sessionId: string): Promise<RunRow | null> {
  const r = await rows<RunRow>(supabase.from("offer_runs").select("*").eq("session_id", sessionId).in("status", LIVE));
  return r.rows[0] ?? null;
}

export async function runsFor(sessionId: string): Promise<RunRow[]> {
  const r = await rows<RunRow>(supabase.from("offer_runs").select("*").eq("session_id", sessionId));
  return r.rows.sort((a, b) => b.started_at.localeCompare(a.started_at));
}

async function runById(id: string): Promise<RunRow | null> {
  const r = await rows<RunRow>(supabase.from("offer_runs").select("*").eq("id", id));
  return r.rows[0] ?? null;
}

async function stepsOf(runId: string): Promise<StepRow[]> {
  return (await rows<StepRow>(supabase.from("offer_steps").select("*").eq("run_id", runId))).rows;
}

async function stepById(id: string): Promise<StepRow | null> {
  return (await rows<StepRow>(supabase.from("offer_steps").select("*").eq("id", id))).rows[0] ?? null;
}

async function claimsOf(runId: string): Promise<ClaimRow[]> {
  return (await rows<ClaimRow>(supabase.from("offer_claims").select("*").eq("run_id", runId))).rows;
}

async function staffByIds(ids: string[]): Promise<Map<string, StaffFull>> {
  if (ids.length === 0) return new Map();
  const r = await rows<StaffFull>(supabase.from("staff").select("*").in("id", [...new Set(ids)]));
  return new Map(r.rows.map((s) => [s.id, s]));
}

async function updateStep(id: string, patch: Partial<StepRow>): Promise<void> {
  const { error } = await supabase.from("offer_steps").update(patch).eq("id", id);
  if (error) throw new Error(`offer step update failed: ${error.message}`);
}

async function updateRun(id: string, patch: Partial<RunRow>): Promise<void> {
  const { error } = await supabase.from("offer_runs").update(patch).eq("id", id);
  if (error) throw new Error(`offer run update failed: ${error.message}`);
}

// ----- Event facts -----

/**
 * The bartender count on file: one an admin set on the Team tab, or the
 * booking's own count. Never the estimate from the guest count, so an event
 * without a real count never starts offers (the Team tab flags it).
 */
export function countOnFile(session: SessionRow): number | null {
  const fix = bartendersFix(session);
  if (fix) return fix.value;
  const booked = bookedBartenders(session);
  return booked.estimated ? null : booked.count;
}

export function guestsOf(session: SessionRow): number | null {
  const ed = eventData(session);
  const n = parseInt(String(ed.guest_count ?? session.guest_count ?? "").replace(/[^\d]/g, ""), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function eventFit(session: SessionRow): EventFit {
  return {
    market: sessionMarket(session) ?? "",
    day: eventDayOf(session),
    wedding: isWeddingEvent(eventData(session)),
    guests: guestsOf(session),
    bartenders: countOnFile(session) ?? bartendersNeeded(session),
  };
}

/** When the event starts: the bar service start, else midnight of the event day. */
export function eventStartOf(session: SessionRow): Date | null {
  const s = eventSchedule(eventData(session));
  return s.start ?? (s.day ? zonedInstant(s.day, 0, s.tz) : null);
}

/**
 * The clock a run uses: the one saved when it started, or (before the
 * migration) worked out again from when it started, so it never changes
 * while offers run.
 */
export async function runClock(run: RunRow, session: SessionRow | null): Promise<Clock> {
  if (run.clock && CLOCKS.includes(run.clock)) return run.clock;
  if (!session) return "daytime";
  return clockFor(eventStartOf(session), new Date(run.started_at), (await offerSettings()).nightWithinHours);
}

function dateOf(session: SessionRow): string {
  return shortDate(eventSchedule(eventData(session)).day) || "the event";
}

function isPast(session: SessionRow, now: Date): boolean {
  const s = eventSchedule(eventData(session));
  return !!s.day && s.day < todayIn(s.tz, now);
}

/** Who is on the event now (offered or accepted). */
export async function onEventIds(sessionId: string): Promise<Set<string>> {
  const r = await rows<{ staff_id: string; status: string }>(supabase.from("event_assignments").select("staff_id, status").eq("session_id", sessionId));
  return new Set(r.rows.filter((a) => a.status !== "declined").map((a) => a.staff_id));
}

/**
 * Who cannot take this event, and why: on it already, a date marked off, on
 * another event that day (any role, or a request waiting there), on another
 * event at an overlapping time, and (only while certifications are enforced)
 * no valid certification for the market.
 */
export async function busyFor(session: SessionRow, staffIds: string[], now: Date = now0()): Promise<Busy> {
  const day = eventDayOf(session);
  const market = sessionMarket(session);
  const [unavailable, onEvent, enforced, others] = await Promise.all([datesOffOn(day), onEventIds(session.id), certsEnforced(), sameDayOn(day, session.id, staffIds)]);
  const sameDay = new Set(others.keys());
  const overlapping = new Set<string>();
  if (day && staffIds.length) {
    const mine = workWindow(eventData(session));
    const w = { from: mine.from?.toISOString() ?? null, to: mine.to?.toISOString() ?? null };
    const r = await rows<{ staff_id: string; session_id: string; status: string; session: SessionRow | SessionRow[] | null }>(
      supabase.from("event_assignments").select("staff_id, session_id, status, session:session_id (*)").in("staff_id", staffIds).neq("status", "declined")
    );
    for (const a of r.rows) {
      const s = Array.isArray(a.session) ? a.session[0] : a.session;
      if (!s || s.id === session.id || !showsOnTeam(s)) continue;
      if (eventDayOf(s) !== day) continue;
      const o = workWindow(eventData(s));
      if (overlaps(w, { from: o.from?.toISOString() ?? null, to: o.to?.toISOString() ?? null })) overlapping.add(a.staff_id);
    }
  }
  const certIssue = enforced && staffIds.length ? await certIssues(staffIds, market, now) : {};
  return { unavailable, onEvent, sameDay, overlapping, certIssue };
}

// ----- Creating a run (called by the order side once it has planned it) -----

export async function createRun(
  session: SessionRow,
  o: { spots: number; teamApproved: boolean; by: StaffMember | null; how: "admin" | "automatic"; planned: Planned[]; now: Date; clock?: Clock; sameDay?: { staffId: string; grp: Group; rank: number }[] }
): Promise<Result<{ run: RunRow }>> {
  const market = sessionMarket(session);
  if (!market) return fail("Set the event's market first.");
  const row = {
    session_id: session.id,
    market,
    spots: o.spots,
    status: "running",
    team_approved: o.teamApproved,
    started_by: o.by?.id ?? null,
    started_by_name: o.by?.name ?? "Automatic",
    started_how: o.how,
    started_at: o.now.toISOString(),
  };
  let { data, error } = await supabase.from("offer_runs").insert({ ...row, clock: o.clock ?? "daytime" }).select("*").single();
  // Before 20270110_offer_clock.sql there is no clock column: start anyway (runClock works it out from started_at).
  if (error && /clock/i.test(error.message)) ({ data, error } = await supabase.from("offer_runs").insert(row).select("*").single());
  if (error || !data) return fail(/duplicate|unique/i.test(error?.message ?? "") ? "Offers are already running for this event." : "Could not start offers. Try again.", error ? 409 : 500);
  const run = data as RunRow;
  const stepRows: Record<string, unknown>[] = [
    ...o.planned.map((p) => ({
      run_id: run.id,
      staff_id: p.staffId,
      grp: p.grp,
      rank: p.rank,
      due_at: p.dueAt.toISOString(),
      due_wide_at: p.dueWideAt?.toISOString() ?? null,
      status: "planned",
    })),
    // Already on an event that day: in the run but skipped, so they are offered once they come off it.
    ...(o.sameDay ?? []).map((p) => ({
      run_id: run.id,
      staff_id: p.staffId,
      grp: p.grp,
      rank: p.rank,
      due_at: o.now.toISOString(),
      due_wide_at: null,
      status: "skipped",
      skip_reason: SAME_DAY_REASON,
      skipped_by_name: "Automatic",
    })),
  ];
  const { error: stepErr } = await supabase.from("offer_steps").insert(stepRows);
  if (stepErr) {
    await supabase.from("offer_runs").delete().eq("id", run.id);
    return fail("Could not start offers. Try again.", 500);
  }
  return { ok: true, run };
}

// ----- Claims: a request holds a spot until approved or passed -----

/**
 * Take a spot in the run. The claims table's primary key (run, spot) makes
 * this safe when two people accept at the same moment: only one insert wins,
 * the other sees the spot taken and tries the next one, if any. Null when
 * every spot is taken.
 */
async function claimSpot(run: RunRow, staffId: string, kind: ClaimRow["kind"]): Promise<number | null> {
  for (let attempt = 0; attempt < run.spots + 2; attempt++) {
    const claims = await claimsOf(run.id);
    const mine = claims.find((c) => c.staff_id === staffId);
    if (mine) return mine.spot;
    if (claims.length >= run.spots) return null;
    const used = new Set(claims.map((c) => c.spot));
    let spot = 1;
    while (used.has(spot)) spot++;
    const { error } = await supabase.from("offer_claims").insert({ run_id: run.id, spot, staff_id: staffId, kind, created_at: new Date().toISOString() });
    if (!error) return spot;
    if (!/duplicate|unique/i.test(error.message)) throw new Error(`offer claim failed: ${error.message}`);
  }
  return null;
}

/** Put someone on the event as accepted (an offer they took). */
async function assignAccepted(run: RunRow, session: SessionRow, staff: StaffFull, now: Date, requestedRate: number | null = null, approvedBy: string | null = null): Promise<void> {
  // Ranked offers fill Bartender spots only.
  const { error } = await upsertAssignment({ session_id: session.id, staff_id: staff.id, status: "accepted", assigned_at: now.toISOString(), responded_at: now.toISOString(), assigned_by: approvedBy ?? run.started_by, role: "bartender" });
  if (error) throw new Error(`assign failed: ${error.message}`);
  // The pay floor is the rate when they requested the shift, kept ahead of lockMileage (which keeps a stored rate).
  if (requestedRate !== null) {
    const { error: rateErr } = await supabase.from("event_assignments").update({ accepted_rate_cents: requestedRate }).eq("session_id", session.id).eq("staff_id", staff.id);
    if (rateErr) console.error("[offers] storing the requested rate failed:", rateErr.message);
  }
  await lockMileage(session.id, staff.id).catch((err) => console.error("[offers] mileage lock failed:", err));
  await sendStaffText(staff.phone, staff.name, gotShiftText({ date: dateOf(session), link: eventLink(session.id) }));
}

/**
 * When every spot is taken for good (nothing waiting for an admin), the run is
 * filled: anyone offered who never answered is recorded as No response and
 * told it is filled, and offers not sent yet are closed.
 */
async function finishIfFilled(run: RunRow, session: SessionRow | null, now: Date): Promise<boolean> {
  const claims = await claimsOf(run.id);
  if (claims.length < run.spots || claims.some((c) => c.kind === "held")) return false;
  await closeOut(run, session, "filled", null, now);
  return true;
}

async function closeOut(run: RunRow, session: SessionRow | null, status: RunStatus, by: string | null, now: Date, opts: { text?: boolean } = {}): Promise<void> {
  await updateRun(run.id, { status, ended_at: now.toISOString(), ended_by_name: by });
  const steps = await stepsOf(run.id);
  const waiting = steps.filter((s) => s.status === "sent");
  for (const s of steps.filter((x) => x.status === "planned")) await updateStep(s.id, { status: "closed" });
  for (const s of waiting) await updateStep(s.id, { status: "no_response" });
  if (opts.text === false || !session) return;
  const people = await staffByIds(waiting.map((s) => s.staff_id));
  const date = dateOf(session);
  const message = status === "filled" ? offerFilledText({ date }) : offerClosedText({ date });
  await Promise.all([...people.values()].map((p) => sendStaffText(p.phone, p.name, message)));
}

// ----- The cron: send what is due, notice when nobody is taking it -----

async function textAdmins(message: string): Promise<number> {
  const admins = await alertAdmins();
  const sent = await Promise.all(admins.map((a) => sendStaffText(a.phone, a.name, message)));
  return sent.filter(Boolean).length;
}

/** One run: end it when the event is gone, send due offers, then the one alert if nobody is taking it. Returns texts sent. */
export async function advanceRun(run: RunRow, now: Date = now0()): Promise<number> {
  const session = await getTeamSession(run.session_id);
  if (!session || (await isHidden(run.session_id)) || isPast(session, now)) {
    await closeOut(run, session, "stopped", "Event over or removed", now, { text: false });
    return 0;
  }
  if (await finishIfFilled(run, session, now)) return 0;
  const tz = marketTz(run.market);
  let steps = await stepsOf(run.id);
  const claims = await claimsOf(run.id);
  const open = openSpots(run, claims.length);
  let sent = 0;
  // Skipped only for being on another event that day: back in line once they come off it.
  const parked = steps.filter((s) => s.status === "skipped" && s.skip_reason === SAME_DAY_REASON);
  if (parked.length) {
    const still = await sameDayOn(eventDayOf(session), session.id, parked.map((s) => s.staff_id));
    const back = parked.filter((s) => !still.has(s.staff_id));
    for (const s of back) await updateStep(s.id, { status: "planned", skip_reason: null, skipped_by_name: null });
    if (back.length) steps = await stepsOf(run.id);
  }
  if (run.status === "running" && open > 0) {
    const due = steps.filter((s) => sendNow(s, open, now));
    if (due.length) {
      const people = await staffByIds(due.map((s) => s.staff_id));
      const busy = await busyFor(session, due.map((s) => s.staff_id), now);
      const fit = eventFit(session);
      const sum = shiftSummary(session, { id: run.id, kind: "open", market: run.market }, open);
      for (const s of due) {
        const p = people.get(s.staff_id);
        // Checked again at send time: someone may have marked the day off or taken another event since the plan.
        const reason = !p
          ? "No longer on the team"
          : skipReason({ id: p.id, name: p.name, role: p.role, active: p.active, in_offers: p.in_offers, markets: staffMarketsOf(p), off_weekdays: p.off_weekdays, weddings: true, solo: null }, fit, busy);
        if (reason) {
          await updateStep(s.id, { status: "skipped", skip_reason: reason, skipped_by_name: "Automatic" });
          continue;
        }
        await updateStep(s.id, { status: "sent", sent_at: now.toISOString() });
        if (await sendStaffText(p!.phone, p!.name, offerText({ shortDate: sum.shortDate || "date to be confirmed", city: sum.city, arrive: sum.arrival || "time to be confirmed", service: serviceWords(sum), tipJar: sum.tipJar, link: offerLink(s.id) }))) sent++;
      }
      steps = await stepsOf(run.id);
    }
  }
  sent += await remindRequests(run, session, steps, now);
  const reason = nobodyReason({
    open,
    planned: steps.filter((s) => s.status === "planned").length,
    daysOut: daysUntil(eventDayOf(session), tz, now),
    alerted: !!run.alerted_at,
  });
  if (reason && !inQuietHours(now, tz)) {
    await updateRun(run.id, { alerted_at: now.toISOString(), alert_reason: reason });
    const needed = bartendersNeeded(session) ?? run.spots;
    sent += await textAdmins(
      nobodyText({ title: adminEventTitle(eventData(session)), date: dateOf(session), market: marketLabel(run.market), open: Math.min(open, needed), needed, reason, link: adminLink(session.id) })
    );
  }
  return sent;
}

/** Requests unanswered after 2 daytime hours: one more text to admins and managers with alerts on, in daytime only. */
async function remindRequests(run: RunRow, session: SessionRow, steps: StepRow[], now: Date): Promise<number> {
  const tz = marketTz(run.market);
  if (!inDaytime(now, tz)) return 0;
  let sent = 0;
  for (const s of steps.filter((x) => x.status === "held" && x.responded_at)) {
    if (daytimeBetween(new Date(s.responded_at!), now, tz) < REQUEST_REMIND_MIN) continue;
    if (!(await claimNotice(`offer_request_reminder:${s.id}`, "offer_request"))) continue;
    const p = (await staffByIds([s.staff_id])).get(s.staff_id);
    sent += await textAdmins(requestReminderText({ name: p?.name ?? "A bartender", title: adminEventTitle(eventData(session)), date: dateOf(session), link: adminLink(session.id) }));
  }
  return sent;
}

function serviceWords(s: Pick<ShiftSummary, "serviceStart" | "serviceEnd">): string {
  return s.serviceStart && s.serviceEnd ? `${s.serviceStart} to ${s.serviceEnd}` : s.serviceStart || "time to be confirmed";
}

/** Every live run. Each runs on its own so one failing never stops the others. Returns texts sent. */
export async function advanceOffers(now: Date = now0()): Promise<number> {
  const live = await rows<RunRow>(supabase.from("offer_runs").select("*").in("status", LIVE));
  let sent = 0;
  for (const run of live.rows) {
    try {
      sent += await advanceRun(run, now);
    } catch (err) {
      console.error("[offers] run failed:", run.id, err instanceof Error ? err.message : String(err));
    }
  }
  return sent;
}

// ----- Staff side. Never a group, a place, the order, or who else was offered. -----

export type OfferPage =
  | { state: "open"; stepId: string; shift: ShiftSummary }
  | { state: "held"; stepId: string; date: string }
  | { state: "got"; sessionId: string }
  | { state: "passed"; date: string }
  | { state: "withdrawn"; date: string }
  | { state: "gone" };

/** The offer page for the person it was sent to. Anyone else, or an offer not sent yet, sees nothing. */
export async function offerForStaff(stepId: string, staff: StaffMember, now: Date = now0()): Promise<OfferPage> {
  const step = (await rows<Pick<StepRow, "id" | "run_id" | "staff_id" | "status" | "skip_reason">>(supabase.from("offer_steps").select("id, run_id, staff_id, status, skip_reason").eq("id", stepId))).rows[0];
  if (!step || step.staff_id !== staff.id || step.status === "planned") return { state: "gone" };
  const run = await runById(step.run_id);
  const session = run ? await getTeamSession(run.session_id) : null;
  if (!run || !session) return { state: "gone" };
  if (step.status === "accepted") return { state: "got", sessionId: session.id };
  if (step.status === "held") return { state: "held", stepId: step.id, date: dateOf(session) };
  if (step.status === "declined") return { state: "passed", date: dateOf(session) };
  if (step.status === "released" && step.skip_reason === WITHDREW) return { state: "withdrawn", date: dateOf(session) };
  if (step.status !== "sent" || !LIVE.includes(run.status) || isPast(session, now) || (await isHidden(session.id))) return { state: "gone" };
  const open = openSpots(run, (await claimsOf(run.id)).length);
  if (open <= 0) return { state: "gone" };
  return { state: "open", stepId: step.id, shift: shiftSummary(session, { id: run.id, kind: "open", market: run.market }, open) };
}

/**
 * Request the shift, pass, or withdraw a request. A request holds one spot and
 * waits for an admin or manager to approve or pass; nobody is placed from an
 * offer without approval. Admins and managers are texted with a link to
 * approve. A pass is recorded for admins and changes nothing else. Withdrawing
 * a request works like a pass from an admin: the spot opens and offers carry on.
 */
export async function respondToOffer(stepId: string, staff: StaffMember, response: unknown, now: Date = now0()): Promise<Result<{ state: "got" | "held" | "passed" }>> {
  if (response !== "accept" && response !== "decline" && response !== "withdraw") return fail("Bad request", 400);
  const step = await stepById(stepId);
  if (!step || step.staff_id !== staff.id || step.status === "planned") return fail("We could not find that offer.", 404);
  if (response === "withdraw") return withdrawRequest(step, staff, now);
  if (step.status === "accepted") return fail("You already have this shift.");
  if (step.status === "held") return fail("You already requested this shift. We will confirm with you.");
  if (step.status === "declined") return fail("You already passed on this shift.");
  if (step.status !== "sent") return fail("This offer is closed.");
  const run = await runById(step.run_id);
  const session = run ? await getTeamSession(run.session_id) : null;
  if (!run || !session || !LIVE.includes(run.status) || isPast(session, now) || (await isHidden(session.id))) return fail("This offer is closed.");

  if (response === "decline") {
    await updateStep(step.id, { status: "declined", responded_at: now.toISOString() });
    return { ok: true, state: "passed" };
  }

  const busy = await busyFor(session, [staff.id], now);
  if (busy.onEvent.has(staff.id)) return fail("You are already on this event.");
  if (busy.sameDay.has(staff.id)) return fail(SAME_DAY_ERROR);
  if (busy.overlapping.has(staff.id)) return fail("You are on another event at that time, so you cannot take this one. Text us at 469 754 8512 if that is wrong.");

  const settings = await offerSettings();
  const steps = await stepsOf(run.id);
  const claims = await claimsOf(run.id);
  const groupOf = new Map(steps.map((s) => [s.staff_id, s.grp]));
  const notes = requestNotes({
    wedding: isWeddingEvent(eventData(session)),
    guests: guestsOf(session),
    holdOverGuests: settings.holdOverGuests,
    bartenders: countOnFile(session) ?? bartendersNeeded(session),
    spots: run.spots,
    claims: claims.map((c) => ({ developing: c.kind !== "hand" && groupOf.get(c.staff_id ?? "") === 2 })),
    teamApproved: run.team_approved,
    developing: step.grp === 2,
  });
  // Every request holds a spot as "held" until an admin or manager answers.
  const spot = await claimSpot(run, staff.id, "held");
  if (spot === null) {
    await updateStep(step.id, { status: "closed", responded_at: now.toISOString() });
    return fail("Sorry, this shift was just filled. Thanks for answering.");
  }
  const people = await staffByIds([staff.id]);
  const me = people.get(staff.id) ?? (staff as StaffFull);
  await updateStep(step.id, { status: "held", responded_at: now.toISOString(), skip_reason: notes.join(", ") || null });
  // The pay floor is the rate when they requested (stored once the migration has run; approving uses it).
  const rate = await rateForRequest(session.id, staff.id);
  if (rate !== null) {
    const { error } = await supabase.from("offer_steps").update({ requested_rate_cents: rate }).eq("id", step.id);
    if (error) console.error("[offers] storing the requested rate failed (run 20270108_offer_requests.sql):", error.message);
  }
  await textAdmins(requestText({ name: me.name || "A bartender", title: adminEventTitle(eventData(session)), date: dateOf(session), notes, link: adminLink(session.id) }));
  return { ok: true, state: "held" };
}

const WITHDREW = "Withdrew their request";

/** The person takes their request back: like a pass from an admin, the spot opens and offers carry on. */
async function withdrawRequest(step: StepRow, staff: StaffMember, now: Date): Promise<Result<{ state: "passed" }>> {
  if (step.status !== "held") return fail(step.status === "accepted" ? "You already have this shift. Use Give up shift on the event page." : "There is no request to withdraw.");
  const run = await runById(step.run_id);
  if (!run) return fail("This offer is closed.");
  await supabase.from("offer_claims").delete().eq("run_id", run.id).eq("staff_id", staff.id);
  await updateStep(step.id, { status: "released", skip_reason: WITHDREW, skipped_by_name: firstName(staff.name) || staff.name, responded_at: now.toISOString() });
  if (run.status === "running") await advanceRun(run, now);
  return { ok: true, state: "passed" };
}

// ----- Admin controls -----

async function adminRun(admin: StaffMember, runId: unknown): Promise<Result<{ run: RunRow }>> {
  if (!isAdminRole(admin.role)) return FORBIDDEN;
  if (typeof runId !== "string") return fail("Bad request", 400);
  const run = await runById(runId);
  if (!run) return fail("Those offers are gone. Reload the page.", 404);
  return { ok: true, run };
}

export async function pauseRun(admin: StaffMember, runId: unknown, now: Date = now0()): Promise<Result> {
  const r = await adminRun(admin, runId);
  if (!r.ok) return r;
  if (r.run.status !== "running") return fail("These offers are not running.");
  await updateRun(r.run.id, { status: "paused", paused_at: now.toISOString() });
  return { ok: true };
}

/** Resume: every offer not sent yet moves later by the time the pause took, on the run's clock. */
export async function resumeRun(admin: StaffMember, runId: unknown, now: Date = now0()): Promise<Result> {
  const r = await adminRun(admin, runId);
  if (!r.ok) return r;
  if (r.run.status !== "paused") return fail("These offers are not paused.");
  const tz = marketTz(r.run.market);
  const clock = await runClock(r.run, await getTeamSession(r.run.session_id));
  const paused = r.run.paused_at ? minutesOnClock(new Date(r.run.paused_at), now, tz, clock) : 0;
  if (paused > 0) {
    for (const s of (await stepsOf(r.run.id)).filter((x) => x.status === "planned")) {
      await updateStep(s.id, { due_at: shiftForPause(s.due_at, paused, tz, clock), due_wide_at: s.due_wide_at ? shiftForPause(s.due_wide_at, paused, tz, clock) : null });
    }
  }
  await updateRun(r.run.id, { status: "running", paused_at: null });
  await advanceRun({ ...r.run, status: "running", paused_at: null }, now);
  return { ok: true };
}

/** Stop: no more offers. Anyone offered who never answered is recorded as No response and told it is closed. */
export async function stopRun(admin: StaffMember, runId: unknown, now: Date = now0()): Promise<Result> {
  const r = await adminRun(admin, runId);
  if (!r.ok) return r;
  if (!LIVE.includes(r.run.status)) return fail("These offers already ended.");
  const held = (await stepsOf(r.run.id)).find((s) => s.status === "held");
  if (held) return fail("Someone requested this shift and is waiting. Approve or pass first.");
  await closeOut(r.run, await getTeamSession(r.run.session_id), "stopped", admin.name, now);
  return { ok: true };
}

/** Skip one person: their offer does not go out, or (if it already went out) it closes. */
export async function skipStep(admin: StaffMember, stepId: unknown): Promise<Result> {
  if (!isAdminRole(admin.role)) return FORBIDDEN;
  const step = typeof stepId === "string" ? await stepById(stepId) : null;
  if (!step) return fail("That person is not in these offers.", 404);
  const run = await runById(step.run_id);
  if (!run || !LIVE.includes(run.status)) return fail("These offers already ended.");
  if (step.status !== "planned" && step.status !== "sent") return fail("They already answered.");
  await updateStep(step.id, { status: "skipped", skip_reason: "Skipped by admin", skipped_by_name: admin.name });
  if (step.status === "sent") {
    const session = await getTeamSession(run.session_id);
    const p = (await staffByIds([step.staff_id])).get(step.staff_id);
    if (p && session) await sendStaffText(p.phone, p.name, offerClosedText({ date: dateOf(session) }));
  }
  return { ok: true };
}

async function heldStep(admin: StaffMember, stepId: unknown): Promise<Result<{ step: StepRow; run: RunRow; session: SessionRow; person: StaffFull }>> {
  if (!isAdminRole(admin.role)) return FORBIDDEN;
  const step = typeof stepId === "string" ? await stepById(stepId) : null;
  if (!step || step.status !== "held") return fail("Nobody is waiting on that. Reload the page.", 404);
  // Your own request is answered by someone else, like your own Scorecard record.
  if (step.staff_id === admin.id) return fail("Someone else approves or passes your own request.", 403);
  const run = await runById(step.run_id);
  const session = run ? await getTeamSession(run.session_id) : null;
  const person = (await staffByIds([step.staff_id])).get(step.staff_id);
  if (!run || !session || !person) return fail("Those offers are gone. Reload the page.", 404);
  return { ok: true, step, run, session, person };
}

/** Approve a request: they are on the event as accepted and get the usual "you got the shift" text. */
export async function confirmHeld(admin: StaffMember, stepId: unknown, now: Date = now0()): Promise<Result> {
  const h = await heldStep(admin, stepId);
  if (!h.ok) return h;
  const { error } = await supabase.from("offer_claims").update({ kind: "accept" }).eq("run_id", h.run.id).eq("staff_id", h.person.id);
  if (error) throw new Error(`offer claim update failed: ${error.message}`);
  await updateStep(h.step.id, { status: "accepted", skipped_by_name: firstName(admin.name) || admin.name });
  await assignAccepted(h.run, h.session, h.person, now, h.step.requested_rate_cents ?? null, admin.id);
  await finishIfFilled(h.run, h.session, now);
  await releaseSameDayHolds(h.session.id, h.person.id, now);
  return { ok: true };
}

/** Pass on a request: one neutral text, the spot opens again and offers carry on to the next person. */
export async function releaseHeld(admin: StaffMember, stepId: unknown, now: Date = now0()): Promise<Result> {
  const h = await heldStep(admin, stepId);
  if (!h.ok) return h;
  await supabase.from("offer_claims").delete().eq("run_id", h.run.id).eq("staff_id", h.person.id);
  await updateStep(h.step.id, { status: "released", skip_reason: null, skipped_by_name: firstName(admin.name) || admin.name });
  await sendStaffText(h.person.phone, h.person.name, REQUEST_PASSED_TEXT);
  if (h.run.status === "running") await advanceRun(h.run, now);
  return { ok: true };
}

/**
 * Assigning by hand always works and ends the offers for that spot. Called
 * after the assignment is saved. Never throws.
 */
export async function handAssigned(sessionId: string, staffId: string, now: Date = now0()): Promise<void> {
  try {
    const run = await liveRun(sessionId);
    if (!run) return;
    const step = (await stepsOf(run.id)).find((s) => s.staff_id === staffId);
    const claims = await claimsOf(run.id);
    const existing = claims.find((c) => c.staff_id === staffId);
    if (existing) await supabase.from("offer_claims").update({ kind: "hand" }).eq("run_id", run.id).eq("staff_id", staffId);
    else await claimSpot(run, staffId, "hand");
    if (step && step.status !== "accepted") await updateStep(step.id, { status: "closed", skip_reason: "Assigned by hand" });
    await finishIfFilled(run, await getTeamSession(sessionId), now);
  } catch (err) {
    console.error("[offers] hand assign bookkeeping failed:", err instanceof Error ? err.message : String(err));
  }
}

// ----- Someone was just put on an event: their holds elsewhere that day end -----

/**
 * Called after someone is put on an event (hand assigned in any role, a
 * request approved, a handoff moved to them). Any ranked offer they hold or
 * request waiting on a different event that same day is withdrawn and offers
 * there carry on to the next person; a waiting request on a posted open shift
 * is closed. Only someone who had a request waiting is texted, with the one
 * neutral "This shift has been filled" text. Never throws.
 */
export async function releaseSameDayHolds(sessionId: string, staffId: string, now: Date = now0()): Promise<void> {
  try {
    const session = await getTeamSession(sessionId);
    const day = session ? eventDayOf(session) : null;
    if (!day) return;
    const sameDayEvent = new Map<string, boolean>();
    const isSameDay = async (otherId: string) => {
      if (otherId === sessionId) return false;
      if (!sameDayEvent.has(otherId)) {
        const s = await getTeamSession(otherId);
        sameDayEvent.set(otherId, !!s && eventDayOf(s) === day);
      }
      return sameDayEvent.get(otherId)!;
    };
    let texted = false;
    const person = (await staffByIds([staffId])).get(staffId);

    // Ranked offers: an offer sent and not answered, or a request held for approval.
    const held = (await rows<StepRow>(supabase.from("offer_steps").select("*").eq("staff_id", staffId).in("status", ["sent", "held"]))).rows;
    for (const step of held) {
      const run = await runById(step.run_id);
      if (!run || !LIVE.includes(run.status) || !(await isSameDay(run.session_id))) continue;
      if (step.status === "held") {
        await supabase.from("offer_claims").delete().eq("run_id", run.id).eq("staff_id", staffId);
        if (person && !texted) texted = await sendStaffText(person.phone, person.name, REQUEST_PASSED_TEXT);
      }
      await updateStep(step.id, { status: "skipped", skip_reason: SAME_DAY_REASON, skipped_by_name: "Automatic", responded_at: step.responded_at ?? now.toISOString() });
      if (run.status === "running") await advanceRun(run, now);
    }

    // Posted open shifts (and cover posts): a request waiting for approval.
    const reqs = (await rows<{ post_id: string }>(supabase.from("shift_requests").select("post_id, status").eq("staff_id", staffId).eq("status", "requested"))).rows;
    for (const r of reqs) {
      const post = (await rows<{ id: string; session_id: string; status: string }>(supabase.from("shift_posts").select("id, session_id, status").eq("id", r.post_id))).rows[0];
      if (!post || post.status !== "posted" || !(await isSameDay(post.session_id))) continue;
      await supabase.from("shift_requests").update({ status: "not_chosen", updated_at: now.toISOString() }).eq("post_id", post.id).eq("staff_id", staffId).eq("status", "requested");
      if (person && !texted) texted = await sendStaffText(person.phone, person.name, REQUEST_PASSED_TEXT);
    }
  } catch (err) {
    console.error("[offers] releasing same day holds failed:", err instanceof Error ? err.message : String(err));
  }
}

// ----- The Team tab view (admins and managers) -----

export interface StepView {
  id: string;
  name: string;
  group: string; // "" for the viewer's own line
  rank: number | null; // null for the viewer's own line
  self: boolean;
  status: StepStatus;
  label: string;
  dueAt: string | null;
  sentAt: string | null;
  respondedAt: string | null;
  note: string;
  waitingRed: boolean; // a request waiting more than 4 daytime hours
  sameDay: boolean; // skipped for now: already on an event that day (greyed)
}

export interface RunView {
  run: RunRow;
  clock: Clock;
  clockLabel: string;
  open: number;
  steps: StepView[];
  next: { name: string; at: string } | null;
  held: StepView[];
}

/** The live run (or the latest one) for the Team tab. The viewer's own line never shows their group or place. */
export async function runView(viewer: StaffMember, sessionId: string, now: Date = now0()): Promise<RunView | null> {
  if (!isAdminRole(viewer.role)) return null;
  const run = (await liveRun(sessionId)) ?? (await runsFor(sessionId))[0] ?? null;
  if (!run) return null;
  const [steps, claims] = await Promise.all([stepsOf(run.id), claimsOf(run.id)]);
  const people = await staffByIds(steps.map((s) => s.staff_id));
  const open = openSpots(run, claims.length);
  const tz = marketTz(run.market);
  const views: StepView[] = steps
    .sort((a, b) => a.grp - b.grp || a.rank - b.rank)
    .map((s) => {
      const self = s.staff_id === viewer.id;
      const late = s.status === "closed" && !!s.responded_at;
      const sameDay = s.status === "skipped" && s.skip_reason === SAME_DAY_REASON;
      return {
        id: s.id,
        name: people.get(s.staff_id)?.name ?? "Former staff",
        group: self ? "" : GROUP_LABEL[s.grp],
        rank: self ? null : s.rank,
        self,
        status: s.status,
        label: late ? "Answered after it filled" : sameDay ? SAME_DAY_REASON : STEP_LABEL[s.status],
        dueAt: s.status === "planned" ? s.due_at : null,
        sentAt: s.sent_at,
        respondedAt: s.responded_at,
        note: sameDay ? "" : (s.skip_reason ?? ""),
        waitingRed: s.status === "held" && !!s.responded_at && daytimeBetween(new Date(s.responded_at), now, tz) > REQUEST_RED_MIN,
        sameDay,
      };
    });
  const n = LIVE.includes(run.status) && run.status === "running" ? nextUp(steps, open, now) : null;
  const clock = await runClock(run, await getTeamSession(sessionId));
  return {
    run,
    clock,
    clockLabel: CLOCK_LABEL[clock],
    open,
    steps: views,
    next: n ? { name: people.get(n.step.staff_id)?.name ?? "", at: n.at.toISOString() } : null,
    held: views.filter((v) => v.status === "held"),
  };
}

// ----- Requests waiting, for the top of the admin events list -----

export interface RequestWaiting {
  stepId: string;
  sessionId: string;
  name: string;
  self: boolean; // the viewer's own request: no tier or rank, and someone else answers it
  group: string; // tier, admins and managers only
  rank: number | null;
  event: string;
  date: string;
  requestedAt: string;
  notes: string;
  red: boolean;
}

/** Every request waiting for approval, oldest first. Admins and managers only. */
export async function requestsWaiting(viewer: StaffMember, now: Date = now0()): Promise<RequestWaiting[]> {
  if (!isAdminRole(viewer.role)) return [];
  const held = (await rows<StepRow>(supabase.from("offer_steps").select("*").eq("status", "held"))).rows;
  if (held.length === 0) return [];
  const runs = new Map<string, RunRow>();
  for (const id of new Set(held.map((h) => h.run_id))) {
    const run = await runById(id);
    if (run && LIVE.includes(run.status)) runs.set(id, run);
  }
  const people = await staffByIds(held.map((h) => h.staff_id));
  const sessions = new Map<string, SessionRow | null>();
  const out: RequestWaiting[] = [];
  for (const h of held.sort((a, b) => (a.responded_at ?? "").localeCompare(b.responded_at ?? ""))) {
    const run = runs.get(h.run_id);
    if (!run) continue;
    if (!sessions.has(run.session_id)) sessions.set(run.session_id, await getTeamSession(run.session_id));
    const session = sessions.get(run.session_id);
    if (!session || (await isHidden(session.id))) continue;
    const self = h.staff_id === viewer.id;
    const tz = marketTz(run.market);
    out.push({
      stepId: h.id,
      sessionId: session.id,
      name: people.get(h.staff_id)?.name ?? "Former staff",
      self,
      group: self ? "" : GROUP_LABEL[h.grp],
      rank: self ? null : h.rank,
      event: adminEventTitle(eventData(session)),
      date: dateOf(session),
      requestedAt: whenIn(h.responded_at, run.market),
      notes: h.skip_reason ?? "",
      red: !!h.responded_at && daytimeBetween(new Date(h.responded_at), now, tz) > REQUEST_RED_MIN,
    });
  }
  return out;
}

/** "Sat, Dec 12, 3:30 PM" in the market, for the Team tab. */
export function whenIn(iso: string | null, market: Market): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: marketTz(market), weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}
