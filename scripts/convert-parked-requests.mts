// One time: every client request parked before the Client tab's requests list
// existed becomes a request card there (client_list_holds), for events today
// or later:
//   - extra drinks rows (an unapplied event_updates row with manager_request)
//   - management requests from update mode (change_approval_needed rows)
//   - management requests flagged at first planning (event_data.change_approval_needed)
// No texts (these are not new), no GHL, no change to the event. A repeat run
// adds nothing (one card per update row, one intake card per event). The same
// request saved twice (the same words on the same event) becomes one card.
// Needs supabase/migrations/20270112_requests_and_sheet_moves.sql first.
//
//   Dry run (default, writes nothing):
//     node --no-warnings --env-file=.env.local scripts/convert-parked-requests.mts
//   Write it:
//     node --no-warnings --env-file=.env.local scripts/convert-parked-requests.mts --confirm

import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
    return nextResolve(specifier, context);
  },
});
process.env.TIMING_LOG = "0";

const { supabase } = await import("../lib/supabase.ts");
const { eventDay, chicagoToday } = await import("../lib/team/time.ts");
const { addedText, managerRequestKind, wordsFor } = await import("../lib/client-requests.ts");

const confirm = process.argv.includes("--confirm");
const today = chicagoToday();

type Change = { field: string; old?: unknown; new?: unknown };
type UpdateRow = { id: string; session_id: string; version: number; created_at: string; applied: boolean; change_approval_needed?: boolean | null; summary?: string | null; changes: Change[] | null };
type Session = { id: string; name: string | null; status: string; event_date: string | null; event_data: Record<string, unknown> | null; submitted_at?: string | null };

async function all<T>(table: string, cols: string): Promise<T[]> {
  const out: T[] = [];
  for (let f = 0; ; f += 1000) {
    const { data, error } = await supabase.from(table).select(cols).range(f, f + 999);
    if (error) throw error;
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) break;
  }
  return out;
}

const sessions = await all<Session>("sessions", "id, name, status, event_date, event_data, submitted_at");
const S = new Map(sessions.map((s) => [s.id, s]));
const day = (id: string) => {
  const s = S.get(id);
  return s ? (eventDay(s.event_data?.event_date ?? s.event_date) ?? "") : "";
};
const upcoming = (id: string) => day(id) >= today;
const first = (id: string) => String(S.get(id)?.event_data?.client_name ?? S.get(id)?.name ?? "Client").trim().split(/\s+/)[0];

const updates = (await all<UpdateRow>("event_updates", "id, session_id, version, created_at, applied, change_approval_needed, summary, changes")).filter((r) => upcoming(r.session_id));
const { data: logRows } = await supabase.from("conversation_logs").select("session_id, messages, update_messages").in("session_id", [...new Set([...updates.map((u) => u.session_id), ...sessions.map((s) => s.id)])].slice(0, 1000));
const logs = new Map(((logRows ?? []) as { session_id: string; messages?: unknown[]; update_messages?: unknown[] }[]).map((l) => [l.session_id, l]));
const { data: existing, error: holdsError } = await supabase.from("client_list_holds").select("update_id, session_id, source, kind");
const migrated = !holdsError || !/update_id|source/.test(holdsError.message);
const haveUpdate = new Set(((existing ?? []) as { update_id?: string | null }[]).map((h) => h.update_id).filter(Boolean));
const haveIntake = new Set(((existing ?? []) as { session_id: string; source?: string | null; kind: string }[]).filter((h) => h.source === "intake" && h.kind === "management").map((h) => h.session_id));

type Card = { sessionId: string; kind: "extra_drinks" | "management"; source: "converted" | "intake"; asked: string; words: string; createdAt: string; updateId: string | null; partial: Record<string, unknown> | null; baseVersion: number | null; from: string };
const cards: Card[] = [];
const skipped: string[] = [];
const seen = new Set<string>();
const add = (c: Card) => {
  // Extra drinks saved twice the same day is one request.
  const key = c.kind === "extra_drinks" ? `${c.sessionId}|extra|${c.createdAt.slice(0, 10)}` : `${c.sessionId}|${c.kind}|${c.asked.trim().toLowerCase()}`;
  if (seen.has(key)) return skipped.push(`${first(c.sessionId)}, ${day(c.sessionId)}: the same ${c.kind === "extra_drinks" ? "extra drinks" : "management"} request again (${c.createdAt.slice(0, 10)}), one card kept`);
  seen.add(key);
  if (c.updateId && haveUpdate.has(c.updateId)) return skipped.push(`${first(c.sessionId)}, ${day(c.sessionId)}: already a card`);
  if (c.source === "intake" && haveIntake.has(c.sessionId)) return skipped.push(`${first(c.sessionId)}, ${day(c.sessionId)}: already an intake card`);
  cards.push(c);
};

