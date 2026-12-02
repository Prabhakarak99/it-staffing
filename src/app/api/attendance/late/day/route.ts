import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canEditAttendance } from "@/lib/attendance/access";
import { isDayKey, keyToDate } from "@/lib/attendance/dates";

/**
 * POST { day, lateAfter, reason } — the late-login rule for a whole date, for everyone (also people who
 * mark in later that day): lateAfter null = everyone counts as on time (standard login time);
 * "HH:MM" (IST, 24h) = late only after that time. Admins only.
 */
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!canEditAttendance(session)) return NextResponse.json({ error: "Only administrators can change late logins" }, { status: 403 });

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const day = body.day;
  if (!isDayKey(day)) return NextResponse.json({ error: "Pick a date" }, { status: 400 });
  const lateAfter = body.lateAfter == null || body.lateAfter === "" ? null : String(body.lateAfter);
  if (lateAfter !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(lateAfter)) return NextResponse.json({ error: "Pick a valid time" }, { status: 400 });
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
  if (!reason) return NextResponse.json({ error: "Add a reason, e.g. Portal issue" }, { status: 400 });

  const existing = await prisma.attendanceDayRule.findFirst({ where: { day: keyToDate(day) }, select: { id: true } });
  if (existing) await prisma.attendanceDayRule.update({ where: { id: existing.id }, data: { lateAfter, reason, createdById: session.userId } });
  else await prisma.attendanceDayRule.create({ data: { day: keyToDate(day), lateAfter, reason, createdById: session.userId } });
  return NextResponse.json({ day, lateAfter, reason });
}

/** DELETE ?day=yyyy-mm-dd — reset the date to the standard login time */
export async function DELETE(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!canEditAttendance(session)) return NextResponse.json({ error: "Only administrators can change late logins" }, { status: 403 });
  const day = req.nextUrl.searchParams.get("day");
  if (!isDayKey(day)) return NextResponse.json({ error: "Pick a date" }, { status: 400 });
  const { count } = await prisma.attendanceDayRule.deleteMany({ where: { day: keyToDate(day) } });
  return NextResponse.json({ reset: count > 0 });
}
