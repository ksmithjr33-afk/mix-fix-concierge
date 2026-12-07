// Parking client requests, and acting on them, for the Client tab's requests
// list (lib/client-requests.ts). Server only.
//
// Parked: extra drinks and management requests from update mode (the chat
// route), management requests at first planning (recordSubmission), and the
// one time conversion of the ones already waiting (scripts/convert-parked-requests.mts).
// Each new one texts the admins with alerts on, held for quiet hours
// (announceRequest). GHL keeps getting exactly what it got before.
//
// Acted on:
//   extra drinks   Approve adds them through the admin edit path with the
//                  price choice ($50 each at the standard price); more than 3
//                  past the package count needs a note.
//   management     Mark handled, with a note of what was agreed (a price
//                  change goes through Edit price on the Business tab).
//   change         Approve with the price choice (lib/client-list-actions.ts).
//   any            Decline with a short reason, shown on the client's page.

import { supabase } from "@/lib/supabase";
import { getHold, decideHold, type Actor, type HoldRow } from "@/lib/client-list-db";
import { announceRequest } from "@/lib/change-requests";
import { clientWords, managerRequestKind, DECLINE_REASON_NEEDED, HANDLED_NOTE_NEEDED, type RequestKind, type RequestSource, WAITING_KINDS } from "@/lib/client-requests";
import { firstName, type StaffMember } from "@/lib/team/event-view";
import { isAdminRole } from "@/lib/team/roles";
import { isMocktail } from "@/lib/mocktail-menu";
import { craftDrinks, classicDrinks } from "@/lib/menu-catalog";
import { MOCKTAIL_KEY, type DrinkInput } from "@/lib/team/admin-drinks";
import type { EventUpdateRow } from "@/lib/event-updates";

/** The booked total for the price choice on Approve (admin view only). */
export function bookedTotalOf(s: { booked_price?: { total?: unknown } | null }): number | null {
  return typeof s.booked_price?.total === "number" ? s.booked_price.total : null;
}

export type ActResult = { ok: true; message: string } | { ok: false; error: string; status: number };

/** The client's own words from the saved chat: update mode messages, else the planning chat. */
export async function wordsFromLog(sessionId: string, mode: "update" | "intake"): Promise<string> {
  const { data } = await supabase.from("conversation_logs").select("messages, update_messages").eq("session_id", sessionId).maybeSingle();
  const row = (data ?? {}) as { messages?: unknown[]; update_messages?: unknown[] };
  return clientWords(((mode === "update" ? row.update_messages : row.messages) ?? []) as never);
}

/**
 * Park one request and tell the admins. Never throws, so it never blocks the
 * client's chat. A repeat (the same update, or a second intake flag on one
 * event) is skipped by the unique indexes.
 */
