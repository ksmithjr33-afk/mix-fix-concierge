// Team mode in the concierge. When the browser has a valid signed in team
// session (the staff cookie, checked on every turn) and that person is an
// active admin or manager, a change in update mode is saved as an admin edit:
//   - no parking, no six day cutoff, extra drinks accepted
//   - the price choice is asked in chat when the price changes
//   - held as "changes not sent to the team" (HeldChangesBar)
//   - nothing goes to the client, and GHL hears it as an admin update
// Bartenders, barbacks, servers and event helpers never get it, and neither
// does anyone in Bartender view. The plain link never gets it: nothing typed,
// and nothing in the address or the request body, can turn it on. The body can
// only turn it off ("Switch to client view"). Server only.
//
// Dive Bar drinks follow the admin rule here (lib/team/admin-drinks.ts), not
// the client's set menu rule: any drink change is allowed with a short note,
// and the event is marked dive_drinks_by_hand so the set menu never comes back.

import { getCurrentStaff } from "@/lib/team/auth";
import { isAdminRole } from "@/lib/team/roles";
import { firstName, type StaffMember } from "@/lib/team/event-view";
import { applyEventUpdate, getSession, quoteEventUpdate, VersionConflictError, type SessionRow } from "@/lib/event-updates";
import { adminPrice, cleanPriceChoice } from "@/lib/team/admin-edit";
import { deliverEventUpdates } from "@/lib/update-delivery";
import { holdForTeam } from "@/lib/team/held-changes-db";
import { ACCEPT_EXTRA_DRINKS, withTeamNotes } from "@/lib/team-notes";
import { packageDrinkCount } from "@/lib/event-diff";
import { EXTRA_DRINK_LIMIT } from "@/lib/team/admin-drinks";
import { bartenderOnlyWedding } from "@/lib/team/admin-edit-db";
import { unpriced } from "@/lib/price-pending";
import { DIVE_BY_HAND_FIELD, isDiveBarPackage } from "@/lib/dive-menu";

/** The signed in admin or manager for this turn, or null. `clientView` (from the page) can only turn it off. */
export async function teamChatStaff(o: { clientView?: unknown; partner?: unknown }): Promise<StaffMember | null> {
  if (o.clientView === true || o.partner) return null;
  const staff = await getCurrentStaff().catch(() => null);
  return staff && staff.active !== false && isAdminRole(staff.role) ? (staff as StaffMember) : null;
}

/** "Team mode: Sam" for the banner. */
export const teamBanner = (staff: Pick<StaffMember, "name">): string => `Team mode: ${firstName(staff.name) || "Team"}`;

/** The extra prompt section in team mode. */
export function teamPromptSection(staff: Pick<StaffMember, "name">): string {
  const name = firstName(staff.name) || "a team member";
  return [
    `TEAM MODE. You are talking with ${name} from our team (an admin or manager), not the client. Speak to them as a colleague.`,
    "Every change they ask for is saved as an admin edit. Nothing is passed along to management and nothing waits for approval: never use manager_request or change_approval_needed, and never say a manager will reach out.",
    "Drinks beyond the package count are allowed. Send the full signature_drinks array. More than 3 past the package count needs a short reason in team_note.",
    DIVE_TEAM_RULE,
    "When a change affects the price, the tool tells you the standard price. Ask which they want: charge the standard price, keep the total as it is, or type a new total. Then call update_event_data again with team_price_choice.",
    "Nothing you save is sent to the client, and the team is not texted: the change shows on the event as changes not sent to the team.",
  ].join("\n");
}

/** Dive Bar in team mode: the admin rule, not the client's set menu. Overrides the DIVE BAR rules above. */
export const DIVE_TEAM_RULE =
  "DIVE BAR IN TEAM MODE: the Dive Bar set menu and menu card rules above are for clients only. In team mode, Dive Bar drinks can be removed, swapped, or added: any classic, any craft menu drink, or a custom drink with its full recipe and oz amounts (no mocktail recipes). Every Dive Bar drink change needs a short note: before saving, ask why and what was agreed, then send it in team_note with the complete signature_drinks array. When drinks go past what the event has, the tool asks for the price choice like any other priced change.";

export const DIVE_NOTE_NEEDED = "Dive Bar has a set menu. Ask for a short note saying why and what was agreed, then send it in team_note with the drinks.";

/** Team mode's version of a concierge update: Dive Bar drinks marked as set by hand, or refused when the note is missing. */
export function teamDrinksPartial(ed: Record<string, unknown>, partial: Record<string, unknown>, teamNote: string): { ok: true; partial: Record<string, unknown> } | { ok: false; reason: string } {
  const pkg = "package" in partial ? partial.package : ed.package;
  if (!Array.isArray(partial.signature_drinks) || !isDiveBarPackage(ed.package) || !isDiveBarPackage(pkg)) return { ok: true, partial };
  if (!teamNote.trim()) return { ok: false, reason: DIVE_NOTE_NEEDED };
  return { ok: true, partial: { ...partial, [DIVE_BY_HAND_FIELD]: true } };
}

/** The tool property added in team mode. */
export const TEAM_PRICE_PROPERTY = {
  team_price_choice: {
    type: "object",
    description: "TEAM MODE only: how to price this change, after asking. mode is engine (charge the standard price), keep (keep the total), or manual (with total, the new total in dollars).",
    properties: { mode: { type: "string", enum: ["engine", "keep", "manual"] }, total: { type: "number" } },
  },
} as const;

