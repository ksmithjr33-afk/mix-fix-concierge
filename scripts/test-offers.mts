// Ranked shift offers: the daytime clock across quiet hours, nights, weekends,
// time zones and a clock change; who is eligible and why someone is skipped;
// the order (tier, then rank, the head start, tier windows, one tier wider on
// multi bartender events); taking an offer is a request that holds a spot
// until an admin or manager approves or passes (two requesting at once,
// withdraw, the 2 hour reminder, red after 4 daytime hours, the requested
// rate as the pay floor, the notes for a wedding, over 150 guests and an all
// Developing team); assign by hand; skip, pause, resume, stop; no
// response recorded apart from declines; the one "nobody took it" text to
// every admin and manager with alerts on; Automatic (Order reviewed, the start
// days, no count on file); the posted shift way kept; the offer order on the
// Scorecard (admins change, managers view, never your own record, history,
// new hires, Not placed yet); and what staff can see. Real code against the
// in-memory database.
// Run: node --no-warnings scripts/test-offers.mts

import { addDays, check, done, texts, textsTo } from "./team-harness.mts";

const { db } = await import("./fake-supabase.mts");
const time = await import("../lib/team/time.ts");
const of = await import("../lib/team/offers.ts");
const odb = await import("../lib/team/offers-db.ts");
const sodb = await import("../lib/team/scorecard-offers-db.ts");
const rk = await import("../lib/team/scorecard-ranks.ts");
const rdb = await import("../lib/team/scorecard-ranks-db.ts");
const adb = await import("../lib/team/assignments-db.ts");
const sdb = await import("../lib/team/shifts-db.ts");
const avdb = await import("../lib/team/availability-db.ts");

const CT = "America/Chicago";
const PT = "America/Los_Angeles";
const at = (day: string, hh: number, mm = 0, tz = CT) => time.zonedInstant(day, hh * 60 + mm, tz);
const M = 60_000;
const local = (d: Date, tz = CT) => new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", minute: "2-digit", hourCycle: "h23" }).format(d);

// ===== 1. The daytime clock =====
const MON = "2027-04-05"; // a Monday
check("Daytime is 9:00 AM up to 8:00 PM in the market", !of.inDaytime(at(MON, 8, 59), CT) && of.inDaytime(at(MON, 9), CT) && of.inDaytime(at(MON, 19, 59), CT) && !of.inDaytime(at(MON, 20), CT));
check("30 daytime minutes from 7:45 PM is 9:15 AM the next morning", of.addDaytime(at(MON, 19, 45), 30, CT).getTime() === at(addDays(MON, 1), 9, 15).getTime());
check("From 10:00 PM (quiet hours) the clock starts at 9:00 AM: 9:30 AM", of.addDaytime(at(MON, 22), 30, CT).getTime() === at(addDays(MON, 1), 9, 30).getTime());
check("From 6:00 AM the clock starts at 9:00 AM the same day", of.addDaytime(at(MON, 6), 30, CT).getTime() === at(MON, 9, 30).getTime());
check("3 daytime hours from 6:00 PM: 2 hours today, the last hour carries to 10:00 AM the next day", of.addDaytime(at(MON, 18), 180, CT).getTime() === at(addDays(MON, 1), 10).getTime());
check("A delay ending exactly at 8:00 PM rolls to 9:00 AM (never sent at 8)", of.addDaytime(at(MON, 19, 30), 30, CT).getTime() === at(addDays(MON, 1), 9).getTime());
const FRI = "2027-04-09";
check("Weekends count like any day: Friday 7:00 PM plus 3 hours is Saturday 11:00 AM", local(of.addDaytime(at(FRI, 19), 180, CT)) === "Sat 11:00");
check("Daytime between Friday 7:00 PM and Saturday 10:00 AM is 120 minutes", of.daytimeBetween(at(FRI, 19), at(addDays(FRI, 1), 10), CT) === 120);
check("Pacific time: 7:45 PM in Los Angeles plus 30 is 9:15 AM Los Angeles time", local(of.addDaytime(at(MON, 19, 45, PT), 30, PT), PT) === "Tue 09:15");
check("The same instant is daytime in Los Angeles but quiet hours in Dallas", of.inDaytime(at(MON, 19, 30, PT), PT) && !of.inDaytime(at(MON, 19, 30, PT), CT));
const DST = "2027-03-13"; // the Saturday before clocks go forward
check("Across the clock change: Saturday 7:30 PM plus 60 is Sunday 9:30 AM local", local(of.addDaytime(at(DST, 19, 30), 60, CT)) === "Sun 09:30");
const step = (due: Date) => ({ status: "planned", due_at: due.toISOString(), due_wide_at: null });
check("A due offer goes out at any hour, quiet hours included (9:30 PM, 2:00 AM)", of.sendNow(step(at(MON, 20, 30)), 1, at(MON, 21, 30)) && of.sendNow(step(at(MON, 2)), 1, at(MON, 2)) && of.sendNow(step(at(MON, 7)), 1, at(MON, 7, 59)));
check("An offer not due yet waits", !of.sendNow(step(at(MON, 9)), 1, at(MON, 8, 59)));
check("Nothing goes out once every spot is taken", !of.sendNow(step(at(MON, 9)), 0, at(MON, 10)));

// ===== 2. Who is eligible (pure) =====
const EV: import("../lib/team/offers.ts").EventFit = { market: "dallas", day: "2027-04-17", wedding: false, guests: 100, bartenders: 1 };
const NOBUSY = { unavailable: new Set<string>(), onEvent: new Set<string>(), sameDay: new Set<string>(), overlapping: new Set<string>(), certIssue: {} as Record<string, string> };
const cand = (o: Partial<import("../lib/team/offers.ts").Candidate> = {}) => ({ id: "p", name: "P", role: "bartender", active: true, in_offers: false, markets: ["dallas"], off_weekdays: [], weddings: true, solo: null, ...o });
check("Bartenders are always in offers; admins and managers only when switched on; bar backs, servers and helpers never", of.includedInOffers({ role: "bartender" }) && of.includedInOffers({ role: "admin", in_offers: true }) && of.includedInOffers({ role: "manager", in_offers: true }) && !of.includedInOffers({ role: "manager", in_offers: false }) && ["bar_back", "server", "event_helper"].every((role) => !of.includedInOffers({ role, in_offers: true })));
check("Eligible: same market, active, free, fits", of.skipReason(cand(), EV, NOBUSY) === null);
check("Skipped: another market", of.skipReason(cand({ markets: ["austin"] }), EV, NOBUSY) === "Not in this market");
check("Skipped: not active", of.skipReason(cand({ active: false }), EV, NOBUSY) === "Not active");
check("Skipped: a date marked off", of.skipReason(cand(), EV, { ...NOBUSY, unavailable: new Set(["p"]) }) === "Off that day");
check("Skipped: a weekday they never work", of.skipReason(cand({ off_weekdays: [of.weekdayOf(EV.day!)] }), EV, NOBUSY) === "Never works Saturdays");
check("Skipped: on an overlapping event", of.skipReason(cand(), EV, { ...NOBUSY, overlapping: new Set(["p"]) }) === "On another event at that time");
check("Skipped: already on an event that day (whatever the times)", of.skipReason(cand(), EV, { ...NOBUSY, sameDay: new Set(["p"]) }) === "Already on an event that day" && of.skipReason(cand(), EV, { ...NOBUSY, sameDay: new Set(["p"]), overlapping: new Set(["p"]) }) === "Already on an event that day");
check("Skipped: certification (only passed in while enforced)", of.skipReason(cand(), EV, { ...NOBUSY, certIssue: { p: "TABC missing" } }) === "TABC missing");
check("Skipped: weddings no on a wedding", of.skipReason(cand({ weddings: false }), { ...EV, wedding: true }, NOBUSY) === "Not set for weddings" && of.skipReason(cand({ weddings: false }), EV, NOBUSY) === null);
check("Guest fit, one bartender: their solo number against all guests", of.skipReason(cand({ solo: 80 }), EV, NOBUSY) === "100 guests, solo number 80" && of.skipReason(cand({ solo: 100 }), EV, NOBUSY) === null);
check("Guest fit, more bartenders: guests divided by bartenders", of.skipReason(cand({ solo: 90 }), { ...EV, guests: 200, bartenders: 2 }, NOBUSY) === "100 guests per bartender, solo number 90" && of.skipReason(cand({ solo: 100 }), { ...EV, guests: 200, bartenders: 2 }, NOBUSY) === null);
check("A blank solo number means no limit", of.skipReason(cand({ solo: null }), { ...EV, guests: 900 }, NOBUSY) === null);

