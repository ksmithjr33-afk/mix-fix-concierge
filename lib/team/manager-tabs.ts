import { isAdminRole, isFullAdmin } from "@/lib/team/roles";
// The admin manager view's tabs, in order. The selected tab is in the address
// (/team/admin/e/<id>?tab=order) so a link can open a specific tab.

// Pickups: the Menu pickup and Ice pickup cards. Agreement: the Agreement card,
// admins and managers (the only roles that get past requireAdmin), right before
// Business. Staff never reach this page, so they never see either tab.
export const MANAGER_TABS = [
  ["details", "Details"],
  ["team", "Team"],
  ["pickups", "Pickups"],
  ["order", "Shopping list"],
  // Was "Client list": the key is still "client", so every old ?tab=client link lands here.
  ["client", "Client"],
  ["dayof", "Day of"],
  ["receipts", "Receipts"],
  ["chat", "Chat"],
  ["agreement", "Agreement"],
] as const;
/** Business, last (after Agreement): admins only (role admin, never managers). */
export const BUSINESS_TAB = ["business", "Business"] as const;
export type ManagerTab = (typeof MANAGER_TABS)[number][0] | (typeof BUSINESS_TAB)[0];

export function isManagerTab(v: unknown): v is ManagerTab {
  return MANAGER_TABS.some(([k]) => k === v) || v === BUSINESS_TAB[0];
}

/** Old spellings of a tab in links people may still have (the Client tab was the Client list tab). */
const TAB_ALIASES: Record<string, ManagerTab> = { client_list: "client", "client-list": "client", clientlist: "client" };

/** The tab a link asks for, with old spellings mapped to today's tab. */
export function tabFromQuery(v: unknown): unknown {
  const k = typeof v === "string" ? v.trim().toLowerCase() : v;
  return typeof k === "string" && k in TAB_ALIASES ? TAB_ALIASES[k] : v;
}

/** The tabs one person sees, in order. */
export function managerTabsFor(role: unknown): readonly (readonly [ManagerTab, string])[] {
  return isFullAdmin(role) ? [...MANAGER_TABS, BUSINESS_TAB] : MANAGER_TABS;
}

/** The tab to build: Business asked for by anyone but an admin falls back to Details. */
export function allowedTab(role: unknown, askedRaw: unknown): ManagerTab {
  const asked = tabFromQuery(askedRaw);
  if (!isManagerTab(asked)) return "details";
  if (asked === BUSINESS_TAB[0] && !isFullAdmin(role)) return "details";
  return asked;
}

/** The manager view link for an event, on a tab. */
export function managerHref(sessionId: string, tab?: ManagerTab): string {
  return `/team/admin/e/${encodeURIComponent(sessionId)}${tab && tab !== "details" ? `?tab=${tab}` : ""}`;
}

/**
 * Where an event link takes someone. Admins land on the manager view (on the
 * Chat tab when the link was to the chat), unless they asked for the bartender
 * view of the event (?as=bartender). Bartenders, and admins in Bartender view
 * (who come back from auth as bartenders), stay on the bartender view: null.
 */
export function eventLanding(staff: { role: string }, sessionId: string, query: { tab?: unknown; as?: unknown }): string | null {
  if (!isAdminRole(staff.role) || query.as === "bartender") return null;
  const tab = tabFromQuery(query.tab);
  return managerHref(sessionId, isManagerTab(tab) ? tab : undefined);
}
