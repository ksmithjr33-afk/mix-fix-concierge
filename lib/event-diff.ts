// Pure update mode logic: diff a partial event against the current event_data,
// set aside drink changes inside the six day cutoff (they become a request for
// an admin to approve), split out requests a manager has to handle, and rebuild any version from event_updates history. No database access here, see
// lib/event-updates.ts for that.

import { parseEventDate } from "@/lib/event-date";
import { ACCEPT_EXTRA_DRINKS, settleDrinkFlags, withTeamNotes } from "@/lib/team-notes";
import { boClassicsNote, guardClassicsOnly } from "@/lib/bartender-only-drinks";
import { guardMocktails, mocktailNotes, mocktailsAllowed } from "@/lib/mocktail-menu";
import { cardPicks, DIVE_BY_HAND_FIELD, DIVE_CARD_INCLUDED, diveDrinksByHand, diveSetMenuDrinks, hasDiveMenuCard, isDiveBarPackage } from "@/lib/dive-menu";

export type EventData = Record<string, unknown>;
type Drink = Record<string, unknown>;

export interface FieldChange {
  field: string;
  old: unknown;
  new: unknown;
  note?: string; // why it changed, on changes the client did not ask for (see impliedChanges)
}

/** Fields a client can change in update mode. Everything else is ignored. */
export const UPDATABLE_FIELDS = [
  "guest_count",
  "barback",
  "bar_service_start",
  "bar_service_end",
  "venue_type",
  "event_address",
  "indoor_outdoor",
  "bar_on_site",
  "bar_details",
  "bar_floor_access",
  "parking_info",
  "day_of_contact_name",
  "day_of_contact_phone",
  "beer",
  "wine",
  "client_providing_beer_wine",
  "beer_and_wine_details",
  "special_requests",
  "team_notes", // our team's notes: the concierge adds one at a time (team_note), never shown to the client
  "dual_bar_setup",
  "extra_bottles",
  "allergies",
  "drinking_pace",
  "theme",
  "event_colors",
  "menu_colors",
  "event_name",
  "dive_menu_requested",
  "dive_menu_card", // Dive Bar: a printed menu card with classics the client picks
  "signature_drinks",
  // Priced or schedule fields not covered above
  "event_date",
  "hours_booked",
  "package",
  "bartenders",
  // How the client wants the remaining balance handled
  "payment_preference",
] as const;

/**
 * Booking fields: the date, schedule, size, package, and address. Summaries and
 * the webhook list them first, in this order, and the webhook sends each one's
 * value after the update as pending_change_<field>.
 */
export const BOOKING_FIELDS = [
  "event_date",
  "bar_service_start",
  "bar_service_end",
  "hours_booked",
  "guest_count",
  "bartenders",
  "package",
  "event_address",
] as const;

/**
 * Fields that change the price. The bot quotes the difference from the pricing
 * engine and gets a yes before saving a change to any of them. A time shift that
 * keeps the same hours prices as no change.
 */
export const PRICED_FIELDS = [
  "bar_service_start",
  "bar_service_end",
  "hours_booked",
  "guest_count",
  "bartenders",
  "package",
  "barback", // Full Bar weddings: "Included" or "Removed"
] as const;

export function isPricedField(field: string): boolean {
  return (PRICED_FIELDS as readonly string[]).includes(field);
}

/**
 * Fields only an admin or manager edit may change (the Details cards), never
 * the client or the concierge: they are not in UPDATABLE_FIELDS, so the bot's
 * tools never offer them. planUpdate takes them only with adminFields.
 * arrival_time is Arrive by set by hand (lib/team/time.ts eventSchedule); null
 * puts it back on automatic.
 */
export const ADMIN_ONLY_FIELDS = ["event_type", "client_name", "email", "client_phone", "arrival_time", "tip_jar"] as const;

/** The client's own contact details: never staff visible, never sent to the GHL update webhook from an admin edit. */
export const CLIENT_CONTACT_FIELDS = new Set<string>(["client_name", "email", "client_phone"]);

/**
 * A note on an update row, never stored in event_data: Arrive by as staff see
 * it moved (from 4:00 PM to 3:00 PM) because of what the edit changed.
 */
export const ARRIVE_BY_NOTE = "arrive_by";

/** The price engine's wedding test (lib/price-change.ts basisFromEvent): the event type contains "wedding". */
export const engineWeddingType = (eventType: unknown): boolean => String(eventType ?? "").toLowerCase().includes("wedding");

/**
 * A change the engine prices: the PRICED_FIELDS, and an event type change that
 * makes it a wedding or stops it being one (the wedding setup hours, and the
 * Full Bar wedding barback). Any other event type change prices as nothing.
 */
export function isPricedChange(c: FieldChange): boolean {
  if (isPricedField(c.field)) return true;
  return c.field === "event_type" && engineWeddingType(c.old) !== engineWeddingType(c.new);
}

