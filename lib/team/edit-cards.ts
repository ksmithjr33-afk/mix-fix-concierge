// The manager view's Details cards with an Edit next to each field: what each
// row shows, the value its input starts from, and which input it gets. The
// only read only rows are Also working (the Team tab) and The Mix Fix line.
// Admins and managers only: the Client card has the client's full name, email
// and phone, which staff never see (lib/team/event-view.ts). Pure, no database.

import { arrivalByHand, clientFullName, EVENT_TYPE_CHOICES, FIELD_SPECS, formValue, splitName, type AdminEditField, type EditCard, type FieldKind, type SessionNames } from "@/lib/team/admin-edit";
import type { StaffEventView } from "@/lib/team/event-view";
import { tipJarAnswer, tipJarConfirmNote, tipJarValue } from "@/lib/tip-jar";

export interface EditRow {
  label: string;
  display: string; // "" shows as "Not set"
  href?: string; // a map or tel link on the shown value
  field?: AdminEditField; // set when the row is editable
  kind?: FieldKind;
  value?: string; // the input's starting value (formValue)
  confirm?: boolean; // priced or the date: confirm with the price before saving
  priced?: boolean;
  tag?: string; // Arrive by: "Automatic" or "Set by hand"
  reset?: { label: string; value: string }; // Arrive by set by hand: "Use automatic" saves value
  choices?: string[]; // Event type: the pick list (Other is added by the input)
  highlight?: boolean; // Tip jar not answered: someone needs to ask the client
  confirmNote?: string; // said on the confirm step (the tip jar: no price moves)
  changed?: boolean; // changed since the team was last told: a small "Changed" tag
  who?: boolean; // the who is who line: read only, links to the Client tab
}

/**
 * Which row a change's field belongs to, for the Changed tag: the field
 * itself, or the row that shows it (hours follow the end time, Arrive by
 * moves show on Arrive by, the client's name on its two name rows).
 */
const ROW_OF: Record<string, string[]> = {
  hours_booked: ["bar_service_end"],
  arrive_by: ["arrival_time"],
  client_name: ["client_first_name", "client_last_name"],
};

/** The rows a set of changed fields tags. Drinks are tagged on the Drinks card instead (drinksChanged). */
export function changedRows(fields: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const f of fields) for (const r of ROW_OF[f] ?? [f]) out.add(r);
  return out;
}

/** True when a drink changed: the Drinks card gets the Changed tag. */
export function drinksChanged(fields: Iterable<string>): boolean {
  return [...fields].some((f) => f.startsWith("signature_drinks") || f.startsWith("dive_"));
}

/** One part of the who is who line under Client on Details: "Planner: Dana", "Booked by the planner". */
export type WhoLine = string;

/** The parts that apply, in order: a planner, a host, booked by the planner, a surprise. Empty for a plain client booking. */
export function whoLines(o: { planners: string[]; host: string; plannerHolds: boolean; surprise: boolean }): WhoLine[] {
  const out: WhoLine[] = [];
  if (o.planners.length) out.push(`${o.planners.length > 1 ? "Planners" : "Planner"}: ${o.planners.join(", ")}`);
  if (o.host) out.push(`Host: ${o.host}`);
  if (o.plannerHolds) out.push("Booked by the planner");
  if (o.surprise) out.push("Surprise event");
  return out;
}

export const WHO_LABEL = "Working with";

export interface EditCardData {
  id: EditCard;
  title: string;
  rows: EditRow[];
}

const TITLES: Record<EditCard, string> = { event: "Event", client: "Client", location: "Location", contact: "Day of contact", style: "Style and notes" };

const yesNo = (v: unknown) => (v === true ? "Yes" : v === false ? "No" : "");
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());

function telHref(phone: string): string {
  return `tel:${phone.replace(/[^\d+]/g, "")}`;
}

