// What a staff member sees on an event page. Built from an allowlist, so client
// email, client phone, client last name, pricing, gratuity, deposit, payment
// preference, and promo codes never reach the page. Free text has dollar
// amounts, emails, and phone numbers removed. The day of contact phone is only
// included from 48 hours before service starts. Pure, no database.

import { recipeKeys } from "@/lib/order-sheet-shared";
import { DRINK_MENU_RULES } from "@/lib/system-prompt";
import { DIVE_NOT_AVAILABLE, DIVE_SET_MENU, diveSetMenuDrinks, hasDiveMenuCard, usesDiveSetMenu } from "@/lib/dive-menu";
import { bartendersFix, bookedBartenders } from "@/lib/team/staffing-fix";
import { isBottleRequest } from "@/lib/shopping-list";
import { recapLines, type FieldChange } from "@/lib/event-diff";
import { chicagoStamp, eventDayStart, eventSchedule, formatClock, longDate } from "@/lib/team/time";
import { eventData, marketLabel, sessionMarket } from "@/lib/team/markets";
import { isAdminRole, type Role } from "@/lib/team/roles";
import { teamRequestsText } from "@/lib/team-notes";
import { GUEST_CONFIRMED_FIELD, guestCountConfirmed } from "@/lib/event-home";
import { staffTipJarLine, tipJarAnswer, tipJarValue } from "@/lib/tip-jar";

export const MIX_FIX_LINE = "469 754 8512";
export const PHONE_HIDDEN_NOTE = "Contact number appears 48 hours before the event.";
const PHONE_LEAD_MS = 48 * 60 * 60 * 1000;

export type StaffRole = Role;

export interface StaffMember {
  id: string;
  name: string;
  phone: string;
  role: StaffRole;
  active: boolean;
}

export interface AssignmentLike {
  status: "offered" | "accepted" | "declined";
}

/** Admins open every event. Bartenders open only events they are assigned to and have not declined. */
export function canOpenEvent(staff: StaffMember | null, assignment: AssignmentLike | null): boolean {
  if (!staff || !staff.active) return false;
  if (isAdminRole(staff.role)) return true;
  return !!assignment && assignment.status !== "declined";
}

export interface StaffDrink {
  name: string;
  kind: string; // base spirit or "Mocktail"
  ingredients: string[]; // with oz amounts, bartenders pour from these
  method: string;
  garnish: string;
  cup?: string; // "12 oz", from the Shopping list recipe
}

/**
 * The drinks with this event's recipe edits from the admin Shopping list on
 * top: name, cup, ingredient lines, and garnish. Display only, matched by the
 * calculated drink name. A drink with no edit keeps what it had, plus its cup.
 */
export function withDrinkEdits(drinks: StaffDrink[], recipes: { key: string; name: string; cup: string; ingredients: string[]; garnish: string; edited: boolean }[]): StaffDrink[] {
  const byKey = new Map(recipes.map((r) => [r.key, r]));
  const keys = recipeKeys(drinks.map((d) => d.name));
  return drinks.map((d, i) => {
    const r = byKey.get(keys[i]);
    if (!r) return d;
    return r.edited ? { ...d, name: r.name, cup: r.cup, ingredients: r.ingredients, garnish: r.garnish } : { ...d, cup: r.cup };
  });
}

export interface ClassicGroup {
  title: string;
  drinks: { name: string; recipe: string }[];
}

