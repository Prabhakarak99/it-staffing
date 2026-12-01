import { prisma } from "@/lib/prisma";
import { dateToKey, keyToDate } from "./dates";

export interface HolidayInfo {
  id: string;
  day: string;
  name: string;
  message: string | null;
}

/** This company's holidays / festivals from `from` to `to` (inclusive, "yyyy-mm-dd") */
export async function holidaysBetween(from: string, to: string): Promise<HolidayInfo[]> {
  const rows = await prisma.holiday.findMany({
    where: { day: { gte: keyToDate(from), lte: keyToDate(to) } },
    select: { id: true, day: true, name: true, message: true },
    orderBy: { day: "asc" },
  });
  return rows.map((h) => ({ id: h.id, day: dateToKey(h.day), name: h.name, message: h.message }));
}

/** The holiday days from `from` to `to`, for charging leave */
export async function holidayKeys(from: string, to: string): Promise<Set<string>> {
  return new Set((await holidaysBetween(from, to)).map((h) => h.day));
}