/** What a field shows on its card, the way the bartender view words it where it has the field. */
function displayOf(field: AdminEditField, v: StaffEventView, ed: Record<string, unknown>, session: SessionNames): { display: string; href?: string } {
  switch (field) {
    case "event_type":
      return { display: v.eventType };
    case "arrival_time":
      return { display: v.arrival };
    case "client_first_name":
      return { display: splitName(clientFullName(ed, session)).first };
    case "client_last_name":
      return { display: splitName(clientFullName(ed, session)).last };
    case "email": {
      const email = str(ed.email ?? session.email);
      return { display: email, href: email ? `mailto:${email}` : undefined };
    }
    case "client_phone": {
      const phone = str(ed.client_phone ?? session.phone);
      return { display: phone, href: phone ? telHref(phone) : undefined };
    }
    case "team_notes":
      return { display: str(ed.team_notes) };
    case "tip_jar":
      return { display: tipJarValue(tipJarAnswer({ event_data: ed, tip_jar: session.tip_jar, booked_price: session.booked_price })) };
    case "event_name":
      return { display: v.eventName };
    case "event_date":
      return { display: v.date };
    case "bar_service_start":
      return { display: v.serviceStart };
    case "bar_service_end":
      return { display: v.serviceEnd };
    case "guest_count":
      return { display: v.guestCount };
    case "package":
      return { display: v.package };
    case "bartenders":
      return { display: v.bartenders !== null ? String(v.bartenders) : "" };
    case "event_address":
      return { display: v.address, href: v.mapsUrl ?? undefined };
    case "venue_type":
      return { display: v.venueType };
    case "indoor_outdoor":
      return { display: v.barSetting };
    case "bar_on_site":
      return { display: v.barOnSite };
    case "bar_floor_access":
      return { display: v.barFloorAccess };
    case "bar_details":
      return { display: v.barDetails };
    case "parking_info":
      return { display: v.parking };
    case "day_of_contact_name":
      return { display: str(ed.day_of_contact_name) };
    case "day_of_contact_phone": {
      // Admins see the number any time; bartenders only from 48 hours before.
      const phone = str(ed.day_of_contact_phone);
      return { display: phone, href: phone ? telHref(phone) : undefined };
    }
    case "theme":
      return { display: v.theme };
    case "event_colors":
      return { display: v.colors };
    case "allergies":
      return { display: v.allergies.join(", ") || "None" };
    case "special_requests":
      // Team notes have their own row here (staff see the two together).
      return { display: str(ed.special_requests) || "None" };
    case "beer":
    case "wine":
    case "client_providing_beer_wine":
    case "dual_bar_setup":
      return { display: yesNo(ed[field]) };
    default:
      return { display: str(ed[field]) };
  }
}

export function editCards(
  v: StaffEventView,
  ed: Record<string, unknown>,
  session: SessionNames & { pricing_model?: unknown } = {},
  o: { changed?: Iterable<string>; who?: WhoLine[]; clientHref?: string } = {}
): EditCardData[] {
  const changed = changedRows(o.changed ?? []);
  const fieldRow = (field: AdminEditField): EditRow => {
    const s = FIELD_SPECS.find((f) => f.field === field)!;
    const row: EditRow = { label: s.label, ...displayOf(field, v, ed, session), field, kind: s.kind, value: formValue(field, ed, session, v.bartenders), confirm: s.confirm, priced: s.priced };
    if (field === "arrival_time") {
      const byHand = arrivalByHand(ed);
      row.tag = byHand ? "Set by hand" : "Automatic";
      if (byHand) row.reset = { label: "Use automatic", value: "" };
    }
    if (field === "event_type") row.choices = EVENT_TYPE_CHOICES;
    if (field === "tip_jar") {
      row.highlight = tipJarAnswer({ event_data: ed, tip_jar: session.tip_jar, booked_price: session.booked_price }) === null;
      row.confirmNote = tipJarConfirmNote(session.pricing_model);
    }
    if (changed.has(field)) row.changed = true;
    return row;
  };
  const fields = (card: EditCard) => FIELD_SPECS.filter((f) => f.card === card).map((f) => fieldRow(f.field));
  const readOnly = (label: string, display: string, href?: string): EditRow => ({ label, display, href });

  const event = fields("event");
  if (v.teammates.length) event.push(readOnly("Also working", v.teammates.join(", ")));

  // The who is who line goes right under the client's name, only when something applies.
  const clientRows = fields("client");
  if (o.who?.length) {
    const at = clientRows.findIndex((r) => r.field === "client_last_name") + 1;
    clientRows.splice(at, 0, { ...readOnly(WHO_LABEL, o.who.join(" · "), o.clientHref), who: true });
  }

  return [
    { id: "event", title: TITLES.event, rows: event },
    // The who is who lines sit under the client's own details, each a link to the Client tab. No controls here.
    { id: "client", title: TITLES.client, rows: clientRows },
    { id: "location", title: TITLES.location, rows: fields("location") },
    { id: "contact", title: TITLES.contact, rows: [...fields("contact"), readOnly("The Mix Fix", v.mixFixLine, telHref(v.mixFixLine))] },
    { id: "style", title: TITLES.style, rows: fields("style") },
  ];
}