export interface StaffEventView {
  sessionId: string;
  eventName: string;
  eventType: string;
  clientFirstName: string;
  date: string;
  arrival: string;
  serviceStart: string;
  serviceEnd: string;
  address: string;
  city: string; // "Dallas, TX" from the booking, only while there is no address
  planning: boolean; // the client has not finished planning: what the booking gave us, with a banner
  mapsUrl: string | null;
  venueType: string;
  barSetting: string;
  barOnSite: string;
  barFloorAccess: string;
  barDetails: string;
  parking: string;
  guestCount: string;
  guestCountConfirmed: string; // the date the client confirmed it ("November 21, 2026"), while it is still the count on file
  package: string;
  bartenders: number | null;
  tipJar: string; // the tip jar row on Details, both models (TIP_JAR_YES, TIP_JAR_NO, TIP_JAR_ASK). Never a price.
  tipJarManager: string; // "Allowed", "Not allowed", "Not answered": the manager view's read only Details
  tipJarTop: string; // "Tip jar: Allowed", "Tip jar: Not allowed", "Tip jar: Ask the team": near the top of the page
  teammates: string[]; // first names with the role on this event: "Sam (Barback)"
  workingAs?: string; // "You are working this event as: Barback." Only the viewer's own role, only on the staff event page
  theme: string;
  colors: string;
  allergies: string[];
  beerAndWine: string;
  specialRequests: string;
  bottleNote: string; // extra_bottles when it is a note, not a bottle to buy
  drinks: StaffDrink[];
  classics: ClassicGroup[] | null; // Dive Bar: the other classics guests can order ("Also available")
  setMenu: boolean; // Dive Bar: the drinks are the package's set menu
  menuCard: boolean; // Dive Bar: the drinks are the classics on the client's menu card
  lastUpdated: string;
  timeZone: string; // the event's market time zone, for times shown on the page
  market: string; // "Austin", or "No market"
  whatChanged: string[];
  dayOfContact: { name: string; phone: string | null; phoneNote: string | null };
  mixFixLine: string;
}

export interface SessionLike {
  id: string;
  event_data: Record<string, unknown> | null;
  event_date?: string | null;
  guest_count?: string | null;
  package_type?: string | null;
  updated_at?: string | null;
  submitted_at?: string | null;
  booked_price?: { bartenders?: number | null; source?: string | null; tip_jar?: boolean | null } | null;
  team_market?: string | null;
  pricing_model?: string | null;
  status?: string | null; // "in_progress": the client has not finished planning (lib/planning.ts)
  tip_jar?: boolean | null; // the booking's tip_jar, as sent (an edit on Details is event_data.tip_jar, lib/tip-jar.ts)

  package_extras?: unknown; // the Team tab's bartenders needed (lib/team/staffing-fix.ts)
}

export interface UpdateLike {
  changes: FieldChange[];
  created_at: string;
}

function text(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (Array.isArray(v)) return v.map(String).join(", ");
  return String(v).replace(/<br\s*\/?>/gi, "\n").trim();
}

/** Free text with prices, emails, and phone numbers taken out. */
export function scrub(v: unknown): string {
  return text(v)
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email removed]")
    .replace(/(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, "[number removed]")
    .replace(/\$\s?\d[\d,]*(\.\d+)?/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.])/g, "$1")
    .trim();
}

export function firstName(v: unknown): string {
  return text(v).split(/\s+/)[0] ?? "";
}

function venueLabel(v: unknown): string {
  if (v === "private_residence") return "Private residence";
  if (v === "venue") return "Venue";
  return text(v);
}

/** Classics a Dive Bar guest can order besides the set menu: not the five, and not the drinks Dive Bar leaves out. */
const DIVE_SKIP = new Set<string>([...DIVE_SET_MENU, ...DIVE_NOT_AVAILABLE]);

/** The CLASSICS section of the bot's menu, grouped by spirit: the same recipes the bot offers. */
/** With skip (a menu card's classics), the set menu five are back on the list and the card's picks come off. */
export function classicsMenu(opts: { dive?: boolean; skip?: string[] } = {}): ClassicGroup[] {
  const skip = new Set<string>(opts.dive && !opts.skip ? DIVE_SKIP : [...(opts.dive ? DIVE_NOT_AVAILABLE : []), ...(opts.skip ?? [])]);
  const lines = DRINK_MENU_RULES.split("\n");
  const from = lines.findIndex((l) => l.startsWith("=== CLASSICS"));
  const groups: ClassicGroup[] = [];
  for (const line of lines.slice(from + 1)) {
    if (line.startsWith("===") || line.startsWith("Only a drink")) break;
    const m = line.match(/^([^:]+):\s*(.+)$/);
    if (!m) {
      if (line.trim() && /^[A-Z ]+$/.test(line.trim())) {
        const t = line.trim().toLowerCase();
        groups.push({ title: t.charAt(0).toUpperCase() + t.slice(1), drinks: [] });
      }
      continue;
    }
    if (skip.has(m[1].trim())) continue;
    groups.at(-1)?.drinks.push({ name: m[1].trim(), recipe: m[2].trim() });
  }
  return groups.filter((g) => g.drinks.length > 0);
}

