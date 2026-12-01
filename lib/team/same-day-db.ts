// Who is already working another event on a given day. Server only.
//
// "Already on" means any of these on another event that day (the event's
// local day), in any role: assigned and accepted, assigned and not yet
// answered, or a shift request waiting for approval (a ranked offer request
// held for an admin, or a request on a posted open shift). Hidden events and
// declined assignments never count. Ranked offers skip these people, open
// shifts do not show to them, and an admin hand assigning one is asked to
// confirm first. The reason is shown to admins and managers only; staff only
// ever see SAME_DAY_ERROR when they try to request.
//
// Never reads the offer order. Missing tables (before a migration) read as
// nobody busy, so this never breaks posting, assigning or the cron.

import { supabase } from "@/lib/supabase";
import type { SessionRow } from "@/lib/event-updates";
import { teamSessionsByIds } from "@/lib/team/team-sessions";
import { hiddenEventIds } from "@/lib/team/hidden";
import { adminEventTitle } from "@/lib/team/event-list";
import { eventData } from "@/lib/team/markets";
import { eventSchedule } from "@/lib/team/time";

/** Shown to admins and managers (Team tab, offer steps). */
export { SAME_DAY_REASON } from "@/lib/team/offers";
/** What a staff member sees when they try to request a shift that day. */
export const SAME_DAY_ERROR = "You are already on an event that day.";

export interface SameDayEvent {
  sessionId: string;
  title: string; // the admin title, for the hand assign confirm
}

async function rows<T>(q: PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  try {
    const { data, error } = await q;
    return error ? [] : ((data as T[]) ?? []);
  } catch {
    return [];
  }
}

/**
 * For each staff member busy on `day` at an event other than `excludeSessionId`,
 * that other event. Only the given staff when `staffIds` is passed.
 */
export async function sameDayOn(day: string | null, excludeSessionId: string, staffIds?: string[]): Promise<Map<string, SameDayEvent>> {
  const out = new Map<string, SameDayEvent>();
  if (!day || (staffIds && staffIds.length === 0)) return out;
  const ids = staffIds ? [...new Set(staffIds)] : null;
  const by = (table: string, cols: string) => {
    const q = supabase.from(table).select(cols);
    return ids ? q.in("staff_id", ids) : q;
  };
  const [assigned, held, requested] = await Promise.all([
    rows<{ staff_id: string; session_id: string }>(by("event_assignments", "staff_id, session_id, status").neq("status", "declined")),
    rows<{ staff_id: string; run_id: string }>(by("offer_steps", "staff_id, run_id, status").eq("status", "held")),
    rows<{ staff_id: string; post_id: string }>(by("shift_requests", "staff_id, post_id, status").eq("status", "requested")),
  ]);

  const runIds = [...new Set(held.map((h) => h.run_id))];
  const postIds = [...new Set(requested.map((r) => r.post_id))];
  const [runs, posts] = await Promise.all([
    runIds.length ? rows<{ id: string; session_id: string }>(supabase.from("offer_runs").select("id, session_id, status").in("id", runIds).in("status", ["running", "paused"])) : [],
    postIds.length ? rows<{ id: string; session_id: string }>(supabase.from("shift_posts").select("id, session_id, status").in("id", postIds).eq("status", "posted")) : [],
  ]);
  const runSession = new Map(runs.map((r) => [r.id, r.session_id]));
  const postSession = new Map(posts.map((p) => [p.id, p.session_id]));

  const pairs: { staffId: string; sessionId: string }[] = [
    ...assigned.map((a) => ({ staffId: a.staff_id, sessionId: a.session_id })),
    ...held.flatMap((h) => (runSession.has(h.run_id) ? [{ staffId: h.staff_id, sessionId: runSession.get(h.run_id)! }] : [])),
    ...requested.flatMap((r) => (postSession.has(r.post_id) ? [{ staffId: r.staff_id, sessionId: postSession.get(r.post_id)! }] : [])),
  ].filter((p) => p.sessionId !== excludeSessionId);
  if (pairs.length === 0) return out;

  const [sessions, hidden] = await Promise.all([teamSessionsByIds([...new Set(pairs.map((p) => p.sessionId))]).catch(() => [] as SessionRow[]), hiddenEventIds()]);
  const sameDay = new Map<string, SessionRow>();
  for (const s of sessions) if (!hidden.has(s.id) && eventSchedule(eventData(s)).day === day) sameDay.set(s.id, s);
  for (const p of pairs) {
    const s = sameDay.get(p.sessionId);
    if (s && !out.has(p.staffId)) out.set(p.staffId, { sessionId: s.id, title: adminEventTitle(eventData(s)) });
  }
  return out;
}
