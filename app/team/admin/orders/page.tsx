import Link from "next/link";
import type { Metadata } from "next";
import { requireAdmin } from "@/lib/team/auth";
import { canConfirmOrders, listOrders } from "@/lib/team/supply-orders-db";
import { ITEM_COSTS_PATH, NEEDS_LOOK, ORDER_STATUS_LABEL, ORDERS_NOT_READY, ORDERS_PATH, POSSIBLE_DUPLICATE, usd } from "@/lib/team/supply-orders";
import TeamHeader from "../../team-header";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Orders", robots: { index: false, follow: false } };

// Supply order receipts: admins and managers (requireAdmin). Managers add and
// match; only admins confirm. Staff never reach this page.
const card = "rounded-2xl border border-[#DDD5CC] bg-white px-4 py-3";
const tag = "inline-block rounded-full px-2 py-0.5 text-xs font-semibold";
const dayText = (ymd: string | null) => (ymd ? new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }) : "no date");

export default async function OrdersPage() {
  const me = await requireAdmin(ORDERS_PATH);
  const { ready, orders } = await listOrders(me);
  const waiting = orders.filter((o) => o.status === "waiting");
  const drafts = orders.filter((o) => o.status === "draft");
  const done = orders.filter((o) => o.status === "confirmed");
  const admin = canConfirmOrders(me);

  const row = (o: (typeof orders)[number]) => (
    <li key={o.id}>
      <Link href={`${ORDERS_PATH}/${o.id}`} className="flex items-start justify-between gap-3 py-2.5">
        <span className="min-w-0">
          <span className="block text-[15px] font-semibold text-[#2C2420]">{o.storeName || "Store not set"}</span>
          <span className="block text-sm text-[#6B5D52]">
            {dayText(o.orderDate)} · {o.lines} {o.lines === 1 ? "line" : "lines"} · {o.files} {o.files === 1 ? "file" : "files"} · added by {o.createdByName || "someone"}
          </span>
          <span className="mt-1 flex flex-wrap gap-1">
            {o.needsLook && <span className={`${tag} bg-[#FBE3D3] text-[#9A3412]`}>{NEEDS_LOOK}</span>}
            {o.duplicate && <span className={`${tag} bg-[#FEF3C7] text-[#92400E]`}>{POSSIBLE_DUPLICATE}</span>}
          </span>
        </span>
        <span className="shrink-0 text-right tabular-nums text-[15px] text-[#2C2420]">{o.totalCents === null ? "no total" : usd(o.totalCents)}</span>
      </Link>
    </li>
  );

  return (
    <>
      <TeamHeader signedIn admin />
      <main className="max-w-3xl mx-auto px-4 py-6 space-y-4">
        <div className="px-1 flex flex-wrap items-end justify-between gap-2">
          <div>
            <h1 className="font-heading text-2xl font-bold text-[#2C2420]">Orders</h1>
            <p className="text-[15px] text-[#6B5D52]">Supply order receipts. Nothing counts toward costs until an admin confirms.</p>
          </div>
          <div className="flex gap-2">
            {admin && (
              <Link href={ITEM_COSTS_PATH} className="rounded-lg border border-[#DDD5CC] bg-white px-3 py-2 text-sm font-semibold text-[#2C2420]">
                Item costs
              </Link>
            )}
            <Link href={`${ORDERS_PATH}/new`} className="rounded-lg bg-[#2C2420] px-3 py-2 text-sm font-semibold text-white">
              Add order receipt
            </Link>
          </div>
        </div>

        {!ready && <p className={`${card} text-[15px] text-[#9A7049]`}>{ORDERS_NOT_READY}</p>}

        <section className={card} aria-label={ORDER_STATUS_LABEL.waiting}>
          <h2 className="font-heading text-base font-bold text-[#2C2420]">
            {ORDER_STATUS_LABEL.waiting}: {waiting.length}
          </h2>
          {waiting.length ? <ul className="divide-y divide-[#EFE8E0]">{waiting.map(row)}</ul> : <p className="text-sm text-[#6B5D52] py-1">None right now.</p>}
        </section>

        {drafts.length > 0 && (
          <section className={card} aria-label={ORDER_STATUS_LABEL.draft}>
            <h2 className="font-heading text-base font-bold text-[#2C2420]">Not read yet: {drafts.length}</h2>
            <ul className="divide-y divide-[#EFE8E0]">{drafts.map(row)}</ul>
          </section>
        )}

        <section className={card} aria-label={ORDER_STATUS_LABEL.confirmed}>
          <h2 className="font-heading text-base font-bold text-[#2C2420]">{ORDER_STATUS_LABEL.confirmed}</h2>
          {done.length ? <ul className="divide-y divide-[#EFE8E0]">{done.map(row)}</ul> : <p className="text-sm text-[#6B5D52] py-1">None yet.</p>}
        </section>
      </main>
    </>
  );
}
