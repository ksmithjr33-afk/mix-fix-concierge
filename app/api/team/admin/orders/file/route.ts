import { NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/team/auth";
import { isAdminRole } from "@/lib/team/roles";
import { orderFileUrl } from "@/lib/team/supply-orders-db";

// One order receipt file: ?order=<id>&file=<id>. Admins and managers only;
// anyone else gets 404. Sends a short lived signed link made after the check.
export async function GET(request: Request) {
  const staff = await getCurrentStaff();
  if (!staff) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  if (!isAdminRole(staff.role)) return NextResponse.json({ error: "That file is not available." }, { status: 404 });
  const url = new URL(request.url);
  const signed = await orderFileUrl(staff, url.searchParams.get("order"), url.searchParams.get("file"));
  if (!signed) return NextResponse.json({ error: "That file is not available." }, { status: 404 });
  return NextResponse.redirect(signed, { status: 302, headers: { "Cache-Control": "no-store" } });
}