function drinksOf(ed: Record<string, unknown>): StaffDrink[] {
  const list = Array.isArray(ed.signature_drinks) ? (ed.signature_drinks as Record<string, unknown>[]) : [];
  return list.map((d) => ({
    name: text(d.name) || "Unnamed drink",
    kind: d.is_mocktail ? "Mocktail" : text(d.base_spirit),
    ingredients: Array.isArray(d.ingredients) ? d.ingredients.map((x) => text(x)) : text(d.ingredients).split(/,\s*/).filter(Boolean),
    method: text(d.method),
    garnish: text(d.garnish),
  }));
}

/** Fields a staff member may see in "What changed". Everything else is left out. */
const STAFF_CHANGE_FIELDS = new Set([
  "event_name", "event_type", "event_date", "bar_service_start", "bar_service_end", "hours_booked", "event_address",
  "venue_type", "indoor_outdoor", "bar_on_site", "bar_details", "bar_floor_access", "parking_info", "guest_count",
  "package", "bartenders", "theme", "event_colors", "allergies", "special_requests", "team_notes", "day_of_contact_name", "beer",
  "wine", "client_providing_beer_wine", "beer_and_wine_details", "dual_bar_setup", "extra_bottles", "dive_menu_requested", "dive_set_menu",
  "dive_menu_card", "drinking_pace",
  // Arrive by as staff see it, when an admin edit moved it (lib/event-updates.ts arriveByNote).
  // The client's name, email and phone are never here: staff see the first name only, on the page.
  "arrive_by",
  // The tip jar answer: staff need to know it (lib/tip-jar.ts).
  "tip_jar",
]);

/** True for fields staff see, so client updates to anything else do not text them. */
export function staffChange(field: string): boolean {
  return STAFF_CHANGE_FIELDS.has(field) || field.startsWith("signature_drinks[");
}

export function whatChanged(update: UpdateLike | null): string[] {
  if (!update) return [];
  return recapLines(update.changes.filter((c) => staffChange(c.field)), { team: true }).map(scrub);
}

/** True from 48 hours before service starts (or before the event day when the start time is unknown). */
export function showDayOfPhone(ed: Record<string, unknown>, now: Date): boolean {
  const s = eventSchedule(ed);
  const start = s.start ?? eventDayStart(ed);
  if (!start) return false;
  return now.getTime() >= start.getTime() - PHONE_LEAD_MS;
}

/**
 * Bartenders the event needs: what an admin set on the Team tab (staffing only,
 * lib/team/staffing-fix.ts), else the saved count, else the booked count, else
 * the staffing rule for the guest count.
 */
export function bartendersNeeded(session: SessionLike): number | null {
  return bartendersFix(session)?.value ?? bookedBartenders(session).count;
}

/** The client's "Yes, 120 is final" (app/api/client-guest-count), only while it is still the count on file. */
function guestConfirmedLine(ed: Record<string, unknown>, tz: string): string {
  if (!guestCountConfirmed(ed)) return "";
  const at = new Date(String((ed[GUEST_CONFIRMED_FIELD] as { at?: unknown }).at ?? ""));
  if (isNaN(at.getTime())) return "Yes";
  return at.toLocaleDateString("en-US", { timeZone: tz, month: "long", day: "numeric", year: "numeric" });
}

export const TIP_JAR_YES = "Tip jar allowed. Tips are optional and go entirely to the bar team.";
export const TIP_JAR_NO = "No tip jar at this event. Do not set one out.";

/** Staff see "Ask the team" when nobody answered (lib/tip-jar.ts). */
export const TIP_JAR_ASK = "Ask the team before you set one out.";

/**
 * The tip jar row on the staff Details, both pricing models (lib/tip-jar.ts
 * tipJarAnswer: Details edit, else the booking, else the booked price). Only
 * the yes or no is read: staff never see a price, the gratuity, or the fee.
 */
export function tipJarLine(session: Pick<SessionLike, "tip_jar" | "booked_price"> & { event_data?: Record<string, unknown> | null }): string {
  const v = tipJarAnswer(session);
  return v === null ? TIP_JAR_ASK : v ? TIP_JAR_YES : TIP_JAR_NO;
}

