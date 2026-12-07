// "Who we are working with" on the Client tab, and the one who is who line on
// Details. Layout only: nothing here saves. The dropdown opens on what the
// event already has (a planner, a host, or the client), so every existing
// event keeps its booking holder, host, planners and settings. Pure.

import type { WhoLine } from "@/lib/team/edit-cards";
import { whoLines } from "@/lib/team/edit-cards";

export type WorkingWith = "client" | "planner" | "host";

export const WORKING_WITH_CHOICES: { value: WorkingWith; label: string }[] = [
  { value: "client", label: "The client" },
  { value: "planner", label: "A planner" },
  { value: "host", label: "A host" },
];

export interface WhoSource {
  ready?: boolean;
  holder: "client" | "planner";
  host: { name: string } | null;
  planners: { name: string; phone: string }[];
  surprise?: { on: boolean } | null;
}

/** Where the dropdown opens: a planner when one is on the event or holds it, else a host when named, else the client. */
export function workingWith(d: WhoSource): WorkingWith {
  if (d.holder === "planner" || d.planners.length > 0) return "planner";
  if (d.host?.name) return "host";
  return "client";
}

/** The Details line under Client: only what applies, nothing at all for a plain client booking. */
export function whoLinesFor(d: WhoSource | null): WhoLine[] {
  if (!d) return [];
  return whoLines({
    planners: d.planners.map((p) => p.name || p.phone).filter(Boolean),
    host: d.host?.name ?? "",
    plannerHolds: d.holder === "planner",
    surprise: !!d.surprise?.on,
  });
}