for (const r of [...updates].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
  const changes = r.changes ?? [];
  const log = logs.get(r.session_id);
  if (!r.applied) {
    const texts = changes.filter((c) => c.field === "manager_request").map((c) => String(c.new ?? "").trim()).filter(Boolean);
    if (texts.length > 0) {
      const kind = texts.some((t) => managerRequestKind(t) === "extra_drinks") ? "extra_drinks" : "management";
      const wanted = changes.find((c) => c.field === "signature_drinks")?.new;
      add({ sessionId: r.session_id, kind, source: "converted", asked: texts.join("\n"), words: wordsFor((log?.update_messages ?? []) as never, texts.join(" ")), createdAt: r.created_at, updateId: r.id, partial: kind === "extra_drinks" && Array.isArray(wanted) ? { signature_drinks: wanted } : null, baseVersion: r.version, from: "update mode" });
    }
  }
  if (r.change_approval_needed) {
    // Only what this change added to the notes, not the whole text.
    const added = changes.filter((c) => c.field === "team_notes" || c.field === "special_requests").map((c) => addedText(c.old, c.new)).filter(Boolean).join(" ");
    const asked = added || String(r.summary ?? "").trim() || "The client asked for something our team has to decide.";
    add({ sessionId: r.session_id, kind: "management", source: "converted", asked, words: wordsFor((log?.update_messages ?? []) as never, asked), createdAt: r.created_at, updateId: r.id, partial: null, baseVersion: r.version, from: "update mode" });
  }
}
for (const s of sessions) {
  const ed = s.event_data ?? {};
  if (!upcoming(s.id) || !/^(yes|true)$/i.test(String(ed.change_approval_needed ?? ""))) continue;
  const asked = [ed.special_requests, ed.team_notes].map((v) => String(v ?? "").trim()).filter(Boolean).join("\n") || "The client asked for something our team has to decide.";
  add({ sessionId: s.id, kind: "management", source: "intake", asked, words: wordsFor((logs.get(s.id)?.messages ?? []) as never, asked), createdAt: s.submitted_at ?? new Date().toISOString(), updateId: null, partial: null, baseVersion: 1, from: "first planning" });
}

const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 3)}...` : t).replace(/\s+/g, " ");
console.log(`${confirm ? "CONVERTING" : "DRY RUN (nothing written)"}: ${cards.length} request cards, events from ${today} on\n`);
for (const c of cards.sort((a, b) => day(a.sessionId).localeCompare(day(b.sessionId)))) {
  console.log(`${first(c.sessionId)}, event ${day(c.sessionId)} · ${c.kind === "extra_drinks" ? "Extra drinks" : "Management request"} · from ${c.from} · asked ${c.createdAt.slice(0, 10)}`);
  console.log(`   Client said: ${c.words ? `"${cut(c.words, 200)}"` : "(no words found in the chat)"}`);
  console.log(`   Note:        ${cut(c.asked, 200)}`);
  if (c.kind === "extra_drinks") console.log(`   Drinks kept for Approve: ${c.partial ? (c.partial.signature_drinks as { name?: string }[]).map((d) => d.name).join(", ") : "none saved with the request (Approve adds what the note names)"}`);
}
if (skipped.length) console.log(`\nSkipped:\n${skipped.map((s) => `   ${s}`).join("\n")}`);
if (!migrated) console.log("\nThe migration has not been run yet: run supabase/migrations/20270112_requests_and_sheet_moves.sql before --confirm.");

if (confirm) {
  if (!migrated) process.exit(1);
  let made = 0;
  for (const c of cards) {
    const { error } = await supabase.from("client_list_holds").insert({
      session_id: c.sessionId,
      kind: c.kind,
      status: "pending",
      asked: c.asked.slice(0, 2000),
      summary: c.asked.slice(0, 500),
      client_words: c.words.slice(0, 600) || null,
      source: c.source,
      update_id: c.updateId,
      partial: c.partial,
      base_version: c.baseVersion,
      created_at: c.createdAt,
      admin_texted_at: new Date().toISOString(), // never texted: these are not new
    });
    if (error) console.error(`   ${first(c.sessionId)}, ${day(c.sessionId)}: ${error.message}`);
    else made++;
  }
  console.log(`\nMade ${made} of ${cards.length} request cards.`);
}
