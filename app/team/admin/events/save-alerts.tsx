import Link from "next/link";
import type { SaveAlerts as Alerts } from "@/lib/unsaved-sessions-db";
import { longDate } from "@/lib/team/time";

function when(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// Top of the admin Staffing page: clients who finished the concierge but did
// not save, and saved events whose date was already past when they booked.
// Renders nothing when there is nothing to check.
export default function SaveAlerts({ alerts }: { alerts: Alerts | null }) {
  if (!alerts || (alerts.unsaved.length === 0 && alerts.pastDate.length === 0 && alerts.stale.length === 0 && alerts.pricePending.length === 0 && (alerts.priceCheck ?? []).length === 0 && (alerts.guestCount ?? []).length === 0 && (alerts.orderWindows ?? []).length === 0 && (alerts.waiting ?? []).length === 0)) return null;
  return (
    <div className="space-y-3" role="alert">
      {alerts.unsaved.length > 0 && (
        <section className="rounded-xl border-2 border-[#B3261E] bg-[#FDECEA] p-4 space-y-2">
          <h2 className="font-semibold text-[#8C1D18]">
            {alerts.unsaved.length === 1 ? "1 client finished the concierge but did not save" : `${alerts.unsaved.length} clients finished the concierge but did not save`}
          </h2>
          <p className="text-sm text-[#6B5D52]">These are missing from every team list. Their conversation is kept. Nothing was sent to them.</p>
          <ul className="text-sm text-[#2C2420] space-y-1">
            {alerts.unsaved.map((u) => (
              <li key={u.sessionId}>
                <span className="font-medium">{u.name}</span> · event {u.eventDate} · finished {when(u.finishedAt)} · session {u.sessionId.slice(0, 8)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {alerts.pricePending.length > 0 && (
        <section className="rounded-xl border-2 border-[#B3261E] bg-[#FDECEA] p-4 space-y-2">
          <h2 className="font-semibold text-[#8C1D18]">
            Price needed: {alerts.pricePending.length} {alerts.pricePending.length === 1 ? "event" : "events"}
          </h2>
          <p className="text-sm text-[#6B5D52]">A client change is saved but could not be priced. Set the new total on the event.</p>
          <ul className="text-sm space-y-1">
            {alerts.pricePending.map((p) => (
              <li key={p.sessionId}>
                <Link href={`/team/admin/e/${p.sessionId}`} className="text-[#B5845A] underline">
                  {p.name}
                </Link>{" "}
                · {p.summary}
              </li>
            ))}
          </ul>
        </section>
      )}
      {(alerts.priceCheck ?? []).length > 0 && (
        <section className="rounded-xl border-2 border-[#B3261E] bg-[#FDECEA] p-4 space-y-2">
          <h2 className="font-semibold text-[#8C1D18]">
            Price needs a check: {alerts.priceCheck.length} {alerts.priceCheck.length === 1 ? "booking" : "bookings"}
          </h2>
          <p className="text-sm text-[#6B5D52]">Saved from the booking, but the package, fee and add ons did not add up to the total. Confirm or edit the price on the event.</p>
          <ul className="text-sm space-y-1">
            {alerts.priceCheck.map((p) => (
              <li key={p.sessionId}>
                {p.submitted ? (
                  <Link href={`/team/admin/e/${p.sessionId}`} className="text-[#B5845A] underline">
                    {p.name}
                  </Link>
                ) : (
                  <span className="font-medium text-[#2C2420]">{p.name}</span>
                )}{" "}
                · {p.reason}
                {!p.submitted && <span className="text-[#6B5D52]"> · the event opens once the client finishes the concierge (session {p.sessionId})</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {(alerts.guestCount ?? []).length > 0 && (
        <section className="rounded-xl border-2 border-[#B3261E] bg-[#FDECEA] p-4 space-y-2">
          <h2 className="font-semibold text-[#8C1D18]">
            Guest count differs from the booking: {alerts.guestCount.length} {alerts.guestCount.length === 1 ? "event" : "events"}
          </h2>
          <p className="text-sm text-[#6B5D52]">The guest count changed but no price change was applied or is pending. Check the total and staffing on the event.</p>
          <ul className="text-sm space-y-1">
            {alerts.guestCount.map((g) => (
              <li key={g.sessionId}>
                <Link href={`/team/admin/e/${g.sessionId}`} className="text-[#B5845A] underline">
                  {g.name}
                </Link>{" "}
                · {g.text}
              </li>
            ))}
          </ul>
        </section>
      )}
      {(alerts.waiting ?? []).length > 0 && (
        <section className={`rounded-xl p-4 space-y-2 ${alerts.waiting.some((w) => w.red) ? "border-2 border-[#B3261E] bg-[#FDECEA]" : "border border-[#E0B04A] bg-[#FFF8EC]"}`} data-waiting-alert>
          <h2 className={`font-semibold ${alerts.waiting.some((w) => w.red) ? "text-[#8C1D18]" : "text-[#2C2420]"}`}>Waiting on the client: {alerts.waiting.length}</h2>
          <p className="text-sm text-[#6B5D52]">Booked, but the client has not finished planning. Events within 14 days are in red. Nothing was sent to them.</p>
          <ul className="text-sm space-y-1">
            {alerts.waiting.map((w) => (
              <li key={w.sessionId} className={w.red ? "text-[#8C1D18]" : ""}>
                <Link href={`/team/admin/e/${w.sessionId}`} className="text-[#B5845A] underline">
                  {w.name}
                </Link>{" "}
                · {w.eventDay ? longDate(w.eventDay) : "no date"}
                {w.daysSinceBooked !== null ? ` · booked ${w.daysSinceBooked === 0 ? "today" : `${w.daysSinceBooked} day${w.daysSinceBooked === 1 ? "" : "s"} ago`}` : ""}
              </li>
            ))}
          </ul>
        </section>
      )}
      {(alerts.orderWindows ?? []).length > 0 && (
        <section className={`rounded-xl p-4 space-y-2 ${alerts.orderWindows.some((o) => o.urgent) ? "border-2 border-[#B3261E] bg-[#FDECEA]" : "border border-[#E0B04A] bg-[#FFF8EC]"}`} data-order-window-alert>
          <h2 className={`font-semibold ${alerts.orderWindows.some((o) => o.urgent) ? "text-[#8C1D18]" : "text-[#2C2420]"}`}>
            Order window needed: {alerts.orderWindows.length} {alerts.orderWindows.length === 1 ? "event" : "events"}
          </h2>
          <p className="text-sm text-[#6B5D52]">Someone on the event has not said when they can receive the order. Events within 5 days are in red.</p>
          <ul className="text-sm space-y-1">
            {alerts.orderWindows.map((o) => (
              <li key={o.sessionId} className={o.urgent ? "text-[#8C1D18]" : ""}>
                <Link href={`/team/admin/e/${o.sessionId}?tab=team`} className="text-[#B5845A] underline">
                  {o.name}
                </Link>{" "}
                · {o.date} · {o.people.join(", ")}
              </li>
            ))}
          </ul>
        </section>
      )}
      {alerts.stale.length > 0 && (
        <section className="rounded-xl border border-[#E0B04A] bg-[#FFF8EC] p-4 space-y-2">
          <h2 className="font-semibold text-[#2C2420]">Possibly stale booking details, check with the client</h2>
          <p className="text-sm text-[#6B5D52]">A repeat client&apos;s new booking arrived with the same details as their earlier event. The booking system may have copied the old ones.</p>
          <ul className="text-sm space-y-1">
            {alerts.stale.map((b) => (
              <li key={b.sessionId}>
                {b.submitted ? (
                  <Link href={`/team/admin/e/${b.sessionId}`} className="text-[#B5845A] underline">
                    {b.name}
                  </Link>
                ) : (
                  <span className="font-medium">{b.name}</span>
                )}{" "}
                · same {b.fields.join(", ")} as their earlier booking · booked {when(b.createdAt)}
                {b.submitted ? "" : " · has not finished the concierge"}
              </li>
            ))}
          </ul>
        </section>
      )}
      {alerts.pastDate.length > 0 && (
        <section className="rounded-xl border border-[#E0B04A] bg-[#FFF8EC] p-4 space-y-2">
          <h2 className="font-semibold text-[#2C2420]">
            {alerts.pastDate.length === 1 ? "1 event was booked with a date that had already passed" : `${alerts.pastDate.length} events were booked with a date that had already passed`}
          </h2>
          <p className="text-sm text-[#6B5D52]">They only show under Past events. Usually the year is wrong. Confirm the date with the client, then fix it on the event.</p>
          <ul className="text-sm space-y-1">
            {alerts.pastDate.map((p) => (
              <li key={p.sessionId}>
                <Link href={`/team/admin/e/${p.sessionId}`} className="text-[#B5845A] underline">
                  {p.name}
                </Link>{" "}
                · saved as {longDate(p.eventDate)} · booked {when(p.submittedAt)}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
