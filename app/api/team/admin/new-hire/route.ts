import { NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/team/auth";
import { setNewHire } from "@/lib/team/pay-db";
import { isFullAdmin } from "@/lib/team/roles";

// Tick or untick New hire on a staff profile: { staffId, on }. Full admins only (never managers).
export async function POST(request: Request) {
  const staff = await getCurrentStaff();
  if (!staff || !isFullAdmin(staff.role)) return NextResponse.json({ error: "Admins only." }, { status: 403 });
  const { staffId, on } = await request.json().catch(() => ({}));
  if (typeof staffId !== "string") return NextResponse.json({ error: "Bad request" }, { status: 400 });
  const r = await setNewHire(staff, staffId, on);
  return r.ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: r.error }, { status: r.status });
}
