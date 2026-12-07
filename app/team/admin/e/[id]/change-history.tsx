// "See all changes": one quiet link at the bottom of the manager Details that
// opens every change, newest first, one short line per change. No JavaScript:
// a native disclosure, rendered on the server.

import { timeLabel } from "@/lib/team/clock-label";
import type { HistoryEntry } from "@/lib/team/change-history";

export default function ChangeHistory({ entries, timeZone }: { entries: HistoryEntry[]; timeZone: string }) {
  if (entries.length === 0) return null;
  return (
    <details className="px-1 text-sm" data-change-history>
      <summary className="cursor-pointer text-[#9A7049] underline">See all changes</summary>
      <ol className="mt-2 space-y-2">
        {entries.map((e) => (
          <li key={e.id} className="border-t border-[#EDE6DF] pt-2 first:border-0 first:pt-0">
            <p className="text-xs text-[#A39585]">
              {timeLabel(e.at, undefined, timeZone)}
              {e.by ? ` · ${e.by}` : ""}
            </p>
            <ul>
              {e.lines.map((l, i) => (
                <li key={i} className="text-[#2C2420] break-words">
                  {l}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
    </details>
  );
}