/** Fields that make up the drink menu. Inside the six day cutoff a change to them waits for an admin. */
export const DRINK_FIELDS = ["signature_drinks", "dive_menu_requested", "dive_menu_card", "dive_set_menu", "dive_drinks_by_hand"] as const;

export function isDrinkField(field: string): boolean {
  return field.startsWith("signature_drinks") || (DRINK_FIELDS as readonly string[]).includes(field);
}

/** Days before the event that drink changes still save right away. */
export const DRINK_CUTOFF_DAYS = 6;

const FIELD_LABELS: Record<string, string> = {
  guest_count: "Guest count",
  barback: "Barback",
  bar_service_start: "Bar service start",
  bar_service_end: "Bar service end",
  venue_type: "Venue type",
  event_address: "Event address",
  indoor_outdoor: "Bar indoor or outdoor",
  bar_on_site: "Bar on site",
  bar_details: "Bar details",
  bar_floor_access: "Bar floor access",
  parking_info: "Parking info",
  day_of_contact_name: "Day of contact",
  day_of_contact_phone: "Day of contact phone",
  beer: "Beer",
  wine: "Wine",
  client_providing_beer_wine: "Client providing beer and wine",
  beer_and_wine_details: "Beer and wine details",
  special_requests: "Special requests",
  dual_bar_setup: "Second bar setup",
  extra_bottles: "Extra bottles",
  allergies: "Allergies",
  drinking_pace: "Drinking pace",
  theme: "Theme",
  event_colors: "Event colors",
  menu_colors: "Menu colors",
  event_name: "Event name",
  dive_menu_requested: "Dive Bar menu requested",
  dive_set_menu: "Dive Bar set menu",
  dive_drinks_by_hand: "Dive Bar drinks set by our team",
  dive_menu_card: "Menu card",
  manager_request: "Manager request",
  additional_drinks: "Additional drinks",
  team_notes: "Team notes",
  event_date: "Event date",
  hours_booked: "Hours booked",
  package: "Package",
  bartenders: "Bartenders",
  payment_preference: "Payment preference",
  event_type: "Event type",
  client_name: "Client name",
  email: "Client email",
  client_phone: "Client phone",
  arrival_time: "Arrive by set by hand",
  arrive_by: "Arrive by",
  tip_jar: "Tip jar",
};

