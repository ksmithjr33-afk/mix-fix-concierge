// Client requests that wait on an admin, all in one list at the top of the
// manager view's Client tab (client_list_holds). Four kinds:
//   change         inside six days: a drink change, or a list change with auto send on
//   custom_recipe  the first list held for a custom recipe (Review and send)
//   extra_drinks   drinks beyond the package count, at any date
//   management     add ons, discounts, anything off menu (update mode or first planning)
// Before this, extra drinks and management requests only reached GHL. Now each
// one is parked here too, and the admins with alerts on get one text (held for
// quiet hours). The GHL flags and notes stay exactly as they were. Pure.

export type RequestKind = "change" | "custom_recipe" | "extra_drinks" | "management";
export type RequestSource = "update" | "intake" | "converted";

export const KIND_LABEL: Record<RequestKind, string> = {
  change: "Client change request",
  custom_recipe: "First list held: a drink has a custom recipe",
  extra_drinks: "Extra drinks",
  management: "Management request",
};

/** Kinds that text the admins when they are parked. A custom recipe review never texts. */
export const TEXTED_KINDS: RequestKind[] = ["change", "extra_drinks", "management"];

/** Every kind that counts as waiting. */
export const WAITING_KINDS: RequestKind[] = ["change", "custom_recipe", "extra_drinks", "management"];

export const isRequestKind = (v: unknown): v is RequestKind => typeof v === "string" && (WAITING_KINDS as string[]).includes(v);

/** "Client requests waiting: 3" on the admin events page alerts list, or "" when none. */
export function waitingLine(n: number): string {
  return n > 0 ? `Client requests waiting: ${n}` : "";
}

/** What a manager_request line is: drinks beyond the package count, or anything else a manager handles. */
export function managerRequestKind(text: string): "extra_drinks" | "management" {
  return /^(add drinks beyond|client wants to add .*(drink|cocktail|mocktail).*(beyond|package count))/i.test(text.trim()) ? "extra_drinks" : "management";
}

type Msg = { role?: string; content?: unknown };
const text = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x && typeof x === "object" && "text" in x ? String((x as { text: unknown }).text ?? "") : "")).join(" ") : "";
const HANDOFF = /management|manager will|pass(ed)? (that|this|it) along|reach out to you/i;
// System lines and the planning chat's fixed opener are never the client's words.
const CONTEXT = /^CONTEXT\b|^\[|^Hey! I just booked with The Mix Fix/;
const SHORT = /^(yes|no|ok|okay|sure|yep|nope|no thank you|thanks|thank you|that should be all|correct)[.!]*$/i;
// A phone number or email on its own is contact details, never "what the client asked".
const CONTACT = /(\+?\d[\d\s().-]{8,}\d)|([^\s@]+@[^\s@]+\.[a-z]{2,})/i;

/**
 * The client's own words for a request: the last thing the client said before
 * the concierge's last hand off to management that says something (not just
 * "Yes" or "No"). Falls back to the last client message. Never a system line.
 */
export function clientWords(messages: Msg[] | null | undefined): string {
  const list = (messages ?? []).filter((m) => m && (m.role === "user" || m.role === "assistant"));
  const said = (m: Msg) => text(m.content).replace(/\s+/g, " ").trim();
  const isClient = (m: Msg) => m.role === "user" && !!said(m) && !CONTEXT.test(said(m)) && !CONTACT.test(said(m));
  let handoff = -1;
  for (let i = list.length - 1; i >= 0; i--) if (list[i].role === "assistant" && HANDOFF.test(said(list[i]))) { handoff = i; break; }
  const before = (handoff === -1 ? list : list.slice(0, handoff)).filter(isClient);
  const meaningful = [...before].reverse().find((m) => !SHORT.test(said(m)));
  const pick = meaningful ?? before.at(-1);
  return pick ? said(pick).slice(0, 600) : "";
}

/**
 * For a request saved earlier (the conversion): the client message that shares
 * the most words with the concierge's note of it. Falls back to clientWords.
 */
export function wordsFor(messages: Msg[] | null | undefined, note: string): string {
  const words = (t: string) => new Set(t.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  const want = words(note);
  let best = "";
  let score = 0;
  for (const m of messages ?? []) {
    if (m?.role !== "user") continue;
    const t = text(m.content).replace(/\s+/g, " ").trim();
    if (!t || CONTEXT.test(t) || CONTACT.test(t) || SHORT.test(t)) continue;
    const n = [...words(t)].filter((w) => want.has(w)).length;
    if (n > score) [best, score] = [t, n];
  }
  return score > 0 ? best.slice(0, 600) : clientWords(messages);
}

/** The sentences a text gained: what a change added to special requests or team notes. */
export function addedText(before: unknown, after: unknown): string {
  const split = (v: unknown) => String(v ?? "").split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const had = new Set(split(before).map((s) => s.toLowerCase()));
  return split(after).filter((s) => !had.has(s.toLowerCase())).join(" ");
}

/** The admin text when a request is parked: what the client asked, the event, and a link to it. */
export function parkedText(o: { kind: RequestKind; title: string; date: string; asked: string; link: string }): string {
  const asked = o.asked.length > 280 ? `${o.asked.slice(0, 277).trimEnd()}...` : o.asked;
  const lead = o.kind === "extra_drinks" ? "Extra drinks request" : o.kind === "management" ? "Management request" : "Change request";
  return `${lead} for ${o.title} on ${o.date}: ${asked || "see the request"}. Approve or decline: ${o.link}`;
}

/** What the client's page says about a declined request: the reason, in the client's own terms. */
export function declinedLine(o: { asked: string; reason: string }): string {
  const what = o.asked ? `Your request (${o.asked.length > 120 ? `${o.asked.slice(0, 117).trimEnd()}...` : o.asked})` : "Your request";
  return `${what} was declined. ${o.reason.trim().replace(/\.?$/, ".")}`;
}

export const DECLINE_REASON_NEEDED = "Add a short reason. The client sees it on their event page.";
export const HANDLED_NOTE_NEEDED = "Add a note saying what was agreed.";
