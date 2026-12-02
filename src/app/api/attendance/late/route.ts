import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canEditAttendance } from "@/lib/attendance/access";
import { isDayKey, keyToDate } from "@/lib/attendance/dates";
import { entryTime, isLate } from "@/lib/attendance/late";
import { dayRulesBetween, type DayRuleInfo } from "@/lib/attendance/day-rules";

export interface LateRow {
  attendanceId: string;
  userId: string;
  name: string;
  email: string;
  markedAt: string;
  excused: boolean;
  note: string | null;
}

/** Everyone still late on `day` under that date's rule, if any (per-person excused ones included) */
async function lateOn(day: string, rule?: DayRuleInfo): Promise<LateRow[]> {
  const rows = await prisma.attendance.findMany({
    where: { day: keyToDate(day), status: { in: ["approved", "pending"] } },
    select: {
      id: true, userId: true, day: true, markedAt: true, reviewedAt: true, reviewNote: true, lateExcused: true, lateExcuseNote: true,
      user: { select: { firstName: true, lastName: true, email: true } },
    },
  });
  return rows
    .map((a) => ({ a, entry: entryTime(a) }))
    .filter(({ entry }) => isLate(day, entry, rule))
    .map(({ a, entry }) => ({
      attendanceId: a.id,
      userId: a.userId,
      name: `${a.user.firstName} ${a.user.lastName}`.trim(),
      email: a.user.email,
      markedAt: entry!.toISOString(),
      excused: a.lateExcused,
      note: a.lateExcuseNote,
    }))
    .sort((x, y) => x.markedAt.localeCompare(y.markedAt));
}

/** GET /api/attendance/late?day=yyyy-mm-dd — who logged in late that day (admins) */
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!canEditAttendance(session)) return NextResponse.json({ error: "Only administrators can change late logins" }, { status: 403 });
  const day = req.nextUrl.searchParams.get("day");
  if (!isDayKey(day)) return NextResponse.json({ error: "Pick a date" }, { status: 400 });
  const rule = (await dayRulesBetween(day, day)).get(day) ?? null;
  // How many marked in after the standard time that day, before the date's rule
  const standardLate = rule ? (await lateOn(day)).length : null;
  return NextResponse.json({ rows: await lateOn(day, rule ?? undefined), rule, standardLate });
}

/**
 * POST { day, attendanceIds, excused, note? } — sets those late logins to on time (excused: true, e.g. a
 * system issue) or back to late. Excused days don't count as late in the calendar, the leave balance or
 * the download.
 */
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!canEditAttendance(session)) return NextResponse.json({ error: "Only administrators can change late logins" }, { status: 403 });

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const day = body.day;
  if (!isDayKey(day)) return NextResponse.json({ error: "Pick a date" }, { status: 400 });
  const ids = Array.isArray(body.attendanceIds) ? body.attendanceIds.filter((x): x is string => typeof x === "string") : [];
  if (!ids.length) return NextResponse.json({ error: "Choose at least one person" }, { status: 400 });
  const excused = body.excused !== false;
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 300) : null;
  if (excused && !note) return NextResponse.json({ error: "Add a reason, e.g. System issue" }, { status: 400 });

  // Only that day's late logins, never the admin's own
  const rule = (await dayRulesBetween(day, day)).get(day);
  const late = new Set((await lateOn(day, rule)).filter((r) => r.userId !== session.userId).map((r) => r.attendanceId));
  const target = ids.filter((id) => late.has(id));
  if (!target.length) return NextResponse.json({ error: "None of those are late logins on this day" }, { status: 400 });

  await prisma.attendance.updateMany({
    where: { id: { in: target } },
    data: excused ? { lateExcused: true, lateExcuseNote: note } : { lateExcused: false, lateExcuseNote: null },
  });
  return NextResponse.json({ updated: target.length, rows: await lateOn(day, rule) });
}
