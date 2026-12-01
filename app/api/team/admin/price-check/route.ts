import { NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/team/auth";
import { confirmPriceCheck, editCheckedPrice } from "@/lib/price-check-db";
import { isAdminRole } from "@/lib/team/roles";

// Price needs a check, admins only. Only about the numbers, never the model.
// POST { sessionId, action: "confirm" }: the price as saved is right; clears the flag.
// POST { sessionId, action: "edit", total, addons_total }: the correct total; clears the flag.
export async function POST(request: Request) {
  const staff = await getCurrentStaff();
  if (!staff) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  if (!isAdminRole(staff.role)) return NextResponse.json({ error: "Admins only." }, { status: 403 });
  const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof b.sessionId !== "string" || !b.sessionId) return NextResponse.json({ error: "Bad request" }, { status: 400 });
  const who = { id: staff.id, name: staff.name };
  try {
    const r = b.action === "edit" ? await editCheckedPrice(b.sessionId, b, who) : b.action === "confirm" ? await confirmPriceCheck(b.sessionId, who) : null;
    if (!r) return NextResponse.json({ error: "Bad request" }, { status: 400 });
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[price-check] save failed:", err);
    return NextResponse.json({ error: "Could not save. Try again." }, { status: 500 });
  }
}