export async function parkRequest(o: {
  sessionId: string;
  kind: Exclude<RequestKind, "change" | "custom_recipe">;
  asked: string;
  clientWords?: string;
  source: RequestSource;
  updateId?: string | null;
  partial?: Record<string, unknown> | null;
  baseVersion?: number | null;
  createdAt?: string;
  announce?: boolean; // false for the conversion: those requests are not new
}): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from("client_list_holds")
      .insert({
        session_id: o.sessionId,
        kind: o.kind,
        status: "pending",
        asked: o.asked.slice(0, 2000),
        client_words: (o.clientWords ?? "").slice(0, 600) || null,
        source: o.source,
        update_id: o.updateId ?? null,
        partial: o.partial ?? null,
        summary: o.asked.slice(0, 500),
        base_version: o.baseVersion ?? null,
        ...(o.createdAt ? { created_at: o.createdAt } : {}),
      })
      .select("id");
    if (error) {
      if (!/duplicate|unique/i.test(error.message)) console.error(`[client-request] session ${o.sessionId} could not park:`, error.message);
      return null;
    }
    const id = (data as { id: string }[] | null)?.[0]?.id ?? null;
    if (id && o.announce !== false) await announceRequest(id);
    return id;
  } catch (err) {
    console.error(`[client-request] session ${o.sessionId} park failed:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * After a concierge update in update mode: the rows it saved say what was
 * parked. An unapplied manager_request row is extra drinks (or another
 * manager request); change_approval_needed is a management request.
 * `wanted` is the drink list the client asked for, kept so Approve can add them.
 */
export async function parkFromUpdate(sessionId: string, rows: EventUpdateRow[], o: { changeApprovalNeeded: boolean; teamNote?: string; wanted?: unknown; clientWords?: string }): Promise<void> {
  for (const r of rows) {
    if (!r.applied) {
      const texts = (r.changes ?? []).filter((c) => c.field === "manager_request").map((c) => String(c.new ?? "").trim()).filter(Boolean);
      if (texts.length === 0) continue;
      const kind = texts.some((t) => managerRequestKind(t) === "extra_drinks") ? "extra_drinks" : "management";
      await parkRequest({
        sessionId,
        kind,
        asked: texts.join("\n"),
        clientWords: o.clientWords,
        source: "update",
        updateId: r.id,
        partial: kind === "extra_drinks" && Array.isArray(o.wanted) ? { signature_drinks: o.wanted } : null,
        baseVersion: r.version,
      });
    }
  }
  if (o.changeApprovalNeeded) {
    const row = rows.find((r) => r.applied) ?? rows[0];
    const asked = (o.teamNote ?? "").trim() || (row?.summary ?? "").trim() || "The client asked for something our team has to decide.";
    await parkRequest({ sessionId, kind: "management", asked, clientWords: o.clientWords, source: "update", updateId: row?.id ?? null, baseVersion: row?.version ?? null });
  }
}

/** At first planning: a management request flagged during intake (change_approval_needed Yes). */
export async function parkFromIntake(sessionId: string, ed: Record<string, unknown>): Promise<void> {
  if (!/^(yes|true)$/i.test(String(ed.change_approval_needed ?? ""))) return;
  const asked = [ed.special_requests, ed.team_notes].map((v) => String(v ?? "").trim()).filter(Boolean).join("\n") || "The client asked for something our team has to decide.";
  await parkRequest({ sessionId, kind: "management", asked, clientWords: await wordsFromLog(sessionId, "intake").catch(() => ""), source: "intake", baseVersion: 1 });
}

// ----- Counts -----

/** Pending requests per event, every kind, for the admin events page. */
export async function waitingByEvent(sessionIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (sessionIds.length === 0) return out;
  const { data, error } = await supabase.from("client_list_holds").select("session_id").eq("status", "pending").in("kind", WAITING_KINDS).in("session_id", sessionIds);
  if (error || !data) return out;
  for (const r of data as { session_id: string }[]) out.set(r.session_id, (out.get(r.session_id) ?? 0) + 1);
  return out;
}

// ----- Acting on one -----

const actor = (s: StaffMember): Actor => ({ id: s.id, name: firstName(s.name) || "Admin" });

async function pendingOf(holdId: unknown, sessionId: unknown, kinds: RequestKind[]): Promise<HoldRow | null> {
  if (typeof holdId !== "string" || typeof sessionId !== "string") return null;
  const h = await getHold(holdId);
  return h && h.session_id === sessionId && h.status === "pending" && (kinds as string[]).includes(h.kind) ? h : null;
}

/** Decline any request: a short reason is required, and the client sees it on their event page. */
export async function declineRequest(admin: StaffMember, sessionId: unknown, holdId: unknown, reason: unknown): Promise<ActResult> {
  if (!isAdminRole(admin.role)) return { ok: false, error: "Admins only.", status: 403 };
  const why = typeof reason === "string" ? reason.trim().slice(0, 300) : "";
  if (!why) return { ok: false, error: DECLINE_REASON_NEEDED, status: 400 };
  const hold = await pendingOf(holdId, sessionId, ["extra_drinks", "management"]);
  if (!hold) return { ok: false, error: "We could not find that request, or it was already decided.", status: 404 };
  if (!(await decideHold(hold.id, "declined", actor(admin), { decline_reason: why }))) return { ok: false, error: "That request was already decided.", status: 409 };
  return { ok: true, message: "Declined. The client sees the reason on their event page." };
}

/** Mark a management request handled, with what was agreed. */
export async function markHandled(admin: StaffMember, sessionId: unknown, holdId: unknown, note: unknown): Promise<ActResult> {
  if (!isAdminRole(admin.role)) return { ok: false, error: "Admins only.", status: 403 };
  const what = typeof note === "string" ? note.trim().slice(0, 1000) : "";
  if (!what) return { ok: false, error: HANDLED_NOTE_NEEDED, status: 400 };
  const hold = await pendingOf(holdId, sessionId, ["management"]);
  if (!hold) return { ok: false, error: "We could not find that request, or it was already decided.", status: 404 };
  if (!(await decideHold(hold.id, "handled", actor(admin), { handled_note: what }))) return { ok: false, error: "That request was already decided.", status: 409 };
  return { ok: true, message: "Marked handled." };
}

/**
 * The drinks editor's list for approving extra drinks: every saved drink kept,
 * then each drink the client asked for that is not on the event yet. A menu
 * drink matches by name; a mocktail becomes the "options coming" spot (no
 * mocktail recipe is ever written); anything else is a custom drink with the
 * recipe the client gave.
 */
export function extraDrinksInput(saved: unknown, wanted: unknown, asked: string): DrinkInput[] {
  const have = Array.isArray(saved) ? saved : [];
  const keep: DrinkInput[] = have.map((_, i) => ({ keep: i }));
  const named = (d: unknown) => String((d as { name?: unknown })?.name ?? "").trim().toLowerCase();
  const onEvent = new Set(have.map(named));
  const menu = new Map([...craftDrinks(), ...classicDrinks()].map((d) => [d.name.toLowerCase(), d.key]));
  const list = Array.isArray(wanted) ? wanted : [];
  const extras = list.filter((d) => named(d) && !onEvent.has(named(d)));
  const out: DrinkInput[] = extras.map((d) => {
    if (isMocktail(d)) return { key: MOCKTAIL_KEY };
    const key = menu.get(named(d));
    if (key) return { key };
    const x = d as { name?: unknown; ingredients?: unknown };
    return { name: String(x.name ?? ""), ingredients: Array.isArray(x.ingredients) ? x.ingredients.map(String) : String(x.ingredients ?? "") };
  });
  // Nothing structured kept (an older request): one mocktail spot when the request names a mocktail.
  if (out.length === 0 && /mocktail/i.test(asked)) out.push({ key: MOCKTAIL_KEY });
  return [...keep, ...out];
}

/** The confirm step for approving extra drinks: the engine's price for adding them, saving nothing. */
export async function previewExtraDrinks(sessionId: unknown, holdId: unknown, note: unknown) {
  const hold = await pendingOf(holdId, sessionId, ["extra_drinks"]);
  if (!hold) return { ok: false as const, error: "We could not find that request, or it was already decided.", status: 404 };
  const { getSession } = await import("@/lib/event-updates");
  const { previewAdminEdit } = await import("@/lib/team/admin-edit-db");
  const session = await getSession(hold.session_id);
  const drinks = extraDrinksInput(session?.event_data?.signature_drinks, hold.partial?.signature_drinks, hold.asked ?? hold.summary ?? "");
  return previewAdminEdit(hold.session_id, { signature_drinks: { drinks, note: typeof note === "string" ? note : "" } });
}

/** Approve extra drinks: added through the admin edit path with the price choice, held for the team, nothing to the client. */
export async function approveExtraDrinks(admin: StaffMember, sessionId: unknown, holdId: unknown, o: { price: unknown; note: unknown; version: unknown; origin: string }): Promise<ActResult> {
  if (!isAdminRole(admin.role)) return { ok: false, error: "Admins only.", status: 403 };
  const hold = await pendingOf(holdId, sessionId, ["extra_drinks"]);
  if (!hold) return { ok: false, error: "We could not find that request, or it was already decided.", status: 404 };
  const { getSession } = await import("@/lib/event-updates");
  const { saveAdminEdit } = await import("@/lib/team/admin-edit-db");
  const session = await getSession(hold.session_id);
  if (!session?.event_data) return { ok: false, error: "We could not find that event.", status: 404 };
  const drinks = extraDrinksInput(session.event_data.signature_drinks, hold.partial?.signature_drinks, hold.asked ?? hold.summary ?? "");
  const saved = await saveAdminEdit({
    sessionId: hold.session_id,
    admin,
    changes: { signature_drinks: { drinks, note: typeof o.note === "string" ? o.note : "" } },
    price: o.price,
    expectedVersion: o.version,
    origin: o.origin,
  });
  if (!saved.ok) return saved;
  await decideHold(hold.id, "approved", actor(admin), { price_choice: (o.price as Record<string, unknown>) ?? null });
  return { ok: true, message: `Approved. The drinks are added${saved.held ? ", and the team has not been told yet" : ""}.` };
}