// ===== 3. The order (pure) =====
const R = (staffId: string, grp: 0 | 1 | 2, rank: number) => ({ staffId, grp, rank });
const S = { headStartMin: 30, windowMin: 180 };
const T0 = at(MON, 10);
const one = of.planTimes([R("d1", 2, 1), R("c1", 1, 1), R("t2", 0, 2), R("t1", 0, 1), R("c2", 1, 2)], T0, 1, S, CT);
const due = (p: import("../lib/team/offers.ts").Planned[], id: string) => p.find((x) => x.staffId === id)!;
check("Order: by tier, then by rank", one.map((p) => p.staffId).join(",") === "t1,t2,c1,c2,d1");
check("Top goes first with a 30 minute head start between ranks", due(one, "t1").dueAt.getTime() === T0.getTime() && due(one, "t2").dueAt.getTime() === T0.getTime() + 30 * M);
check("Core starts when Top's 3 hour window ends, staggered the same way", due(one, "c1").dueAt.getTime() === at(MON, 13).getTime() && due(one, "c2").dueAt.getTime() === at(MON, 13, 30).getTime());
check("Developing starts when Core's window ends (6 daytime hours in)", due(one, "d1").dueAt.getTime() === at(MON, 16).getTime());
check("One spot: no wider timing", one.every((p) => p.dueWideAt === null));
const two = of.planTimes([R("t1", 0, 1), R("t2", 0, 2), R("c1", 1, 1), R("c2", 1, 2), R("d1", 2, 1)], T0, 2, S, CT);
check("Two spots: the other spots open one tier wider, Core staggered right after Top", due(two, "c1").dueWideAt?.getTime() === T0.getTime() + 60 * M && due(two, "c2").dueWideAt?.getTime() === T0.getTime() + 90 * M);
check("Two spots: the first spot keeps its order (Core's one spot time is unchanged)", due(two, "c1").dueAt.getTime() === at(MON, 13).getTime());
check("Two spots: Developing opens when the wider window ends", due(two, "d1").dueWideAt?.getTime() === at(MON, 13).getTime());
check("With two open the wider time counts; with one open, the one spot order", of.effectiveDue({ due_at: at(MON, 13).toISOString(), due_wide_at: at(MON, 11).toISOString() }, 2).getTime() === at(MON, 11).getTime() && of.effectiveDue({ due_at: at(MON, 13).toISOString(), due_wide_at: at(MON, 11).toISOString() }, 1).getTime() === at(MON, 13).getTime());
const big = of.planTimes([1, 2, 3, 4, 5, 6, 7].map((n) => R(`t${n}`, 0, n)).concat([R("c1", 1, 1)]), T0, 1, S, CT);
check("A tier bigger than its window: the next tier waits for the last head start", due(big, "c1").dueAt.getTime() === T0.getTime() + 210 * M);
check("An empty tier takes no time", of.planTimes([R("c1", 1, 1)], T0, 1, S, CT)[0].dueAt.getTime() === T0.getTime());
const late = of.planTimes([R("t1", 0, 1), R("t2", 0, 2), R("c1", 1, 1)], at(MON, 19, 50), 1, S, CT);
check("Started at 7:50 PM: rank 1 at 7:50, rank 2 after quiet hours at 9:20 AM, Core 3 daytime hours after the start", local(due(late, "t1").dueAt) === "Mon 19:50" && local(due(late, "t2").dueAt) === "Tue 09:20" && local(due(late, "c1").dueAt) === "Tue 11:50");
const night = of.planTimes([R("t1", 0, 1), R("t2", 0, 2)], at(MON, 22), 1, S, CT);
check("Started in quiet hours: the first offer goes right away; the head start after it counts daytime only", local(due(night, "t1").dueAt) === "Mon 22:00" && local(due(night, "t2").dueAt) === "Tue 09:30");
const twoAm = of.planTimes([R("t1", 0, 1), R("t2", 0, 2), R("c1", 1, 1)], at(MON, 2), 2, S, CT);
check("Started at 2:00 AM with two spots: the first offer goes at 2:00 AM, the rest on the daytime clock", local(due(twoAm, "t1").dueAt) === "Mon 02:00" && local(due(twoAm, "t2").dueAt) === "Mon 09:30" && local(due(twoAm, "c1").dueWideAt!) === "Mon 10:00");
check("Apart from that first offer, every planned time is daytime", [...one, ...two, ...big, ...late, ...night, ...twoAm].filter((p) => !(p.staffId === "t1" && (p === night[0] || p === twoAm[0]))).every((p) => of.inDaytime(p.dueAt, CT) && (!p.dueWideAt || of.inDaytime(p.dueWideAt, CT))));

// ===== 4. Request notes (pure) =====
const base = { wedding: false, guests: 100, holdOverGuests: 150, bartenders: 1, spots: 1, claims: [], teamApproved: false, developing: false };
check("No notes on an ordinary request", of.requestNotes(base).length === 0);
check("A wedding is noted", of.requestNotes({ ...base, wedding: true }).join() === "Wedding");
check("Over 150 guests is noted; exactly 150 is not", of.requestNotes({ ...base, guests: 151 }).join() === "Over 150 guests" && of.requestNotes({ ...base, guests: 150 }).length === 0);
check("Two bartenders, the last spot, all Developing: noted", of.requestNotes({ ...base, bartenders: 2, spots: 2, claims: [{ developing: true }], developing: true }).join() === "Every spot would be Developing");
check("...not when someone outside Developing took a spot, was on before, or it is not the last spot", of.requestNotes({ ...base, bartenders: 2, spots: 2, claims: [{ developing: false }], developing: true }).length === 0 && of.requestNotes({ ...base, bartenders: 2, spots: 2, claims: [{ developing: true }], developing: true, teamApproved: true }).length === 0 && of.requestNotes({ ...base, bartenders: 2, spots: 2, claims: [], developing: true }).length === 0);
check("Several notes together", of.requestNotes({ ...base, wedding: true, guests: 200 }).join(", ") === "Wedding, Over 150 guests");
check("The assign on accept setting is gone: approval is always required", !("assignOnAccept" in of.readOfferSettings({ assignOnAccept: true })) && !("assignOnAccept" in of.OFFER_DEFAULTS));

// ===== 5. Settings =====
const defaults = of.readOfferSettings(null);
check("Defaults: 30 minute head start, 3 hour window, 150 guests, 30 days, every market Suggest", defaults.headStartMin === 30 && defaults.windowMin === 180 && defaults.holdOverGuests === 150 && defaults.startDaysBefore === 30 && Object.values(defaults.modes).every((m) => m === "suggest"));
check("Automatic without Order reviewed reads as Suggest", of.readOfferSettings({ modes: { dallas: "automatic" } }).modes.dallas === "suggest");
const noAuto = of.validateOfferSettings({ headStartMin: 30, windowMin: 180, startDaysBefore: 30, modes: { dallas: "automatic" } }, defaults);
check("A market cannot be switched to Automatic until its order is reviewed", !noAuto.ok && noAuto.error.includes("Order reviewed"));
const reviewed = { ...defaults, reviewed: { dallas: { by: "Kenneth Smith", at: "2027-04-01T15:00:00Z" } } };
const yesAuto = of.validateOfferSettings({ headStartMin: 30, windowMin: 180, startDaysBefore: 30, modes: { dallas: "automatic" } }, reviewed);
check("...and can once it is", yesAuto.ok && yesAuto.value.modes.dallas === "automatic" && yesAuto.value.modes.austin === "suggest");

// ===== The database =====
const admin = { id: "a1", name: "Kenneth Smith", phone: "+12145550100", role: "admin", active: true, alerts: true, markets: ["dallas"], in_offers: false };
const admin2 = { id: "a2", name: "Riley Admin", phone: "+12145550101", role: "admin", active: true, alerts: false, markets: ["dallas"], in_offers: true };
const mgr = { id: "m1", name: "Alex Rivera", phone: "+12145550102", role: "manager", active: true, alerts: true, markets: ["dallas"], in_offers: false };
const mgrBar = { id: "m2", name: "Robin Hale", phone: "+12145550103", role: "manager", active: true, alerts: false, markets: ["dallas"], in_offers: true };
const mgrQuiet = { id: "m3", name: "Jesse Quiet", phone: "+12145550104", role: "manager", active: true, alerts: false, markets: ["dallas"], in_offers: false };
const B = (id: string, name: string, n: number, extra: Record<string, unknown> = {}) => ({ id, name, phone: `+1214555${String(2000 + n)}`, role: "bartender", active: true, alerts: false, markets: ["dallas"], in_offers: false, off_weekdays: [], ...extra });
const t1 = B("t1", "Tara Top", 1);
const t2 = B("t2", "Toby Top", 2);
const c1 = B("c1", "Cora Core", 3);
const c2 = B("c2", "Cal Core", 4);
const d1 = B("d1", "Dana Dev", 5);
const d2 = B("d2", "Dev Dean", 6);
const x1 = B("x1", "Austin Only", 7, { markets: ["austin"] });
const srv = { ...B("s1", "Pat Server", 8), role: "server" };
const PEOPLE = [admin, admin2, mgr, mgrBar, mgrQuiet, t1, t2, c1, c2, d1, d2, x1, srv];
const rank = (staff_id: string, tier: string, position: number, extra: Record<string, unknown> = {}) => ({ staff_id, tier, position, solo_guests: null, weddings: true, note: "", placed: true, ...extra });
const RANKS = () => [rank("t1", "top", 1), rank("t2", "top", 2), rank("c1", "core", 1), rank("c2", "core", 2), rank("m2", "core", 3), rank("a2", "core", 4), rank("d1", "developing", 1), rank("d2", "developing", 2), rank("x1", "top", 3)];

