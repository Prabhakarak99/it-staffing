import { prisma } from "@/lib/prisma";
import { ACCRUAL_START_MONTH, addDays, dateToKey, eachDay, isWeekend, keyToDate, monthOf, monthsBetween, shiftMonth, todayKey, weekday } from "./dates";
import { LATE_RULE_START, entryTime, isLate, lateLeaveDays } from "./late";
import { dayRulesBetween } from "./day-rules";

/**
 * Days a leave request is charged for: every Mon–Fri in the range, plus the weekend days next to a
 * leave day: a Saturday after a Friday off, a Sunday before a Monday off. A weekend day next to an
 * existing (pending or approved) request is charged to this one only when not charged already, so
 * Fri + Mon leave = 4 days. Company holidays in the range are not charged.
 */
export function chargedDays(start: string, end: string, otherLeave: Set<string>, holidays: Set<string> = new Set()) {
  const range = eachDay(start, end);
  // Company holidays are not working days, so they are never charged (and a Friday holiday doesn't pull in Saturday)
  const inRange = new Set(range.filter((k) => !isWeekend(k) && !holidays.has(k)));

  const charged = new Set(inRange);
  // Weekend days inside the range, plus the Sunday before a Monday start and the Saturday after a Friday end
  const candidates = new Set(range.filter(isWeekend));
  if (weekday(start) === 1) candidates.add(addDays(start, -1));
  if (weekday(end) === 5) candidates.add(addDays(end, 1));

  for (const k of candidates) {
    if (otherLeave.has(k)) continue; // already charged to another request
    // Saturday goes with its Friday, Sunday with its Monday
    const neighbour = weekday(k) === 6 ? addDays(k, -1) : addDays(k, 1);
    // Only when this request is the one taking that working day
    if (inRange.has(neighbour)) charged.add(k);
  }
  return [...charged].sort();
}

/** Days already covered by this user's pending or approved leave, optionally leaving one request out */
export async function otherLeaveDays(userId: string, excludeId?: string) {
  const rows = await prisma.leaveRequest.findMany({
    where: { userId, status: { in: ["pending", "approved"] }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { days: true },
  });
  return new Set(rows.flatMap((r) => r.days));
}

export interface LeaveBalance {
  /** 1 per completed month (credited once the month is over), from the later of the accrual start and the joining month */
  accrued: number;
  used: number;
  /** Paid days held by pending requests */
  pending: number;
  /** Leave charged for late logins so far (each month: 2 late days = half a day, 3 = one day) */
  latePenalty: number;
  available: number;
}

export async function getLeaveBalance(userId: string): Promise<LeaveBalance> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { startDate: true, createdAt: true } });
  const joined = user ? monthOf(dateToKey(user.startDate ?? user.createdAt)) : ACCRUAL_START_MONTH;
  const from = joined > ACCRUAL_START_MONTH ? joined : ACCRUAL_START_MONTH;
  // Credited after the month ends: on 1 December, November's leave is added (the current month is not counted yet)
  const accrued = monthsBetween(from, shiftMonth(monthOf(todayKey()), -1));

  const [approved, pendingRows, marks, dayRules] = await Promise.all([
    prisma.leaveRequest.aggregate({ where: { userId, status: "approved" }, _sum: { paidDays: true } }),
    prisma.leaveRequest.findMany({ where: { userId, status: "pending" }, select: { totalDays: true } }),
    prisma.attendance.findMany({
      // Late logins an admin excused (e.g. a system issue) are not charged
      where: { userId, status: { in: ["approved", "pending"] }, day: { gte: keyToDate(LATE_RULE_START) }, lateExcused: false },
      select: { day: true, markedAt: true, reviewedAt: true, reviewNote: true },
    }),
    // Whole dates an admin set to on time / a later login time
    dayRulesBetween(LATE_RULE_START, todayKey()),
  ]);
  // Late days are counted per calendar month, then turned into leave
  const lateByMonth = new Map<string, number>();
  for (const a of marks) {
    const key = dateToKey(a.day);
    if (isLate(key, entryTime(a), dayRules.get(key))) lateByMonth.set(monthOf(key), (lateByMonth.get(monthOf(key)) ?? 0) + 1);
  }
  const latePenalty = [...lateByMonth.values()].reduce((n, late) => n + lateLeaveDays(late), 0);
  const used = approved._sum.paidDays ?? 0;
  const pending = pendingRows.reduce((n, r) => n + r.totalDays, 0);
  return { accrued, used, pending, latePenalty, available: Math.max(0, accrued - used - latePenalty) };
}

/** Paid / unpaid split for `total` days given the current balance */
export function splitPaid(total: number, available: number) {
  // Leave is taken in whole days, so a half day left over (after a late-login charge) cannot pay for one
  const paid = Math.min(total, Math.floor(Math.max(0, available)));
  return { paid, unpaid: total - paid };
}
