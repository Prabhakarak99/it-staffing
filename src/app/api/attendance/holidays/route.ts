import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canEditAttendance } from "@/lib/attendance/access";
import { dateToKey, isDayKey, keyToDate, todayKey } from "@/lib/attendance/dates";
import { holidayKeys, holidaysBetween } from "@/lib/attendance/holidays";
import { chargedDays, otherLeaveDays } from "@/lib/attendance/leave";

/** GET /api/attendance/holidays?year=yyyy — this company's holidays for the year (everyone can see them) */
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const param = req.nextUrl.searchParams.get("year");
  const year = param && /^\d{4}$/.test(param) ? param : todayKey().slice(0, 4);
  return NextResponse.json(await holidaysBetween(`${year}-01-01`, `${year}-12-31`));
}

/**
 * POST { day, name, message? } — adds a holiday or festival (or changes the one already on that date).
 * Admins only. That day is no longer a working day: not absent, and not charged in leave requests.
 */
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!canEditAttendance(session)) return NextResponse.json({ error: "Only administrators can add holidays" }, { status: 403 });

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const day = body.day;
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  const message = typeof body.message === "string" && body.message.trim() ? body.message.trim().slice(0, 1000) : null;
  if (!isDayKey(day)) return NextResponse.json({ error: "Pick a date" }, { status: 400 });
  if (!name) return NextResponse.json({ error: "Enter the holiday or festival name" }, { status: 400 });

  const existing = await prisma.holiday.findFirst({ where: { day: keyToDate(day) }, select: { id: true } });
  const holiday = existing
    ? await prisma.holiday.update({ where: { id: existing.id }, data: { name, message } })
    : await prisma.holiday.create({ data: { day: keyToDate(day), name, message, createdById: session.userId } });
  // Leave already requested on that day: recount without the holiday, giving back unpaid days first
  let leaveAdjusted = 0;
  if (!existing) {
    const affected = await prisma.leaveRequest.findMany({ where: { status: { in: ["pending", "approved"] }, days: { has: day } } });
    for (const l of affected) {
      const [from, to] = [dateToKey(l.startDate), dateToKey(l.endDate)];
      const days = chargedDays(from, to, await otherLeaveDays(l.userId, l.id), await holidayKeys(from, to));
      const back = l.totalDays - days.length;
      if (back <= 0) continue;
      const unpaidBack = Math.min(l.unpaidDays, back);
      await prisma.leaveRequest.update({
        where: { id: l.id },
        data: days.length === 0
          ? { status: "cancelled", days: [], totalDays: 0, paidDays: 0, unpaidDays: 0, reviewNote: `Cancelled: ${name} is a holiday` }
          : l.status === "approved"
          ? { days, totalDays: days.length, unpaidDays: l.unpaidDays - unpaidBack, paidDays: Math.max(0, l.paidDays - (back - unpaidBack)) }
          : { days, totalDays: days.length },
      });
      leaveAdjusted++;
    }
  }
  return NextResponse.json({ id: holiday.id, day, name, message, updated: !!existing, leaveAdjusted }, { status: existing ? 200 : 201 });
}