export type TeamApply =
  | { kind: "saved"; changed: number; held: boolean; priceText: string }
  | { kind: "ask_price"; standard: number; newTotal: number | null; keepTotal: number | null }
  | { kind: "refused"; reason: string }
  | { kind: "nothing" };

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

/** How many drinks past the package count a drink list is. */
export function extrasPast(pkg: unknown, drinks: unknown, saved: unknown): number {
  const n = Array.isArray(drinks) ? drinks.length : 0;
  const allowed = Math.max(packageDrinkCount(pkg), Array.isArray(saved) ? saved.length : 0);
  return Math.max(0, n - allowed);
}

/** Save one concierge update as an admin edit. */
export async function teamApplyUpdate(o: {
  session: SessionRow;
  partial: Record<string, unknown>;
  staff: StaffMember;
  priceChoice: unknown;
  teamNote: string;
  origin: string;
}): Promise<TeamApply> {
  const session = o.session;
  const ed = (session.event_data ?? {}) as Record<string, unknown>;
  const partial: Record<string, unknown> = { ...o.partial };
  delete partial.team_note;
  delete partial.team_price_choice;
  const noWedding = bartenderOnlyWedding(partial, session as never);
  if (noWedding) return { kind: "refused", reason: noWedding };
  // Dive Bar drinks: the admin rule, with a note.
  const dive = teamDrinksPartial(ed, partial, o.teamNote);
  if (!dive.ok) return { kind: "refused", reason: dive.reason };
  Object.assign(partial, dive.partial);
  // Extra drinks: accepted, priced at $50 each by the engine. Past 3 extra needs the reason in team_note.
  if (Array.isArray(partial.signature_drinks)) {
    const extra = extrasPast(partial.package ?? ed.package, partial.signature_drinks, ed.signature_drinks);
    if (extra > EXTRA_DRINK_LIMIT && !o.teamNote.trim()) return { kind: "refused", reason: `That is ${extra} drinks past the package count. Ask for a short reason and send it in team_note.` };
    if (extra > 0) partial[ACCEPT_EXTRA_DRINKS] = true;
  }
  if (o.teamNote.trim()) partial.team_notes = withTeamNotes(ed, [partial[DIVE_BY_HAND_FIELD] ? `Drinks: ${o.teamNote.trim()}` : o.teamNote.trim()]).team_notes;

  const quote = await quoteEventUpdate(session.id, partial as never, undefined, { ignoreCutoff: true, adminFields: true }).catch(() => null);
  const amount = quote?.price && !unpriced(quote.price) ? Number(quote.price.amount ?? 0) : 0;
  const choice = o.priceChoice === undefined || o.priceChoice === null ? null : cleanPriceChoice(o.priceChoice);
  if (choice && !choice.ok) return { kind: "refused", reason: choice.error };
  const booked = typeof session.booked_price?.total === "number" ? session.booked_price.total : null;
  if (amount !== 0 && !choice) {
    return { kind: "ask_price", standard: amount, newTotal: typeof quote?.price?.new_total === "number" ? quote.price.new_total : booked !== null ? booked + amount : null, keepTotal: booked };
  }
  const editor = { name: firstName(o.staff.name) || "Admin", staffId: o.staff.id };
  const mode = choice?.ok ? choice.mode : "engine";
  let result;
  try {
    result = await applyEventUpdate(session.id, partial as never, {
      source: "manager",
      ignoreCutoff: true,
      adminFields: true,
      editor,
      priceOverride: mode === "pending" ? undefined : (engine) => adminPrice(engine, mode, choice?.ok ? choice.total : null, editor.name),
      customTotal: mode === "manual",
    });
  } catch (err) {
    if (err instanceof VersionConflictError) return { kind: "refused", reason: "Someone else just changed this event. Ask them to reload and try again." };
    throw err;
  }
  if (!result || result.rows.length === 0) return { kind: "nothing" };
  // An admin update to GHL; the client is sent nothing (no list).
  await deliverEventUpdates(session.id, result.rows, { clientList: { mode: "admin", send: false, by: { id: editor.staffId, name: editor.name } } });
  const fresh = (await getSession(session.id)) ?? session;
  const held = (await holdForTeam(fresh, result.rows, o.origin)) === "held";
  const priceText = amount === 0 ? "" : mode === "keep" ? "Total kept as it was." : mode === "manual" && choice?.ok ? `New total ${money(choice.total ?? 0)}.` : `Charged the standard ${money(amount)}.`;
  return { kind: "saved", changed: result.rows.reduce((n, r) => n + r.changes.length, 0), held, priceText };
}

/** What the model is told after a team mode save. */
export function teamToolResult(r: TeamApply): string {
  if (r.kind === "ask_price")
    return `TOOL RESULT: NOT SAVED YET. The standard price for this change is ${money(r.standard)}${r.newTotal !== null ? ` (new total ${money(r.newTotal)})` : ""}. Ask which they want: charge the standard price, keep the total as it is${r.keepTotal !== null ? ` (${money(r.keepTotal)})` : ""}, or type a new total. Then call update_event_data again with the same fields and team_price_choice.`;
  if (r.kind === "refused") return `TOOL RESULT: NOT SAVED. ${r.reason}`;
  if (r.kind === "nothing") return "TOOL RESULT: Nothing changed. It is already on file.";
  return `TOOL RESULT: SAVED as an admin edit (${r.changed} ${r.changed === 1 ? "field" : "fields"}). ${r.priceText} Nothing was sent to the client.${r.held ? " The team has not been texted: it shows on the event as changes not sent to the team." : ""} Say it is saved in one short sentence.`;
}
