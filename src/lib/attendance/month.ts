import { prisma } from "@/lib/prisma";
import { entryTime, isLate, lateLeaveDays } from "./late";
import { holidaysBetween } from "./holidays";
import { dayRulesBetween } from "./day-rules";
import { ATTENDANCE_START, addDays, dateToKey, eachDay, isWeekend, keyToDate, monthRange, todayKey, weekday } from "./dates";

export type DayStatus =
  | "present"        // attendance approved
  | "pending"        // attendance marked, waiting for approval
  | "leave"          // approved paid leave
  | "unpaid"         // approved leave beyond the balance (LOP)
  | "leave-pending"  // leave requested, waiting for approval
  | "absent"         // past working day without approved attendance or leave
  | "weekend"
  | "holiday"        // company holiday / festival: not a working day, never absent or leave
  | "today"          // today, not marked yet
  | "future"
  | "none";          // before attendance tracking started for this person

export interface DayCell {
  day: string;
  status: DayStatus;
  /** Weekend day charged because the working day next to it is leave / absent (Saturday ← Friday, Sunday ← Monday) */
  sandwich?: boolean;
  /** When the employee marked themselves in that day (ISO); absent when an admin set the day instead */
  markedAt?: string;
  /** Marked in after 7:40 PM IST (rule from 2026-11-17), and not excused by an admin */
  late?: boolean;
  /** Marked in late, but an admin set it to on time (e.g. a system issue); the note says why */
  lateExcused?: string;
  /** The company holiday on this day */
  holiday?: { name: string; message: string | null };
}

export interface MonthSummary {
  calendarDays: number;
  /** Mon–Fri, holidays left out */
  workingDays: number;
  holidays: number;
  present: number;
  absent: number;
  paidLeave: number;
  unpaidLeave: number;
  pending: number;
  /** Days marked in late this month, and the leave charged for them (2 = half a day, 3 = one day) */
  lateDays: number;
  lateLeave: number;
}

export interface MonthView {
  month: string;
  days: DayCell[];
  summary: MonthSummary;
}

const NOT_WORKED = new Set<DayStatus>(["absent", "leave", "unpaid"]);

/** One employee's month: a status per day and the totals for the summary cards */
export async function buildMonth(userId: string, month: string, trackFrom?: string): Promise<MonthView> {
  const { first, last, days: calendarDays } = monthRange(month);
  const today = todayKey();
  const start = trackFrom && trackFrom > ATTENDANCE_START ? trackFrom : ATTENDANCE_START;

  // A few days either side so weekends on the month edges can see their Friday / Monday
  const from = addDays(first, -3);
  const to = addDays(last, 3);

  const [attendance, leaves, holidayList, dayRules] = await Promise.all([
    prisma.attendance.findMany({
      where: { userId, day: { gte: keyToDate(from), lte: keyToDate(to) } },
      select: { day: true, status: true, markedAt: true, reviewedAt: true, reviewNote: true, lateExcused: true, lateExcuseNote: true },
    }),
    prisma.leaveRequest.findMany({
      where: { userId, status: { in: ["pending", "approved"] }, startDate: { lte: keyToDate(to) }, endDate: { gte: keyToDate(addDays(from, -2)) } },
      select: { days: true, status: true, paidDays: true },
    }),
    holidaysBetween(from, to),
    dayRulesBetween(from, to),
  ]);
  const holidays = new Map(holidayList.map((h) => [h.day, h]));

  const marks = new Map(attendance.map((a) => [dateToKey(a.day), a.status]));
  // An admin's "Set to absent" counts on any day, a weekend included
  const adminAbsent = new Set(attendance.filter((a) => a.status === "rejected" && a.reviewNote?.startsWith("Set to absent")).map((a) => dateToKey(a.day)));
  // Entry time: only when the employee marked in on that same Central day. A row an admin created
  // ("Set to present by admin") carries the admin's click time, which is not an entry time.
  const entryAt = new Map<string, Date>();
  const excused = new Map(attendance.filter((a) => a.lateExcused).map((a) => [dateToKey(a.day), a.lateExcuseNote || "Set to on time by admin"]));
  for (const a of attendance) {
    const entry = entryTime(a);
    if (entry) entryAt.set(dateToKey(a.day), entry);
  }
  const leaveByDay = new Map<string, DayStatus>();
  for (const l of leaves) {
    l.days.forEach((d, i) => {
      leaveByDay.set(d, l.status === "pending" ? "leave-pending" : i < l.paidDays ? "leave" : "unpaid");
    });
  }

  const baseStatus = (k: string): DayStatus => {
    // A holiday is never absent or leave; someone who still worked it (marked in) shows present
    if (holidays.has(k) && marks.get(k) !== "approved" && marks.get(k) !== "pending") return "holiday";
    const leave = leaveByDay.get(k);
    if (leave) return leave;
    if (k > today) return "future";
    // A mark (or an admin's change) counts even before tracking started, so admins can backfill
    const mark = marks.get(k);
    if (mark === "approved") return "present";
    if (mark === "pending") return "pending";
    if (mark === "rejected") return isWeekend(k) && !adminAbsent.has(k) ? "weekend" : "absent";
    if (k < start) return "none";
    if (isWeekend(k)) return "weekend";
    return k === today ? "today" : "absent";
  };

  const cells: DayCell[] = eachDay(first, last).map((day) => {
    const status = baseStatus(day);
    const h = holidays.get(day);
    if (status === "holiday" && h) return { day, status, holiday: { name: h.name, message: h.message } };
    const entry = status === "present" || status === "pending" ? entryAt.get(day) : undefined;
    if (status !== "weekend") {
      if (!entry) return { day, status };
      // The date's own rule (portal issue, outing…) first, then a per-person excuse
      const rule = dayRules.get(day);
      const late = isLate(day, entry, rule);
      const excuse = late ? excused.get(day) : isLate(day, entry) ? rule?.reason : undefined;
      return { day, status, markedAt: entry.toISOString(), ...(late && !excuse ? { late: true } : {}), ...(excuse ? { lateExcused: excuse } : {}) };
    }
    // Friday off → that Saturday counts as off too; Monday off → the Sunday before it
    const neighbour = weekday(day) === 6 ? addDays(day, -1) : addDays(day, 1);
    if (neighbour > today) return { day, status };
    if (NOT_WORKED.has(baseStatus(neighbour))) return { day, status: "absent", sandwich: true };
    return { day, status };
  });

  const count = (s: DayStatus) => cells.filter((c) => c.status === s).length;
  const lateDays = cells.filter((c) => c.late).length;
  return {
    month,
    days: cells,
    summary: {
      calendarDays,
      workingDays: cells.filter((c) => !isWeekend(c.day) && !holidays.has(c.day)).length,
      holidays: count("holiday"),
      present: count("present"),
      absent: count("absent"),
      paidLeave: count("leave"),
      unpaidLeave: count("unpaid"),
      pending: count("pending") + count("leave-pending"),
      lateDays,
      lateLeave: lateLeaveDays(lateDays),
    },
  };
}
