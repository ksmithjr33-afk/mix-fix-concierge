import Link from "next/link";
import type { Metadata } from "next";
import { requireFullAdmin } from "@/lib/team/auth";
import { itemCosts } from "@/lib/team/supply-orders-db";
import { fmtQty, ITEM_COSTS_PATH, ORDERS_NOT_READY, ORDERS_PATH, usd } from "@/lib/team/supply-orders";
import TeamHeader from "../../team-header";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Item costs", robots: { index: false, follow: false } };

// What each product really cost, from confirmed order receipts. Admins only
// (role admin, never managers or staff), like Business. Prices are before tax
// and fees; each event's actual on Business carries its share of those.
const card = "rounded-2xl border border-[#DDD5CC] bg-white px-4 py-3";
const dayText = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

export default async function ItemCostsPage() {
  const me = await requireFullAdmin(ITEM_COSTS_PATH);
  const data = (await itemCosts(me))!;
  return (
    <>
      <TeamHeader signedIn admin back={{ href: "/team/admin/business", label: "Business" }} />
      <main className="max-w-4xl mx-auto px-4 py-6 space-y-4">
        <div className="px-1">
          <h1 className="font-heading text-2xl font-bold text-[#2C2420]">Item costs</h1>
          <p className="text-[15px] text-[#6B5D52]">
            Prices paid on confirmed <Link href={ORDERS_PATH} className="text-[#B5845A] underline">order receipts</Link>, before tax and fees. Tap a row to see every purchase.
          </p>
        </div>
        {!data.ready && <p className={`${card} text-[15px] text-[#9A7049]`}>{ORDERS_NOT_READY}</p>}
        {data.ready && data.rows.length === 0 && <p className={`${card} text-[15px] text-[#6B5D52]`}>No confirmed orders yet.</p>}
        <ul className="space-y-2">
          {data.rows.map((r) => (
            <li key={r.id} className={card}>
              <details>
                <summary className="cursor-pointer list-none">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block text-[15px] font-semibold text-[#2C2420]">{r.product}</span>
                      <span className="block text-sm text-[#6B5D52]">{[r.brand, r.size, r.store].filter(Boolean).join(" · ") || "No brand, size, or store yet"}</span>
                    </span>
                    <span className="text-right tabular-nums text-[15px] text-[#2C2420]">
                      Last {usd(r.lastCents)} · Average {usd(r.averageCents)}
                      <span className="block text-sm text-[#6B5D52]">
                        {r.perUnit ? `${r.perUnit} · ` : ""}
                        Bought {r.times} {r.times === 1 ? "time" : "times"}, last {dayText(r.lastOn)}
                      </span>
                    </span>
                  </div>
                  {r.alert && <p className="mt-1 text-sm font-semibold text-[#9A3412]">{r.alert}</p>}
                </summary>
                <table className="mt-2 w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wide text-[#6B5D52]">
                      <th className="py-1">Date</th>
                      <th className="py-1">Store</th>
                      <th className="py-1 text-right">Qty</th>
                      <th className="py-1 text-right">Each</th>
                      <th className="py-1 text-right">Order</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EFE8E0]">
                    {r.purchases.map((p, i) => (
                      <tr key={`${p.orderId}-${i}`}>
                        <td className="py-1">{dayText(p.orderDate)}</td>
                        <td className="py-1">{p.store || "Not set"}</td>
                        <td className="py-1 text-right tabular-nums">{fmtQty(p.quantity)}</td>
                        <td className="py-1 text-right tabular-nums">{usd(p.unitCents)}</td>
                        <td className="py-1 text-right">
                          <Link href={p.href} className="text-[#B5845A] underline">
                            Open
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}
