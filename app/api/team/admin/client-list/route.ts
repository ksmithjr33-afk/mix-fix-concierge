import { NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/team/auth";
import { approveHold, declineHold, reviewAndSend } from "@/lib/client-list-actions";
import { approveExtraDrinks, declineRequest, markHandled, previewExtraDrinks } from "@/lib/client-requests-db";
import { isAdminRole } from "@/lib/team/roles";

// The Client tab's requests list, admins and managers:
// { action: "approve", sessionId, holdId, price } for a change held inside six days (price: the usual choice),
// { action: "decline", sessionId, holdId, reason } for any request (the client sees the reason),
// { action: "review", sessionId, holdId } to send the first list of an event with a custom recipe,
// { action: "drinks_preview", sessionId, holdId, note } and { action: "drinks_approve", ..., price, note, version } for extra drinks,
// { action: "handled", sessionId, holdId, note } for a management request.
export async function POST(request: Request) {
  const staff = await getCurrentStaff();
  if (!staff) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  if (!isAdminRole(staff.role)) return NextResponse.json({ error: "Admins only." }, { status: 403 });
  try {
    const body = await request.json().catch(() => ({}));
    const origin = new URL(request.url).origin;
    if (body.action === "drinks_preview") {
      const p = await previewExtraDrinks(body.sessionId, body.holdId, body.note);
      if (!p.ok) return NextResponse.json({ error: p.error }, { status: p.status });
      return NextResponse.json({ ok: true, preview: p.preview });
    }
    const r =
      body.action === "approve"
        ? await approveHold(staff, body.sessionId, body.holdId, origin, body.price)
        : body.action === "decline"
          ? body.kind === "change" || body.kind === undefined
            ? await declineHold(staff, body.sessionId, body.holdId, body.reason)
            : await declineRequest(staff, body.sessionId, body.holdId, body.reason)
          : body.action === "drinks_approve"
            ? await approveExtraDrinks(staff, body.sessionId, body.holdId, { price: body.price, note: body.note, version: body.version, origin })
            : body.action === "handled"
              ? await markHandled(staff, body.sessionId, body.holdId, body.note)
              : body.action === "review"
            ? await reviewAndSend(staff, body.sessionId, body.holdId)
            : { ok: false as const, error: "Bad request", status: 400 };
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json({ ok: true, message: r.message });
  } catch (err) {
    console.error("[team] client list action error:", err);
    return NextResponse.json({ error: "Could not save. Try again." }, { status: 500 });
  }
}
