// The tip jar answer, the same everywhere: the manager view, the staff event
// page, the client and planner pages, and the shift texts. Both pricing models.
//
// Where it is stored: event_data.tip_jar once an admin or manager edits it on
// Details (saved through the update path, with sessions.tip_jar kept in step),
// else sessions.tip_jar (the booking webhook and Add event write it), else the
// booked price's tip_jar. Nothing here is a price: the gratuity on a saved
// gratuity event is worked out from booked_price only, so editing the answer
// never changes a total or a gratuity. Tips are optional and go entirely to the
// bar team; no suggested amount anywhere. Pure, no database.

export type TipJarAnswer = boolean | null;

export interface TipJarSource {
  event_data?: Record<string, unknown> | null;
  tip_jar?: boolean | null;
  booked_price?: { tip_jar?: boolean | null } | null;
}

/** true allowed, false not allowed, null nobody answered. */
export function tipJarAnswer(s: TipJarSource): TipJarAnswer {
  const ed = s.event_data ?? {};
  if (typeof ed.tip_jar === "boolean") return ed.tip_jar;
  if (typeof s.tip_jar === "boolean") return s.tip_jar;
  if (typeof s.booked_price?.tip_jar === "boolean") return s.booked_price.tip_jar;
  return null;
}

export const TIP_JAR_RULE = "Tips are optional and go entirely to the bar team.";

/** "Allowed", "Not allowed", "Not answered": the value on its own. */
export function tipJarValue(a: TipJarAnswer): string {
  return a === true ? "Allowed" : a === false ? "Not allowed" : "Not answered";
}

/** "Tip jar: Allowed" for the manager view, the client and planner pages. */
export function tipJarLine(a: TipJarAnswer): string {
  return `Tip jar: ${tipJarValue(a)}`;
}

/** The client's and planner's line: nothing at all until someone answers (never "Not answered"). */
export function clientTipJarLine(a: TipJarAnswer): string {
  return a === null ? "" : tipJarLine(a);
}

/** Staff never see "Not answered": they see "Ask the team". */
export function staffTipJarValue(a: TipJarAnswer): string {
  return a === null ? "Ask the team" : tipJarValue(a);
}

export function staffTipJarLine(a: TipJarAnswer): string {
  return `Tip jar: ${staffTipJarValue(a)}`;
}

/** The confirm step when it is edited: no price moves on either model. */
export function tipJarConfirmNote(pricingModel: unknown): string {
  return pricingModel === "service_fee"
    ? "Changing the tip jar does not change the price."
    : "Changing the tip jar does not change the price or the gratuity.";
}

/** The alert on the admin events list when nobody answered. */
export const TIP_JAR_ALERT = "tip jar not answered";

/**
 * True when the admin events list should flag it: an upcoming event (or one
 * with no date yet) the client finished planning, not calendar only, and
 * nobody answered the tip jar.
 */
export function tipJarAlert(s: TipJarSource & { status?: string | null; calendar_only?: boolean | null }, day: string | null, today: string): boolean {
  if (s.status === "in_progress" || s.calendar_only) return false;
  if (day && day < today) return false;
  return tipJarAnswer(s) === null;
}