export function buildStaffEventView(
  session: SessionLike,
  opts: { now?: Date; teammates?: string[]; latestUpdate?: UpdateLike | null } = {}
): StaffEventView {
  const now = opts.now ?? new Date();
  const ed = eventData(session);
  const s = eventSchedule(ed);
  const pkg = text(ed.package) || text(session.package_type);
  const guests = text(ed.guest_count) || text(session.guest_count);
  // Dive Bar with the set menu, or booked before it with no drinks: the five are the menu.
  const setMenu = usesDiveSetMenu({ ...ed, package: pkg });
  const drinks = setMenu && drinksOf(ed).filter((d) => d.kind !== "Mocktail").length === 0 ? drinksOf({ signature_drinks: diveSetMenuDrinks() }) : drinksOf(ed);
  // Dive Bar with a menu card: the card's classics are the menu, and guests can still order the other classics.
  const menuCard = hasDiveMenuCard({ ...ed, package: pkg });
  const address = scrub(ed.event_address);
  const showPhone = showDayOfPhone(ed, now);
  const dayPhone = text(ed.day_of_contact_phone);
  const beerWine = [ed.beer ? "Beer" : "", ed.wine ? "Wine" : ""].filter(Boolean).join(" and ");

  return {
    sessionId: session.id,
    eventName: scrub(ed.event_name),
    eventType: scrub(ed.event_type),
    clientFirstName: firstName(ed.client_name),
    date: longDate(s.day) || text(ed.event_date),
    arrival: s.arrivalMin === null ? "" : formatClock(s.arrivalMin),
    serviceStart: s.startMin === null ? text(ed.bar_service_start) : formatClock(s.startMin),
    serviceEnd: s.endMin === null ? text(ed.bar_service_end) : formatClock(s.endMin),
    address,
    city: address ? "" : scrub(ed.event_city),
    planning: session.status === "in_progress",
    mapsUrl: address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}` : null,
    venueType: venueLabel(ed.venue_type),
    barSetting: scrub(ed.indoor_outdoor),
    barOnSite: scrub(ed.bar_on_site),
    barFloorAccess: scrub(ed.bar_floor_access),
    barDetails: scrub(ed.bar_details),
    parking: scrub(ed.parking_info),
    guestCount: guests,
    guestCountConfirmed: guestConfirmedLine(ed, s.tz),
    package: pkg,
    bartenders: bartendersNeeded(session),
    tipJar: tipJarLine(session),
    tipJarTop: staffTipJarLine(tipJarAnswer(session)),
    tipJarManager: tipJarValue(tipJarAnswer(session)),
    teammates: opts.teammates ?? [],
    theme: scrub(ed.theme),
    colors: scrub(ed.event_colors),
    allergies: (Array.isArray(ed.allergies) ? ed.allergies.map(String) : text(ed.allergies).split(/,\s*/))
      .map(scrub)
      .filter((a) => a && !/^(none|no|n\/a)$/i.test(a)),
    beerAndWine: [beerWine, ed.client_providing_beer_wine === true ? "client is bringing it" : "", scrub(ed.beer_and_wine_details)]
      .filter(Boolean)
      .join(", "),
    // Special requests and team notes together, as the team has always seen them.
    specialRequests: scrub(teamRequestsText(ed)),
    bottleNote: ed.extra_bottles && !isBottleRequest(ed.extra_bottles) && !/^(no|none|n\/a)\.?$/i.test(text(ed.extra_bottles)) ? scrub(ed.extra_bottles) : "",
    drinks,
    classics: setMenu ? classicsMenu({ dive: true }) : menuCard ? classicsMenu({ dive: true, skip: drinks.map((d) => d.name) }) : null,
    setMenu,
    menuCard,
    lastUpdated: chicagoStamp(session.updated_at ?? session.submitted_at, s.tz),
    timeZone: s.tz,
    market: marketLabel(sessionMarket(session)),
    whatChanged: whatChanged(opts.latestUpdate ?? null),
    dayOfContact: {
      name: scrub(ed.day_of_contact_name) || "To be confirmed",
      phone: showPhone && dayPhone ? dayPhone : null,
      phoneNote: showPhone ? (dayPhone ? null : "No contact number on file.") : PHONE_HIDDEN_NOTE,
    },
    mixFixLine: MIX_FIX_LINE,
  };
}