const DAY0 = "2027-04-17";
const dayN = (n: number) => addDays(DAY0, n);
const ev = (id: string, day: string, extra: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({
  id,
  status: "submitted",
  version: 1,
  event_date: day,
  team_market: "dallas",
  team_market_source: "admin",
  package_type: "Full Bar",
  ...more,
  event_data: { client_name: "Justin Reyes", event_type: "Birthday", event_date: day, bar_service_start: "6:00pm", bar_service_end: "10:00pm", event_address: "1 Main St, Dallas, TX", guest_count: 100, package: "Full Bar", bartenders: 1, ...extra },
});

const TABLES = [
  "event_assignments", "staff_unavailability", "team_hidden_events", "shift_posts", "shift_notices", "shift_requests", "shift_handoffs", "staff_certifications", "team_settings",
  "time_punches", "assignment_mileage", "staff_rank", "staff_rank_history", "offer_runs", "offer_steps", "offer_claims", "staff_ratings", "staff_rating_versions", "staff_reviews",
  "staff_checkin_calls", "staff_setup_flags", "staff_sessions", "staff_profiles", "event_week_locks", "staff_onboarding", "staff_confirmations", "event_closeouts", "bar_ready_reports",
];
function reset(sessions: Record<string, unknown>[] = []) {
  for (const k of Object.keys(db)) delete db[k];
  for (const t of TABLES) db[t] = [];
  db.staff = PEOPLE.map((s) => ({ ...s }));
  db.staff_rank = RANKS();
  db.sessions = sessions;
  texts.length = 0;
}
const sess = (id: string) => db.sessions.find((s) => s.id === id) as never;
const run = (sessionId: string) => db.offer_runs.find((r) => r.session_id === sessionId)!;
const stepFor = (sessionId: string, staffId: string) => db.offer_steps.find((s) => s.run_id === run(sessionId)?.id && s.staff_id === staffId)!;
const asg = (sessionId: string, staffId: string) => db.event_assignments.find((a) => a.session_id === sessionId && a.staff_id === staffId);
const rankSnapshot = () => JSON.stringify(db.staff_rank.map((r) => [r.staff_id, r.tier, r.position]).sort());
const asStaff = (p: Record<string, unknown>) => p as never;

// ===== 6. Eligibility against real data =====
reset([ev("e0", DAY0), ev("other", DAY0, { bar_service_start: "5:00pm", bar_service_end: "9:00pm" }), ev("w0", dayN(1), { event_type: "Wedding" }), ev("g0", dayN(2), { guest_count: 200, bartenders: 2 })]);
db.staff_unavailability.push({ id: "u1", staff_id: "t2", start_day: addDays(DAY0, -1), end_day: addDays(DAY0, 1), note: null });
db.staff.find((s) => s.id === "c2")!.off_weekdays = [of.weekdayOf(DAY0)];
db.event_assignments.push({ id: "o1", session_id: "other", staff_id: "c1", status: "accepted" });
let plan = await sodb.planFor(sess("e0"), asStaff(admin), T0);
const skipped = Object.fromEntries(plan.skipped.map((s) => [s.name, s.reason]));
check("Plan: eligible people in order (tier, then rank), Austin and the server never listed", plan.order.map((o) => o.staffId).join(",") === "t1,m2,a2,d1,d2" && !plan.order.some((o) => ["x1", "s1", "m1", "m3", "a1"].includes(o.staffId)));
check("Plan: a date off and a weekday off, each with its reason", skipped["Toby Top"] === "Off that day" && skipped["Cal Core"] === "Never works Saturdays");
check("Plan: someone on another event that day is greyed on the Team tab, not offered", !plan.order.some((o) => o.staffId === "c1") && !skipped["Cora Core"] && plan.sameDayLines.length === 1 && plan.sameDayLines[0].name === "Cora Core" && plan.sameDayLines[0].group === "Core");
check("Plan: ranks renumbered among the eligible, so nobody waits on someone skipped", plan.order.find((o) => o.staffId === "m2")!.rank === 1 && plan.planned.find((p) => p.staffId === "m2")!.dueAt.getTime() === at(MON, 13).getTime());
check("Plan: the viewer's own line shows no tier or rank", (await sodb.planFor(sess("e0"), asStaff(admin2), T0)).order.find((o) => o.staffId === "a2")!.group === "");
check("A weekday off also counts for posted shifts and assigning (isUnavailable)", (await avdb.isUnavailable("c2", DAY0)) && (await avdb.unavailableOn(DAY0)).has("c2") && !(await avdb.unavailableOn(dayN(1))).has("c2"));
db.staff_rank.find((r) => r.staff_id === "t1")!.weddings = false;
plan = await sodb.planFor(sess("w0"), asStaff(admin), T0);
check("Wedding: weddings No is skipped", plan.skipped.some((s) => s.name === "Tara Top" && s.reason === "Not set for weddings") && !plan.order.some((o) => o.staffId === "t1"));
db.staff_rank.find((r) => r.staff_id === "d1")!.solo_guests = 90;
plan = await sodb.planFor(sess("g0"), asStaff(admin), T0);
check("Guests per bartender against the solo number (200 guests, 2 bartenders, solo 90)", plan.skipped.some((s) => s.name === "Dana Dev" && s.reason === "100 guests per bartender, solo number 90"));
db.team_settings.push({ key: "enforce_certifications", value: true });
for (const p of ["t1", "m2", "a2", "d2"]) db.staff_certifications.push({ id: `cert-${p}`, staff_id: p, cert_type: "TABC", file_path: "x", file_type: "image/png", expires_on: "2029-01-01", status: "approved", review_note: null, reviewed_by: "a1", reviewed_at: "2027-01-01T00:00:00Z", uploaded_by: p, created_at: "2027-01-01T00:00:00Z" });
plan = await sodb.planFor(sess("e0"), asStaff(admin), T0);
check("Certifications enforced: no valid certification is skipped with the reason", plan.skipped.some((s) => s.name === "Dana Dev" && /TABC/.test(s.reason)) && plan.order.some((o) => o.staffId === "d2"));
db.team_settings.length = 0;
plan = await sodb.planFor(sess("e0"), asStaff(admin), T0);
check("Certifications not enforced: nobody skipped for it", !plan.skipped.some((x) => /TABC/.test(x.reason)) && plan.order.some((o) => o.staffId === "t1"));

// ===== 7. Sending, requests, approval, no response =====
reset([ev("e1", DAY0)]);
const rank0 = rankSnapshot();
const started = await sodb.startOffers(asStaff(admin), sess("e1"), T0);
check("Suggest: an admin sends offers with one tap; rank 1 of Top is texted right away", started.ok && textsTo(t1).length === 1 && textsTo(t2).length === 0 && stepFor("e1", "t1").status === "sent");
const offerMsg = textsTo(t1)[0]?.message ?? "";
check("The offer text: date, city, times, a link to request it. Nothing about order, tiers or who else", offerMsg.startsWith("Mix Fix shift offer: ") && offerMsg.includes("Request it or pass") && offerMsg.includes("/team/offer/") && !of.ORDER_WORDS.test(offerMsg) && !/Justin|Reyes|Main St/.test(offerMsg));
await odb.advanceOffers(new Date(T0.getTime() + 29 * M));
check("29 minutes in: nobody else yet", textsTo(t2).length === 0);
await odb.advanceOffers(new Date(T0.getTime() + 30 * M));
check("30 daytime minutes in: rank 2 is texted", textsTo(t2).length === 1 && stepFor("e1", "t2").status === "sent");
texts.length = 0;
const requested = await odb.respondToOffer(stepFor("e1", "t2").id as string, asStaff(t2), "accept", new Date(T0.getTime() + 40 * M));
check("Taking an offer is a request: held, not on the event", requested.ok && requested.state === "held" && stepFor("e1", "t2").status === "held" && !asg("e1", "t2"));
check("...the request holds the spot", db.offer_claims.length === 1 && db.offer_claims[0].kind === "held");
check("...the person gets no text (the page says Request sent)", textsTo(t2).length === 0 && of.REQUEST_SENT === "Request sent. We will confirm with you.");
const reqText = textsTo(admin)[0]?.message ?? "";
check("...every admin and manager with alerts on is texted the person, the event and an approve link", textsTo(admin).length === 1 && textsTo(mgr).length === 1 && textsTo(admin2).length === 0 && textsTo(mgrQuiet).length === 0 && reqText.includes("Toby Top") && reqText.includes("Approve or pass") && reqText.includes("/team/admin/e/e1?tab=team"));
const page0 = await odb.offerForStaff(stepFor("e1", "t2").id as string, asStaff(t2), new Date(T0.getTime() + 41 * M));
check("The offer page shows the request sent, with nothing about anyone else", page0.state === "held" && Object.keys(page0).sort().join(",") === "date,state,stepId");
const again = await odb.respondToOffer(stepFor("e1", "t2").id as string, asStaff(t2), "accept", new Date(T0.getTime() + 42 * M));
check("Requesting twice says it is already requested", !again.ok && again.error.includes("already requested"));
await odb.advanceOffers(at(MON, 13, 30));
check("While the request covers the only open spot, no further offers go out", textsTo(c1).length === 0 && stepFor("e1", "c1").status === "planned");
const ownAnswer = await odb.confirmHeld(asStaff(t2), stepFor("e1", "t2").id, new Date(T0.getTime() + 45 * M));
check("Staff cannot approve", !ownAnswer.ok);
const approved = await odb.confirmHeld(asStaff(mgr), stepFor("e1", "t2").id, new Date(T0.getTime() + 50 * M));
check("Approve (a manager, one tap): on the event as accepted, the usual you got the shift text", approved.ok && asg("e1", "t2")?.status === "accepted" && asg("e1", "t2")?.role === "bartender" && textsTo(t2).some((t) => t.message.startsWith("You got the shift")) && stepFor("e1", "t2").status === "accepted");
check("Filled: rank 1 never answered and is recorded as No response, told it is filled", stepFor("e1", "t1").status === "no_response" && textsTo(t1).some((t) => t.message.includes("has been filled")) && run("e1").status === "filled");
check("Offers not sent yet are closed, and nobody else is texted", stepFor("e1", "c1").status === "closed" && textsTo(c1).length === 0);
check("No response never changes a rank", rankSnapshot() === rank0 && db.staff_rank_history.length === 0);
const late1 = await odb.respondToOffer(stepFor("e1", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 60 * M));
check("Answering after it closed says so", !late1.ok && late1.error === "This offer is closed.");

// Two request at the same moment, one spot.
reset([ev("e2", DAY0)]);
await sodb.startOffers(asStaff(admin), sess("e2"), T0);
await odb.advanceOffers(new Date(T0.getTime() + 30 * M));
const [r1, r2] = await Promise.all([
  odb.respondToOffer(stepFor("e2", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 31 * M)),
  odb.respondToOffer(stepFor("e2", "t2").id as string, asStaff(t2), "accept", new Date(T0.getTime() + 31 * M)),
]);
const winners = [r1, r2].filter((r) => r.ok).length;
check("Two request at once: exactly one holds the spot, nobody is placed", winners === 1 && db.offer_claims.length === 1 && db.event_assignments.filter((a) => a.session_id === "e2").length === 0);
const loser = [r1, r2].find((r) => !r.ok) as { ok: false; error: string };
check("...the other is told it was just filled, without saying who or why", loser.error.startsWith("Sorry, this shift was just filled") && !of.ORDER_WORDS.test(loser.error));

// Pass: one neutral text, offers carry on to the next person.
reset([ev("e4", DAY0)]);
await sodb.startOffers(asStaff(admin), sess("e4"), T0);
await odb.respondToOffer(stepFor("e4", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 5 * M));
texts.length = 0;
const passed = await odb.releaseHeld(asStaff(admin), stepFor("e4", "t1").id, new Date(T0.getTime() + 40 * M));
check("Pass: the spot opens again, the request is recorded as Passed", passed.ok && stepFor("e4", "t1").status === "released" && of.STEP_LABEL.released === "Passed" && db.offer_claims.length === 0 && !asg("e4", "t1"));
check("...one neutral text, never who else asked or why", textsTo(t1).length === 1 && textsTo(t1)[0].message === "This shift has been filled. Thank you for requesting it." && !of.ORDER_WORDS.test(textsTo(t1)[0].message));
check("...offers carry on to the next person", stepFor("e4", "t2").status === "sent" && textsTo(t2).length === 1);

// Withdraw: like a pass.
reset([ev("e5", DAY0)]);
await sodb.startOffers(asStaff(admin), sess("e5"), T0);
await odb.respondToOffer(stepFor("e5", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 5 * M));
texts.length = 0;
const withdrew = await odb.respondToOffer(stepFor("e5", "t1").id as string, asStaff(t1), "withdraw", new Date(T0.getTime() + 40 * M));
check("Withdraw: the spot opens, offers carry on, no pass text", withdrew.ok && stepFor("e5", "t1").status === "released" && db.offer_claims.length === 0 && stepFor("e5", "t2").status === "sent" && textsTo(t1).length === 0);
check("...the page says they withdrew", (await odb.offerForStaff(stepFor("e5", "t1").id as string, asStaff(t1), new Date(T0.getTime() + 41 * M))).state === "withdrawn");
check("...an admin can no longer approve it", !(await odb.confirmHeld(asStaff(admin), stepFor("e5", "t1").id, new Date(T0.getTime() + 42 * M))).ok);
check("Withdraw with no request is refused", !(await odb.respondToOffer(stepFor("e5", "t2").id as string, asStaff(t2), "withdraw", new Date(T0.getTime() + 43 * M))).ok);

// Reminder after 2 daytime hours, red after 4, the Applications waiting list.
reset([ev("e6", DAY0)]);
await sodb.startOffers(asStaff(admin), sess("e6"), T0);
await odb.respondToOffer(stepFor("e6", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 5 * M));
texts.length = 0;
await odb.advanceOffers(new Date(T0.getTime() + 124 * M));
check("No reminder before 2 daytime hours", textsTo(admin).length === 0);
await odb.advanceOffers(new Date(T0.getTime() + 126 * M));
check("One reminder after 2 daytime hours to admins and managers with alerts on", textsTo(admin).length === 1 && textsTo(mgr).length === 1 && textsTo(admin).every((t) => t.message.startsWith("Still waiting:")));
await odb.advanceOffers(new Date(T0.getTime() + 200 * M));
check("...only once", textsTo(admin).length === 1);
let waiting = await odb.requestsWaiting(asStaff(admin), new Date(T0.getTime() + 200 * M));
check("Applications waiting: the person, the event, tier and rank for admins", waiting.length === 1 && waiting[0].name === "Tara Top" && waiting[0].group === "Top" && waiting[0].rank === 1 && waiting[0].sessionId === "e6" && !waiting[0].red);
waiting = await odb.requestsWaiting(asStaff(admin), new Date(T0.getTime() + 250 * M));
check("...red after 4 daytime hours, on the list and the Team tab", waiting[0].red && (await odb.runView(asStaff(admin), "e6", new Date(T0.getTime() + 250 * M)))!.held[0].waitingRed);
check("...nothing for staff", (await odb.requestsWaiting(asStaff(t2))).length === 0);
const ownList = await odb.requestsWaiting(asStaff({ ...t1, role: "manager" }), new Date(T0.getTime() + 250 * M));
check("...your own request shows without tier or rank, and you cannot approve it", ownList[0].self && ownList[0].group === "" && ownList[0].rank === null && !(await odb.confirmHeld(asStaff({ ...t1, role: "manager" }), stepFor("e6", "t1").id)).ok);
const night6 = await odb.advanceOffers(at(MON, 22));
check("Reminders never go out in quiet hours", night6 === 0);

// Pay floor: the rate when they requested.
reset([ev("e7", DAY0, {}, { pricing_model: "service_fee" })]);
await sodb.startOffers(asStaff(admin), sess("e7"), T0);
await odb.respondToOffer(stepFor("e7", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 5 * M));
const reqRate = stepFor("e7", "t1").requested_rate_cents as number | null;
check("The service fee rate is stored with the request", typeof reqRate === "number" && reqRate > 0);
stepFor("e7", "t1").requested_rate_cents = 4500;
await odb.confirmHeld(asStaff(admin), stepFor("e7", "t1").id, new Date(T0.getTime() + 60 * M));
check("Approving stores the rate when they requested as the pay floor", asg("e7", "t1")?.accepted_rate_cents === 4500);
reset([ev("e8", DAY0)]);
await sodb.startOffers(asStaff(admin), sess("e8"), T0);
await odb.respondToOffer(stepFor("e8", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 5 * M));
check("Gratuity events store no requested rate", stepFor("e8", "t1").requested_rate_cents == null);

// Decline.
reset([ev("e3", DAY0)]);
await sodb.startOffers(asStaff(admin), sess("e3"), T0);
const dec = await odb.respondToOffer(stepFor("e3", "t1").id as string, asStaff(t1), "decline", new Date(T0.getTime() + 5 * M));
check("A decline is recorded for admins, as Declined, apart from No response", dec.ok && stepFor("e3", "t1").status === "declined" && of.STEP_LABEL.declined !== of.STEP_LABEL.no_response);
check("A decline texts no one and never changes a rank", texts.filter((t) => t.phone !== t1.phone).length === 0 && rankSnapshot() === JSON.stringify(RANKS().map((r) => [r.staff_id, r.tier, r.position]).sort()) && db.staff_rank_history.length === 0);
await odb.advanceOffers(new Date(T0.getTime() + 30 * M));
check("...and offers carry on to the next person on time", textsTo(t2).length === 1);
const view = await odb.runView(asStaff(admin), "e3", new Date(T0.getTime() + 31 * M));
check("Team tab: who was offered and when, who declined, who is next and at what time", !!view && view.steps.find((s) => s.name === "Tara Top")!.label === "Declined" && !!view.steps.find((s) => s.name === "Toby Top")!.sentAt && view.next?.name === "Cora Core" && view.next.at === at(MON, 13).toISOString());
check("Team tab: tier and rank shown to admins", view!.steps[0].group === "Top" && view!.steps[0].rank === 1);
check("Team tab: nothing for staff", (await odb.runView(asStaff(t1), "e3")) === null && (await sodb.offersPanel(asStaff(t1), sess("e3"))) === null);

// ===== 8. Notes on the request: wedding, over 150, all Developing; every tier needs approval =====
reset([ev("w1", DAY0, { event_type: "Wedding" })]);
await sodb.startOffers(asStaff(admin), sess("w1"), T0);
texts.length = 0;
const held = await odb.respondToOffer(stepFor("w1", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 5 * M));
check("Wedding: a Top request waits for approval like any other, not assigned yet", held.ok && held.state === "held" && !asg("w1", "t1") && stepFor("w1", "t1").status === "held");
check("...the wedding is noted on the request and in the admin text", stepFor("w1", "t1").skip_reason === "Wedding" && textsTo(admin).some((t) => t.message.includes("Look closer: Wedding")));
await odb.advanceOffers(new Date(T0.getTime() + 60 * M));
check("While requested, the spot is taken: nobody else is offered", textsTo(t2).length === 0);
const stopHeld = await odb.stopRun(asStaff(admin), run("w1").id, new Date(T0.getTime() + 61 * M));
check("Stop refuses while a request is waiting", !stopHeld.ok);
const conf = await odb.confirmHeld(asStaff(admin), stepFor("w1", "t1").id, new Date(T0.getTime() + 62 * M));
check("Approve: assigned as accepted, told they got it, offers end", conf.ok && asg("w1", "t1")?.status === "accepted" && textsTo(t1).some((t) => t.message.startsWith("You got the shift")) && run("w1").status === "filled");

reset([ev("g1", DAY0, { guest_count: 200 })]);
await sodb.startOffers(asStaff(admin), sess("g1"), T0);
const big1 = await odb.respondToOffer(stepFor("g1", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 5 * M));
check("Over 150 guests: noted on the request", big1.ok && big1.state === "held" && stepFor("g1", "t1").skip_reason === "Over 150 guests");

reset([ev("dv", DAY0, { bartenders: 2 })]);
for (const p of ["t1", "t2", "c1", "c2", "m2", "a2"]) db.staff_unavailability.push({ id: `u-${p}`, staff_id: p, start_day: DAY0, end_day: DAY0, note: null });
await sodb.startOffers(asStaff(admin), sess("dv"), T0);
const dv1 = await odb.respondToOffer(stepFor("dv", "d1").id as string, asStaff(d1), "accept", new Date(T0.getTime() + 5 * M));
await odb.advanceOffers(new Date(T0.getTime() + 30 * M));
const dv2 = await odb.respondToOffer(stepFor("dv", "d2").id as string, asStaff(d2), "accept", new Date(T0.getTime() + 35 * M));
check("Two spots, two requests: both wait, nobody is placed", dv1.ok && dv1.state === "held" && dv2.ok && dv2.state === "held" && !asg("dv", "d1") && !asg("dv", "d2"));
check("...the request that would make the whole team Developing is noted", stepFor("dv", "d2").skip_reason === "Every spot would be Developing" && !stepFor("dv", "d1").skip_reason);
check("...with both spots covered by requests, no further offers go out", (await odb.advanceOffers(new Date(T0.getTime() + 200 * M))) >= 0 && db.offer_steps.filter((s) => s.run_id === run("dv").id && s.status === "sent").length === 0);

// ===== 9. Assign by hand, skip, pause, resume, stop =====
reset([ev("h1", DAY0)]);
await sodb.startOffers(asStaff(admin), sess("h1"), T0);
const hand = await adb.assignStaff(sess("h1"), "c1", asStaff(admin), "https://plan.test", { confirmUnavailable: true });
check("Assigning by hand always works and ends the offers for that spot", hand.ok && asg("h1", "c1")?.status === "offered" && run("h1").status === "filled" && db.offer_claims.some((c) => c.kind === "hand"));
check("...anyone offered who had not answered is recorded as No response and told it is filled", stepFor("h1", "t1").status === "no_response" && textsTo(t1).some((t) => t.message.includes("has been filled")));

reset([ev("p1", DAY0)]);
await sodb.startOffers(asStaff(admin), sess("p1"), T0);
const skip = await odb.skipStep(asStaff(admin), stepFor("p1", "t2").id);
await odb.advanceOffers(new Date(T0.getTime() + 31 * M));
check("Skip: that person is never offered", skip.ok && stepFor("p1", "t2").status === "skipped" && stepFor("p1", "t2").skipped_by_name === "Kenneth Smith" && textsTo(t2).length === 0);
const c1Before = stepFor("p1", "c1").due_at as string;
await odb.pauseRun(asStaff(admin), run("p1").id, new Date(T0.getTime() + 40 * M));
await odb.advanceOffers(at(MON, 13, 30));
check("Paused: nothing goes out, even when due", textsTo(c1).length === 0);
await odb.resumeRun(asStaff(admin), run("p1").id, new Date(T0.getTime() + 100 * M));
check("Resume: offers not sent yet move later by the daytime the pause took (60 minutes)", new Date(stepFor("p1", "c1").due_at as string).getTime() === new Date(c1Before).getTime() + 60 * M);
const stop = await odb.stopRun(asStaff(admin), run("p1").id, new Date(T0.getTime() + 110 * M));
check("Stop: no more offers; anyone offered who never answered is No response and told it is closed", stop.ok && run("p1").status === "stopped" && stepFor("p1", "t1").status === "no_response" && textsTo(t1).some((t) => t.message.includes("is closed")) && stepFor("p1", "c1").status === "closed");
check("Staff controls are refused", !(await odb.pauseRun(asStaff(t1), run("p1").id)).ok && !(await odb.skipStep(asStaff(t1), stepFor("p1", "c1").id)).ok && !(await sodb.startOffers(asStaff(t1), sess("p1"), T0)).ok);

// ===== 10. Offers go out at any hour; reminders still wait for daytime =====
reset([ev("q1", DAY0)]);
const TWO_AM = at(addDays(MON, 1), 2);
await sodb.startOffers(asStaff(admin), sess("q1"), TWO_AM);
check("Offers started at 2:00 AM: rank 1 is texted at 2:00 AM, not held for the morning", textsTo(t1).length === 1 && stepFor("q1", "t1").status === "sent" && stepFor("q1", "t1").sent_at === TWO_AM.toISOString() && textsTo(t1)[0].message.startsWith("Mix Fix shift offer:"));
check("...rank 2 is due on the daytime clock, 9:30 AM", local(new Date(stepFor("q1", "t2").due_at as string)) === "Tue 09:30");
await odb.respondToOffer(stepFor("q1", "t1").id as string, asStaff(t1), "accept", new Date(TWO_AM.getTime() + 5 * M));
check("A request at 2:05 AM texts admins right away", textsTo(admin).some((t) => t.message.startsWith("Shift request:")) && textsTo(mgr).some((t) => t.message.startsWith("Shift request:")));
const beforeNudge = textsTo(admin).length;
await odb.advanceOffers(at(addDays(MON, 2), 2)); // the next night, 24 hours on: well past 2 hours, but quiet hours
check("A reminder due at 2:00 AM is still held: the 2 hour nudge waits for daytime", textsTo(admin).length === beforeNudge && !textsTo(admin).some((t) => t.message.startsWith("Still waiting:")));
texts.length = 0;
await odb.releaseHeld(asStaff(admin), stepFor("q1", "t1").id, at(addDays(MON, 2), 2, 10));
check("Passing at 2:10 AM: the filled text goes right away, and the next offer goes right away too", textsTo(t1).some((t) => t.message === of.REQUEST_PASSED_TEXT) && textsTo(t2).length === 1 && stepFor("q1", "t2").status === "sent", JSON.stringify(texts));
await odb.respondToOffer(stepFor("q1", "t2").id as string, asStaff(t2), "accept", at(addDays(MON, 2), 2, 15));
texts.length = 0;
await odb.confirmHeld(asStaff(admin), stepFor("q1", "t2").id, at(addDays(MON, 2), 2, 20));
check("Approving at 2:20 AM: the bartender is told right away", textsTo(t2).length === 1 && textsTo(t2)[0].message.startsWith("You got the shift"));

// ===== 11. When nobody takes it =====
reset([ev("x1e", DAY0)]);
for (const p of ["t2", "c1", "c2", "m2", "a2", "d1", "d2"]) db.staff_unavailability.push({ id: `u-${p}`, staff_id: p, start_day: DAY0, end_day: DAY0, note: null });
await sodb.startOffers(asStaff(admin), sess("x1e"), T0);
const alertTo = (p: { phone: string }) => textsTo(p).filter((t) => t.message.startsWith("Shift offers: nobody has taken"));
check("Everyone offered and a spot open: one text to every admin and manager with alerts on", alertTo(admin).length === 1 && alertTo(mgr).length === 1 && alertTo(mgrQuiet).length === 0 && alertTo(mgrBar).length === 0);
check("...naming the event and what is open", (alertTo(admin)[0]?.message ?? "").includes("Justin Reyes") && (alertTo(admin)[0]?.message ?? "").includes("1 of 1 bartender spot") && (alertTo(admin)[0]?.message ?? "").includes("Everyone eligible has been offered"));
await odb.advanceOffers(new Date(T0.getTime() + 60 * M));
check("...only once", alertTo(admin).length === 1 && alertTo(t1).length === 0);
reset([ev("soon", addDays(MON, 3))]);
await sodb.startOffers(asStaff(admin), sess("soon"), T0);
check("Within 5 days with a spot open: the one text, even with people still to offer", alertTo(admin).length === 1 && (alertTo(admin)[0]?.message ?? "").includes("3 days out") && stepFor("soon", "c1").status === "planned");
reset([ev("soonq", addDays(MON, 3))]);
await sodb.startOffers(asStaff(admin), sess("soonq"), at(MON, 22));
check("The alert waits out quiet hours", alertTo(admin).length === 0);
await odb.advanceOffers(at(addDays(MON, 1), 8));
check("...and goes at 8:00 AM", alertTo(admin).length === 1);

// ===== 12. Automatic =====
reset([
  ev("auto", dayN(0)),
  ev("nocount", dayN(1), { bartenders: undefined, guest_count: 100 }),
  ev("far", addDays(MON, 45)),
  ev("posted", dayN(2)),
  ev("austin", dayN(3), {}, { team_market: "austin" }),
]);
db.shift_posts.push({ id: "post1", session_id: "posted", market: "dallas", kind: "open", status: "posted", posted_at: T0.toISOString() });
const tryAuto = await odb.saveOfferSettings(asStaff(admin), { headStartMin: 30, windowMin: 180, startDaysBefore: 30, modes: { dallas: "automatic" } });
check("Automatic is refused until the order is reviewed", !tryAuto.ok && /Order reviewed/.test(tryAuto.error));
check("A manager cannot change settings or mark the order reviewed", !(await odb.markOrderReviewed(asStaff(mgr), "dallas")).ok && !(await odb.saveOfferSettings(asStaff(mgr), {})).ok);
await odb.markOrderReviewed(asStaff(admin), "dallas", T0);
const okAuto = await odb.saveOfferSettings(asStaff(admin), { headStartMin: 30, windowMin: 180, startDaysBefore: 30, modes: { dallas: "automatic" } });
check("...and allowed once an admin tapped Order reviewed", okAuto.ok && (await odb.offerSettings()).modes.dallas === "automatic" && (await odb.offerSettings()).reviewed.dallas?.by === "Kenneth Smith");
const n = await sodb.autoStartOffers(T0);
check("Automatic starts offers on its own for an event that needs staff within 30 days", n === 1 && !!run("auto") && textsTo(t1).length === 1);
check("Never an event with no bartender count on file, one too far out, a posted shift, or a Suggest market", !run("nocount") && !run("far") && !run("posted") && !run("austin"));
const panel = await sodb.offersPanel(asStaff(admin), sess("nocount"), T0);
check("No count on file is flagged on the Team tab", !!panel && panel.noCount && panel.plan?.block === "No bartender count on file. Set it so offers can start.");
check("Automatic does not start the same event twice", (await sodb.autoStartOffers(new Date(T0.getTime() + 5 * M))) === 0);
await odb.stopRun(asStaff(admin), run("auto").id, new Date(T0.getTime() + 6 * M));
check("...and never restarts offers an admin stopped", (await sodb.autoStartOffers(new Date(T0.getTime() + 10 * M))) === 0);
const startDays = await odb.saveOfferSettings(asStaff(admin), { headStartMin: 30, windowMin: 180, startDaysBefore: 60 });
check("Start days is a setting: at 60, the far event starts", startDays.ok && (await sodb.autoStartOffers(new Date(T0.getTime() + 15 * M))) === 1 && !!run("far"));

// ===== 13. The posted shift way stays =====
reset([ev("ps", DAY0), ev("ps2", dayN(1))]);
await sodb.startOffers(asStaff(admin), sess("ps"), T0);
const refused = await sdb.postShift(sess("ps"), asStaff(admin), T0);
check("Posting is refused while offers run on the event", !refused.ok && refused.error === sdb.OFFERS_RUNNING);
const posted = await sdb.postShift(sess("ps2"), asStaff(admin), T0);
check("Posting still works on any other event", posted.ok);
const both = await sodb.startOffers(asStaff(admin), sess("ps2"), T0);
check("Offers are refused on a posted event", !both.ok && both.error.includes("Unpost it first"));
await odb.stopRun(asStaff(admin), run("ps").id, T0);
check("After stopping, the event can be posted", (await sdb.postShift(sess("ps"), asStaff(admin), T0)).ok);
reset([ev("off", DAY0)]);
db.team_settings.push({ key: "ranked_offers", value: { modes: { dallas: "off" } } });
check("Mode Off: offers cannot start", !(await sodb.startOffers(asStaff(admin), sess("off"), T0)).ok);

// ===== 14. What staff can see =====
reset([ev("v1", DAY0)]);
await sodb.startOffers(asStaff(admin), sess("v1"), T0);
const page = await odb.offerForStaff(stepFor("v1", "t1").id as string, asStaff(t1), T0);
check("The offer page: the shift summary only, no tier, rank or order", page.state === "open" && Object.keys(page).sort().join(",") === "shift,state,stepId" && !/"grp"|"rank"|"tier"|Top|Core|Developing/.test(JSON.stringify(page)));
check("An offer not sent yet does not exist for its person", (await odb.offerForStaff(stepFor("v1", "t2").id as string, asStaff(t2), T0)).state === "gone");
check("Someone else's offer: nothing", (await odb.offerForStaff(stepFor("v1", "t1").id as string, asStaff(c1), T0)).state === "gone" && !(await odb.respondToOffer(stepFor("v1", "t1").id as string, asStaff(c1), "accept", T0)).ok);
const staffTexts = [of.offerText({ shortDate: "Sat, Apr 17", city: "Dallas", arrive: "5:00 PM", service: "6:00 PM to 10:00 PM", link: "x" }), of.REQUEST_SENT, of.REQUEST_PASSED_TEXT, of.offerFilledText({ date: "Sat, Apr 17" }), of.offerClosedText({ date: "Sat, Apr 17" })];
check("No text a staff member can get mentions order, tiers, ranks or anyone else", staffTexts.every((t) => !of.ORDER_WORDS.test(t)));
check("Every text that went to staff in this run is clean too", texts.filter((t) => ![admin, mgr].some((p) => p.phone === t.phone)).every((t) => !of.ORDER_WORDS.test(t.message)));

// ===== 15. The offer order on the Scorecard =====
reset([]);
db.staff.push({ id: "n1", name: "Nia New", phone: "+12145559999", role: "bartender", active: true, alerts: false, markets: ["dallas"], in_offers: false, off_weekdays: [6] });
const board = await rdb.rankBoard(asStaff(admin));
const dallas = board!.markets.find((m) => m.market === "dallas")!;
const dev = dallas.tiers.find((t) => t.tier === "developing")!.people;
check("A new hire starts at the bottom of Developing, weddings No, tagged Not placed yet", dev[dev.length - 1].staffId === "n1" && !dev[dev.length - 1].weddings && !dev[dev.length - 1].placed && db.staff_rank.find((r) => r.staff_id === "n1")!.placed === false);
check("The board never shows the viewer, never managers or admins not switched on, never servers", !dallas.tiers.flatMap((t) => t.people).some((p) => ["a1", "m1", "m3", "s1"].includes(p.staffId)) && dallas.tiers.flatMap((t) => t.people).some((p) => p.staffId === "m2" && p.roleNote === "Manager"));
check("Each person: rank, what reviews suggest, solo guests, weddings, days off", dallas.tiers[0].people[0].line === "Rank: Top 1. Reviews suggest: Not enough reviews." && dev[dev.length - 1].daysOff === "Never Saturday");
check("Austin has its own list", board!.markets.find((m) => m.market === "austin")!.tiers[0].people.map((p) => p.staffId).join(",") === "x1");
const mBoard = await rdb.rankBoard(asStaff(mgr));
check("Managers can view, not change", !!mBoard && !mBoard.canEdit && board!.canEdit);
const mMove = await rdb.moveRank(asStaff(mgr), { staffId: "c2", dir: "up", market: "dallas" });
const mEdit = await rdb.editRank(asStaff(mgr), { staffId: "c2", solo: 50, weddings: true, note: "" });
const mTier = await rdb.setTier(asStaff(mgr), { staffId: "c2", tier: "top" });
const mInc = await rdb.setIncluded(asStaff(mgr), { staffId: "m3", on: true });
check("A manager is refused (403) on every change", [mMove, mEdit, mTier, mInc].every((r) => !r.ok && r.status === 403));
check("Staff get nothing", (await rdb.rankBoard(asStaff(t1))) === null && !(await rdb.moveRank(asStaff(t1), { staffId: "c2", dir: "up" })).ok && !(await rdb.rankHistory(asStaff(t1), "c2")).ok);
const a2Board = await rdb.rankBoard(asStaff(admin2));
check("Someone included in offers never sees their own row", !a2Board!.markets.flatMap((m) => m.tiers.flatMap((t) => t.people)).some((p) => p.staffId === "a2"));
const selfMoves = [await rdb.moveRank(asStaff(admin2), { staffId: "a2", dir: "up", market: "dallas" }), await rdb.editRank(asStaff(admin2), { staffId: "a2", solo: 10, weddings: true, note: "" }), await rdb.setTier(asStaff(admin2), { staffId: "a2", tier: "top" }), await rdb.setIncluded(asStaff(admin2), { staffId: "a2", on: false }), await rdb.rankHistory(asStaff(admin2), "a2")];
check("Nobody can change or read their own record", selfMoves.every((r) => !r.ok && r.status === 403) && db.staff_rank.find((r) => r.staff_id === "a2")!.position === 4);
const NOW = new Date("2027-04-01T15:00:00Z");
const up = await rdb.moveRank(asStaff(admin), { staffId: "c2", dir: "up", market: "dallas" }, NOW);
const pos = (id: string) => db.staff_rank.find((r) => r.staff_id === id)!;
check("Up swaps with the person above in the same tier", up.ok && pos("c2").position === 1 && pos("c1").position === 2 && pos("c2").tier === "core");
check("Who changed it and when is saved, with history for both people moved", pos("c2").updated_by_name === "Kenneth Smith" && db.staff_rank_history.length === 2 && db.staff_rank_history.every((h) => h.changed_by === "a1" && h.changed_at === NOW.toISOString()));
await rdb.moveRank(asStaff(admin), { staffId: "c2", dir: "up", market: "dallas" }, NOW);
check("Up from the top of a tier moves to the bottom of the tier above", pos("c2").tier === "top" && pos("c2").position === 4);
await rdb.moveRank(asStaff(admin), { staffId: "c2", dir: "down", market: "dallas" }, NOW);
check("Down from the bottom of a tier moves to the top of the tier below", pos("c2").tier === "core" && pos("c2").position < pos("c1").position);
const n1Tier = await rdb.setTier(asStaff(admin), { staffId: "n1", tier: "core" }, NOW);
check("Changing the tier puts them at the bottom of it, and placed", n1Tier.ok && pos("n1").tier === "core" && pos("n1").placed === true && pos("n1").position > pos("a2").position);
const badSolo = await rdb.editRank(asStaff(admin), { staffId: "d1", solo: "abc", weddings: true, note: "" });
const goodEdit = await rdb.editRank(asStaff(admin), { staffId: "d1", solo: "75", weddings: false, note: "Great with corporate" }, NOW);
check("Solo guests, weddings and a short note are saved with history", !badSolo.ok && goodEdit.ok && pos("d1").solo_guests === 75 && pos("d1").weddings === false && pos("d1").note === "Great with corporate");
const hist = await rdb.rankHistory(asStaff(mgr), "d1");
check("History can be read by admins and managers", hist.ok && hist.lines[0].by === "Kenneth Smith" && hist.lines[0].what.includes("Solo guests 75") && hist.lines[0].what.includes("Weddings no"));
check("A note over the limit is refused", !(await rdb.editRank(asStaff(admin), { staffId: "d1", solo: "", weddings: true, note: "x".repeat(rk.RANK_NOTE_MAX + 1) })).ok);
const inc = await rdb.setIncluded(asStaff(admin), { staffId: "m3", on: true });
check("Include in bartender offers: an admin switches on a manager, who is added at the bottom of Developing", inc.ok && db.staff.find((s) => s.id === "m3")!.in_offers === true && pos("m3").tier === "developing" && !pos("m3").placed);
check("Bartenders cannot be switched (they are always in)", !(await rdb.setIncluded(asStaff(admin), { staffId: "t1", on: false })).ok);
// Manual always wins: reviews that say Ace never move someone placed in Developing.
for (const [i, d] of ["2027-03-01", "2027-03-08", "2027-03-15"].entries()) {
  db.sessions.push(ev(`past${i}`, d));
  db.staff_ratings.push({ id: `r${i}`, session_id: `past${i}`, staff_id: "d2", client: 5, admin: 5, efficiency: 5, shopping: 5, leftovers: 5, comms: 5, confidence: 5, mark_notes: {}, rated_at: `${d}T23:00:00Z` });
}
const b2 = await rdb.rankBoard(asStaff(admin));
const d2Row = b2!.markets.find((m) => m.market === "dallas")!.tiers.find((t) => t.tier === "developing")!.people.find((p) => p.staffId === "d2")!;
check('Manual always wins, with the reviews shown beside it ("Rank: Developing 2. Reviews suggest: Top.")', d2Row.line === "Rank: Developing 2. Reviews suggest: Top." && pos("d2").tier === "developing");
const order = await rdb.offerOrder("dallas");
check("The offer order follows the manual tier, not the reviews", order.order.find((o) => o.staffId === "d2")!.grp === 2);

// ===== 16. Already on an event that day =====
// "Already on" is any of these on another event that day, in any role:
// accepted, assigned and not yet answered, or a request waiting for approval.
const SAME = "Already on an event that day";
const MORNING = { bar_service_start: "10:00am", bar_service_end: "1:00pm" }; // never overlaps the 6 PM event
reset([ev("main", DAY0), ev("side", DAY0, MORNING), ev("next", dayN(1))]);
const asBarback = await adb.assignStaff(sess("side"), "t1", asStaff(admin), "https://plan.test", { role: "bar_back" });
check("Setup: Tara is a barback on another event that day, not answered yet", asBarback.ok && asg("side", "t1")?.status === "offered" && asg("side", "t1")?.role === "bar_back");
let sdPlan = await sodb.planFor(sess("main"), asStaff(admin), T0);
check("Ranked offers skip them, even with times that do not overlap: Top 1 is someone else", sdPlan.order[0]?.staffId === "t2" && !sdPlan.order.some((o) => o.staffId === "t1"), JSON.stringify(sdPlan.order));
check("The Team tab lists them greyed with the reason", sdPlan.sameDayLines.some((l) => l.staffId === "t1" && l.name === "Tara Top") && !sdPlan.skipped.some((x) => x.name === "Tara Top"));
const sdPanel = await sodb.offersPanel(asStaff(admin), sess("main"), T0);
check("The page gets the greyed lines, not the raw tiers behind them", !!sdPanel?.plan && sdPanel.plan.sameDayLines.length === 1 && sdPanel.plan.sameDay.length === 0);
check("Staff get no Team tab panel at all", (await sodb.offersPanel(asStaff(t2), sess("main"), T0)) === null);
check("Another day is fine: Tara is first for the next day's event", (await sodb.planFor(sess("next"), asStaff(admin), T0)).order[0]?.staffId === "t1");
texts.length = 0;
await sodb.startOffers(asStaff(admin), sess("main"), T0);
check("Offers start with the next person; Tara is not texted", textsTo(t2).length === 1 && textsTo(t1).length === 0 && stepFor("main", "t1").status === "skipped" && stepFor("main", "t1").skip_reason === SAME);
const sdView = await odb.runView(asStaff(admin), "main", T0);
check("The live run shows them greyed with the reason", sdView!.steps.some((x) => x.name === "Tara Top" && x.sameDay && x.label === SAME));
check("The offer page shows Tara nothing", (await odb.offerForStaff(stepFor("main", "t1").id as string, asStaff(t1), T0)).state === "gone");
check("...and a request from them is refused", !(await odb.respondToOffer(stepFor("main", "t1").id as string, asStaff(t1), "accept", T0)).ok);
// The server refuses a request from someone who got on another event that day after the offer went out.
db.event_assignments.push({ id: "raw-t2", session_id: "side", staff_id: "t2", status: "accepted", role: "bartender" });
const sdRefused = await odb.respondToOffer(stepFor("main", "t2").id as string, asStaff(t2), "accept", new Date(T0.getTime() + 2 * M));
check("Requesting while already on an event that day: You are already on an event that day.", !sdRefused.ok && sdRefused.error === "You are already on an event that day." && stepFor("main", "t2").status === "sent", JSON.stringify(sdRefused));
db.event_assignments = db.event_assignments.filter((a) => a.id !== "raw-t2");
await odb.respondToOffer(stepFor("main", "t2").id as string, asStaff(t2), "decline", new Date(T0.getTime() + 3 * M));
// Coming off the other event: eligible again for what is still open.
texts.length = 0;
await adb.removeStaff(sess("side"), "t1");
await odb.advanceOffers(new Date(T0.getTime() + 5 * M));
check("Taken off the other event, they are offered again while the spot is open", stepFor("main", "t1").status === "sent" && textsTo(t1).some((x) => x.message.startsWith("Mix Fix shift offer:")), JSON.stringify(textsTo(t1)));
// Declining the other event counts as coming off it too.
reset([ev("main2", DAY0), ev("side2", DAY0, MORNING)]);
await adb.assignStaff(sess("side2"), "t1", asStaff(admin), "https://plan.test", { role: "event_helper" });
await sodb.startOffers(asStaff(admin), sess("main2"), T0);
check("An event helper that day is skipped too", stepFor("main2", "t1").status === "skipped" && stepFor("main2", "t1").skip_reason === SAME);
await adb.respondToAssignment("side2", asStaff(t1), "decline", "https://plan.test");
await odb.advanceOffers(new Date(T0.getTime() + 5 * M));
check("Declining the other event: offered again", stepFor("main2", "t1").status === "sent");

// Open shifts: not shown, refused, and shown again once they come off.
reset([ev("open1", DAY0), ev("side3", DAY0, MORNING)]);
db.event_assignments.push({ id: "eh", session_id: "side3", staff_id: "t1", status: "accepted", role: "event_helper" });
const posted1 = await sdb.postShift(sess("open1"), asStaff(admin), T0, "now");
check("A posted open shift is not texted to someone on another event that day", posted1.ok && !db.shift_notices.some((n) => n.staff_id === "t1") && db.shift_notices.some((n) => n.staff_id === "t2"));
check("...and does not show to them", (await sdb.openShiftsFor(asStaff(t1))).length === 0 && (await sdb.shiftForStaff(posted1.ok ? posted1.postId : "", asStaff(t1))).state === "gone");
const openReq = await sdb.requestShift(posted1.ok ? posted1.postId : "", asStaff(t1));
check("The server refuses their request: You are already on an event that day.", !openReq.ok && openReq.error === "You are already on an event that day." && db.shift_requests.length === 0);
await adb.removeStaff(sess("side3"), "t1");
check("Off the other event, the open shift shows again and can be requested", (await sdb.openShiftsFor(asStaff(t1))).length === 1 && (await sdb.requestShift(posted1.ok ? posted1.postId : "", asStaff(t1))).ok);
// A request waiting on an open shift counts as already on: their other offers that day pause.
reset([ev("open2", DAY0), ev("main3", DAY0, MORNING)]);
const posted2 = await sdb.postShift(sess("open2"), asStaff(admin), T0, "now");
await sdb.requestShift(posted2.ok ? posted2.postId : "", asStaff(t1));
check("A waiting open shift request counts: ranked offers that day skip them", (await sodb.planFor(sess("main3"), asStaff(admin), T0)).sameDayLines.some((l) => l.staffId === "t1"));

// Assigned elsewhere while holding an offer or a waiting request on another event that day.
reset([ev("hold", DAY0), ev("other2", DAY0, MORNING), ev("later", dayN(1))]);
await sodb.startOffers(asStaff(admin), sess("hold"), T0);
await odb.respondToOffer(stepFor("hold", "t1").id as string, asStaff(t1), "accept", new Date(T0.getTime() + 2 * M));
check("Setup: Tara requested the shift and is waiting for approval", stepFor("hold", "t1").status === "held");
const warn = await adb.assignStaff(sess("other2"), "t1", asStaff(admin), "https://plan.test");
check("Hand assigning someone already on an event that day asks first: [First name] is already on [event] that day. Assign anyway?", !warn.ok && warn.status === 428 && warn.error === "Tara is already on Justin Reyes · Birthday that day. Assign anyway?" && !asg("other2", "t1"), JSON.stringify(warn));
const warnLater = await adb.assignStaff(sess("later"), "t1", asStaff(admin), "https://plan.test");
check("Another day: no warning", warnLater.ok);
texts.length = 0;
const anyway = await adb.assignStaff(sess("other2"), "t1", asStaff(admin), "https://plan.test", { confirmUnavailable: true });
check("An admin can still assign them anyway", anyway.ok && asg("other2", "t1")?.status === "offered");
check("Their waiting request on the other event is withdrawn and the spot opens", stepFor("hold", "t1").status === "skipped" && stepFor("hold", "t1").skip_reason === SAME && !db.offer_claims.some((c) => c.staff_id === "t1"));
check("They get the one filled text, once", textsTo(t1).filter((x) => x.message === "This shift has been filled. Thank you for requesting it.").length === 1);
await odb.advanceOffers(new Date(T0.getTime() + 31 * M));
check("Offers continue to the next person (Toby, due 30 minutes in)", stepFor("hold", "t2").status === "sent" && textsTo(t2).length === 1);
texts.length = 0;
const toby = await adb.assignStaff(sess("other2"), "t2", asStaff(admin), "https://plan.test", { role: "bar_back" });
check("Someone holding an offer they never answered is not already on: assigned with no warning", toby.ok);
await odb.advanceOffers(at(MON, 13, 1));
check("Their offer is withdrawn without a text, and offers continue", stepFor("hold", "t2").status === "skipped" && !textsTo(t2).some((x) => x.message.includes("filled")) && stepFor("hold", "c1").status === "sent", JSON.stringify(db.offer_steps.map((x) => [x.staff_id, x.status])));
const tgt = db.shift_requests.length;
check("Nothing else changed: no stray requests", tgt === 0);
// An open shift request waiting is closed with the same text.
reset([ev("open3", DAY0), ev("other3", DAY0, MORNING)]);
const posted3 = await sdb.postShift(sess("open3"), asStaff(admin), T0, "now");
await sdb.requestShift(posted3.ok ? posted3.postId : "", asStaff(t2));
texts.length = 0;
await adb.assignStaff(sess("other3"), "t2", asStaff(admin), "https://plan.test", { confirmUnavailable: true });
check("A waiting open shift request is closed when they are put on another event that day, with the filled text", db.shift_requests.find((r) => r.staff_id === "t2")?.status === "not_chosen" && textsTo(t2).some((x) => x.message === "This shift has been filled. Thank you for requesting it."));

// Privacy: the reason is for admins only; nothing staff get names it, the order, or anyone else.
const sdStaffTexts = texts.filter((x) => ![admin, mgr].some((p) => p.phone === x.phone)).map((x) => x.message);
check("No text to staff names the reason, the order, or anyone else", sdStaffTexts.every((m) => !m.includes(SAME) && !of.ORDER_WORDS.test(m)));
const sdPanelSrc = (await import("node:fs")).readFileSync(new URL("../app/team/admin/e/[id]/offers-panel.tsx", import.meta.url), "utf8");
check("The greyed lines live on the admin Team tab only", sdPanelSrc.includes("Already on an event that day") && sdPanelSrc.includes("opacity-60"));

// ===== 17. Two clocks: night hours count for last minute events =====
const H = 3_600_000;
const evStart = at(addDays(MON, 3), 18); // Thursday 6:00 PM
check("Within 72 hours of the start: every hour counts", of.clockFor(evStart, new Date(evStart.getTime() - 71 * H), 72) === "all_hours" && of.clockFor(evStart, new Date(evStart.getTime() - 72 * H), 72) === "all_hours");
check("More than 72 hours out: the daytime clock", of.clockFor(evStart, new Date(evStart.getTime() - 73 * H), 72) === "daytime");
check("0 turns it off; no start time means the daytime clock", of.clockFor(evStart, new Date(evStart.getTime() - H), 0) === "daytime" && of.clockFor(null, T0, 72) === "daytime");
const nightAll = of.planTimes([R("t1", 0, 1), R("t2", 0, 2), R("c1", 1, 1)], at(MON, 2), 1, S, CT, "all_hours");
check("Every hour: started at 2:00 AM, rank 2 at 2:30 AM, Core when the 3 hour window ends at 5:00 AM", local(due(nightAll, "t1").dueAt) === "Mon 02:00" && local(due(nightAll, "t2").dueAt) === "Mon 02:30" && local(due(nightAll, "c1").dueAt) === "Mon 05:00");
const nightDay = of.planTimes([R("t1", 0, 1), R("t2", 0, 2), R("c1", 1, 1)], at(MON, 2), 1, S, CT, "daytime");
check("Daytime clock, same start: rank 2 at 9:30 AM, Core at 12:00 PM, exactly as before", local(due(nightDay, "t2").dueAt) === "Mon 09:30" && local(due(nightDay, "c1").dueAt) === "Mon 12:00");
check("Daytime is still the default clock", JSON.stringify(of.planTimes([R("t1", 0, 1), R("t2", 0, 2)], at(MON, 22), 1, S, CT)) === JSON.stringify(of.planTimes([R("t1", 0, 1), R("t2", 0, 2)], at(MON, 22), 1, S, CT, "daytime")));
check("A pause on the every hour clock moves offers by real minutes", of.shiftForPause(at(MON, 23).toISOString(), 60, CT, "all_hours") === at(addDays(MON, 1), 0).toISOString() && of.minutesOnClock(at(MON, 22), at(addDays(MON, 1), 2), CT, "all_hours") === 240 && of.minutesOnClock(at(MON, 22), at(addDays(MON, 1), 2), CT, "daytime") === 0);
check("Setting: default 72, saved settings without it read 72", of.OFFER_DEFAULTS.nightWithinHours === 72 && of.readOfferSettings({}).nightWithinHours === 72 && of.readOfferSettings({ nightWithinHours: "x" }).nightWithinHours === 72);
const nightBase = { headStartMin: 30, windowMin: 180, startDaysBefore: 30 };
const n0 = of.validateOfferSettings({ ...nightBase, nightWithinHours: 0 }, defaults);
const n48 = of.validateOfferSettings({ ...nightBase, nightWithinHours: "48" }, defaults);
const nBad = [of.validateOfferSettings({ ...nightBase, nightWithinHours: -1 }, defaults), of.validateOfferSettings({ ...nightBase, nightWithinHours: 721 }, defaults), of.validateOfferSettings({ ...nightBase, nightWithinHours: 2.5 }, defaults)];
check("Setting: 0 and 48 save; below 0, above 720 or a fraction is refused", n0.ok && n0.value.nightWithinHours === 0 && n48.ok && n48.value.nightWithinHours === 48 && nBad.every((r) => !r.ok && r.error === "Count night hours: 0 to 720 hours. 0 turns it off."));
const nKeep = of.validateOfferSettings({ ...nightBase, modes: { dallas: "off" } }, { ...defaults, nightWithinHours: 24 });
check("Setting: the market mode buttons (which leave it out) keep what is saved", nKeep.ok && nKeep.value.nightWithinHours === 24);
check("No hyphens in the clock labels", Object.values(of.CLOCK_LABEL).every((l) => !l.includes("-")));

// A last minute event: 44 hours out when offers start at 10:00 PM Monday.
reset([ev("soon48", addDays(MON, 2))]);
const MON10PM = at(MON, 22);
const p48 = await sodb.planFor(sess("soon48"), asStaff(admin), MON10PM);
check("Team tab planned list: the every hour clock, named", p48.clock === "all_hours" && p48.clockLabel === of.CLOCK_LABEL.all_hours);
await sodb.startOffers(asStaff(admin), sess("soon48"), MON10PM);
check("The run saves the clock it started with", run("soon48").clock === "all_hours");
check("Rank 2 is due 30 real minutes later, at 10:30 PM", local(new Date(stepFor("soon48", "t2").due_at as string)) === "Mon 22:30");
await odb.advanceOffers(at(MON, 22, 31));
check("...and is texted at 10:31 PM, not the next morning", stepFor("soon48", "t2").status === "sent" && textsTo(t2).length === 1);
await odb.advanceOffers(at(addDays(MON, 1), 1, 1));
check("Core starts when the 3 hour window ends, at 1:00 AM", stepFor("soon48", "c1").status === "sent" && local(new Date(stepFor("soon48", "c1").due_at as string)) === "Tue 01:00");
const v48 = await odb.runView(asStaff(admin), "soon48", at(addDays(MON, 1), 1, 1));
check("The running offers show the clock too", v48!.clock === "all_hours" && v48!.clockLabel === of.CLOCK_LABEL.all_hours);
await odb.respondToOffer(stepFor("soon48", "t1").id as string, asStaff(t1), "accept", at(addDays(MON, 1), 1, 5));
texts.length = 0;
await odb.advanceOffers(at(addDays(MON, 1), 5));
check("The 2 hour admin nudge stays daytime only, even on the every hour clock", !textsTo(admin).some((x) => x.message.startsWith("Still waiting:")));
await odb.advanceOffers(at(addDays(MON, 1), 11, 1));
check("...it goes 2 daytime hours in, at 11:00 AM", textsTo(admin).some((x) => x.message.startsWith("Still waiting:")));
// Turned off: the same event uses the daytime clock.
reset([ev("soon0", addDays(MON, 2))]);
db.team_settings.push({ key: "ranked_offers", value: { ...of.OFFER_DEFAULTS, nightWithinHours: 0 } });
const p0 = await sodb.planFor(sess("soon0"), asStaff(admin), MON10PM);
check("With the setting at 0, a last minute event keeps the daytime clock", p0.clock === "daytime" && local(p0.planned.find((x) => x.staffId === "t2")!.dueAt) === "Tue 09:30");
// More than 72 hours out: exactly as before.
reset([ev("far5", addDays(MON, 5))]);
const pFar = await sodb.planFor(sess("far5"), asStaff(admin), MON10PM);
check("More than 72 hours out: the daytime clock, rank 2 at 9:30 AM", pFar.clock === "daytime" && pFar.clockLabel === of.CLOCK_LABEL.daytime && local(pFar.planned.find((x) => x.staffId === "t2")!.dueAt) === "Tue 09:30");

// Crossing the line while offers run: it keeps the clock it started with.
reset([ev("cross", addDays(MON, 3))]); // Thursday 6:00 PM: 80 hours after Monday 10:00 AM
await sodb.startOffers(asStaff(admin), sess("cross"), T0);
check("Started 80 hours out: the daytime clock", run("cross").clock === "daytime");
const c1Due = stepFor("cross", "c1").due_at as string;
await odb.pauseRun(asStaff(admin), run("cross").id, at(MON, 10, 5));
await odb.resumeRun(asStaff(admin), run("cross").id, at(addDays(MON, 1), 9)); // now 57 hours out
check("Resumed inside 72 hours: still the daytime clock, so the pause moves offers by daytime minutes only", new Date(stepFor("cross", "c1").due_at as string).getTime() === of.addDaytime(new Date(c1Due), 595, CT).getTime());
check("A new plan for the same event would use the every hour clock now", (await sodb.planFor(sess("cross"), asStaff(admin), at(addDays(MON, 1), 9))).clock === "all_hours");
check("The running offers still say daytime", (await odb.runView(asStaff(admin), "cross", at(addDays(MON, 1), 9)))!.clock === "daytime");
delete (run("cross") as Record<string, unknown>).clock;
check("Before the migration (no clock saved): worked out from when offers started, still daytime", (await odb.runView(asStaff(admin), "cross", at(addDays(MON, 1), 9)))!.clock === "daytime");
// Core's moved time on the daytime clock is Tuesday 11:55 AM (13:00 Monday plus 595 daytime minutes).
await odb.advanceOffers(at(addDays(MON, 1), 11, 50));
check("Nothing goes out early on the real clock: Core still waits at 11:50 AM", stepFor("cross", "c1").status === "planned" && local(new Date(stepFor("cross", "c1").due_at as string)) === "Tue 11:55");
await odb.advanceOffers(at(addDays(MON, 1), 11, 56));
check("...and goes at its daytime time", stepFor("cross", "c1").status === "sent");

const fsSrc = (p: string) => (globalThis as { __fs?: typeof import("node:fs") }).__fs!.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
(globalThis as { __fs?: unknown }).__fs = await import("node:fs");
const boardSrc = fsSrc("app/team/admin/scorecard/offers/offer-board.tsx");
check('The Offer settings page has "Count night hours when the event is within this many hours"', boardSrc.includes("Count night hours when the event is within this many hours") && boardSrc.includes("nightWithinHours: Number(nightWithinHours)") && boardSrc.includes("0 turns it off"));
check("The Team tab shows the clock on the planned list and on running offers", (fsSrc("app/team/admin/e/[id]/offers-panel.tsx").match(/data-offer-clock/g) ?? []).length === 2);
check("The migration adds the clock column", /add column if not exists clock text/.test(fsSrc("supabase/migrations/20270110_offer_clock.sql")));

done("offers");
