import type { Metadata } from "next";
import { requireAdmin } from "@/lib/team/auth";
import { getTeamSession } from "@/lib/team/team-sessions";
import { adminEventTitle } from "@/lib/team/event-list";
import { eventData } from "@/lib/team/markets";
import { ORDERS_PATH } from "@/lib/team/supply-orders";
import TeamHeader from "../../../team-header";
import NewOrder from "./new-order";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Add order receipt", robots: { index: false, follow: false } };

// Adding an order receipt: admins and managers. Opened from Orders, or from an
// event's Shopping list tab (?event=<id>), which comes back to that event.
export default async function NewOrderPage({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  const q = await searchParams;
  const eventId = typeof q.event === "string" ? q.event : null;
  await requireAdmin(`${ORDERS_PATH}/new${eventId ? `?event=${encodeURIComponent(eventId)}` : ""}`);
  const session = eventId ? await getTeamSession(eventId) : null;
  const back = session ? { href: `/team/admin/e/${encodeURIComponent(session.id)}?tab=order`, label: "Shopping list" } : { href: ORDERS_PATH, label: "Orders" };
  return (
    <>
      <TeamHeader signedIn admin back={back} />
      <main className="max-w-2xl mx-auto px-4 py-6 space-y-4">
        <div className="px-1">
          <h1 className="font-heading text-2xl font-bold text-[#2C2420]">Add order receipt</h1>
          <p className="text-[15px] text-[#6B5D52]">
            Photos of a paper receipt, screenshots, a PDF, or the text of the order email. One order can cover several events.
            {session ? ` Started from ${adminEventTitle(eventData(session))}.` : ""}
          </p>
        </div>
        <NewOrder eventId={session?.id ?? null} />
      </main>
    </>
  );
}
