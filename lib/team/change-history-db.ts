// The read behind "See all changes" (lib/team/change-history.ts).

import { supabase } from "@/lib/supabase";
import { historyEntries, type HistoryEntry, type HistoryRow } from "@/lib/team/change-history";

export async function changeHistory(sessionId: string): Promise<HistoryEntry[]> {
  const { data, error } = await supabase
    .from("event_updates")
    .select("id, created_at, version, changes, updated_by_name")
    .eq("session_id", sessionId)
    .eq("applied", true)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error || !data) return [];
  return historyEntries(data as HistoryRow[]);
}
