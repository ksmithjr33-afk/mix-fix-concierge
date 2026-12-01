import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/team/auth";
import { orderPage } from "@/lib/team/supply-orders-db";
import { ORDERS_PATH } from "@/lib/team/supply-orders";
import TeamHeader from "../../../team-header";
import OrderReview from "./order-review";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Order", robots: { index: false, follow: false } };

// One order receipt: the files next to the lines, matching, splitting across
// events, and Confirm. Admins and managers; Confirm, Confirm anyway and reopen
// are admins only (the server checks again on every action).
export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const me = await requireAdmin(`${ORDERS_PATH}/${encodeURIComponent(id)}`);
  const page = await orderPage(me, id);
  if (!page) notFound();
  return (
    <>
      <TeamHeader signedIn admin back={{ href: ORDERS_PATH, label: "Orders" }} />
      <main className="max-w-5xl mx-auto px-4 py-6 space-y-4">
        <OrderReview page={page} />
      </main>
    </>
  );
}
