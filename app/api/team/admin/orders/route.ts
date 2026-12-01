import { NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/team/auth";
import { isAdminRole } from "@/lib/team/roles";
import { orderAction } from "@/lib/team/supply-orders-db";

// Order receipts: JSON { action, ... } (see orderAction in lib/team/supply-orders-db.ts).
// Admins and managers; confirm, confirm anyway and reopen are admins only
// (checked again inside orderAction). Staff and clients get 403.
// Reading a receipt calls the AI, so it can take a while.
export const maxDuration = 60;

export async function POST(request: Request) {
  const staff = await getCurrentStaff();
  if (!staff) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  if (!isAdminRole(staff.role)) return NextResponse.json({ error: "Admins and managers only." }, { status: 403 });
  try {
    const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const r = await orderAction(staff, body);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json(r);
  } catch (err) {
    console.error("[orders] action failed:", err);
    return NextResponse.json({ error: "Could not save. Try again." }, { status: 500 });
  }
}
