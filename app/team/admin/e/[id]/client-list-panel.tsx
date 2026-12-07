"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { timeLabel } from "@/lib/team/clock-label";
import RequestCard from "./request-card";

export interface PanelHold {
  id: string;
  kind: "change" | "custom_recipe" | "extra_drinks" | "management";
  asked?: string; // the concierge's note of what was asked
  clientWords?: string; // the client's own words
  source?: string; // "update", "intake", "converted"
  createdAt: string;
  summary: string;
  blocks: string[]; // every change, before and after in full
  listChanges: string;
  price: string;
  priceAmount: number | null;
}

export interface PanelLog {
  id: string;
  at: string;
  action: string;
  reason: string;
  detail: string;
  changes: string;
  by: string;
  dryRun: boolean;
}

const ACTION_LABEL: Record<string, string> = {
  sent: "Sent",
  held: "Held",
  approved: "Approved",
  declined: "Declined",
  not_sent: "Not sent",
};

/**
 * The Client tab: change requests waiting on an admin at the top, then
 * `middle` (who we are working with, the client links, client history, the
 * booking summary), then the client's list now and every send and hold.
 */
export default function ClientListPanel({
  sessionId,
  autoSend,
  holds,
  log,
  listText,
  timeZone,
  middle = null,
  listShown = true,
  version = 0,
  bookedTotal = null,
}: {
  sessionId: string;
  autoSend: boolean;
  holds: PanelHold[];
  log: PanelLog[];
  listText: string;
  timeZone: string;
  middle?: React.ReactNode;
  listShown?: boolean; // false while the client is still planning: no list yet
  version?: number; // the event's version, for Approve on extra drinks
  bookedTotal?: number | null; // for the price choice on Approve
}) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [showList, setShowList] = useState(false);

  const act = async (action: "approve" | "decline" | "review", holdId: string) => {
    setBusy(`${action}:${holdId}`);
    setError("");
    setMessage("");
    try {
      const res = await fetch("/api/team/admin/client-list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, sessionId, holdId }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error ?? "Could not save.");
      setMessage(d.message ?? "Done.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="space-y-4">
    {holds.length > 0 && (
    <section className="bg-[#F5F0EB] rounded-2xl border border-[#DDD5CC] px-4 py-3 sm:px-5 sm:py-4 space-y-3" data-client-requests>
      <h2 className="font-heading text-base font-bold text-[#2C2420]">Client requests waiting ({holds.length})</h2>
      {holds.map((h) => h.kind !== "custom_recipe" ? (
        <RequestCard key={h.id} sessionId={sessionId} hold={h} timeZone={timeZone} version={version} bookedTotal={bookedTotal} onDone={(m) => { setMessage(m); router.refresh(); }} />
      ) : (
        <div key={h.id} className="rounded-xl border border-[#E3C9A0] bg-[#FFF8EC] px-3 py-3 space-y-2">
            <>
              <p className="text-[15px] font-medium text-[#2C2420]">First list held: a drink has a custom recipe</p>
              <p className="text-sm text-[#6B5D52]">Check the recipe and the list, then send it.</p>
              <button type="button" disabled={!!busy} onClick={() => act("review", h.id)} className="rounded-lg bg-[#B5845A] text-white px-4 py-2 text-sm font-medium disabled:opacity-40">
                {busy === `review:${h.id}` ? "Sending..." : "Review and send"}
              </button>
            </>
        </div>
      ))}
    </section>
    )}
      {message && <p className="rounded-xl bg-[#E4EBDF] text-[#55684A] px-3 py-2 text-sm">{message}</p>}
      {error && <p className="text-sm text-[#A0412D]">{error}</p>}

    {middle}

    {listShown && (
    <section className="bg-[#F5F0EB] rounded-2xl border border-[#DDD5CC] px-4 py-3 sm:px-5 sm:py-4 space-y-3" data-client-list>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-heading text-base font-bold text-[#2C2420]">Client shopping list</h2>
        <span className={`text-xs rounded-full px-2 py-0.5 ${autoSend ? "bg-[#E4EBDF] text-[#55684A]" : "bg-[#E8DDD5] text-[#6B5D52]"}`}>
          Auto send {autoSend ? "on" : "off (dry run, nothing goes to the client)"}
        </span>
      </div>

      <button type="button" onClick={() => setShowList((o) => !o)} className="text-sm text-[#B5845A] underline">
        {showList ? "Hide the client's list" : "Show the client's list as it stands"}
      </button>
      {showList && <pre className="whitespace-pre-wrap break-words font-sans text-sm text-[#2C2420] bg-white rounded-xl border border-[#DDD5CC] px-3 py-2">{listText || "Nothing for the client to buy on this package."}</pre>}

      <div>
        <h3 className="text-xs text-[#A39585] uppercase tracking-wide mb-1">Sends and holds</h3>
        {log.length === 0 ? (
          <p className="text-sm text-[#6B5D52]">Nothing yet.</p>
        ) : (
          <ul className="space-y-2">
            {log.map((l) => (
              <li key={l.id} className="text-sm border-t border-[#EDE6DF] pt-2 first:border-0 first:pt-0">
                <p className="text-[#2C2420]">
                  <span className="font-medium">{ACTION_LABEL[l.action] ?? l.action}</span>
                  {l.reason ? ` (${l.reason})` : ""} · {timeLabel(l.at, undefined, timeZone)}
                  {l.by ? ` · ${l.by}` : ""}
                  {l.dryRun ? " · dry run" : ""}
                </p>
                <p className="text-[#6B5D52]">{l.detail}</p>
                {l.changes && <p className="text-[#6B5D52] whitespace-pre-line">{l.changes}</p>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
    )}
    </div>
  );
}
