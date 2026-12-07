// "See all changes" at the bottom of the manager Details: every applied
// update, newest first, one short line per change. Admins and managers only
// (the lines can name a price). Pure, no database: the read is in
// change-history-db.ts.

import { consolidateChanges, recapLines, type FieldChange } from "@/lib/event-diff";

export interface HistoryRow {
  id: string;
  created_at: string;
  version?: number | null;
  changes: FieldChange[] | null;
  updated_by_name?: string | null;
}

export interface HistoryEntry {
  id: string;
  at: string; // ISO, formatted on the page
  by: string;
  lines: string[];
}

/**
 * One entry per update, newest first. Inside an entry each change shows once:
 * repeat edits of one field merge, the display only Arrive by line is dropped
 * when the same update set Arrive by by hand, and identical lines collapse.
 */
export function historyEntries(rows: HistoryRow[]): HistoryEntry[] {
  return [...rows]
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || (b.version ?? 0) - (a.version ?? 0))
    .map((r) => {
      const all = r.changes ?? [];
      const byHand = all.some((c) => c.field === "arrival_time");
      const changes = consolidateChanges(all.filter((c) => !(byHand && c.field === "arrive_by")));
      const lines = [...new Set(recapLines(changes, { team: true }).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean))];
      return { id: r.id, at: r.created_at, by: r.updated_by_name ?? "", lines };
    })
    .filter((e) => e.lines.length > 0);
}