// ---------- equality ----------

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    const obj = v as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export function sameValue(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

// ---------- deadlines ----------

export interface Deadlines {
  today: string; // YYYY-MM-DD in the event's market time zone
  eventDay: string | null;
  daysUntil: number | null; // calendar days from today to the event day
  lastDrinkChangeDay: string | null; // the last day drinks can change, 6 days before the event
  withinSixDays: boolean; // fewer than 6 days out: drink changes become requests for an admin
  eventPassed: boolean;
}

export function chicagoToday(now: Date, tz: string = "America/Chicago"): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function toYmd(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function ymdToUtc(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

/**
 * Six or more days before the event date everything can change. Fewer than six
 * days out a drink menu change (and, with auto send on, a change to the client
 * shopping list) is sent to our team as a request instead of saving. Days are counted in the event's market time zone (tz, America/Chicago
 * when the event has no market yet). An unreadable event date never counts as
 * inside the cutoff, so the client is not told something false.
 */
export function computeDeadlines(eventDate: unknown, now: Date = new Date(), tz: string = "America/Chicago"): Deadlines {
  const today = chicagoToday(now, tz);
  const parsed = parseEventDate(typeof eventDate === "string" ? eventDate : null);
  if (!parsed) {
    return { today, eventDay: null, daysUntil: null, lastDrinkChangeDay: null, withinSixDays: false, eventPassed: false };
  }
  const eventDay = toYmd(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
  const daysUntil = Math.round((ymdToUtc(eventDay) - ymdToUtc(today)) / 86_400_000);
  const last = new Date(ymdToUtc(eventDay) - DRINK_CUTOFF_DAYS * 86_400_000);
  return {
    today,
    eventDay,
    daysUntil,
    lastDrinkChangeDay: toYmd(last.getUTCFullYear(), last.getUTCMonth() + 1, last.getUTCDate()),
    withinSixDays: daysUntil < DRINK_CUTOFF_DAYS,
    eventPassed: daysUntil < 0,
  };
}

// ---------- package rules the server enforces ----------

export function packageDrinkCount(pkg: unknown): number {
  const p = String(pkg ?? "").toLowerCase();
  if (p.includes("big day") || p.includes("wedding bar")) return 2;
  const beerAndWineOnly =
    p.includes("beer") && p.includes("wine") &&
    !p.includes("bartender") && !p.includes("tailored") &&
    !p.includes("essentials") && !p.includes("full") && !p.includes("premium");
  if (beerAndWineOnly) return 0;
  return 3;
}

// ---------- formatting ----------
//
// Notes and summaries are read by staff on a phone, so everything here is plain
// text: no HTML, no markdown, no hyphen separators, and labels in plain English.

/** Free text fields that are diffed sentence by sentence instead of printed whole. */
const LONG_TEXT_FIELDS = new Set(["special_requests", "parking_info", "bar_details", "beer_and_wine_details", "team_notes"]);

/**
 * What a long text change added and removed. Team notes are one note per line,
 * so they compare line by line: the notes already on file never repeat inside
 * the change (they used to show in full twice, as before and after).
 */
function textDiff(field: string, oldText: unknown, newText: unknown): { added: string[]; removed: string[] } {
  if (field !== "team_notes") return sentenceDiff(oldText, newText);
  const lines = (v: unknown) => [...new Set(String(v ?? "").split("\n").map((l) => l.trim()).filter(Boolean))];
  const key = (l: string) => l.toLowerCase().replace(/\s+/g, " ");
  const was = lines(oldText);
  const now = lines(newText);
  const wasKeys = new Set(was.map(key));
  const nowKeys = new Set(now.map(key));
  return { added: now.filter((l) => !wasKeys.has(key(l))), removed: was.filter((l) => !nowKeys.has(key(l))) };
}

/** A value as a change line shows it: the tip jar as Allowed or Not allowed, everything else as formatValue. */
function shownValue(field: string, v: unknown): string {
  if (field === "tip_jar") return v === true ? "Allowed" : v === false ? "Not allowed" : "Not answered";
  return formatValue(v);
}

function drinkIndexLabel(field: string): string | null {
  const m = field.match(/^signature_drinks\[(\d+)\](\.name)?$/);
  if (!m) return null;
  return `Drink ${Number(m[1]) + 1}${m[2] ? " name" : ""}`;
}

export function fieldLabel(field: string): string {
  return drinkIndexLabel(field) ?? FIELD_LABELS[field] ?? field.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** One line of plain text: no <br>, no markdown markers, no " - " separators. */
function plain(s: string): string {
  return s
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/[*#`]+/g, "")
    // "TBD - Client will provide later" reads as "TBD, client will provide later".
    .replace(/\s+[-\u2013\u2014]+\s+([A-Z](?=[a-z]))?/g, (_m, c?: string) => `, ${c ? c.toLowerCase() : ""}`)
    .replace(/\s+/g, " ")
    .trim();
}

// "Top with Coca-Cola" reads better mid list as "top with Coca-Cola".
const LOWERCASE_LEAD = /^(Top|Splash|Dash|Pinch|Float|Fill)\b/;

export function formatDrink(d: Drink): string {
  const name = plain(String(d.name ?? "Unnamed drink"));
  const kind = d.is_mocktail ? "mocktail" : d.base_spirit ? plain(String(d.base_spirit)) : "";
  const head = kind ? `${name} (${kind})` : name;
  const list = Array.isArray(d.ingredients)
    ? d.ingredients.map((x, i) => {
        const t = plain(String(x));
        return i > 0 && LOWERCASE_LEAD.test(t) ? t[0].toLowerCase() + t.slice(1) : t;
      })
    : d.ingredients
      ? [plain(String(d.ingredients))]
      : [];
  return list.length > 0 ? `${head}. ${list.join(", ")}` : head;
}

export function formatValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "None";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (Array.isArray(v)) {
    if (v.length === 0) return "None";
    return v.map((x) => formatValue(x)).join(", ");
  }
  if (typeof v === "object") {
    const obj = v as Drink;
    if ("ingredients" in obj || "base_spirit" in obj) return formatDrink(obj);
    return Object.entries(obj)
      .filter(([, x]) => x !== null && x !== undefined && x !== "")
      .map(([k, x]) => `${fieldLabel(k)}: ${formatValue(x)}`)
      .join(", ");
  }
  return plain(String(v));
}

function sentences(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  const text = typeof v === "string" ? v.replace(/<br\s*\/?>/gi, "\n") : formatValue(v);
  return text
    .split(/\n+|(?<=[.!?])\s+/)
    .map(plain)
    .filter((x) => x && x !== "None");
}

const sentenceKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Sentences in the new text that were not in the old one, and the reverse. */
export function sentenceDiff(oldText: unknown, newText: unknown): { added: string[]; removed: string[] } {
  const oldList = sentences(oldText);
  const newList = sentences(newText);
  const oldKeys = new Set(oldList.map(sentenceKey));
  const newKeys = new Set(newList.map(sentenceKey));
  return {
    added: newList.filter((s) => !oldKeys.has(sentenceKey(s))),
    removed: oldList.filter((s) => !newKeys.has(sentenceKey(s))),
  };
}

const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/**
 * One change as a block: the label, then indented Was/Now lines, Added/Removed
 * sentences for long text, or Added/Removed/Was/Now for a drink. Returns null
 * for a long text change that neither added nor removed a sentence.
 */
export function changeBlock(c: FieldChange): string | null {
  if (c.field === "manager_request") return `Manager request\n  ${formatValue(c.new)}`;
  const label = fieldLabel(c.field);

  if (LONG_TEXT_FIELDS.has(c.field)) {
    const { added, removed } = textDiff(c.field, c.old, c.new);
    if (added.length === 0 && removed.length === 0) return null;
    const lines = [label];
    if (added.length > 0) lines.push(`  Added: "${added.join(" ")}"`);
    if (removed.length > 0) lines.push(`  Removed: "${removed.join(" ")}"`);
    return lines.join("\n");
  }

  if (/^signature_drinks\[\d+\]$/.test(c.field)) {
    if (isEmpty(c.old)) return `${label}\n  Added: ${formatValue(c.new)}`;
    if (isEmpty(c.new)) return `${label}\n  Removed: ${formatValue(c.old)}`;
  }

  // Nothing on file before: a "Was: None" line would only read as a mistake.
  const was = shownValue(c.field, c.old);
  const now = `${shownValue(c.field, c.new)}${c.note ? ` (${c.note})` : ""}`;
  return was === "None" ? `${label}\n  Now: ${now}` : `${label}\n  Was: ${was}\n  Now: ${now}`;
}

/** Booking fields first in their fixed order, everything else as it came. */
function sortChanges(changes: FieldChange[]): FieldChange[] {
  const rank = (c: FieldChange) => {
    const i = (BOOKING_FIELDS as readonly string[]).indexOf(c.field);
    return i === -1 ? BOOKING_FIELDS.length : i;
  };
  return [...changes].sort((a, b) => rank(a) - rank(b));
}

/** Every displayable block. If all were skipped, one line says so instead of nothing. */
export function changeBlocks(changes: FieldChange[]): string[] {
  const blocks = sortChanges(changes).map(changeBlock).filter((b): b is string => b !== null);
  if (blocks.length === 0 && changes.length > 0) {
    const labels = [...new Set(changes.map((c) => fieldLabel(c.field)))].join(", ");
    return [`${labels}\n  Wording edited, nothing added or removed`];
  }
  return blocks;
}

/**
 * Why an unapplied row needs a manager: manager_request rows are extra drinks or
 * other requests. Rows saved before every update applied right away may also be
 * past the old drink deadline. Null for applied rows.
 */
export function approvalReason(r: { applied: boolean; within_deadline: boolean | null; changes: FieldChange[] }): string | null {
  if (r.applied) return null;
  if (r.within_deadline === false) return "past drink deadline";
  const requests = r.changes.filter((c) => c.field === "manager_request").map((c) => String(c.new ?? ""));
  const reasons: string[] = [];
  if (requests.some((t) => t.startsWith("Extend bar service"))) reasons.push("hours change");
  if (requests.some((t) => t.startsWith("Add drinks beyond"))) reasons.push("extra drinks");
  if (reasons.length < requests.length || reasons.length === 0) reasons.push("client request");
  return reasons.join(", ");
}

export const SUMMARY_MAX = 500;

/**
 * Plain text summary for GHL (last_change_summary) and the staff SMS: the same
 * blocks as the note without its header, separated by blank lines, at most
 * SUMMARY_MAX characters. Blocks that do not fit become "and N more changes".
 */
export function summarizeChanges(
  changes: FieldChange[],
  reason: string | null = null,
  max: number = SUMMARY_MAX
): string {
  const blocks = changeBlocks(changes);
  const more = (n: number) => `and ${n} more change${n === 1 ? "" : "s"}`;
  const len = (parts: string[]) => parts.join("\n\n").length;
  const out: string[] = reason ? [`Needs manager approval: ${reason}`] : [];
  const fixed = out.length;

  for (let i = 0; i < blocks.length; i++) {
    const rest = blocks.length - i - 1;
    const restTail = rest > 0 ? [more(rest)] : [];
    if (len([...out, blocks[i], ...restTail]) <= max) {
      out.push(blocks[i]);
      continue;
    }
    if (out.length === fixed) {
      // Even the first block is too long on its own: cut it rather than send nothing.
      const room = max - len([...out, "", ...restTail]) - 3;
      out.push(blocks[i].slice(0, Math.max(0, room)).trimEnd() + "...");
      return [...out, ...restTail].join("\n\n");
    }
    return [...out, more(blocks.length - i)].join("\n\n");
  }
  return out.join("\n\n");
}

/** Summary for a stored or planned row, with the approval line for unapplied rows. */
export function summarizeRow(r: { applied: boolean; within_deadline: boolean | null; changes: FieldChange[] }): string {
  return summarizeChanges(r.changes, approvalReason(r));
}

// ---------- applying and replaying ----------

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function setPath(target: EventData, field: string, value: unknown) {
  const m = field.match(/^(\w+)(?:\[(\d+)\])?(?:\.(\w+))?$/);
  if (!m) {
    target[field] = clone(value);
    return;
  }
  const [, key, index, sub] = m;
  if (index === undefined) {
    target[key] = clone(value);
    return;
  }
  const arr = Array.isArray(target[key]) ? [...(target[key] as unknown[])] : [];
  const i = Number(index);
  if (sub) {
    const item = { ...((arr[i] as Drink) ?? {}) };
    item[sub] = clone(value);
    arr[i] = item;
  } else {
    arr[i] = clone(value) ?? null;
  }
  target[key] = arr;
}

/** Apply changes in order. Drinks set to null (removed) are dropped afterwards. */
export function applyChanges(base: EventData, changes: FieldChange[]): EventData {
  const next = clone(base) ?? {};
  for (const c of changes) {
    if (c.field === "manager_request" || c.field === ARRIVE_BY_NOTE) continue;
    setPath(next, c.field, c.new);
  }
  if (Array.isArray(next.signature_drinks)) {
    next.signature_drinks = (next.signature_drinks as unknown[]).filter(
      (d) => d !== null && d !== undefined
    );
  }
  return next;
}

/** The version 1 row: every submitted field as {field, old: null, new: value}. */
export function snapshotChanges(eventData: EventData): FieldChange[] {
  return Object.keys(eventData)
    .sort()
    .map((field) => ({ field, old: null, new: eventData[field] }));
}

export interface HistoryRow {
  version: number;
  applied: boolean;
  changes: FieldChange[];
}

/** Rebuild event_data as it was at a version by replaying applied rows from version 1. */
export function replayHistory(rows: HistoryRow[], version: number): EventData | null {
  const applied = rows
    .filter((r) => r.applied && r.version <= version)
    .sort((a, b) => a.version - b.version);
  if (applied.length === 0 || applied[0].version !== 1) return null;
  return applied.reduce<EventData>((acc, r) => applyChanges(acc, r.changes), {});
}

// ---------- planning an update ----------

export interface PlannedRow {
  changes: FieldChange[];
  applied: boolean;
  within_deadline: boolean | null;
  summary: string;
}

export interface UpdatePlan {
  next: EventData;
  applied: PlannedRow | null; // merged now, bumps the version
  requests: PlannedRow | null; // extra drinks beyond the package: a manager reaches out
  // Drink menu changes asked for inside the six day cutoff. Not applied here:
  // the caller saves them as a request for an admin to approve or decline.
  cutoffChanges: FieldChange[];
  // Drinks past the package count the client said yes to on their page ($50 each).
  acceptedExtras: Drink[];
  // Drink menu changes on Dive Bar with no menu card, which has a set menu.
  // Refused, and the client is told the menu is set for the package. Not a cutoff rule.
  diveMenuSet: boolean;
  // Dive Bar menu card picks that were dropped: not a classic Dive Bar allows
  // (a specialty cocktail, mocktail, custom or excluded drink), or past the sixth.
  diveCardRefused: string[];
  diveCardOverMax: string[];
  // The new Bartender Only (classics only): drinks sent that are not classics, left off.
  classicsRefused: string[];
}

interface DiveCardPlan {
  drinks: Drink[] | null; // the event's drinks after this update, null for no drink change
  card: boolean; // dive_menu_card after this update
  extras: Drink[]; // classics past the allowed count: a manager request, like extra drinks on Full Bar
  refused: string[];
  overMax: string[];
  refusedSetMenu: boolean; // a drink change with no menu card: the set menu stays
}

/**
 * A Dive Bar update's drinks. With no card, drink changes are refused (the set
 * menu). Asking for a card (dive_menu_card true with the picks) or changing the
 * picks on a card keeps the classics Dive Bar allows, three included, and any
 * past that (up to six) become a manager request exactly like extra signature
 * drinks on Full Bar. A card already holding extras keeps them. Turning the card
 * off brings the set menu back. Drinks our team set by hand (dive_drinks_by_hand)
 * stay as they are: a client drink or card change is refused like the set menu.
 */
function planDiveCard(current: EventData, updates: EventData): DiveCardPlan {
  const had = hasDiveMenuCard(current);
  const asked = "dive_menu_card" in updates ? updates.dive_menu_card === true : had;
  const sent = Array.isArray(updates.signature_drinks) ? (updates.signature_drinks as Drink[]) : null;
  const touched = sent !== null || "dive_menu_card" in updates || "dive_menu_requested" in updates;
  const none: DiveCardPlan = { drinks: null, card: had, extras: [], refused: [], overMax: [], refusedSetMenu: false };
  if (diveDrinksByHand(current)) return { ...none, refusedSetMenu: touched && (sent !== null || updates.dive_menu_card === true || updates.dive_menu_requested === true) };
  if (!asked) {
    if (had) return { ...none, drinks: diveSetMenuDrinks() as unknown as Drink[], card: false };
    return { ...none, refusedSetMenu: touched && (sent !== null || updates.dive_menu_requested === true) };
  }
  if (!sent) return none; // a card with no picks yet: nothing to save
  const picks = cardPicks(sent);
  if (picks.drinks.length === 0) return { ...none, refused: picks.refused, overMax: picks.overMax };
  const currentCount = had && Array.isArray(current.signature_drinks) ? current.signature_drinks.length : 0;
  const allowed = Math.max(DIVE_CARD_INCLUDED, currentCount);
  const all = picks.drinks as unknown as Drink[];
  return { drinks: all.slice(0, allowed), card: true, extras: all.slice(allowed), refused: picks.refused, overMax: picks.overMax, refusedSetMenu: false };
}

function diffDrinks(oldDrinks: Drink[], newDrinks: Drink[]): FieldChange[] {
  const out: FieldChange[] = [];
  for (let i = 0; i < Math.max(oldDrinks.length, newDrinks.length); i++) {
    const o = oldDrinks[i] ?? null;
    const n = newDrinks[i] ?? null;
    if (sameValue(o, n)) continue;
    if (o && n && sameValue({ ...o, name: null }, { ...n, name: null })) {
      out.push({ field: `signature_drinks[${i}].name`, old: o.name ?? null, new: n.name ?? null });
    } else {
      out.push({ field: `signature_drinks[${i}]`, old: o, new: n });
    }
  }
  return out;
}

function row(changes: FieldChange[], applied: boolean, within: boolean | null): PlannedRow | null {
  if (changes.length === 0) return null;
  return { changes, applied, within_deadline: within, summary: summarizeRow({ changes, applied, within_deadline: within }) };
}

/**
 * Every confirmed change applies now, with two exceptions. Dive Bar has a set
 * menu, so its drink changes are refused at any date. Inside the six day
 * cutoff, other drink menu changes are set aside in cutoffChanges for the
 * caller to save as a request. Extra drink requests are a manager request on
 * either side of the cutoff.
 */
export function planUpdate(
  current: EventData,
  partial: EventData,
  options: {
    managerRequest?: string | null;
    deadlines: Deadlines;
    // The new Bartender Only (service fee model): after this update (classicsOnly)
    // and before it (wasClassicsOnly). The caller works it out from the session.
    classicsOnly?: boolean;
    wasClassicsOnly?: boolean;
    // An admin or manager edit: ADMIN_ONLY_FIELDS are taken too.
    adminFields?: boolean;
  }
): UpdatePlan {
  const { deadlines } = options;
  const updates: EventData = {};
  for (const key of UPDATABLE_FIELDS) {
    if (key in partial && partial[key] !== undefined) updates[key] = partial[key];
  }
  if (options.adminFields) {
    for (const key of ADMIN_ONLY_FIELDS) {
      if (key in partial && partial[key] !== undefined) updates[key] = partial[key];
    }
  }

  const requests: FieldChange[] = [];
  if (options.managerRequest && options.managerRequest.trim()) {
    requests.push({ field: "manager_request", old: null, new: options.managerRequest.trim() });
  }

  const currentDrinks = (Array.isArray(current.signature_drinks) ? current.signature_drinks : []) as Drink[];
  const nextPkg = "package" in updates ? updates.package : current.package;
  const staysDive = isDiveBarPackage(current.package) && isDiveBarPackage(nextPkg);

  // Dive Bar drinks edited by hand by an admin or manager (lib/team/admin-drinks.ts):
  // the drinks save like any package's, and the event is marked so nothing puts
  // the set menu back. Only an admin edit can send the mark; clients never can.
  const diveByHand = options.adminFields === true && staysDive && partial[DIVE_BY_HAND_FIELD] === true && Array.isArray(partial.signature_drinks);

  // Dive Bar: the set menu, or a menu card of classics the client picks.
  const diveCard = staysDive && !diveByHand ? planDiveCard(current, updates) : null;
  if (diveByHand) {
    delete updates.dive_menu_card;
    delete updates.dive_menu_requested;
  }
  if (diveCard) {
    delete updates.signature_drinks;
    delete updates.dive_menu_card;
    delete updates.dive_menu_requested;
    if (diveCard.extras.length > 0) {
      requests.push({
        field: "manager_request",
        old: null,
        new: `Add drinks beyond the package count: ${diveCard.extras.map(formatDrink).join("; ")} (Dive Bar menu card)`,
      });
    }
  }

  // The new Bartender Only is the classics only (lib/bartender-only-drinks.ts):
  // a craft drink, mocktail or custom drink sent is left off. Switching an event
  // to it takes off the saved drinks that are not classics, with a team note.
  // Drinks already saved on an event that was already on it stay as they are.
  const classicsOnly = options.classicsOnly === true;
  const enteringClassics = classicsOnly && options.wasClassicsOnly !== true;
  let classicsRefused: string[] = [];
  if (classicsOnly) {
    const sent = Array.isArray(updates.signature_drinks) ? (updates.signature_drinks as unknown[]) : enteringClassics ? currentDrinks : null;
    if (sent) {
      const g = guardClassicsOnly(sent, enteringClassics ? [] : currentDrinks);
      if (Array.isArray(updates.signature_drinks) || g.refused.length) updates.signature_drinks = g.drinks;
      classicsRefused = g.refused;
      // Drinks on an event saved as beer and wine only: the client wants cocktails after all.
      if (current.beer_wine_only === true && g.drinks.length > 0) updates.beer_wine_only = false;
      if (enteringClassics && g.refused.length) {
        const noted = withTeamNotes({ team_notes: updates.team_notes ?? current.team_notes }, [boClassicsNote(g.refused)]);
        updates.team_notes = noted.team_notes;
      }
    }
  }

  // Beer and wine only belongs to the new Bartender Only: leaving it clears the flag.
  if (!classicsOnly && current.beer_wine_only === true && "package" in updates) updates.beer_wine_only = false;

  // The concierge never creates a drink: a new or changed mocktail not on a loaded
  // mocktail menu becomes a follow up holding its drink spot. Saved drinks stay as they are.
  if (Array.isArray(updates.signature_drinks)) {
    const mock = guardMocktails(updates.signature_drinks as unknown[], { saved: currentDrinks, allowsMocktails: (mocktailsAllowed(nextPkg) || options.adminFields === true) && !classicsOnly });
    updates.signature_drinks = mock.drinks;
    const notes = mocktailNotes({ ...current, ...updates }, mock);
    if (notes.special_requests !== undefined) updates.special_requests = notes.special_requests;
    if (notes.team_notes !== undefined) updates.team_notes = notes.team_notes;
  }

  // Drinks beyond the package count are a manager request.
  let newDrinks: Drink[] | null = Array.isArray(updates.signature_drinks)
    ? (updates.signature_drinks as Drink[])
    : null;
  let acceptedExtras: Drink[] = [];
  if (newDrinks) {
    const allowed = Math.max(packageDrinkCount(current.package), currentDrinks.length);
    // The client said yes to the extra drink question on their page: priced at $50 each (prepareUpdate).
    if (partial[ACCEPT_EXTRA_DRINKS] === true && newDrinks.length > allowed) {
      acceptedExtras = newDrinks.slice(allowed);
    } else if (newDrinks.length > allowed) {
      const extra = newDrinks.slice(allowed);
      requests.push({
        field: "manager_request",
        old: null,
        new: `Add drinks beyond the package count: ${extra.map(formatDrink).join("; ")}`,
      });
      newDrinks = newDrinks.slice(0, allowed);
    }
  }

  const changes: FieldChange[] = [];
  for (const [key, value] of Object.entries(updates)) {
    if (key === "signature_drinks") continue;
    if (!sameValue(current[key], value)) changes.push({ field: key, old: current[key] ?? null, new: value });
  }
  if (newDrinks) changes.push(...diffDrinks(currentDrinks, newDrinks));
  if (diveByHand && changes.some((c) => c.field.startsWith("signature_drinks"))) {
    if (current[DIVE_BY_HAND_FIELD] !== true) changes.push({ field: DIVE_BY_HAND_FIELD, old: current[DIVE_BY_HAND_FIELD] ?? null, new: true });
    if (current.dive_set_menu === true) changes.push({ field: "dive_set_menu", old: true, new: false });
    if (current.dive_menu_card === true) changes.push({ field: "dive_menu_card", old: true, new: false });
  }
  if (diveCard?.drinks) {
    changes.push(...diffDrinks(currentDrinks, diveCard.drinks));
    if (diveCard.card !== (current.dive_menu_card === true)) changes.push({ field: "dive_menu_card", old: current.dive_menu_card ?? null, new: diveCard.card });
    if (!diveCard.card !== (current.dive_set_menu === true)) changes.push({ field: "dive_set_menu", old: current.dive_set_menu ?? null, new: !diveCard.card });
  }

  let kept = changes;
  let keptRequests = requests;
  let cutoffChanges: FieldChange[] = [];

  // Dive Bar with no menu card has a set menu: other drink changes are refused.
  const diveMenuSet = diveCard?.refusedSetMenu === true;
  if (deadlines.withinSixDays) {
    // Inside the cutoff a drink menu change waits for an admin instead of applying.
    cutoffChanges = kept.filter((c) => isDrinkField(c.field));
    kept = kept.filter((c) => !isDrinkField(c.field));
  }

  if (!isDiveBarPackage(current.package) && isDiveBarPackage(nextPkg) && kept.some((c) => c.field === "package")) {
    // Switching to Dive Bar brings its set menu with it.
    kept = kept.filter((c) => !isDrinkField(c.field));
    cutoffChanges = [];
    kept.push({ field: "signature_drinks", old: current.signature_drinks ?? null, new: diveSetMenuDrinks() });
    if (current.dive_set_menu !== true) kept.push({ field: "dive_set_menu", old: current.dive_set_menu ?? null, new: true });
    if (current[DIVE_BY_HAND_FIELD] === true) kept.push({ field: DIVE_BY_HAND_FIELD, old: true, new: false });
    keptRequests = keptRequests.filter((c) => !String(c.new).startsWith("Add drinks beyond"));
  } else if (enteringClassics && classicsRefused.length > 0 && kept.some((c) => c.field === "package")) {
    // Switching to the new Bartender Only takes the drinks that are not classics off with it, inside six days too.
    kept = [...kept, ...cutoffChanges];
    cutoffChanges = [];
  } else if (isDiveBarPackage(current.package) && !isDiveBarPackage(nextPkg) && current.dive_set_menu === true && kept.some((c) => c.field === "package")) {
    // Leaving Dive Bar: the five classics stay as the drinks, no longer a set menu.
    kept.push({ field: "dive_set_menu", old: true, new: false });
  }
  if (isDiveBarPackage(current.package) && !isDiveBarPackage(nextPkg) && current.dive_menu_card === true && kept.some((c) => c.field === "package")) {
    // Leaving Dive Bar with a menu card: its classics stay as the drinks.
    kept.push({ field: "dive_menu_card", old: true, new: false });
  }
  if (isDiveBarPackage(current.package) && !isDiveBarPackage(nextPkg) && current[DIVE_BY_HAND_FIELD] === true && kept.some((c) => c.field === "package")) {
    // Leaving Dive Bar with drinks set by hand: they stay, the mark comes off.
    kept.push({ field: DIVE_BY_HAND_FIELD, old: true, new: false });
  }

  return {
    // Once every drink has its recipe the menu is finished, and its team note comes off.
    next: kept.length > 0 ? settleDrinkFlags(applyChanges(current, kept)) : applyChanges(current, kept),
    applied: row(kept, true, true),
    acceptedExtras: kept.some((c) => c.field.startsWith("signature_drinks")) ? acceptedExtras : [],
    requests: row(keptRequests, false, null),
    cutoffChanges,
    diveMenuSet,
    diveCardRefused: diveCard?.refused ?? [],
    diveCardOverMax: diveCard?.overMax ?? [],
    classicsRefused,
  };
}

/** The top level event_data key a change is for: "signature_drinks" for "signature_drinks[1].name". */
export function topField(field: string): string {
  return field.replace(/\[.*$/, "").replace(/\..*$/, "");
}

// ---------- recap ----------

const RECAP_LONG_TEXT = LONG_TEXT_FIELDS;

/** A drink as the client sees it in a recap: the name only, never oz amounts. */
function drinkName(v: unknown): string {
  if (!v || typeof v !== "object") return formatValue(v);
  return plain(String((v as Drink).name ?? "Unnamed drink"));
}

/**
 * Consolidate the changes saved in one chat: per field, the value before the
 * first change and after the last one. Fields that ended where they started drop out.
 */
export function consolidateChanges(changes: FieldChange[]): FieldChange[] {
  const byField = new Map<string, FieldChange>();
  for (const c of changes) {
    if (c.field === "manager_request") continue;
    const prior = byField.get(c.field);
    byField.set(c.field, prior ? { field: c.field, old: prior.old, new: c.new } : { field: c.field, old: c.old, new: c.new });
  }
  return sortChanges([...byField.values()].filter((c) => !sameValue(c.old, c.new)));
}

/** One plain text recap line per change, old value to new value, for the client. */
export function recapLines(changes: FieldChange[], o: { team?: boolean } = {}): string[] {
  // Team notes are never read back to the client or a planner: only the team side passes team.
  return consolidateChanges(o.team ? changes : changes.filter((c) => c.field !== "team_notes")).flatMap((c) => {
    const label = fieldLabel(c.field);
    if (RECAP_LONG_TEXT.has(c.field)) {
      const { added, removed } = textDiff(c.field, c.old, c.new);
      const parts = [
        added.length > 0 ? `added "${added.join(" ")}"` : "",
        removed.length > 0 ? `removed "${removed.join(" ")}"` : "",
      ].filter(Boolean);
      return parts.length > 0 ? [`${label}: ${parts.join(", ")}`] : [];
    }
    const isDrink = c.field.startsWith("signature_drinks[");
    const show = (v: unknown) => (isDrink ? drinkName(v) : shownValue(c.field, v));
    if (isDrink && isEmpty(c.old)) return [`${label}: added ${show(c.new)}`];
    if (isDrink && isEmpty(c.new)) return [`${label}: removed ${show(c.old)}`];
    const was = show(c.old);
    return [was === "None" ? `${label}: now ${show(c.new)}` : `${label}: from ${was} to ${show(c.new)}`];
  });
}
