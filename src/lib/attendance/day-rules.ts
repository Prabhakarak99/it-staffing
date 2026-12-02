import { prisma } from "@/lib/prisma";
import { dateToKey, keyToDate } from "./dates";
import type { DayRule } from "./late";

export interface DayRuleInfo extends DayRule {
  id: string;
  day: string;
}

/** This company's whole-date late-login rules from `from` to `to`, by day key */
export async function dayRulesBetween(from: string, to: string): Promise<Map<string, DayRuleInfo>> {
  const rows = await prisma.attendanceDayRule.findMany({
    where: { day: { gte: keyToDate(from), lte: keyToDate(to) } },
    select: { id: true, day: true, lateAfter: true, reason: true },
  });
  return new Map(rows.map((r) => [dateToKey(r.day), { id: r.id, day: dateToKey(r.day), lateAfter: r.lateAfter, reason: r.reason }]));
}
